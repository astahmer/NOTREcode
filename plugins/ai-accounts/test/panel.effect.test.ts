// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { IslandEvents } from '@notrecode/web-plugin'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { Effect } from 'effect'
import { type AccountView, noLocalProfile } from '../src/contracts.ts'
import type { AccountModelRow, AccountModelSettings, GuardHookAnswer } from '../src/panel-contracts.ts'
import { AddAccountEvents } from '../src/ui/add-account.ts'
import { AddAccountChild, AiAccountsPanelNoDeps } from '../src/ui/panel.ts'
import {
  accountsUrl,
  ChangeSettings,
  DrawHeld,
  GuardHook,
  LoadAccounts,
  LoadListOff,
  LoadRecovery,
  LoadRules,
  LoadSettings,
  PanelMessage,
  SaveListOff,
  WriteAccount,
} from '../src/ui/panel-state.ts'

/**
 * DSH's AI accounts panel on Effect UI (owner round 7, r7-img3): the list of accounts (only real ones), the
 * selected account's header and its Models / Settings / Usage tabs. Each scene drives one press and asserts the one
 * operation it asks for; the operations themselves are proven against the real store in `account-panel-ops.test.ts`.
 */

const view = (id: string, over: Partial<AccountView['account']> = {}, signedIn = true): AccountView => ({
  account: {
    id,
    kind: 'codex',
    displayName: `Codex ${id}`,
    host: 'local',
    profileDir: `/profiles/${id}`,
    secret: null,
    provider: null,
    enabled: true,
    priority: 0,
    labels: [],
    allowExtraUsage: false,
    createdAt: 1_767_225_600_000,
    ...over,
  },
  auth: { account: id, state: signedIn ? 'authenticated' : 'unauthenticated', method: signedIn ? 'chatgpt' : null, detail: '', checkedAt: 1_767_225_600_000 },
  readDueAt: null,
  quota: null,
})

/** When the scenes' accounts were read: two days and three hours before a window's reset. */
const readAt = 1_767_225_700_000
const hour = 3_600_000

const work = view('work')
const home = view('home', { displayName: 'Codex home', priority: 1 }, false)

const row = (id: string, over: Partial<AccountModelRow> = {}): AccountModelRow => ({
  id,
  efforts: ['low', 'medium', 'high'],
  effort: null,
  autoEffort: null,
  contextWindow: 400_000,
  contextWindowChoices: [128_000, 272_000],
  contextWindowOverride: null,
  shown: true,
  favorite: false,
  custom: false,
  overridden: false,
  ...over,
})

const models = ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-5.5', 'gpt-5.5-mini', 'gpt-5', 'gpt-5-mini', 'gpt-4.1'].map(id => row(id))

const settingsOf = (account: string, over: Partial<AccountModelSettings> = {}): AccountModelSettings => ({
  account,
  kind: 'codex',
  inherit: false,
  defaultEffort: null,
  effortChoices: ['low', 'medium', 'high'],
  models,
  shown: models.length,
  available: models.length,
  catalog: { state: 'configured', detail: '7 models configured.' },
  ...over,
})

const loaded = (focus = '') =>
  PanelMessage.Loaded({
    accounts: [work, home],
    now: readAt,
    focus,
  })

const held = (accounts: ReadonlyArray<AccountView>, focus = '') => PanelMessage.Held({ accounts, now: readAt, focus })

/** A panel just mounted: every account is listed, those turned off included (`ai-accounts.listOff` as it ships). */
const mounted = () => Effect.map(HtmlScene.make(AiAccountsPanelNoDeps, {}), s => s.resolve(LoadListOff, PanelMessage.LoadedListOff({ listOff: 'show' })))

/** A panel opened on a URL that names none of its state. */
const fresh = () => Effect.map(mounted(), s => s.resolve(accountsUrl.reading, accountsUrl.defaults).resolve(DrawHeld, held([])))

const off = view('off', { displayName: 'Codex off', priority: 2, enabled: false })
const withOff = () => PanelMessage.Loaded({ accounts: [work, off], now: readAt, focus: '' })
const offRow = Locator.attr('data-account-row', 'off')
const offLine = Locator.attr('data-accounts-off')
const offToggle = Locator.attr('data-accounts-off-toggle', '')

/** A panel with its first read answered and the first account opened from its row, its models loaded. */
const opened = () =>
  Effect.gen(function* () {
    const s = yield* fresh()

    return s
      .resolve(LoadAccounts, loaded())
      .click(Locator.attr('data-account-open', 'work'))
      .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
  })

describe('AI accounts panel', () => {
  it.effect('scene: an account written anywhere (accounts.watch) reads the list again, and a removed one leaves it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      assert.include(s.subscriptions, 'changes')
      s.subscription('changes', PanelMessage.StoreChanged())
        .expectHas(LoadAccounts.make())
        .resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [work], now: readAt, focus: '' }))
        .expect(Locator.attr('data-accounts-count', ''))
        .toHaveText('1')
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
    }),
  )

  // Owner 2026-12-11: the narrow column of tall cards beside the detail made 15 accounts a scroll; the list now takes the
  // width, grouped by provider, and a row opens its account in place.
  it.effect('scene: the list draws every account grouped by provider and no built-in provider; a row opens its account in place', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadAccounts, loaded())
        .expect(Locator.attr('data-accounts-count', ''))
        .toHaveText('2')
        .expect(Locator.inside(Locator.attr('data-account-group', 'codex'), Locator.attr('data-account-row', 'work')))
        .toExist()
        // A signed-out account says so in words; a healthy one says nothing beside its windows.
        .expect(Locator.inside(Locator.attr('data-account-row', 'home'), Locator.attr('data-part', 'account-state')))
        .toHaveText('Sign-in expired')
        .expect(Locator.inside(Locator.attr('data-account-row', 'work'), Locator.attr('data-part', 'account-state')))
        .toHaveText('')
        .expect(Locator.text('Built-in provider'))
        .toBeAbsent()
        .expect(Locator.attr('data-detail-head'))
        .toBeAbsent()
        .click(Locator.attr('data-account-open', 'work'))
        .expectExact(LoadSettings.make({ account: 'work' }))
        .expect(Locator.attr('data-ai-accounts-panel', ''))
        .toHaveAttribute('data-view', 'detail')
        .expect(Locator.attr('data-account-row'))
        .toBeAbsent()
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
        .click(Locator.attr('data-panel-back', ''))
        .expect(Locator.attr('data-account-row', 'home'))
        .toExist()
    }),
  )

  // Council round 2: a signed-out row repeated the sign-in reason in the cell beside the word that already says it.
  it.effect('scene: a signed-out row keeps its reason out of the quota cells, at the row’s end and its tip only', () =>
    Effect.gen(function* () {
      const out: AccountView = {
        ...view('out', { displayName: 'Codex out' }, false),
        auth: { account: 'out', state: 'unauthenticated', method: null, detail: 'Not logged in', checkedAt: readAt },
      }
      const s = yield* fresh()
      s.resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [out], now: readAt, focus: '' }))
        .expect(Locator.inside(Locator.attr('data-account-row', 'out'), Locator.attr('data-part', 'account-state')))
        .toHaveText('Sign-in expired')
        .expect(Locator.inside(Locator.attr('data-account-row', 'out'), Locator.attr('data-part', 'account-state')))
        .toHaveAttribute('data-tip', 'Not logged in')
        .expect(Locator.inside(Locator.attr('data-account-row', 'out'), Locator.text('Not logged in')))
        .toBeAbsent()
    }),
  )

  // Owner 2026-12-19: in a narrow pane the state folds to a dot so the name keeps the space; the words stay its label.
  it.effect('scene: a row state keeps its words as its label and tip, for the dot a narrow pane folds it to', () =>
    Effect.gen(function* () {
      const off = view('off', { displayName: 'Codex off', enabled: false })
      const stateOf = (id: string) => Locator.inside(Locator.attr('data-account-row', id), Locator.attr('data-part', 'account-state'))
      const s = yield* fresh()
      s.resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [work, off], now: readAt, focus: '' }))
        .expect(stateOf('off'))
        .toHaveAttribute('aria-label', 'Off')
        .expect(stateOf('off'))
        .toHaveAttribute('data-tip', 'Off')
        .expect(stateOf('off'))
        .toHaveAttribute('role', 'img')
        // A healthy row says nothing, so it draws no dot either.
        .expect(stateOf('work'))
        .toHaveAttribute('role', false)
    }),
  )

  // Owner 2026-12-19: rows reordered by drag and drop, but nothing said they could and nothing showed where one would land.
  it.effect('scene: a row shows its grip, dims while dragged and marks the edge it would drop on', () =>
    Effect.gen(function* () {
      const rowOf = (id: string) => Locator.attr('data-account-row', id)
      const s = yield* fresh()
      s.resolve(LoadAccounts, loaded())
        .expect(Locator.inside(rowOf('work'), Locator.attr('data-account-grip', 'work')))
        .toExist()
        .fire(rowOf('work'), 'dragstart')
        .expect(rowOf('work'))
        .toHaveAttribute('data-dragging', '')
        .fire(rowOf('home'), 'dragover', { x: 10, y: 40, width: 400, height: 48 })
        .expect(rowOf('home'))
        .toHaveAttribute('data-drop-edge', 'after')
        .fire(rowOf('home'), 'dragover', { x: 10, y: 4, width: 400, height: 48 })
        .expect(rowOf('home'))
        .toHaveAttribute('data-drop-edge', 'before')
        // The dragged row never marks itself: it lands where it already is.
        .fire(rowOf('work'), 'dragover', { x: 10, y: 4, width: 400, height: 48 })
        .expect(rowOf('home'))
        .toHaveAttribute('data-drop-edge', 'before')
        .expect(rowOf('work'))
        .toHaveAttribute('data-drop-edge', false)
        .drop(rowOf('home'), { data: { 'application/x-notrecode-account-codex': 'work' }, y: 40, height: 48 })
        .expectExact(WriteAccount.make({ write: { _tag: 'Place', account: 'work', before: null } }))
        .expect(rowOf('home'))
        .toHaveAttribute('data-drop-edge', false)
        .resolve(WriteAccount, PanelMessage.Changed({ notice: '' }))
        .resolve(LoadAccounts, loaded())
        .fire(rowOf('work'), 'dragend', { dropped: true })
        .expect(rowOf('work'))
        .toHaveAttribute('data-dragging', false)
    }),
  )

  it.effect('scene: a row turns its account off in place, through the same account write', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadAccounts, loaded())
        .click(Locator.attr('data-account-enable', 'work'))
        .expectExact(WriteAccount.make({ write: { _tag: 'Enable', account: 'work', enabled: false } }))
        .resolve(WriteAccount, PanelMessage.Changed({ notice: 'Turned off: routing and the model picker skip it.' }))
        .resolve(LoadAccounts, loaded())
        // The header keeps its one line: what the write did is read out, and shown in the page's toast.
        .expect(Locator.attr('data-panel-notice', ''))
        .toHaveText(/Turned off/)
    }),
  )

  // Owner 2026-12-17: "we need to be able to hide the disabled accounts".
  it.effect('scene: the list menu hides the accounts turned off, a line says how many, and Show brings them back in this panel', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadAccounts, withOff()).expect(offRow).toExist().expect(offLine).toBeAbsent()
      s.click(Locator.attr('data-list-menu', ''))
        .expect(Locator.attr('data-menu-item', 'hide-off'))
        .toHaveText('Hide accounts turned off')
        .childEmit(Menu, 'accounts-panel-menu', MenuEvents.Picked({ value: 'hide-off' }))
        .expectExact(SaveListOff.make({ listOff: 'hide' }))
        .resolve(SaveListOff, PanelMessage.LoadedListOff({ listOff: 'hide' }))
        .expect(offRow)
        .toBeAbsent()
        .expect(Locator.attr('data-account-row', 'work'))
        .toExist()
        .expect(offLine)
        .toHaveText('1 turned off, hidden ·Show')
        .click(offToggle)
        .expect(offRow)
        .toExist()
        .expect(offLine)
        .toHaveText('1 turned off, shown ·Hide')
        .click(offToggle)
        .expect(offRow)
        .toBeAbsent()
      s.click(Locator.attr('data-list-menu', ''))
        .expect(Locator.attr('data-menu-item', 'show-off'))
        .toHaveText('Show accounts turned off')
        .childEmit(Menu, 'accounts-panel-menu', MenuEvents.Picked({ value: 'show-off' }))
        .resolve(SaveListOff, PanelMessage.LoadedListOff({ listOff: 'show' }))
        .expect(offRow)
        .toExist()
        .expect(offLine)
        .toBeAbsent()
    }),
  )

  it.effect('scene: hidden accounts are never "no accounts": the line stands alone, and a search counts only what it matches', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [off], now: readAt, focus: '' }))
        .subscription('listOff', PanelMessage.ListOffChanged())
        .resolve(LoadListOff, PanelMessage.LoadedListOff({ listOff: 'hide' }))
        .expect(Locator.attr('data-accounts-empty', ''))
        .toBeAbsent()
        .expect(offLine)
        .toHaveAttribute('data-accounts-off', '1')
        .type(Locator.attr('data-account-search', ''), 'claude')
        .resolve(accountsUrl.writing, undefined)
        .expect(offLine)
        .toBeAbsent()
        .expect(Locator.attr('data-accounts-empty', ''))
        .toHaveText('No accounts match.')
    }),
  )

  it.effect('scene: Show opens the hidden accounts in its own panel only', () =>
    Effect.gen(function* () {
      const hiding = () =>
        Effect.map(fresh(), s =>
          s
            .resolve(LoadAccounts, withOff())
            .subscription('listOff', PanelMessage.ListOffChanged())
            .resolve(LoadListOff, PanelMessage.LoadedListOff({ listOff: 'hide' })),
        )
      const one = yield* hiding()
      const two = yield* hiding()
      one.click(offToggle).expect(offRow).toExist()
      two.expect(offRow).toBeAbsent()
    }),
  )

  it.effect('scene: a row’s menu opens Usage on that account, where its calls and quota rises show', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadAccounts, loaded())
        .click(Locator.attr('data-account-menu', 'work'))
        .expect(Locator.attr('data-menu-item', 'usage'))
        .toHaveText('Show usage')
        .childEmit(Menu, 'accounts-panel-menu', MenuEvents.Picked({ value: 'usage' }))
        .emitted(IslandEvents.OpenPanel({ kind: 'usage', params: { account: 'work' } }))
    }),
  )

  it.effect('scene: the Models table folds after five rows, with the counts and the source column', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-model', 'gpt-6-luna'))
        .toExist()
        .expect(Locator.attr('data-model', 'gpt-5-mini'))
        .toBeAbsent()
        .expect(Locator.attr('data-model-fold', ''))
        .toHaveText(/Show 2 more models/)
        .expect(Locator.attr('data-model-counts', ''))
        .toHaveText('7 shown · 7 available')
        .click(Locator.attr('data-model-fold', ''))
        .expect(Locator.attr('data-model', 'gpt-4.1'))
        .toExist()
        .expect(Locator.attr('data-model-fold', ''))
        .toHaveText(/Show fewer models/)
    }),
  )

  it.effect('scene: Show, the star, an effort and a window are each one accounts.modelSettings.update', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-model-show', 'gpt-5.5'))
        .expectExact(ChangeSettings.make({ change: { account: 'work', model: 'gpt-5.5', shown: false } }))
        .resolve(ChangeSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
        .click(Locator.attr('data-model-star', 'gpt-5'))
        .expectExact(ChangeSettings.make({ change: { account: 'work', model: 'gpt-5', favorite: true } }))
        .resolve(ChangeSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
        .childEmit(SelectField, 'effort-gpt-6-luna', SelectFieldEvents.Changed({ value: 'high' }))
        .expectExact(ChangeSettings.make({ change: { account: 'work', model: 'gpt-6-luna', effort: 'high' } }))
        .resolve(ChangeSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
        .childEmit(SelectField, 'window-gpt-6-luna', SelectFieldEvents.Changed({ value: '128000' }))
        .expectExact(ChangeSettings.make({ change: { account: 'work', model: 'gpt-6-luna', contextWindow: 128_000 } }))
        .resolve(ChangeSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
    }),
  )

  it.effect('scene: inheriting hides the Source column, and a custom model is added by id', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.childEmit(SelectField, 'mode', SelectFieldEvents.Changed({ value: 'inherit' }))
        .expectExact(ChangeSettings.make({ change: { account: 'work', inherit: true } }))
        .resolve(ChangeSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work', { inherit: true }) }))
        .expect(Locator.attr('data-source', 'inherited'))
        .toBeAbsent()
        .click(Locator.attr('data-add-model', ''))
        .type(Locator.attr('data-custom-model', ''), 'gpt-7-preview')
        .click(Locator.attr('data-custom-model-add', ''))
        .expectExact(ChangeSettings.make({ change: { account: 'work', addModel: 'gpt-7-preview' } }))
        .resolve(ChangeSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
    }),
  )

  it.effect('scene: Show this account, extra usage and the order are account writes', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('id', 'show-work'))
        .expectExact(WriteAccount.make({ write: { _tag: 'Enable', account: 'work', enabled: false } }))
        .resolve(WriteAccount, PanelMessage.Changed({ notice: '' }))
        .resolve(LoadAccounts, loaded())
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
        .click(Locator.attr('data-tab', 'settings'))
        .resolve(GuardHook, PanelMessage.LoadedGuardHook({ answer: { account: 'work', codexHome: '/profiles/work', state: 'trusted', command: null } }))
        .expect(Locator.attr('data-tab-panel', 'settings'))
        .toHaveText(/Account details.*Shell guard.*Model defaults.*Routing priority.*1 of 2 Codex accounts.*Extra usage/)
        .click(Locator.attr('id', 'extra-work'))
        .expectExact(WriteAccount.make({ write: { _tag: 'ExtraUsage', account: 'work', enabled: true } }))
        .resolve(WriteAccount, PanelMessage.Changed({ notice: '' }))
        .resolve(LoadAccounts, loaded())
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
        .click(Locator.attr('data-move', 'later'))
        .expectExact(WriteAccount.make({ write: { _tag: 'Move', account: 'work', direction: 'later' } }))
        .resolve(WriteAccount, PanelMessage.Failed({ message: 'the store is locked' }))
    }),
  )

  it.effect('scene: a Codex account says its shell guard is off until a person trusts the hook it shows, and can turn it off again', () =>
    Effect.gen(function* () {
      const hook = "/bin/sh -c 'exec notre agent-runtimes shell-hook'"
      const guard = (state: GuardHookAnswer['state']): GuardHookAnswer => ({ account: 'work', codexHome: '/profiles/work', state, command: hook })
      const s = yield* opened()
      s.click(Locator.attr('data-tab', 'settings'))
        .expectExact(GuardHook.make({ account: 'work', action: 'status' }))
        .expect(Locator.attr('data-guard-state', 'loading'))
        .toHaveText('Checking…')
        .resolve(GuardHook, PanelMessage.LoadedGuardHook({ answer: guard('untrusted') }))
        .expect(Locator.attr('data-guard-state', 'untrusted'))
        .toHaveText('Guard off')
        .expect(Locator.attr('data-guard-command', ''))
        .toHaveText(hook)
        .click(Locator.attr('data-guard-action', 'trust'))
        .expectExact(GuardHook.make({ account: 'work', action: 'trust' }))
        .expect(Locator.attr('data-guard-action', 'trust'))
        .toBeDisabled()
        .resolve(GuardHook, PanelMessage.LoadedGuardHook({ answer: guard('trusted') }))
        .expect(Locator.attr('data-guard-state', 'trusted'))
        .toHaveText('Guard on')
        .expect(Locator.attr('data-guard-command', ''))
        .toBeAbsent()
        .click(Locator.attr('data-guard-action', 'revoke'))
        .expectExact(GuardHook.make({ account: 'work', action: 'revoke' }))
        .resolve(GuardHook, PanelMessage.LoadedGuardHook({ answer: guard('untrusted') }))
        .expect(Locator.attr('data-guard-state', 'untrusted'))
        .toHaveText('Guard off')
    }),
  )

  it.effect('scene: a Codex home Codex could not answer for says why and offers to ask again', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-tab', 'settings'))
        .resolve(
          GuardHook,
          PanelMessage.LoadedGuardHook({
            answer: {
              account: 'work',
              codexHome: '/profiles/work',
              state: 'unavailable',
              command: null,
              message: 'codex did not start',
              hint: 'Check that `codex --version` runs, then try again.',
            },
          }),
        )
        .expect(Locator.attr('data-tab-panel', 'settings'))
        .toHaveText(/Guard status unknown.*Check again.*codex did not start Check that `codex --version` runs/)
        .click(Locator.attr('data-guard-action', 'status'))
        .expectExact(GuardHook.make({ account: 'work', action: 'status' }))
        .resolve(GuardHook, PanelMessage.LoadedGuardHook({ answer: { account: 'work', codexHome: '/profiles/work', state: 'managed', command: null } }))
        .expect(Locator.attr('data-guard-state', 'managed'))
        .toHaveText('Guard on · managed by this machine')
        .expect(Locator.attr('data-guard-action', 'status'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: opened on an account (the route chip), it starts on that account with its detail showing', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadAccounts, loaded('home'))
        .expectExact(LoadSettings.make({ account: 'home' }))
        .expect(Locator.attr('data-detail-head', 'home'))
        .toExist()
        .expect(Locator.attr('data-ai-accounts-panel', ''))
        .toHaveAttribute('data-view', 'detail')
        .click(Locator.attr('data-panel-back', ''))
        .expect(Locator.attr('data-ai-accounts-panel', ''))
        .toHaveAttribute('data-view', 'list')
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
    }),
  )

  it.effect('scene: a Vibe account with no profile on this machine reads No local profile and offers to adopt this machine’s login', () =>
    Effect.gen(function* () {
      const vibe = view('vibe-dsh', { kind: 'vibe', displayName: 'Mistral Vibe (DSH)', profileDir: null })
      const absent: AccountView = {
        ...vibe,
        auth: { account: 'vibe-dsh', state: 'unknown', method: noLocalProfile, detail: 'No Vibe profile for this account on this machine.', checkedAt: 1 },
      }
      const s = yield* fresh()
      s.resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [absent], now: readAt, focus: '' }))
        .click(Locator.attr('data-account-open', 'vibe-dsh'))
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('vibe-dsh') }))
        .expect(Locator.inside(Locator.attr('data-detail-head', 'vibe-dsh'), Locator.attr('data-status', 'No local profile')))
        .toExist()
        .click(Locator.attr('data-adopt-login', 'vibe-dsh'))
        .expectExact(WriteAccount.make({ write: { _tag: 'Adopt', kind: 'vibe' } }))
        .expect(Locator.attr('data-adopt-login', 'vibe-dsh'))
        .toBeDisabled()
        .resolve(WriteAccount, PanelMessage.Changed({ notice: 'Adopted this machine’s login as vibe.' }))
        .resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [absent], now: readAt, focus: '' }))
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('vibe-dsh') }))
        .expect(Locator.attr('data-panel-notice', ''))
        .toHaveText(/Adopted this machine’s login/)
    }),
  )

  it.effect('scene: Check again says Checking… at once, adds no line above the panel, and the status is the answer', () =>
    Effect.gen(function* () {
      const vibe = view('vibe-1', { kind: 'vibe', displayName: 'Mistral Vibe 1' })
      const before: AccountView = { ...vibe, auth: null }
      const after: AccountView = {
        ...vibe,
        auth: {
          account: 'vibe-1',
          state: 'unknown',
          method: null,
          detail: 'Mistral Vibe has no status command: run accounts.login.',
          checkedAt: 1_767_225_660_000,
        },
      }
      const s = yield* fresh()
      s.resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [before], now: readAt, focus: '' }))
        .click(Locator.attr('data-account-open', 'vibe-1'))
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('vibe-1') }))
        .expect(Locator.attr('data-detail-head', 'vibe-1'))
        .toHaveText(/Not checked yet.*Not checked/)
        .click(Locator.attr('data-tab', 'settings'))
        // Only a Codex home runs notrecode's guard hook: another kind has no Shell guard and asks nothing.
        .expect(Locator.attr('data-settings-section', 'Shell guard'))
        .toBeAbsent()
        .click(Locator.attr('data-settings-check', ''))
        .expectExact(WriteAccount.make({ write: { _tag: 'Check', account: 'vibe-1' } }))
        // Pending, before any answer: the header's status and the button both say so.
        .expect(Locator.inside(Locator.attr('data-detail-head', 'vibe-1'), Locator.attr('data-status', 'Checking…')))
        .toExist()
        .expect(Locator.attr('data-settings-check', ''))
        .toHaveText('Checking…')
        .expect(Locator.attr('data-settings-check', ''))
        .toBeDisabled()
        .resolve(WriteAccount, PanelMessage.Changed({ notice: '' }))
        .expect(Locator.attr('data-panel-notice', ''))
        .toHaveText('')
        .resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [after], now: readAt, focus: '' }))
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('vibe-1') }))
        // A check that could not confirm the sign-in is Unconfirmed, with its reason on hover, never Not checked.
        .expect(Locator.inside(Locator.attr('data-detail-head', 'vibe-1'), Locator.attr('data-status', 'Unconfirmed')))
        .toHaveAttribute('data-tip', 'Mistral Vibe has no status command: run accounts.login.')
        .expect(Locator.attr('data-detail-head', 'vibe-1'))
        .toHaveText(/Sign-in unconfirmed/)
        .expect(Locator.attr('data-settings-check', ''))
        .toHaveText('Check again')
    }),
  )

  it.effect('scene: a row carries its plan and a cell per window; an unknown quota draws no bar; Usage reads like the status card', () =>
    Effect.gen(function* () {
      const claude: AccountView = {
        ...view('max', { kind: 'claude', displayName: 'Claude Max' }),
        quota: {
          account: 'max',
          state: 'known',
          windows: [
            { id: 'five_hour', label: 'Session', kind: 'session', usedPercent: 72, resetsAt: readAt + 51 * hour, windowMinutes: 300 },
            { id: 'seven_day', label: 'Weekly', kind: 'weekly', usedPercent: 30, resetsAt: readAt + 120 * hour, windowMinutes: 10_080 },
          ],
          extraUsage: null,
          plan: 'max',
          exhausted: false,
          exhaustedUntil: null,
          remainingPercent: 28,
          reason: null,
          checkedAt: readAt,
        },
      }
      const s = yield* fresh()
      s.resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [claude, work], now: readAt, focus: '' }))
        .expect(Locator.attr('data-account-row', 'max'))
        .toHaveText(/Max · chatgpt/)
        // The provider's head names the columns; each cell is what is left and its countdown, never wrapping.
        .expect(Locator.attr('data-account-group', 'claude'))
        .toHaveText(/Claude.*1.*Session.*Weekly/)
        .expect(Locator.inside(Locator.attr('data-account-row', 'max'), Locator.attr('data-part', 'account-windows')))
        .toHaveText(/28%.*2d 3h.*70%.*5d/)
        .expect(Locator.inside(Locator.attr('data-account-row', 'max'), Locator.attr('data-account-window', 'five_hour')))
        .toHaveAttribute('aria-label', /Session: 28% left, Resets in 2d 3h/)
        .expect(Locator.inside(Locator.attr('data-account-row', 'work'), Locator.attr('data-account-window')))
        .toBeAbsent()
        .click(Locator.attr('data-account-open', 'max'))
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('max') }))
        .click(Locator.attr('data-tab', 'usage'))
        .resolve(LoadRules, PanelMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'usage-windows'))
        .toHaveText(/Session.*28% left.*Resets in 2d 3h.*Weekly.*70% left.*Resets in 5d/)
        .expect(Locator.attr('data-part', 'usage-updated'))
        .toHaveText(/^Updated just now · /)
    }),
  )

  // The visual council, 2026-12-24: `5,234 left` named no total, `7d 22h` no reset day, and the row said `Not checked` beside both.
  it.effect('scene: a count of units says the share and how many are left, how many of how many are used and when it resets, and is no unchecked account', () =>
    Effect.gen(function* () {
      const resetsAt = readAt + 8 * 24 * hour
      const day = new Date(resetsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
      const allowance = { id: 'premium_interactions', label: 'Monthly allowance', kind: 'monthly' as const, usedPercent: 25.2, windowMinutes: 43_200 }
      const copilot = (at: number): AccountView => ({
        ...view('copilot-1', { kind: 'copilot', displayName: 'GitHub Copilot 1' }),
        auth: null,
        quota: {
          account: 'copilot-1',
          state: 'known',
          windows: [{ ...allowance, resetsAt: at, used: 1_766, limit: 7_000 }],
          extraUsage: null,
          exhausted: false,
          exhaustedUntil: null,
          limitedRoutes: [],
          remainingPercent: 74.8,
          reason: null,
          checkedAt: readAt,
        },
      })
      const cell = Locator.inside(Locator.attr('data-account-row', 'copilot-1'), Locator.attr('data-account-window', 'premium_interactions'))
      const s = yield* fresh()
      s.resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [copilot(resetsAt)], now: readAt, focus: '' }))
        .expect(cell)
        .toHaveText(`75% · 5,234 left1,766 of 7,000 used8d 0h · ${day}`)
        .expect(Locator.inside(Locator.attr('data-account-row', 'copilot-1'), Locator.attr('data-part', 'account-state')))
        .toHaveText('')
        .expect(Locator.attr('data-account-row', 'copilot-1'))
        .toHaveText(/Signed in/)

      const last = yield* fresh()
      last
        .resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [copilot(readAt + 5 * hour)], now: readAt, focus: '' }))
        .expect(cell)
        .toHaveText(/^75% · 5,234 left1,766 of 7,000 used5h 0m · /)
    }),
  )

  it.effect('scene: a failed first read says why, not that it still loads, and Try again reads once more', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadAccounts, PanelMessage.ListFailed({ message: 'accounts.list failed: the store is locked' }))
        .expect(Locator.attr('data-panel-error', ''))
        .toHaveText('accounts.list failed: the store is locked')
        .expect(Locator.attr('data-accounts-empty', ''))
        .toHaveText(/The accounts could not be read/)
        .click(Locator.attr('data-accounts-retry', ''))
        .expectExact(LoadAccounts.make())
        .resolve(LoadAccounts, loaded())
        .expect(Locator.attr('data-panel-error', ''))
        .toBeAbsent()
        .expect(Locator.attr('data-account-row', 'work'))
        .toExist()
    }),
  )

  // Owner 2026-12-24: "after 1min+ still nothing useful shown here", while the status bar of the same page showed the accounts.
  it.effect('scene: the accounts the page already holds are drawn while the server has not answered, and are named as such', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(accountsUrl.reading, accountsUrl.defaults)
        .expect(Locator.attr('data-accounts-count', ''))
        .toBeAbsent()
        .resolve(DrawHeld, held([work]))
        .keepPending(LoadAccounts)
        .expect(Locator.attr('data-account-row', 'work'))
        .toExist()
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toHaveText('Refreshing…')
        .resolve(LoadAccounts, loaded())
        .expect(Locator.attr('data-account-row', 'home'))
        .toExist()
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an answer that came first is never drawn over by the held one', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(accountsUrl.reading, accountsUrl.defaults)
        .resolve(LoadAccounts, loaded())
        .resolve(DrawHeld, held([work]))
        .expect(Locator.attr('data-accounts-count', ''))
        .toHaveText('2')
    }),
  )

  it.effect('scene: a failed read keeps the held accounts and says they are not up to date', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(accountsUrl.reading, accountsUrl.defaults)
        .resolve(DrawHeld, held([work]))
        .resolve(LoadAccounts, PanelMessage.ListFailed({ message: 'the store is locked' }))
        .expect(Locator.attr('data-account-row', 'work'))
        .toExist()
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toHaveText('Not up to date')
        .click(Locator.attr('data-accounts-retry', ''))
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toHaveText('Refreshing…')
        .resolve(LoadAccounts, loaded())
        .expect(Locator.attr('data-accounts-retry', ''))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a first read that takes long says that it waits for the server', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AiAccountsPanelNoDeps, {})
      s.resolve(accountsUrl.reading, accountsUrl.defaults)
        .resolve(DrawHeld, held([work]))
        .resolve(LoadListOff, PanelMessage.LoadedListOff({ listOff: 'show' }))
      s.subscription('stillWaiting', PanelMessage.StillWaiting())
      s.keepPending(LoadAccounts)
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toHaveText('Waiting for the server…')
        .expect(Locator.attr('data-account-row', 'work'))
        .toExist()
        .resolve(LoadAccounts, loaded())
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toBeAbsent()
    }),
  )

  it.effect('scene: changes during a read never restart it: they read once more after its answer', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription('changes', PanelMessage.StoreChanged())
      s.subscription('changes', PanelMessage.StoreChanged())
      // One read only: the first answer is drawn, and starts the one read both changes asked for.
      s.resolve(LoadAccounts, loaded()).expect(Locator.attr('data-accounts-count', '')).toHaveText('2').expectExact(LoadAccounts.make())
      s.resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [work], now: readAt, focus: '' }))
        .expect(Locator.attr('data-accounts-count', ''))
        .toHaveText('1')
        .expectNone()
    }),
  )

  it.effect('scene: what routing skips is read only when Quota recovery opens, and a failed read is not "nothing to recover"', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expectNone()
        .click(Locator.attr('data-recovery-toggle', ''))
        .expectExact(LoadRecovery.make())
        .expect(Locator.attr('data-recovery', ''))
        .toHaveText(/Reading what routing skips/)
        .resolve(LoadRecovery, PanelMessage.RecoveryFailed({ message: 'the store is locked' }))
        .expect(Locator.attr('data-recovery', ''))
        .toHaveText(/could not be read: the store is locked/)
        .click(Locator.attr('data-recovery-toggle', ''))
        .click(Locator.attr('data-recovery-toggle', ''))
        .resolve(LoadRecovery, PanelMessage.LoadedRecovery({ recovery: [] }))
        .expect(Locator.attr('data-recovery', ''))
        .toHaveText(/nothing to recover/)
    }),
  )

  it.effect('scene: no account yet: the empty list and the header both open the add-account dialog', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.resolve(LoadAccounts, PanelMessage.Loaded({ accounts: [], now: readAt, focus: '' }))
        .expect(Locator.attr('data-accounts-empty', ''))
        .toHaveText(/No accounts yet/)
        .expect(Locator.attr('data-add-account', 'empty'))
        .toHaveAttribute('aria-expanded', 'false')
        .click(Locator.attr('data-add-account', 'empty'))
        .expect(Locator.attr('data-add-account', 'head'))
        .toHaveAttribute('aria-expanded', 'true')
      s.childEmit(AddAccountChild, 'add-account', AddAccountEvents.Closed({ added: '' }))
        .expect(Locator.attr('data-add-account', 'head'))
        .toHaveAttribute('aria-expanded', 'false')
        .click(Locator.attr('data-add-account', 'head'))
        .expect(Locator.attr('data-add-account', 'empty'))
        .toHaveAttribute('aria-expanded', 'true')
    }),
  )

  it.effect('scene: an account the dialog added is selected and the list reads again', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-add-account', 'head'))
        .childEmit(AddAccountChild, 'add-account', AddAccountEvents.Closed({ added: 'home' }))
        .expectExact(LoadAccounts.make())
        .expect(Locator.attr('data-panel-notice', ''))
        .toHaveText('Added Codex home.')
        .resolve(LoadAccounts, loaded())
        .expectExact(LoadSettings.make({ account: 'home' }))
        .expect(Locator.attr('data-detail-head', 'home'))
        .toExist()
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('home') }))
    }),
  )

  it.effect('scene: two panels keep their own selection, tab and search (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const one = yield* opened()
      const two = yield* opened()
      one
        .click(Locator.attr('data-panel-back', ''))
        .click(Locator.attr('data-account-open', 'home'))
        .expectExact(LoadSettings.make({ account: 'home' }))
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('home') }))
        .click(Locator.attr('data-tab', 'usage'))
        .resolve(LoadRules, PanelMessage.LoadedRules({ rules: [] }))
        .type(Locator.attr('data-account-search', ''), 'home')
        .resolve(accountsUrl.writing, undefined)
      one.expect(Locator.attr('data-detail-head', 'home')).toExist()
      one.expect(Locator.attr('data-tab-panel', 'usage')).toExist()
      one.expect(Locator.attr('data-account-search', '')).toHaveValue('home')
      two.expect(Locator.attr('data-detail-head', 'work')).toExist()
      two.expect(Locator.attr('data-tab-panel', 'models')).toExist()
      two.expect(Locator.attr('data-account-search', '')).toHaveValue('')
    }),
  )

  it.effect('scene: the Usage tab reads the rules on the account as sentences, and Budgets opens the Budgets panel', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-tab', 'usage'))
        .expectExact(LoadRules.make())
        .resolve(
          LoadRules,
          PanelMessage.LoadedRules({
            rules: [
              { account: 'work', words: '20% of Weekly until Sat, Dec 13, 23:00 · 6% used', exhausted: false },
              { account: 'work', words: 'Uses all of Session for 2 windows · 1 of 2 · until 15:00', exhausted: true },
              { account: 'home', words: 'Keeps 10% of Weekly', exhausted: false },
            ],
          }),
        )
        .expect(Locator.attr('data-part', 'account-rules'))
        .toHaveText(/20% of Weekly until Sat, Dec 13, 23:00 · 6% used.*Uses all of Session for 2 windows · 1 of 2 · until 15:00/)
        .expect(Locator.text('Keeps 10% of Weekly'))
        .toBeAbsent()
        .expect(Locator.attr('data-rule', 'exhausted'))
        .toHaveText('Uses all of Session for 2 windows · 1 of 2 · until 15:00')
        .click(Locator.attr('data-usage-budgets', ''))
        .emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'budgets' } }))
    }),
  )

  it.effect('scene: with no rule (budgets off), the Usage tab draws no Rules section', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-tab', 'usage'))
        .resolve(LoadRules, PanelMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'account-rules'))
        .toBeAbsent()
        .expect(Locator.attr('data-usage-budgets', ''))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a link opens the panel on its search', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(accountsUrl.reading, { q: 'work' })
        .resolve(DrawHeld, held([]))
        .resolve(LoadAccounts, loaded())
        .expect(Locator.attr('data-account-search', ''))
        .toHaveValue('work')
        .expect(Locator.attr('data-account-row', 'home'))
        .toBeAbsent()
    }),
  )
})
