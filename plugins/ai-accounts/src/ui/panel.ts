import { Dialog } from '@effect/ui-kit'
import { Component, Subscription } from '@effect/ui'
import { pagePart } from '@notrecode/web-plugin/page-part'
import { DragPreviews } from '@notrecode/web-plugin/drag-preview'
import { Menu } from '@notrecode/web-plugin/menu'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { inlineError, srOnly } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Layer, Stream } from 'effect'
import { AccountNames } from '../account-names.ts'
import type { AccountView } from '../contracts.ts'
import type { AccountModelSettingsChange } from '../panel-contracts.ts'
import { AccountDetail } from './panel-detail.ts'
import { AccountList } from './panel-list.ts'
import { ProviderModelsRow } from './provider-models-row.ts'
import { modelsTab } from './panel-models.ts'
import {
  accountsUrl,
  ChangeSettings,
  CopyProfile,
  DrawHeld,
  GuardHook,
  ResetCommand,
  listOffChanges,
  liveAccounts,
  LoadListOff,
  LoadRecovery,
  liveProviderModels,
  LoadProviderModels,
  LoadRules,
  LoadSettings,
  PanelDef,
  PanelMessage,
  type PanelModel,
  panelLayers,
  RemoveAccount,
  SaveListOff,
  WriteAccount,
  WriteProviderModels,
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

const removalDialog = PanelDef.fragment((h, pending: NonNullable<PanelModel['removal']>) =>
  Dialog(h, {
    props: { open: true, id: 'model-removal-' + pending.account },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => PanelMessage.CancelRemoval(), Settled: () => undefined },
    view: dialog =>
      h.div.children(
        dialog.portal(h.dialog)?.children(
          dialog.backdrop(h.div.class(styles.shade)),
          dialog.viewport(h.div.class(styles.overlay)).children(
            dialog
              .popup(h.div.class(styles.warning))
              .attr('data-model-removal', '')
              .children(
                dialog.title(h.h2.class(styles.warningTitle)).children(pending.model + ' is still in use'),
                h.p.class(styles.explanation).children('These still use ' + pending.model + '. If you remove it, their next run may fail.'),
                h.div.class(styles.uses).children(
                  ...pending.uses.map(use =>
                    h.button
                      .attr('type', 'button')
                      .class(styles.use)
                      .on('click', PanelMessage.OpenUse({ use }))
                      .children(
                        h.span.children(use.kind === 'default' ? 'New threads' : use.kind === 'thread' ? 'Thread ' + use.id : use.id),
                        h.span.children(use.setting + ' ↗'),
                      ),
                  ),
                ),
                h.div
                  .class(styles.actionsRemoval)
                  .children(
                    dialog
                      .initialFocus(h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', PanelMessage.CancelRemoval()))
                      .children('Cancel'),
                    h.button
                      .attr('type', 'button')
                      .class(buttonClasses.danger, styles.removeAnyway)
                      .on('click', PanelMessage.ConfirmRemoval())
                      .children('Remove anyway'),
                  ),
              ),
          ),
        ),
      ),
  }),
)
const initial: PanelModel = {
  accounts: [],
  recovery: null,
  recoveryError: '',
  now: 0,
  loaded: false,
  reading: true,
  asked: 0,
  slow: false,
  selected: '',
  showDetail: false,
  query: '',
  listOff: 'show',
  revealed: false,
  tab: 'models',
  settings: null,
  settingsFailed: null,
  providerModels: [],
  providerModelsFailed: null,
  providerEditor: null,
  providerSaving: false,
  guardHook: null,
  saved: null,
  resetPending: false,
  resetResult: '',
  resetAsked: false,
  resetMinutes: 5,
  guardPending: '',
  modelQuery: '',
  expanded: false,
  addingModel: false,
  customModel: '',
  adding: false,
  renaming: false,
  nameDraft: '',
  maximumDraft: null,
  recoveryOpen: false,
  menu: null,
  drag: DragPreviews.idle,
  rules: [],
  busy: false,
  checking: '',
  notice: '',
  removal: null,
  error: '',
}

/** The fresh detail state a new selection starts with: the Models tab, no search, folded. */
const selection = (target: string, showDetail: boolean) => ({
  selected: target,
  showDetail,
  tab: 'models' as const,
  guardHook: null,
  saved: null,
  resetPending: false,
  resetResult: '',
  resetAsked: false,
  resetMinutes: 5 as const,
  modelQuery: '',
  expanded: false,
  addingModel: false,
  customModel: '',
  renaming: false,
  maximumDraft: null,
  recoveryOpen: false,
})

interface MenuEntry {
  readonly value: string
  readonly label: string
  readonly icon: keyof typeof iconMasks
  readonly disabled?: boolean
}

const menuEntries = (model: PanelModel): ReadonlyArray<MenuEntry> => {
  const target = model.menu?.target ?? ''
  if (target === 'list')
    return [
      { value: 'refresh', label: 'Refresh accounts', icon: 'refresh' },
      { value: 'add', label: 'Add account', icon: 'plus' },
      model.listOff === 'hide'
        ? { value: 'show-off', label: 'Show accounts turned off', icon: 'eye' }
        : { value: 'hide-off', label: 'Hide accounts turned off', icon: 'eyeOff' },
    ]
  if (target === 'bulk') {
    const allHidden = (model.settings?.models ?? []).every(row => !row.shown)
    return [{ value: allHidden ? 'show-all' : 'hide-all', label: allHidden ? 'Enable all' : 'Disable all', icon: allHidden ? 'eye' : 'eyeOff' }]
  }
  if (target.startsWith('model:')) {
    const id = target.slice('model:'.length)
    const rows = model.settings?.models ?? []
    const at = rows.findIndex(row => row.id === id)
    return [
      { value: 'up', label: 'Move up', icon: 'arrowUp', disabled: at <= 0 },
      { value: 'down', label: 'Move down', icon: 'arrowDown', disabled: at === -1 || at >= rows.length - 1 },
      ...(rows[at]?.custom === true ? [{ value: 'remove-model', label: 'Remove additional model', icon: 'trash' as const }] : []),
    ]
  }
  const account = target === 'header' ? accountOf(model.selected) : accountOf(target)
  const peers = model.accounts.filter(view => view.account.kind === model.accounts.find(each => each.account.id === account)?.account.kind)
  const at = peers.findIndex(view => view.account.id === account)
  return [
    { value: 'rename', label: 'Rename account', icon: 'pencil' },
    { value: 'check', label: model.checking === '' ? 'Check again' : 'Checking…', icon: 'refresh', disabled: model.checking !== '' },
    { value: 'usage', label: 'Show usage', icon: 'chart' },
    ...(peers[at]?.launchCommand ? [{ value: 'copy-command', label: 'Copy CLI command', icon: 'terminal' as const }] : []),
    ...(peers[at]?.account.profileDir ? [{ value: 'copy-folder', label: 'Copy folder path', icon: 'folder' as const }] : []),
    ...(target === 'header'
      ? [{ value: 'catalog', label: 'Refresh model catalog', icon: 'model' as const }]
      : [
          { value: 'earlier', label: 'Move earlier', icon: 'arrowUp' as const, disabled: at <= 0 },
          { value: 'later', label: 'Move later', icon: 'arrowDown' as const, disabled: at === -1 || at >= peers.length - 1 },
        ]),
    { value: 'remove', label: 'Remove profile…', icon: 'trash' },
  ]
}

const matches = (view: AccountView, query: string) => {
  const words = query.trim().toLowerCase()
  if (words === '') return true
  const account = view.account
  return [account.displayName, account.id, AccountNames.product(account), account.provider ?? ''].some(text => text.toLowerCase().includes(words))
}

/** A read for the person's own action: it starts at once, because an answer asked before the action would not show it. */
const readNow = (model: PanelModel) => ({ reading: true, asked: model.asked + 1 })

/** A wait this long is the server's, not the network's: the panel says so instead of "Refreshing…" for a minute. */
const stillWaiting = Stream.tick('10 seconds').pipe(
  Stream.drop(1),
  Stream.take(1),
  Stream.map(() => PanelMessage.StillWaiting()),
)

/** The minutes before an expiry a person can pick; anything else reads as the default. */
const minutesOf = (value: string): PanelModel['resetMinutes'] => (value === '10' ? 10 : value === '15' ? 15 : 5)
const resetCommand = (model: PanelModel, action: 'read' | 'use' | 'cancel' | 'enable' | 'disable') =>
  ResetCommand.make({
    account: accountOf(model.selected),
    identity: model.saved?.identity ?? '',
    credit: model.saved?.next?.credit ?? '',
    action,
    minutes: model.resetMinutes,
  })

export const AiAccountsPanelNoDeps = PanelDef.make({
  init: $ =>
    $.set(initial).run(
      accountsUrl.load(values => PanelMessage.ReadUrl(values)),
      DrawHeld.make(),
      LoadListOff.make(),
    ),
  update: {
    Loaded: ($, { accounts, now, focus }) => {
      const next = $.evolve({ accounts, now, loaded: true, slow: false, busy: false, checking: '', reading: false }).run(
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
    ListFailed: ($, { message }) => $.evolve({ busy: false, slow: false, checking: '', error: message, reading: false }),
    StillWaiting: $ => $.evolve({ slow: !$.model.loaded && $.model.reading }),
    PressedRetry: $ => $.evolve({ error: '', ...readNow($.model) }),
    LoadedRecovery: ($, { recovery }) => $.evolve({ recovery, recoveryError: '' }),
    RecoveryFailed: ($, { message }) => $.evolve({ recoveryError: message }),
    InUse: ($, { removal }) => $.evolve({ busy: false, error: '', removal }),
    CancelRemoval: $ => $.evolve({ removal: null }),
    ConfirmRemoval: $ => {
      const pending = $.model.removal
      return pending === null
        ? $
        : $.evolve({ removal: null, busy: true }).run(
            ChangeSettings.make({ change: { account: pending.account, removeModel: pending.model, forceRemoveModel: true } }),
          )
    },
    OpenUse: ($, { use }) => {
      const next = $.evolve({ removal: null })
      if (use.kind === 'agent') return next.emit(IslandEvents.OpenPanel({ kind: 'agents', params: { agent: use.id } }))
      return next.emit(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: use.id, picker: true } }))
    },
    LoadedSettings: ($, { settings }) => $.evolve({ settings, settingsFailed: null, busy: false, error: '' }),
    LoadedProviderModels: ($, { provider }) =>
      $.evolve({
        providerModels: [...$.model.providerModels.filter(each => each.kind !== provider.kind), provider],
        providerModelsFailed: null,
        providerSaving: false,
        // An answer to Save closes the checklist; an answer to a read never closes one a person has open.
        ...($.model.providerSaving && $.model.providerEditor?.kind === provider.kind ? { providerEditor: null } : {}),
      }),
    ProviderModelsFailed: ($, { kind, message }) => $.evolve({ providerModelsFailed: { kind, message }, providerSaving: false }),
    RetriedProviderModels: ($, { kind }) => $.evolve({ providerModelsFailed: null }).run(LoadProviderModels.make({ kind })),
    // Change: the checklist opens on the list that stands, or on every model the CLI offers when nobody set one.
    PressedProviderModels: ($, { kind }) => {
      const provider = $.model.providerModels.find(each => each.kind === kind)
      if (provider === undefined) return $.evolve({ providerModelsFailed: null }).run(LoadProviderModels.make({ kind }))
      return $.evolve({
        providerEditor: {
          kind,
          mode: provider.list === null ? 'every' : 'only',
          ids: [...(provider.list ?? ProviderModelsRow.offered(provider))],
          expanded: false,
        },
      })
    },
    ClosedProviderModels: $ => $.evolve({ providerEditor: null, providerSaving: false }),
    PickedProviderMode: ($, { mode }) => {
      const editor = $.model.providerEditor
      if (editor === null) return $.evolve({})
      const provider = $.model.providerModels.find(each => each.kind === editor.kind)
      const ids = mode === 'only' && editor.ids.length === 0 && provider !== undefined ? [...ProviderModelsRow.offered(provider)] : editor.ids
      return $.evolve({ providerEditor: { ...editor, mode, ids } })
    },
    // A tick keeps the provider's own order, so the list that is saved reads as the CLI lists its models.
    ToggledProviderModel: ($, { id }) => {
      const editor = $.model.providerEditor
      if (editor === null) return $.evolve({})
      const provider = $.model.providerModels.find(each => each.kind === editor.kind)
      const ticked = editor.ids.includes(id) ? editor.ids.filter(each => each !== id) : [...editor.ids, id]
      const ids = provider === undefined ? ticked : provider.models.map(model => model.id).filter(each => ticked.includes(each))
      return $.evolve({ providerEditor: { ...editor, ids } })
    },
    ToggledProviderFold: $ => {
      const editor = $.model.providerEditor
      return editor === null ? $.evolve({}) : $.evolve({ providerEditor: { ...editor, expanded: !editor.expanded } })
    },
    SavedProviderModels: $ => {
      const editor = $.model.providerEditor
      if (editor === null) return $.evolve({})
      return $.evolve({ providerSaving: true }).run(
        WriteProviderModels.make(editor.mode === 'every' ? { kind: editor.kind, every: true } : { kind: editor.kind, only: editor.ids }),
      )
    },
    // Models already drawn stay, with the failure in the panel's own line; with none drawn the tab says it.
    SettingsFailed: ($, { account, message }) =>
      $.model.settings?.account === account ? $.evolve({ busy: false, error: message }) : $.evolve({ busy: false, settingsFailed: { account, message } }),
    RetriedSettings: ($, { account }) => $.evolve({ settingsFailed: null }).run(LoadSettings.make({ account })),
    LoadedRules: ($, { rules }) => $.evolve({ rules }),
    // An answer for an account no longer open is dropped: the open one asks again when its Settings shows.
    LoadedResets: ($, { account, card, result }) =>
      account !== accountOf($.model.selected)
        ? $.evolve({})
        : $.evolve({
            saved: card,
            resetPending: false,
            resetResult: result,
            resetAsked: false,
            resetMinutes: minutesOf(String(card?.minutes)),
          }),
    AskedReset: ($, { open }) => $.evolve({ resetAsked: open, resetResult: '' }),
    PickedResetMinutes: ($, { value }) => {
      const resetMinutes = minutesOf(value)
      const next = $.evolve({ resetMinutes })
      if (!$.model.saved?.automatic || $.model.resetPending) return next

      return next.evolve({ resetPending: true, resetResult: '' }).run(resetCommand({ ...$.model, resetMinutes }, 'enable'))
    },
    PressedReset: ($, { action }) =>
      $.model.resetPending || (!$.model.saved && action !== 'read')
        ? $.evolve({})
        : $.evolve({ resetPending: true, resetResult: '' }).run(resetCommand($.model, action)),
    LoadedGuardHook: ($, { answer }) =>
      $.evolve(answer.account === accountOf($.model.selected) ? { guardHook: answer, guardPending: '' } : { guardPending: '' }),
    PressedGuardHook: ($, { account, action }) => $.evolve({ guardPending: action, error: '' }).run(GuardHook.make({ account, action })),
    PressedSignIn: $ => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:ai-accounts.accounts' } })),
    PressedBudgets: $ => $.emit(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'budgets' } })),
    Changed: ($, { notice }) => {
      const next = $.evolve({ busy: false, notice, error: '', ...readNow($.model) })
      return $.model.tab === 'usage' ? next.run(LoadRules.make()) : next
    },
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
      const account = $.model.accounts.find(view => `account:${view.account.id}` === $.model.selected)?.account
      if (tab === 'usage') {
        const usage = next.run(LoadRules.make())
        if (account?.kind !== 'codex' || account.host !== 'local' || $.model.resetPending) return usage
        return usage.evolve({ resetPending: true }).run(resetCommand($.model, 'read'))
      }
      // Asking Codex starts its app-server for a moment: only when the Shell guard section is about to show.
      if (tab !== 'settings' || account?.kind !== 'codex') return next

      return next.evolve({ guardPending: 'status' }).run(GuardHook.make({ account: account.id, action: 'status' }))
    },
    ProfileCopied: ($, { notice }) => $.evolve({ notice, error: '' }),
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
      if (target === 'list') return value === 'add' ? closed.evolve({ adding: true }) : closed.evolve(readNow($.model))
      if (target === 'bulk') return change({ showAll: value === 'show-all' })
      if (target.startsWith('model:')) {
        const model = target.slice('model:'.length)
        if (value === 'remove-model') return change({ removeModel: model })
        return change({ model, move: value === 'up' ? 'up' : 'down' })
      }
      const account = target.startsWith('account:') ? accountOf(target) : selected
      const view = $.model.accounts.find(each => each.account.id === account)
      if (view === undefined) return closed
      if (value === 'copy-command' || value === 'copy-folder') {
        const command = value === 'copy-command'
        const text = command ? view.launchCommand : view.account.profileDir
        if (!text) return closed
        const host = view.account.host === 'local' ? '' : ` for ${view.account.host}`
        return closed.run(CopyProfile.make({ text, notice: `Copied ${command ? 'CLI command' : 'folder path'}${host}.` }))
      }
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
    TypedMaximum: ($, { window, value }) => $.evolve({ maximumDraft: { window, value } }),
    ChangedMaximum: ($, { account, window, value }) =>
      $.evolve({ busy: true, maximumDraft: null }).run(WriteAccount.make({ write: { _tag: 'Maximum', account, window, value } })),
    ToggledReset: ($, { account, enabled }) => $.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'Reset', account, enabled } })),
    ToggledExtraUsage: ($, { account, enabled }) => $.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'ExtraUsage', account, enabled } })),
    ToggledSpendCredit: ($, { account, enabled }) => $.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'SpendCredit', account, enabled } })),
    ToggledRunVibe: ($, { account, enabled }) => $.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'RunVibe', account, enabled } })),
    ToggledCards: ($, { account, cards }) => $.evolve({ busy: true }).run(WriteAccount.make({ write: { _tag: 'Cards', account, cards } })),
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
      return closed.evolve({ ...selection(`account:${added}`, true), notice: `Added ${name}.`, error: '', ...readNow($.model) })
    },
  },
  subscriptions: $ => [
    !$.model.loaded && $.model.reading && !$.model.slow ? Subscription.make('stillWaiting', stillWaiting) : false,
    Subscription.make('accountsUrl', accountsUrl.changes.pipe(Stream.map(values => PanelMessage.ReadUrl(values)))),
    Subscription.make('accounts', [$.model.asked] as const, () => liveAccounts),
    // Each group's second line, read beside the list: every provider's allowed models (`accounts.models.allowed`).
    Subscription.make('providers', [$.model.asked] as const, () => liveProviderModels),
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
    const unread = !known && !model.reading
    const emptyWords = () => {
      if (model.accounts.length > 0) return 'No accounts match.'
      if (model.loaded) return 'No accounts yet.'
      if (unread) return 'The accounts could not be read.'
      return model.slow ? 'Loading accounts… The server is slow to answer.' : 'Loading accounts…'
    }
    const freshness = () => {
      if (!model.reading) return 'Not up to date'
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
            onLane: (account, lane, enabled) =>
              lane === 'vibe' ? PanelMessage.ToggledRunVibe({ account, enabled }) : PanelMessage.ToggledSpendCredit({ account, enabled }),
            onMenu: (account, at) => PanelMessage.OpenedMenu({ target: `account:${account}`, x: at.x, y: at.y }),
            onPlace: (account, before) => PanelMessage.DroppedAccount({ account, before }),
            onSignIn: PanelMessage.PressedSignIn(),
            onStep: (account, direction) => PanelMessage.PressedMove({ account, direction }),
            drag: model.drag,
            onDrag: account => PanelMessage.DraggedAccount({ account }),
            onDragOver: (account, edge) => PanelMessage.DraggedOver({ account, edge }),
            onDragLeave: account => PanelMessage.DragLeft({ account }),
            onDragEnd: PanelMessage.DragEnded(),
            providerRow: kind =>
              ProviderModelsRow.line(h, {
                kind,
                provider: model.providerModels.find(each => each.kind === kind) ?? null,
                failed: model.providerModelsFailed?.kind === kind ? model.providerModelsFailed.message : '',
                editor: model.providerEditor?.kind === kind ? model.providerEditor : null,
                saving: model.providerSaving,
                onRead: () => PanelMessage.RetriedProviderModels({ kind }),
                onOpen: () => PanelMessage.PressedProviderModels({ kind }),
                onClose: () => PanelMessage.ClosedProviderModels(),
                onMode: mode => PanelMessage.PickedProviderMode({ mode }),
                onTick: id => PanelMessage.ToggledProviderModel({ id }),
                onFold: () => PanelMessage.ToggledProviderFold(),
                onSave: () => PanelMessage.SavedProviderModels(),
              }),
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
                  .children(h.span.class(iconMasks[entry.icon], styles.menuIcon).attr('data-menu-icon', entry.icon).attr('aria-hidden', 'true'), entry.label),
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
            known && !model.loaded && !model.reading && retryButton(),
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
        model.removal !== null && removalDialog(h, model.removal),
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
