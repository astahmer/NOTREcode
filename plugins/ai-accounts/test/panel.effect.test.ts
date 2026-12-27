// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { IslandEvents } from '@notrecode/web-plugin'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { Effect } from 'effect'
import { type AccountView, noLocalProfile } from '../src/contracts.ts'
import type { AccountModelRow, AccountModelSettings, GuardHookAnswer, SavedResetCard } from '../src/panel-contracts.ts'
import { AddAccountEvents } from '../src/ui/add-account.ts'
import { AddAccountChild, AiAccountsPanelNoDeps } from '../src/ui/panel.ts'
import {
  accountsUrl,
  ChangeSettings,
  CopyProfile,
  DrawHeld,
  GuardHook,
  ResetCommand,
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

/** The list's live read, after `asked` presses and writes that asked for a fresh one. */
const listRead = (asked: number) => Subscription.keyOf('accounts', [asked])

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
      .subscription(listRead(0), loaded())
      .click(Locator.attr('data-account-open', 'work'))
      .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
  })

// `toHaveText` reads a no-break space as a plain one; this locator reads the text as it is.
const breakablePercent = Locator.inside(Locator.attr('data-settings-section', 'Saved resets'), Locator.text(' %'))

describe('AI accounts panel', () => {
  it.effect('scene: an account written anywhere (accounts.watch) reads the list again, and a removed one leaves it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [work], now: readAt, focus: '' }))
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
      s.subscription(listRead(0), loaded())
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
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [out], now: readAt, focus: '' }))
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
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [work, off], now: readAt, focus: '' }))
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
      s.subscription(listRead(0), loaded())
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
        .subscription(listRead(1), loaded())
        .fire(rowOf('work'), 'dragend', { dropped: true })
        .expect(rowOf('work'))
        .toHaveAttribute('data-dragging', false)
    }),
  )

  it.effect('scene: a row turns its account off in place, through the same account write', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(listRead(0), loaded())
        .click(Locator.attr('data-account-enable', 'work'))
        .expectExact(WriteAccount.make({ write: { _tag: 'Enable', account: 'work', enabled: false } }))
        .resolve(WriteAccount, PanelMessage.Changed({ notice: 'Turned off: routing and the model picker skip it.' }))
        .subscription(listRead(1), loaded())
        // The header keeps its one line: what the write did is read out, and shown in the page's toast.
        .expect(Locator.attr('data-panel-notice', ''))
        .toHaveText(/Turned off/)
    }),
  )

  // Owner 2026-12-17: "we need to be able to hide the disabled accounts".
  it.effect('scene: the list menu hides the accounts turned off, a line says how many, and Show brings them back in this panel', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(listRead(0), withOff()).expect(offRow).toExist().expect(offLine).toBeAbsent()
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
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [off], now: readAt, focus: '' }))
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
            .subscription(listRead(0), withOff())
            .subscription('listOff', PanelMessage.ListOffChanged())
            .resolve(LoadListOff, PanelMessage.LoadedListOff({ listOff: 'hide' })),
        )
      const one = yield* hiding()
      const two = yield* hiding()
      one.click(offToggle).expect(offRow).toExist()
      two.expect(offRow).toBeAbsent()
    }),
  )

  // Owner 2026-12-27: "we might want icons for these popover items".
  it.effect('scene: every entry of a row’s menu draws its icon before its words', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(listRead(0), loaded()).click(Locator.attr('data-account-menu', 'work'))
      const icons = { rename: 'pencil', check: 'refresh', usage: 'chart', earlier: 'arrowUp', later: 'arrowDown', remove: 'trash' }
      for (const [entry, icon] of Object.entries(icons))
        s.expect(Locator.inside(Locator.attr('data-menu-item', entry), Locator.attr('data-menu-icon', icon))).toExist()
    }),
  )

  // Owner 2026-12-27: "how come Claude V wont show the session quota?" Three accounts drew one dash for three reasons.
  const claudeWith = (id: string, windows: NonNullable<AccountView['quota']>['windows'], signedIn: boolean): AccountView => ({
    ...view(id, { kind: 'claude', displayName: `Claude ${id}` }, signedIn),
    quota: {
      account: id,
      state: 'known',
      windows,
      extraUsage: null,
      exhausted: false,
      exhaustedUntil: null,
      remainingPercent: 60,
      reason: null,
      checkedAt: readAt - 13 * hour,
    },
  })
  const sessionUntil = (resetsAt: number) => ({ id: 'five_hour', label: 'Session', kind: 'session', usedPercent: 4, resetsAt, windowMinutes: 300 }) as const
  const weekly = { id: 'seven_day', label: 'Weekly', kind: 'weekly', usedPercent: 40, resetsAt: readAt + 90 * hour, windowMinutes: 10_080 } as const
  const inRow = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-account-row', id), locator)

  it.effect('scene: a signed-out account says its last reading is old and offers to sign in again', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      const out = claudeWith('out', [sessionUntil(readAt - 8 * hour), weekly], false)
      const fine = claudeWith('fine', [sessionUntil(readAt + hour), weekly], true)
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [out, fine], now: readAt, focus: '' }))
        .expect(inRow('out', Locator.attr('data-account-window', 'five_hour')))
        .toHaveText('Reset8h 0m ago')
        .expect(inRow('out', Locator.attr('data-part', 'account-old-reading')))
        .toHaveText('Old reading, from 13h ago')
        .expect(inRow('fine', Locator.attr('data-part', 'account-old-reading')))
        .toBeAbsent()
        .expect(inRow('fine', Locator.attr('data-sign-in-again')))
        .toBeAbsent()
        .click(Locator.attr('data-sign-in-again', 'out'))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:ai-accounts.accounts' } }))
    }),
  )

  it.effect('scene: an account whose reading names no session limit says so instead of a dash', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      const full = claudeWith('full', [sessionUntil(readAt + hour), weekly], true)
      const weeklyOnly = claudeWith('weekly-only', [weekly], true)
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [full, weeklyOnly], now: readAt, focus: '' }))
        .expect(inRow('weekly-only', Locator.attr('data-window-unreported', 'five_hour')))
        .toHaveText('Not reported')
        .expect(inRow('full', Locator.attr('data-window-unreported')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a row’s menu opens Usage on that account, where its calls and quota rises show', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(listRead(0), loaded())
        .click(Locator.attr('data-account-menu', 'work'))
        .expect(Locator.attr('data-menu-item', 'usage'))
        .toHaveText('Show usage')
        .childEmit(Menu, 'accounts-panel-menu', MenuEvents.Picked({ value: 'usage' }))
        .emitted(IslandEvents.OpenPanel({ kind: 'usage', params: { account: 'work' } }))
    }),
  )

  it.effect('the account menu offers the command and folder only for a CLI profile', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      const api = view('key', { kind: 'api', profileDir: null, provider: 'mistral', secret: 'secret:KEY' })
      s.subscription(
        listRead(0),
        PanelMessage.Loaded({ accounts: [{ ...work, launchCommand: 'CODEX_HOME=/profiles/work codex' }, api], now: readAt, focus: '' }),
      )
        .click(Locator.attr('data-account-menu', 'work'))
        .expect(Locator.attr('data-menu-item', 'copy-command'))
        .toHaveText('Copy CLI command')
        .expect(Locator.attr('data-menu-item', 'copy-folder'))
        .toHaveText('Copy folder path')
        .expect(Locator.inside(Locator.attr('data-menu-item', 'copy-command'), Locator.attr('data-menu-icon', 'terminal')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-menu-item', 'copy-folder'), Locator.attr('data-menu-icon', 'folder')))
        .toExist()
        .childEmit(Menu, 'accounts-panel-menu', MenuEvents.Picked({ value: 'copy-command' }))
        .expectExact(CopyProfile.make({ text: 'CODEX_HOME=/profiles/work codex', notice: 'Copied CLI command.' }))
        .resolve(CopyProfile, PanelMessage.ProfileCopied({ notice: 'Copied CLI command.' }))
        .click(Locator.attr('data-account-menu', 'key'))
        .expect(Locator.attr('data-menu-item', 'copy-command'))
        .toBeAbsent()
        .expect(Locator.attr('data-menu-item', 'copy-folder'))
        .toBeAbsent()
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
        .subscription(listRead(1), loaded())
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
        .click(Locator.attr('data-tab', 'settings'))
        .resolve(GuardHook, PanelMessage.LoadedGuardHook({ answer: { account: 'work', codexHome: '/profiles/work', state: 'trusted', command: null } }))
        .expect(Locator.attr('data-tab-panel', 'settings'))
        .toHaveText(/Account details.*Shell guard.*Model defaults.*Routing priority.*1 of 2 Codex accounts.*Extra usage/)
        .expect(Locator.attr('id', 'credit-work'))
        .toBeAbsent()
        .expect(Locator.attr('data-tab-panel', 'settings'))
        .toExist()
        .click(Locator.attr('id', 'extra-work'))
        .expectExact(WriteAccount.make({ write: { _tag: 'ExtraUsage', account: 'work', enabled: true } }))
        .resolve(WriteAccount, PanelMessage.Changed({ notice: '' }))
        .subscription(listRead(2), loaded())
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
        .click(Locator.attr('data-move', 'later'))
        .expectExact(WriteAccount.make({ write: { _tag: 'Move', account: 'work', direction: 'later' } }))
        .resolve(WriteAccount, PanelMessage.Failed({ message: 'the store is locked' }))
    }),
  )

  it.effect('scene: a Mistral API key says when its credit is spent and turns it off; no other account shows that switch', () =>
    Effect.gen(function* () {
      const key = (over: Partial<AccountView['account']> = {}) =>
        view('mistral-key', { kind: 'api', displayName: 'Mistral API', provider: 'mistral', secret: 'secret:MISTRAL_KEY', profileDir: null, ...over })
      const listed = (account: AccountView) => PanelMessage.Loaded({ accounts: [account], now: readAt, focus: '' })
      const settings = PanelMessage.LoadedSettings({ settings: settingsOf('mistral-key', { kind: 'api' }) })
      const s = yield* fresh()
      s.subscription(listRead(0), listed(key({ spendCredit: true })))
        .click(Locator.attr('data-account-open', 'mistral-key'))
        .resolve(LoadSettings, settings)
        .click(Locator.attr('data-tab', 'settings'))
        .expect(Locator.attr('data-tab-panel', 'settings'))
        .toHaveText(/Spend API credit.*only once the Vibe CLI subscription is used up/)
        .click(Locator.attr('id', 'credit-mistral-key'))
        .expectExact(WriteAccount.make({ write: { _tag: 'SpendCredit', account: 'mistral-key', enabled: false } }))
        .resolve(WriteAccount, PanelMessage.Changed({ notice: '' }))
        .subscription(listRead(1), listed(key({ spendCredit: false })))
        .resolve(LoadSettings, settings)
        .expect(Locator.attr('id', 'credit-mistral-key'))
        .toHaveAttribute('aria-checked', 'false')
        .click(Locator.attr('id', 'credit-mistral-key'))
        .expectExact(WriteAccount.make({ write: { _tag: 'SpendCredit', account: 'mistral-key', enabled: true } }))
        .resolve(WriteAccount, PanelMessage.Failed({ message: 'the store is locked' }))
    }),
  )

  const mistral = (over: Partial<AccountView['account']> = {}): AccountView => ({
    ...view('mistral-key', { kind: 'api', displayName: 'Mistral', provider: 'mistral', secret: 'secret:MISTRAL_KEY', profileDir: null, ...over }),
    quota: {
      account: 'mistral-key',
      state: 'known',
      extraUsage: null,
      checkedAt: readAt,
      exhausted: false,
      exhaustedUntil: null,
      remainingPercent: 0,
      reason: null,
      limitedRoutes: ['mistral/*'],
      windows: [
        { id: 'api-credit', label: 'API credit', kind: 'monthly', usedPercent: 100, resetsAt: readAt + 90 * hour, windowMinutes: null, gates: ['mistral/*'] },
        { id: 'vibe-studio', label: 'Vibe & Studio', kind: 'monthly', usedPercent: 40, resetsAt: readAt + 90 * hour, windowMinutes: null, gates: ['vibe'] },
      ],
    },
  })
  const listOf = (account: AccountView) => PanelMessage.Loaded({ accounts: [account], now: readAt, focus: '' })
  const card = (lane: string) => Locator.attr('data-account-lane', lane)
  const laneSwitch = (lane: string) => Locator.attr('data-account-enable', `mistral-key:${lane}`)

  it.effect('scene: a Mistral account on one card names the lane threads are kept off', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(listRead(0), listOf(mistral({ spendCredit: true, runVibe: false, cards: 'one' })))
        .expect(Locator.attr('data-account-row', 'mistral-key'))
        .toHaveText(/Vibe & Studio off/)
        .expect(Locator.attr('data-account-lane'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a Mistral account on two cards shows each lane its own quota and switch, and is still one account', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(listRead(0), listOf(mistral({ spendCredit: false, runVibe: true, cards: 'two' })))
        .expect(Locator.attr('data-accounts-count', ''))
        .toHaveText('1')
        .expect(Locator.inside(card('mistral/*'), Locator.attr('data-account-window', 'api-credit')))
        .toExist()
        .expect(Locator.inside(card('mistral/*'), Locator.attr('data-account-window', 'vibe-studio')))
        .toBeAbsent()
        .expect(Locator.inside(card('mistral/*'), Locator.attr('data-window-unreported')))
        .toBeAbsent()
        .expect(Locator.inside(card('mistral/*'), Locator.attr('data-part', 'account-state')))
        .toHaveText('Off')
        .expect(Locator.inside(card('vibe'), Locator.attr('data-account-window', 'vibe-studio')))
        .toExist()
        .expect(Locator.inside(card('vibe'), Locator.attr('data-part', 'account-state')))
        .toHaveText('')
        .click(laneSwitch('vibe'))
        .expectExact(WriteAccount.make({ write: { _tag: 'RunVibe', account: 'mistral-key', enabled: false } }))
        .resolve(WriteAccount, PanelMessage.Changed({ notice: '' }))
        .subscription(listRead(1), listOf(mistral({ spendCredit: false, runVibe: false, cards: 'two' })))
        .expect(Locator.inside(card('vibe'), Locator.attr('data-part', 'account-state')))
        .toHaveText('Off')
        .click(laneSwitch('mistral/*'))
        .expectExact(WriteAccount.make({ write: { _tag: 'SpendCredit', account: 'mistral-key', enabled: true } }))
        .resolve(WriteAccount, PanelMessage.Failed({ message: 'the store is locked' }))
    }),
  )

  it.effect('scene: the account settings switch Vibe for threads and the two cards', () =>
    Effect.gen(function* () {
      const settings = PanelMessage.LoadedSettings({ settings: settingsOf('mistral-key', { kind: 'api' }) })
      const s = yield* fresh()
      s.subscription(listRead(0), listOf(mistral()))
        .click(Locator.attr('data-account-open', 'mistral-key'))
        .resolve(LoadSettings, settings)
        .click(Locator.attr('data-tab', 'settings'))
        .expect(Locator.attr('data-settings-section', 'Mistral quotas'))
        .toHaveText(/Spend API credit.*Run Vibe in threads.*Off stops every Vibe sign-in.*Show as two cards.*It stays one account with one key/)
        .click(Locator.attr('id', 'vibe-mistral-key'))
        .expectExact(WriteAccount.make({ write: { _tag: 'RunVibe', account: 'mistral-key', enabled: false } }))
        .resolve(WriteAccount, PanelMessage.Changed({ notice: '' }))
        .subscription(listRead(1), listOf(mistral({ runVibe: false })))
        .resolve(LoadSettings, settings)
        .expect(Locator.attr('id', 'vibe-mistral-key'))
        .toHaveAttribute('aria-checked', 'false')
        .click(Locator.attr('id', 'cards-mistral-key'))
        .expectExact(WriteAccount.make({ write: { _tag: 'Cards', account: 'mistral-key', cards: 'two' } }))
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
      s.subscription(listRead(0), loaded('home'))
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
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [absent], now: readAt, focus: '' }))
        .click(Locator.attr('data-account-open', 'vibe-dsh'))
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('vibe-dsh') }))
        .expect(Locator.inside(Locator.attr('data-detail-head', 'vibe-dsh'), Locator.attr('data-status', 'No local profile')))
        .toExist()
        .click(Locator.attr('data-adopt-login', 'vibe-dsh'))
        .expectExact(WriteAccount.make({ write: { _tag: 'Adopt', kind: 'vibe' } }))
        .expect(Locator.attr('data-adopt-login', 'vibe-dsh'))
        .toBeDisabled()
        .resolve(WriteAccount, PanelMessage.Changed({ notice: 'Adopted this machine’s login as vibe.' }))
        .subscription(listRead(1), PanelMessage.Loaded({ accounts: [absent], now: readAt, focus: '' }))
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
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [before], now: readAt, focus: '' }))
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
        .subscription(listRead(1), PanelMessage.Loaded({ accounts: [after], now: readAt, focus: '' }))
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
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [claude, work], now: readAt, focus: '' }))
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
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [copilot(resetsAt)], now: readAt, focus: '' }))
        .expect(cell)
        .toHaveText(`75% · 5,234 left1,766 of 7,000 used8d 0h · ${day}`)
        .expect(Locator.inside(Locator.attr('data-account-row', 'copilot-1'), Locator.attr('data-part', 'account-state')))
        .toHaveText('')
        .expect(Locator.attr('data-account-row', 'copilot-1'))
        .toHaveText(/Signed in/)

      const last = yield* fresh()
      last
        .subscription(listRead(0), PanelMessage.Loaded({ accounts: [copilot(readAt + 5 * hour)], now: readAt, focus: '' }))
        .expect(cell)
        .toHaveText(/^75% · 5,234 left1,766 of 7,000 used5h 0m · /)
    }),
  )

  it.effect('scene: a failed first read says why, not that it still loads, and Try again reads once more', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(listRead(0), PanelMessage.ListFailed({ message: 'accounts.list failed: the store is locked' }))
        .expect(Locator.attr('data-panel-error', ''))
        .toHaveText('accounts.list failed: the store is locked')
        .expect(Locator.attr('data-accounts-empty', ''))
        .toHaveText(/The accounts could not be read/)
        .click(Locator.attr('data-accounts-retry', ''))
        .subscription(listRead(1), loaded())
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
        .expect(Locator.attr('data-account-row', 'work'))
        .toExist()
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toHaveText('Refreshing…')
        .subscription(listRead(0), loaded())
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
        .keepPending(DrawHeld)
        .subscription(listRead(0), loaded())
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
        .subscription(listRead(0), PanelMessage.ListFailed({ message: 'the store is locked' }))
        .expect(Locator.attr('data-account-row', 'work'))
        .toExist()
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toHaveText('Not up to date')
        .click(Locator.attr('data-accounts-retry', ''))
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toHaveText('Refreshing…')
        .subscription(listRead(1), loaded())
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
      s.expect(Locator.attr('data-accounts-refreshing', ''))
        .toHaveText('Waiting for the server…')
        .expect(Locator.attr('data-account-row', 'work'))
        .toExist()
        .subscription(listRead(0), loaded())
        .expect(Locator.attr('data-accounts-refreshing', ''))
        .toBeAbsent()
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
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [], now: readAt, focus: '' }))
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
        .expect(Locator.attr('data-panel-notice', ''))
        .toHaveText('Added Codex home.')
        .subscription(listRead(1), loaded())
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
        .resolve(ResetCommand, PanelMessage.LoadedResets({ account: 'home', card: null, result: '' }))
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

  const savedCard: typeof SavedResetCard.Type = {
    name: 'Work',
    email: null,
    identity: 'login',
    availableCount: 2,
    next: { credit: 'hidden-id', expiresAt: Date.UTC(2027, 0, 3, 12) },
    caution: null,
    requested: false,
    unconfirmed: null,
    automatic: false,
    minutes: 5,
  }
  const savedArgs = { account: 'work', identity: 'login', credit: 'hidden-id', minutes: 5 as const }
  const savedSection = Locator.attr('data-settings-section', 'Saved resets')
  const answered = (change: Partial<typeof savedCard> = {}, result = '') =>
    PanelMessage.LoadedResets({ account: 'work', card: { ...savedCard, ...change }, result })

  it.effect('scene: saved resets have one switch, and Use one now asks once before it sends anything', () =>
    Effect.gen(function* () {
      const scene = yield* opened()
      scene
        .click(Locator.attr('data-tab', 'usage'))
        .resolve(LoadRules, PanelMessage.LoadedRules({ rules: [] }))
        .resolve(ResetCommand, answered())
        .expect(savedSection)
        .toHaveText(
          /2 saved resets, the first expires 3 Jan.*Use one now.*Use saved resets automatically.*When the week is used up, or .*minutes before a reset expires\./,
        )
        .expect(Locator.attr('data-reset', 'use'))
        .toBeAbsent()
        .click(Locator.attr('id', 'saved-automatic-work'))
        .expectExact(ResetCommand.make({ ...savedArgs, action: 'enable' }))
        .resolve(ResetCommand, answered({ automatic: true }))
        .click(Locator.attr('id', 'saved-automatic-work'))
        .expectExact(ResetCommand.make({ ...savedArgs, action: 'disable' }))
        .resolve(ResetCommand, answered())
        .click(Locator.attr('data-reset', 'ask'))
        .expect(savedSection)
        .toHaveText(/Use one saved reset now\?.*Once used, it cannot be given back\..*Cancel.*Use once now/)
        .click(Locator.attr('data-reset', 'cancel'))
        .expect(Locator.attr('data-reset', 'use'))
        .toBeAbsent()
        .click(Locator.attr('data-reset', 'ask'))
        .click(Locator.attr('data-reset', 'use'))
        .expectExact(ResetCommand.make({ ...savedArgs, action: 'use' }))
        .resolve(ResetCommand, answered({ availableCount: 1 }, 'Reset used.'))
        .expect(savedSection)
        .toHaveText(/Reset used\..*1 saved reset, expires 3 Jan/)
        .expect(Locator.attr('data-reset', 'use'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: what speaks against a press is the one question it asks, and an unconfirmed use offers none', () =>
    Effect.gen(function* () {
      const caution = 'A free reset is announced. Use a saved one anyway?'
      const scene = yield* opened()
      scene
        .click(Locator.attr('data-tab', 'usage'))
        .resolve(LoadRules, PanelMessage.LoadedRules({ rules: [] }))
        .resolve(ResetCommand, answered({ caution }))
        .click(Locator.attr('data-reset', 'ask'))
        .expect(savedSection)
        .toHaveText(/A free reset is announced\. Use a saved one anyway\?.*Once used, it cannot be given back\..*Cancel.*Use once now/)
        .click(Locator.attr('data-reset', 'use'))
        .expectExact(ResetCommand.make({ ...savedArgs, action: 'use' }))
        .resolve(ResetCommand, answered({ unconfirmed: 'Codex did not confirm.' }))
        .expect(Locator.attr('data-reset', 'ask'))
        .toBeAbsent()
    }),
  )

  it.effect("scene: an agent's request stands on top of the same card, and Cancel answers it", () =>
    Effect.gen(function* () {
      const scene = yield* opened()
      scene
        .click(Locator.attr('data-tab', 'usage'))
        .resolve(LoadRules, PanelMessage.LoadedRules({ rules: [] }))
        .resolve(ResetCommand, answered({ requested: true, caution: 'The week refills within 12 hours. Use a saved one anyway?' }))
        .expect(savedSection)
        .toHaveText(
          /An agent asks to use one saved reset\..*The week refills within 12 hours\..*Cancel.*Use once now.*2 saved resets, .*Use saved resets automatically/,
        )
        .expect(Locator.attr('data-reset', 'ask'))
        .toBeAbsent()
        .click(Locator.attr('data-reset', 'cancel'))
        .expectExact(ResetCommand.make({ ...savedArgs, action: 'cancel' }))
        .resolve(ResetCommand, answered())
        .expect(Locator.attr('data-reset', 'use'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: the line under the switch names a lower maximum, and says when Codex gives no expiry date', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      const held = { ...work, account: { ...work.account, maximums: { weekly: 40 } } }
      s.subscription(listRead(0), PanelMessage.Loaded({ accounts: [held], now: readAt, focus: '' }))
        .click(Locator.attr('data-account-open', 'work'))
        .resolve(LoadSettings, PanelMessage.LoadedSettings({ settings: settingsOf('work') }))
        .click(Locator.attr('data-tab', 'usage'))
        .resolve(LoadRules, PanelMessage.LoadedRules({ rules: [] }))
        .resolve(ResetCommand, answered())
        .expect(savedSection)
        .toHaveText(/When your 40 % maximum is reached, or .*minutes before a reset expires\./)
        .expect(breakablePercent)
        .toBeAbsent()
        .click(Locator.attr('id', 'saved-automatic-work'))
        .resolve(
          ResetCommand,
          PanelMessage.LoadedResets({ account: 'work', card: { ...savedCard, next: { credit: 'hidden-id', expiresAt: null } }, result: '' }),
        )
        .expect(savedSection)
        .toHaveText(/2 saved resets, no expiry date known.*When your 40 % maximum is reached\./)
    }),
  )

  it.effect('scene: the Usage tab reads the rules on the account as sentences, and Budgets opens the Budgets panel', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-tab', 'usage'))
        .resolve(ResetCommand, PanelMessage.LoadedResets({ account: 'work', card: null, result: '' }))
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
        .resolve(ResetCommand, PanelMessage.LoadedResets({ account: 'work', card: null, result: '' }))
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
        .subscription(listRead(0), loaded())
        .expect(Locator.attr('data-account-search', ''))
        .toHaveValue('work')
        .expect(Locator.attr('data-account-row', 'home'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: models that could not be read say why on their tab, and Retry waits again', () =>
    Effect.gen(function* () {
      const s = yield* fresh()
      s.subscription(listRead(0), loaded()).click(Locator.attr('data-account-open', 'work'))
      s.expect(Locator.text('Loading models…')).toExist()
      s.resolve(LoadSettings, PanelMessage.SettingsFailed({ account: 'work', message: 'boom' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/^Couldn’t read the models\. Your choices are kept\.\s*Boom\.\s*Retry$/u)
      s.expect(Locator.text('Loading models…')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectExact(LoadSettings.make({ account: 'work' }))
      s.expect(Locator.text('Loading models…')).toExist()
      s.resolve(LoadSettings, PanelMessage.SettingsFailed({ account: 'work', message: 'boom' }))
    }),
  )
})
