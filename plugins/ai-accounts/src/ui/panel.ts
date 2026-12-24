import { Component, Subscription } from '@effect/ui'
import { pagePart } from '@notrecode/web-plugin/page-part'
import { DragPreviews } from '@notrecode/web-plugin/drag-preview'
import { Menu } from '@notrecode/web-plugin/menu'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { inlineError, srOnly } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Layer, Stream } from 'effect'
import { AccountNames } from '../account-names.ts'
import type { AccountView } from '../contracts.ts'
import { accountChanges } from './account-changes.ts'
import type { AccountModelSettingsChange } from '../panel-contracts.ts'
import { AccountDetail } from './panel-detail.ts'
import { AccountList } from './panel-list.ts'
import { modelsTab } from './panel-models.ts'
import {
  accountsUrl,
  ChangeSettings,
  DrawHeld,
  GuardHook,
  listOffChanges,
  LoadAccounts,
  LoadListOff,
  LoadRecovery,
  LoadRules,
  LoadSettings,
  PanelDef,
  PanelMessage,
  type PanelModel,
  panelLayers,
  RemoveAccount,
  SaveListOff,
  WriteAccount,
} from './panel-state.ts'
import { panelGlyphs, panelStyles as styles } from './panel-styles.ts'

/**
 * The AI accounts page (owner round 7, after DSH's `accounts-panel.tsx`; redesigned 2026-12-11): "AI accounts N" with
 * search, the list's ⋯ and Add account on one line; every account in a list grouped by provider with a column per quota
 * window (`panel-list.ts`), so 15 accounts compare at a glance; a row opens the account in place with its Models /
 * Settings / Usage tabs and Back to the list. Opened with `account` (the thread header's route chip does), it starts on
 * that account. Each panel keeps its own selection, search, tab and fold (writing plugins rule 7).
 */

const accountOf = (target: string) => (target.startsWith('account:') ? target.slice('account:'.length) : '')

/** The add-account dialog loads with its first press: the panel's own chunk stays the list and the detail. */
export const AddAccountChild = pagePart('AddAccountDialog', () => import('./add-account.ts').then(module => module.AddAccountDialog))

const initial: PanelModel = {
  accounts: [],
  recovery: null,
  recoveryError: '',
  now: 0,
  loaded: false,
  listing: 'reading',
  slow: false,
  selected: '',
  showDetail: false,
  query: '',
  listOff: 'show',
  revealed: false,
  tab: 'models',
  settings: null,
  guardHook: null,
  guardPending: '',
  modelQuery: '',
  expanded: false,
  addingModel: false,
  customModel: '',
  adding: false,
  renaming: false,
  nameDraft: '',
  recoveryOpen: false,
  menu: null,
  drag: DragPreviews.idle,
  rules: [],
  busy: false,
  checking: '',
  notice: '',
  error: '',
}

/** The fresh detail state a new selection starts with: the Models tab, no search, folded. */
const selection = (target: string, showDetail: boolean) => ({
  selected: target,
  showDetail,
  tab: 'models' as const,
  guardHook: null,
  modelQuery: '',
  expanded: false,
  addingModel: false,
  customModel: '',
  renaming: false,
  recoveryOpen: false,
})

const menuEntries = (model: PanelModel): ReadonlyArray<{ readonly value: string; readonly label: string; readonly disabled?: boolean }> => {
  const target = model.menu?.target ?? ''
  if (target === 'list')
    return [
      { value: 'refresh', label: 'Refresh accounts' },
      { value: 'add', label: 'Add account' },
      model.listOff === 'hide' ? { value: 'show-off', label: 'Show accounts turned off' } : { value: 'hide-off', label: 'Hide accounts turned off' },
    ]
  if (target === 'bulk') {
    const allHidden = (model.settings?.models ?? []).every(row => !row.shown)
    return [{ value: allHidden ? 'show-all' : 'hide-all', label: allHidden ? 'Enable all' : 'Disable all' }]
  }
  if (target.startsWith('model:')) {
    const id = target.slice('model:'.length)
    const rows = model.settings?.models ?? []
    const at = rows.findIndex(row => row.id === id)
    return [
      { value: 'up', label: 'Move up', disabled: at <= 0 },
      { value: 'down', label: 'Move down', disabled: at === -1 || at >= rows.length - 1 },
      ...(rows[at]?.custom === true ? [{ value: 'remove-model', label: 'Remove additional model' }] : []),
    ]
  }
  const account = target === 'header' ? accountOf(model.selected) : accountOf(target)
  const peers = model.accounts.filter(view => view.account.kind === model.accounts.find(each => each.account.id === account)?.account.kind)
  const at = peers.findIndex(view => view.account.id === account)
  return [
    { value: 'rename', label: 'Rename account' },
    { value: 'check', label: model.checking === '' ? 'Check again' : 'Checking…', disabled: model.checking !== '' },
    { value: 'usage', label: 'Show usage' },
    ...(target === 'header'
      ? [{ value: 'catalog', label: 'Refresh model catalog' }]
      : [
          { value: 'earlier', label: 'Move earlier', disabled: at <= 0 },
          { value: 'later', label: 'Move later', disabled: at === -1 || at >= peers.length - 1 },
        ]),
    { value: 'remove', label: 'Remove profile…' },
  ]
}

const matches = (view: AccountView, query: string) => {
  const words = query.trim().toLowerCase()
  if (words === '') return true
  const account = view.account
  return [account.displayName, account.id, AccountNames.product(account), account.provider ?? ''].some(text => text.toLowerCase().includes(words))
}

/**
 * A change made elsewhere while the list is being read waits for that answer, then reads once more. Restarting the read
 * on each change never answers when the server is slower than the changes come (the status bar's fault of 2026-12-19).
 */
const listingAfter = (model: PanelModel) => (model.listing === 'again' ? 'reading' : 'idle')
const readAgain = (model: PanelModel) => (model.listing === 'again' ? [LoadAccounts.make()] : [])

/** A wait this long is the server's, not the network's: the panel says so instead of "Refreshing…" for a minute. */
const stillWaiting = Stream.tick('10 seconds').pipe(
  Stream.drop(1),
  Stream.take(1),
  Stream.map(() => PanelMessage.StillWaiting()),
)

export const AiAccountsPanelNoDeps = PanelDef.make({
  init: $ =>
    $.set(initial).run(
      accountsUrl.load(values => PanelMessage.ReadUrl(values)),
      DrawHeld.make(),
      LoadAccounts.make(),
      LoadListOff.make(),
    ),
  update: {
    Loaded: ($, { accounts, now, focus }) => {
      const next = $.evolve({ accounts, now, loaded: true, slow: false, busy: false, checking: '', listing: listingAfter($.model) }).run(
        ...readAgain($.model),
        ...($.model.recoveryOpen ? [LoadRecovery.make()] : []),
      )
      // The list opens on no account; an open one reads its settings again, and one that left the list closes.
      const current = $.model.selected
      if (current !== '' && accounts.some(view => `account:${view.account.id}` === current))
        return $.model.showDetail ? next.run(LoadSettings.make({ account: accountOf(current) })) : next
      const focused = current === '' ? accounts.find(view => view.account.id === focus) : undefined
      if (focused !== undefined) return next.evolve(selection(`account:${focused.account.id}`, true)).run(LoadSettings.make({ account: focused.account.id }))
      return next.evolve(selection('', false))
    },
    // Only until the server answers: an answer is never drawn over by an older one.
    Held: ($, { accounts, now, focus }) => {
      if ($.model.loaded || accounts.length === 0) return $.evolve({})
      const next = $.evolve({ accounts, now })
      return accounts.some(view => view.account.id === focus)
        ? next.evolve(selection(`account:${focus}`, true)).run(LoadSettings.make({ account: focus }))
        : next
    },
    ListFailed: ($, { message }) =>
      $.evolve({ busy: false, slow: false, checking: '', error: message, listing: listingAfter($.model) }).run(...readAgain($.model)),
    StillWaiting: $ => $.evolve({ slow: !$.model.loaded && $.model.listing !== 'idle' }),
    PressedRetry: $ => $.evolve({ error: '', listing: 'reading' }).run(LoadAccounts.make()),
    LoadedRecovery: ($, { recovery }) => $.evolve({ recovery, recoveryError: '' }),
    RecoveryFailed: ($, { message }) => $.evolve({ recoveryError: message }),
    LoadedSettings: ($, { settings }) => $.evolve({ settings, busy: false, error: '' }),
    LoadedRules: ($, { rules }) => $.evolve({ rules }),
    // An answer for an account no longer open is dropped: the open one asks again when its Settings shows.
    LoadedGuardHook: ($, { answer }) =>
      $.evolve(answer.account === accountOf($.model.selected) ? { guardHook: answer, guardPending: '' } : { guardPending: '' }),
    PressedGuardHook: ($, { account, action }) => $.evolve({ guardPending: action, error: '' }).run(GuardHook.make({ account, action })),
    PressedBudgets: $ => $.emit(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'budgets' } })),
    Changed: ($, { notice }) => {
      // The person's own write reads at once: an answer asked before it would not show it.
      const next = $.evolve({ busy: false, notice, error: '', listing: 'reading' })
      return $.model.tab === 'usage' ? next.run(LoadAccounts.make(), LoadRules.make()) : next.run(LoadAccounts.make())
    },
    StoreChanged: $ => ($.model.listing === 'idle' ? $.evolve({ listing: 'reading' }).run(LoadAccounts.make()) : $.evolve({ listing: 'again' })),
    Failed: ($, { message }) => $.evolve({ busy: false, checking: '', guardPending: '', error: message }),
    Selected: ($, { target }) => {
      const next = $.evolve({ ...selection(target, true), menu: null })
      const account = accountOf(target)
      return account === '' ? next : next.run(LoadSettings.make({ account }))
    },
    PressedBack: $ => $.evolve({ showDetail: false }),
    ReadUrl: ($, { q }) => $.evolve({ query: q }),
    TypedQuery: ($, { value }) => $.evolve({ query: value }).run(accountsUrl.save({ q: value })),
    TypedModelQuery: ($, { value }) => $.evolve({ modelQuery: value }),
    PickedTab: ($, { tab }) => {
      const next = $.evolve({ tab })
      if (tab === 'usage') return next.run(LoadRules.make())
      const account = $.model.accounts.find(view => `account:${view.account.id}` === $.model.selected)?.account
      // Asking Codex starts its app-server for a moment: only when the Shell guard section is about to show.
      if (tab !== 'settings' || account?.kind !== 'codex') return next

      return next.evolve({ guardPending: 'status' }).run(GuardHook.make({ account: account.id, action: 'status' }))
    },
    OpenedMenu: ($, { target, x, y }) => $.evolve({ menu: { target, x, y } }),
    ClosedMenu: $ => $.evolve({ menu: null }),
    PickedMenu: ($, { value }) => {
      const target = $.model.menu?.target ?? 'header'
      const closed = $.evolve({ menu: null })
      const selected = accountOf($.model.selected)
      const change = (fields: Omit<AccountModelSettingsChange, 'account'>) =>
        closed.evolve({ busy: true }).run(ChangeSettings.make({ change: { account: selected, ...fields } }))
      if (target === 'list' && (value === 'hide-off' || value === 'show-off'))
        return closed.run(SaveListOff.make({ listOff: value === 'hide-off' ? 'hide' : 'show' }))
      if (target === 'list') return value === 'add' ? closed.evolve({ adding: true }) : closed.evolve({ listing: 'reading' }).run(LoadAccounts.make())
      if (target === 'bulk') return change({ showAll: value === 'show-all' })
      if (target.startsWith('model:')) {
        const model = target.slice('model:'.length)
        if (value === 'remove-model') return change({ removeModel: model })
        return change({ model, move: value === 'up' ? 'up' : 'down' })
      }
      const account = target.startsWith('account:') ? accountOf(target) : selected
      const view = $.model.accounts.find(each => each.account.id === account)
      if (view === undefined) return closed
      if (value === 'rename')
        return closed
          .evolve({ ...selection(`account:${account}`, true), renaming: true, nameDraft: view.account.displayName })
          .run(LoadSettings.make({ account }))
      if (value === 'usage') return closed.emit(IslandEvents.OpenPanel({ kind: 'usage', params: { account } }))
      if (value === 'catalog') return closed.run(LoadSettings.make({ account }))
      if (value === 'remove') return closed.run(RemoveAccount.make({ account, name: view.account.displayName }))
      if (value === 'earlier' || value === 'later')
        return closed.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'Move', account, direction: value } }))
      return closed.evolve({ checking: account, notice: '', error: '' }).run(WriteAccount.make({ write: { _tag: 'Check', account } }))
    },
    // Only a changed setting folds what this panel's Show opened: a second read of the same one leaves it.
    LoadedListOff: ($, { listOff }) => $.evolve(listOff === $.model.listOff ? {} : { listOff, revealed: false }),
    ListOffChanged: $ => $.run(LoadListOff.make()),
    ToggledRevealed: $ => $.evolve({ revealed: open => !open }),
    ToggledShown: ($, { account, enabled }) => $.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'Enable', account, enabled } })),
    ToggledExtraUsage: ($, { account, enabled }) => $.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'ExtraUsage', account, enabled } })),
    PickedMode: ($, { value }) => $.run(ChangeSettings.make({ change: { account: accountOf($.model.selected), inherit: value === 'inherit' } })),
    PickedDefaultEffort: ($, { value }) =>
      $.run(ChangeSettings.make({ change: { account: accountOf($.model.selected), defaultEffort: value === 'auto' ? null : value } })),
    PickedEffort: ($, { model, value }) =>
      $.run(ChangeSettings.make({ change: { account: accountOf($.model.selected), model, effort: value === 'auto' ? null : value } })),
    PickedWindow: ($, { model, value }) =>
      $.run(ChangeSettings.make({ change: { account: accountOf($.model.selected), model, contextWindow: value === 'default' ? null : Number(value) } })),
    ToggledModel: ($, { model, shown }) => $.run(ChangeSettings.make({ change: { account: accountOf($.model.selected), model, shown } })),
    ToggledFavorite: ($, { model, favorite }) => $.run(ChangeSettings.make({ change: { account: accountOf($.model.selected), model, favorite } })),
    ToggledFold: $ => $.evolve({ expanded: open => !open }),
    ToggledAddingModel: $ => $.evolve({ addingModel: open => !open }),
    TypedCustomModel: ($, { value }) => $.evolve({ customModel: value }),
    SubmittedCustomModel: $ => {
      const id = $.model.customModel.trim()
      if (id === '') return $.evolve({})
      return $.evolve({ customModel: '', addingModel: false }).run(ChangeSettings.make({ change: { account: accountOf($.model.selected), addModel: id } }))
    },
    TypedName: ($, { value }) => $.evolve({ nameDraft: value }),
    SubmittedName: $ => {
      const name = $.model.nameDraft.trim()
      const account = accountOf($.model.selected)
      if (name === '' || account === '') return $.evolve({ renaming: false })
      return $.evolve({ renaming: false, busy: true }).run(WriteAccount.make({ write: { _tag: 'Rename', account, displayName: name } }))
    },
    CancelledName: $ => $.evolve({ renaming: false }),
    ToggledRecovery: $ =>
      $.model.recoveryOpen ? $.evolve({ recoveryOpen: false }) : $.evolve({ recoveryOpen: true, recoveryError: '' }).run(LoadRecovery.make()),
    PressedLiftHold: ($, { account }) => $.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'LiftHold', account } })),
    PressedCheck: ($, { account }) => $.evolve({ checking: account, notice: '', error: '' }).run(WriteAccount.make({ write: { _tag: 'Check', account } })),
    PressedAdopt: ($, { kind }) => $.evolve({ busy: true, notice: '', error: '' }).run(WriteAccount.make({ write: { _tag: 'Adopt', kind } })),
    DroppedAccount: ($, { account, before }) =>
      $.evolve({ busy: true, drag: DragPreviews.idle }).run(WriteAccount.make({ write: { _tag: 'Place', account, before } })),
    PressedMove: ($, { account, direction }) => $.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'Move', account, direction } })),
    DraggedAccount: ($, { account }) => $.evolve({ drag: DragPreviews.started(account) }),
    DraggedOver: ($, { account, edge }) => $.evolve({ drag: DragPreviews.pointed($.model.drag, { id: account, edge }) }),
    DragLeft: ($, { account }) => $.evolve({ drag: DragPreviews.left($.model.drag, account) }),
    DragEnded: $ => $.evolve({ drag: DragPreviews.idle }),
    PressedAddAccount: $ => $.evolve({ adding: true }),
    ClosedAddAccount: ($, { added }) => {
      const closed = $.evolve({ adding: false })
      if (added === '') return closed
      const name = $.model.accounts.find(view => view.account.id === added)?.account.displayName ?? added
      return closed.evolve({ ...selection(`account:${added}`, true), notice: `Added ${name}.`, error: '', listing: 'reading' }).run(LoadAccounts.make())
    },
  },
  subscriptions: $ => [
    !$.model.loaded && $.model.listing !== 'idle' && !$.model.slow ? Subscription.make('stillWaiting', stillWaiting) : false,
    Subscription.make('accountsUrl', accountsUrl.changes.pipe(Stream.map(values => PanelMessage.ReadUrl(values)))),
    Subscription.make('changes', accountChanges(change => change !== 'working').pipe(Stream.map(() => PanelMessage.StoreChanged()))),
    Subscription.make('listOff', listOffChanges.pipe(Stream.map(() => PanelMessage.ListOffChanged()))),
  ],
  view: (h, model) => {
    const matching = model.accounts.filter(view => matches(view, model.query))
    // The accounts turned off that this list leaves out, or draws after its own Show: the line under it counts them.
    const offCount = model.listOff === 'hide' ? matching.filter(view => !view.account.enabled).length : 0
    const shownAccounts = offCount > 0 && !model.revealed ? matching.filter(view => view.account.enabled) : matching
    const selectedAccount = model.accounts.find(view => `account:${view.account.id}` === model.selected)
    const addButton = (where: string) =>
      h.button
        .attr('type', 'button')
        .attr('data-add-account', where)
        .attr('aria-haspopup', 'dialog')
        .attr('aria-expanded', String(model.adding))
        .class(where === 'head' ? buttonClasses.primarySm : buttonClasses.secondarySm)
        .on('click', PanelMessage.PressedAddAccount())
        .children('Add account')
    const known = model.loaded || model.accounts.length > 0
    const unread = !known && model.listing === 'idle'
    const emptyWords = () => {
      if (model.accounts.length > 0) return 'No accounts match.'
      if (model.loaded) return 'No accounts yet.'
      if (unread) return 'The accounts could not be read.'
      return model.slow ? 'Loading accounts… The server is slow to answer.' : 'Loading accounts…'
    }
    const freshness = () => {
      if (model.listing === 'idle') return 'Not up to date'
      return model.slow ? 'Waiting for the server…' : 'Refreshing…'
    }
    const retryButton = () =>
      h.button
        .attr('type', 'button')
        .attr('data-accounts-retry', '')
        .class(buttonClasses.secondarySm)
        .on('click', PanelMessage.PressedRetry())
        .children('Try again')
    const offLine =
      offCount > 0 &&
      h.div
        .class(styles.offLine)
        .attr('data-accounts-off', String(offCount))
        .children(
          h.span.children(`${offCount} turned off, ${model.revealed ? 'shown' : 'hidden'} ·`),
          h.button
            .attr('type', 'button')
            .attr('data-accounts-off-toggle', '')
            .attr('aria-label', `${model.revealed ? 'Hide' : 'Show'} accounts turned off`)
            .class(buttonClasses.ghostSm)
            .on('click', PanelMessage.ToggledRevealed())
            .children(model.revealed ? 'Hide' : 'Show'),
        )
    const list =
      shownAccounts.length === 0
        ? offCount === 0 &&
          h.div
            .class(styles.emptyRail)
            .attr('data-accounts-empty', '')
            .children(h.p.class(styles.note).children(emptyWords()), unread && retryButton(), model.accounts.length === 0 && model.loaded && addButton('empty'))
        : AccountList.list(h, {
            views: shownAccounts,
            now: model.now,
            onOpen: account => PanelMessage.Selected({ target: `account:${account}` }),
            onToggle: (account, enabled) => PanelMessage.ToggledShown({ account, enabled }),
            onMenu: (account, at) => PanelMessage.OpenedMenu({ target: `account:${account}`, x: at.x, y: at.y }),
            onPlace: (account, before) => PanelMessage.DroppedAccount({ account, before }),
            onStep: (account, direction) => PanelMessage.PressedMove({ account, direction }),
            drag: model.drag,
            onDrag: account => PanelMessage.DraggedAccount({ account }),
            onDragOver: (account, edge) => PanelMessage.DraggedOver({ account, edge }),
            onDragLeave: account => PanelMessage.DragLeft({ account }),
            onDragEnd: PanelMessage.DragEnded(),
          })
    const detailBody = () => {
      if (selectedAccount !== undefined) {
        const account = selectedAccount.account.id
        const body =
          model.tab === 'models'
            ? modelsTab(h, model, account)
            : model.tab === 'settings'
              ? AccountDetail.settingsTab(h, model, selectedAccount)
              : AccountDetail.usageTab(h, model, selectedAccount)
        return [AccountDetail.accountHeader(h, model, selectedAccount), AccountDetail.tabStrip(h, model), body]
      }
      return [h.p.class(styles.empty).children('Select an account to manage its models, settings and usage.')]
    }
    const menu = Menu(h, {
      key: 'accounts-panel-menu',
      props: {
        open: model.menu !== null,
        items: menuEntries(model).map(entry => ({ value: entry.value, label: entry.label, disabled: entry.disabled === true })),
        anchor: { x: model.menu?.x ?? 0, y: model.menu?.y ?? 0, width: 0, height: 0 },
        side: 'bottom',
        align: 'end',
      },
      onEmit: {
        Picked: ({ value }) => PanelMessage.PickedMenu({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => undefined,
        RequestedClose: () => PanelMessage.ClosedMenu(),
      },
      view: parts =>
        parts.positioner(h.div.class(headerChip.positioner)).children(
          parts
            .popup(h.div.class(headerChip.popup))
            .attr('data-panel-menu', model.menu?.target ?? '')
            .children(
              ...menuEntries(model).map(entry =>
                parts
                  .item({ element: h.div, value: entry.value })
                  .class(headerChip.entry)
                  .attr('data-menu-item', entry.value)
                  .attr('aria-disabled', entry.disabled === true ? 'true' : undefined)
                  .children(entry.label),
              ),
            ),
        ),
    })
    return h.div
      .class(styles.root)
      .attr('data-ai-accounts-panel', '')
      .attr('data-view', model.showDetail ? 'detail' : 'list')
      .children(
        // One line: the title, the search, the list's ⋯ and Add account; what a write did goes to the page's toast.
        h.header.class(styles.head).children(
          h.h2.class(styles.title).children(
            'AI accounts',
            known && h.span.class(styles.count).attr('data-accounts-count', '').children(String(model.accounts.length)),
            // The rows are the page's last known ones until the server answers.
            known && !model.loaded && h.span.class(styles.note).attr('data-accounts-refreshing', '').children(freshness()),
            known && !model.loaded && model.listing === 'idle' && retryButton(),
          ),
          h.div.class(styles.headTools).children(
            h.input
              .attr('type', 'search')
              .attr('aria-label', 'Search accounts')
              .attr('placeholder', 'Search accounts…')
              .attr('data-account-search', '')
              .class(styles.search)
              .value(model.query)
              .on('input', ({ value }) => PanelMessage.TypedQuery({ value })),
            h.button
              .attr('type', 'button')
              .attr('aria-label', 'Accounts list actions')
              .attr('aria-haspopup', 'menu')
              .attr('data-list-menu', '')
              .class(buttonClasses.iconSm)
              .on('click', ({ x, y }) => PanelMessage.OpenedMenu({ target: 'list', x, y }))
              .children(h.span.class(panelGlyphs.more).attr('aria-hidden', 'true')),
            addButton('head'),
          ),
        ),
        h.p.attr('role', 'status').attr('data-panel-notice', '').class(srOnly).children(model.notice),
        model.error !== '' && h.p.attr('role', 'alert').attr('data-panel-error', '').class(styles.notice, inlineError).children(model.error),
        // The list takes the whole width; an account opens in its place, with Back to the list (Linear's issue page).
        model.showDetail && selectedAccount !== undefined
          ? h.section
              .class(styles.detail)
              .attr('data-column', 'detail')
              .attr('aria-label', 'Selected account')
              .children(...detailBody())
          : h.div.class(styles.listPane).attr('data-column', 'list').attr('aria-label', 'Provider accounts').children(list, offLine),
        menu,
        model.adding &&
          AddAccountChild(h, {
            key: 'add-account',
            props: { scope: 'accounts-panel-add' },
            onEmit: event => PanelMessage.ClosedAddAccount({ added: event.added }),
          }),
      )
  },
})

/** The panel on Effect UI: its reads and writes take this instance's connection and params (`local`), never a sibling's. */
export const AiAccountsPanel = AiAccountsPanelNoDeps.pipe(
  Component.provide([...panelLayers, RemoveAccount.layer.pipe(Layer.provide(PageDialog.layer))], { local: true }),
)

export default { component: AiAccountsPanel, events: IslandEvents } satisfies IslandModule
