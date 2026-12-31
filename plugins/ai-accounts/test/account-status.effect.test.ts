// @vitest-environment happy-dom
import { Query, Renderer, Subscription } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { Menu, MenuEvents, Popover, PopoverEvents } from '@effect/ui-kit'
import { DragRows } from '@notrecode/web-plugin/row-drag'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { toasts } from '@notrecode/web-plugin/toast'
import { OperationDenied } from '@notrecode/kernel/errors'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Stream } from 'effect'
import {
  AccountStatusMessage,
  AccountStatusNoDeps,
  FindBar,
  FitChips,
  LoadRules,
  RefreshAccounts,
  ResizeCards,
  SavePrefs,
  SetEnabled,
  RenameAccount,
  SaveUsageHidden,
  CheckAccount,
  inUseBy,
  type QuotaChip,
} from '../src/ui/status.ts'

/**
 * The status bar's account chips and their cards. A reading that nobody refreshes goes stale (owner round 35: Codex
 * read "limit reached · updated 6d ago" while it had quota), so the bar asks `accounts.refresh` — which re-reads only
 * stale accounts and spends no tokens — when it mounts and when the cards open, and draws what the list says meanwhile.
 */

const hour = 3_600_000
const day = 24 * hour
const now = 1_765_000_000_000
const moveNotice = 'Accounts keep your order now. "Sort by most left" in this menu changes it back.'

/** What a command body may read from the page's framework; showing a toast uses none of it. */
const nowhere = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }
const framework = Layer.mergeAll(
  Query.layer(),
  Layer.succeed(Renderer.Refs, { lookup: () => Effect.succeedNone }),
  Layer.succeed(Html.Host, {
    focus: () => undefined,
    blur: () => undefined,
    scrollIntoView: () => undefined,
    measure: () => nowhere,
    select: () => undefined,
    requestSubmit: () => false,
    showPicker: () => false,
  }),
)

const chip = (over: Partial<QuotaChip> = {}): QuotaChip => ({
  id: 'codex-default',
  name: 'Codex (existing login)',
  kind: 'codex',
  provider: null,
  plan: 'plus',
  windows: [
    { id: 'primary', label: 'Session', kind: 'session', usedPercent: 100, resetsAt: now - 149 * hour, windowMinutes: 300 },
    { id: 'secondary', label: 'Weekly', kind: 'weekly', usedPercent: 47, resetsAt: now - hour, windowMinutes: 10_080 },
  ],
  extra: null,
  working: 0,
  enabled: true,
  exhausted: false,
  signedOut: false,
  reason: null,
  checkedAt: now - 151 * hour,
  inUse: false,
  chosen: false,
  launchCommand: null,
  profileDir: null,
  host: 'local',
  rules: [],
  ...over,
})

/**
 * The chips a read answered with: every account drawn, the ones turned off included, unless a test asks for the `known`
 * bar (`ai-accounts.statusBar`).
 */
const loaded = (
  chips: ReadonlyArray<QuotaChip>,
  hidden: ReadonlyArray<string> = [],
  bar: 'known' | 'all' = 'all',
  dueAt: number | null = null,
  usageHidden: ReadonlyArray<string> = [],
) =>
  AccountStatusMessage.Loaded({
    chips,
    now,
    dueAt,
    thread: '',
    prefs: { order: [], pinned: [], hidden, shortNames: true },
    edits: 0,
    bar,
    off: 'show',
    usageHidden,
  })

/** A read with no answer for `ai-accounts.statusBar`: the bar keeps its own default, `known`. */
const readWithoutSetting = (chips: ReadonlyArray<QuotaChip>) =>
  AccountStatusMessage.Loaded({ chips, now, dueAt: null, thread: '', prefs: { order: [], pinned: [], hidden: [], shortNames: true }, edits: 0 })

const claude = chip({
  id: 'claude-work',
  name: 'ClaudeWork',
  kind: 'claude',
  plan: 'team',
  windows: [{ id: 'five_hour', label: 'Current session', kind: 'session', usedPercent: 95, resetsAt: now + 2 * hour, windowMinutes: 300 }],
  checkedAt: now - 60_000,
})
const mine = chip({
  id: 'codex-work',
  name: 'Codex work',
  windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: 20, resetsAt: now + hour, windowMinutes: 300 }],
  checkedAt: now - 60_000,
})

/** Sixteen accounts and more: the bar folds the chips its one line has no room for into "+N". */
const many: ReadonlyArray<QuotaChip> = Array.from({ length: 20 }, (_, index) =>
  chip({
    id: `codex-${index}`,
    name: `Codex ${index}`,
    windows: [{ id: 'weekly', label: 'Weekly', kind: 'weekly', usedPercent: 10 + index, resetsAt: now + 6 * hour, windowMinutes: 10_080 }],
    checkedAt: now - 60_000,
  }),
)

/** The chips' live read, after `asked` presses and writes that asked for a fresh one. */
const chipsRead = (asked: number) => Subscription.keyOf('accounts', [asked])

/** The chip the cards open from: Codex (existing login) where the read has it, else the first account left in view. */
const openerOf = (chips: ReadonlyArray<QuotaChip>, hidden: ReadonlyArray<string>) =>
  chips.some(each => each.id === 'codex-default') && !hidden.includes('codex-default')
    ? 'codex-default'
    : (chips.find(each => !hidden.includes(each.id))?.id ?? '')

/** The cards' own drag, mounted on their grid while they are open: `RowDrags` reads the press on a card's grip. */
const cardsDrag = DragRows({ row: 'data-account-card', grip: 'data-account-grip' })

/** The cards open on the accounts, every first read answered. */
const openedWith = (chips: ReadonlyArray<QuotaChip>, hidden: ReadonlyArray<string> = [], usageHidden: ReadonlyArray<string> = []) =>
  Effect.map(mounted(), s =>
    s
      .resolve(RefreshAccounts, loaded(chips, hidden, 'all', null, usageHidden))
      .click(Locator.attr('data-account-chip', openerOf(chips, hidden)))
      .resolve(RefreshAccounts, loaded(chips, hidden, 'all', null, usageHidden))
      .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
      // The cards' corner grip: a drag reports one size on release.
      .expectMount(ResizeCards({}))
      .expectMount(cardsDrag)
      .expectMount(cardsDrag),
  )

/** The cards open on three accounts, every first read answered. */
const opened = (hidden: ReadonlyArray<string> = [], usageHidden: ReadonlyArray<string> = []) => openedWith([chip(), claude, mine], hidden, usageHidden)

const mounted = () =>
  Effect.map(HtmlScene.make(AccountStatusNoDeps, {}), s =>
    s
      .subscription(chipsRead(0), loaded([chip()]))
      // The bar's fit-to-width mount (`FitChips`) runs for the bar's whole life: acknowledged, never ended here.
      .expectMount(FitChips({}))
      // The bar the chips sit in: the cards open from its left end.
      .mounted(FindBar, 'page-statusbar')
      .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] })),
  )

describe('the status bar account chips', () => {
  // Owner 2026-12-24: a card showed a number from the day before with nothing on it that said so.
  it.effect('scene: a card whose reading is older than an hour says how old it is, also when every other is as old', () =>
    Effect.gen(function* () {
      const cards = (checkedAt: number) => {
        const chips = [chip({ ...claude, checkedAt }), chip({ ...mine, checkedAt })]
        return Effect.map(mounted(), s =>
          s
            .resolve(RefreshAccounts, loaded(chips))
            .click(Locator.attr('data-account-chip', 'claude-work'))
            .resolve(RefreshAccounts, loaded(chips))
            .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
            .expectMount(ResizeCards({}))
            .expectMount(cardsDrag),
        )
      }
      const old = yield* cards(now - 2 * hour)
      old.expect(Locator.attr('data-account-card', 'claude-work')).toHaveText(/Updated 2h/)
      old.expect(Locator.attr('data-account-card', 'codex-work')).toHaveText(/Updated 2h/)
      const recent = yield* cards(now - 60_000)
      recent.expect(Locator.attr('data-part', 'account-updated')).toBeAbsent()
    }),
  )

  // Owner 2026-12-17: a turned-off account's card read "In use by this thread · Updated 13h ago"; refresh skips it.
  it('an account the thread last routed to reads in use only while it is on', () => {
    const routed = [{ account: 'claude-r' }]
    assert.isTrue(inUseBy({ account: { id: 'claude-r', enabled: true }, routed }))
    assert.isFalse(inUseBy({ account: { id: 'claude-r', enabled: false }, routed }))
    assert.isFalse(inUseBy({ account: { id: 'claude-w', enabled: true }, routed }))
    const stoodIn = [{ account: 'claude-r', standIn: 'claude-w' }]
    assert.isTrue(inUseBy({ account: { id: 'claude-w', enabled: true }, routed: stoodIn }), 'the stand-in is the one in use')
    assert.isFalse(inUseBy({ account: { id: 'claude-r', enabled: true }, routed: stoodIn }))
  })

  // Owner 2026-12-11: DSH's usage popover is resizable from its corner; ours had one fixed size.
  it.effect('scene: the cards keep the size their corner grip was dragged or nudged to, saved with the chip preferences', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.mounted(ResizeCards({}), { width: 620, height: 480 })
        .expectHas(SavePrefs.make({ prefs: { order: [], pinned: [], hidden: [], shortNames: true, size: { width: 620, height: 480 } } }))
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(1), loaded([chip(), claude, mine]))
        .expect(Locator.attr('data-part', 'account-cards'))
        .toHaveAttribute('style', /width:\s?min\(620px.*height:\s?min\(480px/)
        .keydown(Locator.attr('data-part', 'account-cards-grip'), 'ArrowRight')
        .expectHas(SavePrefs.make({ prefs: { order: [], pinned: [], hidden: [], shortNames: true, size: { width: 636, height: 480 } } }))
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(2), loaded([chip(), claude, mine]))
    }),
  )

  // Owner 2026-12-11: disabling or removing an account in the AI accounts panel left the chips stale until the minute tick.
  it.effect('scene: a write to an account or to the bar settings, anywhere, reads the chips again at once', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(RefreshAccounts, loaded([chip()]))
        .subscription(chipsRead(0), loaded([]))
        .expect(Locator.attr('data-account-chip', 'codex-default'))
        .toBeAbsent()
    }),
  )

  it.effect('story: only a different thread at subscription asks for another read', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded([chip()]))
      s.resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
      s.resolve(RefreshAccounts, loaded([chip()]))
      s.subscription('focused', AccountStatusMessage.Followed({ thread: '' }))
      assert.strictEqual(s.model.asked, 0)
      s.subscription('focused', AccountStatusMessage.Followed({ thread: 'thread-2' }))
      assert.strictEqual(s.model.asked, 1)
      s.subscription(chipsRead(1), loaded([chip()]))
    }),
  )

  // Idle 5 min on 0f3a73ee: 7 accounts.refresh, 4 of them re-reading nothing yet sending the whole list back.
  it.effect('scene: a minute tick asks accounts.refresh only once the server says a reading is due', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      const dueAt = now + 4 * 60_000
      s.resolve(RefreshAccounts, loaded([chip()], [], 'all', dueAt))
        .subscription('tick', AccountStatusMessage.Ticked({ now: now + 60_000 }))
        .expectNone()
        .subscription('shown', AccountStatusMessage.Ticked({ now: dueAt - 1 }))
        .expectNone()
        .subscription('tick', AccountStatusMessage.Ticked({ now: dueAt }))
        .expectHas(RefreshAccounts.make({ edits: 0 }))
        .resolve(RefreshAccounts, loaded([chip()]))
        .subscription('tick', AccountStatusMessage.Ticked({ now: dueAt + 60 * 60_000 }))
        .expectNone()
    }),
  )

  it.effect('scene: mounting asks accounts.refresh for the stale readings, and the chips draw the list meanwhile', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.expectHas(RefreshAccounts.make({ edits: 0 }))
        .expect(Locator.attr('data-account-chip', 'codex-default'))
        .toExist()
        .resolve(
          RefreshAccounts,
          loaded([chip({ windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: 12, resetsAt: now + hour, windowMinutes: 300 }] })]),
        )
        .expect(Locator.attr('data-part', 'account-words'))
        .toHaveText('88%')
    }),
  )

  // Owner 2026-12-22 (bt4f6st0): the popover read both lanes while the bar's chip said "M1 0% · 9d 12h" — the spent
  // lane's percent, because a spent window outranked the lane that still had room. The bar shows what the Vibe & Studio
  // allowance has left, with its own reset, and says `limit` only once every lane the reading names is spent.
  it.effect('scene: a chip whose API credit is spent shows the Vibe allowance and its reset, and limit once both are spent', () =>
    Effect.gen(function* () {
      const resetsAt = now + 9 * day + 12 * hour
      const api = { id: 'api-credit', label: 'API credit', kind: 'monthly' as const, usedPercent: 100, resetsAt, windowMinutes: null, gates: ['mistral/*'] }
      const vibe = {
        id: 'vibe-studio',
        label: 'Vibe & Studio allowance',
        kind: 'other' as const,
        usedPercent: 40.88,
        resetsAt,
        windowMinutes: null,
        gates: ['vibe'],
      }
      const mistral = (windows: ReadonlyArray<QuotaChip['windows'][number]>) =>
        chip({ id: 'mistral-1', name: 'Mistral 1', kind: 'api', provider: 'mistral', plan: null, windows, checkedAt: now - hour })
      /** A fresh mount, whose one pending read answers with `chips`: each resolve needs its own running read. */
      const shown = (chips: ReadonlyArray<QuotaChip>) => Effect.map(mounted(), s => s.resolve(RefreshAccounts, loaded(chips)))

      // 59 % of the Vibe & Studio allowance is left: the chip says that, with the window's own reset, not `0%`.
      const oneLaneSpent = yield* shown([mistral([api, vibe])])
      oneLaneSpent
        .expect(Locator.attr('data-part', 'account-words'))
        .toHaveText('59%')
        .expect(Locator.attr('data-part', 'account-reset'))
        .toHaveText('· 9d 12h')
        .expect(Locator.attr('data-part', 'account-meter'))
        .toExist()
        .expect(Locator.attr('data-account-chip', 'mistral-1'))
        .toHaveAttribute('data-tone', 'ok')
        // The cards keep both lanes: the spent one is named there, the bar carries the usable one.
        .click(Locator.attr('data-account-chip', 'mistral-1'))
        .expectHas(RefreshAccounts.make({ edits: 0 }))
        .resolve(RefreshAccounts, loaded([mistral([api, vibe])]))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expectMount(ResizeCards({}))
        .expectMount(cardsDrag)
        .expect(Locator.attr('data-account-window', 'api-credit'))
        .toExist()
        .expect(Locator.attr('data-account-window', 'vibe-studio'))
        .toExist()

      // Every lane spent: the account itself is out, and only then does the bar say `limit`.
      const bothSpent = yield* shown([mistral([api, { ...vibe, usedPercent: 100 }])])
      bothSpent
        .expect(Locator.attr('data-part', 'account-words'))
        .toHaveText('limit')
        .expect(Locator.attr('data-account-chip', 'mistral-1'))
        .toHaveAttribute('data-tone', 'critical')
    }),
  )

  it.effect('scene: a reading whose windows all reset since says nothing, never "limit"', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(RefreshAccounts, loaded([chip()]))
        .expect(Locator.attr('data-part', 'account-words'))
        .toHaveText('')
        .expect(Locator.attr('data-account-chip', 'codex-default'))
        .toHaveAttribute('data-tone', 'ok')
    }),
  )

  it.effect('scene: a chip with no known percentage draws its badge and its word alone, never an empty bar', () =>
    Effect.gen(function* () {
      const live = { id: 'primary', label: 'Session', kind: 'session' as const, usedPercent: 12, resetsAt: now + hour, windowMinutes: 300 }
      /** A fresh mount, whose one pending read answers with `over`: each resolve needs its own running read. */
      const shown = (over: Partial<QuotaChip>) => Effect.map(mounted(), s => s.resolve(RefreshAccounts, loaded([chip(over)])))
      // Unreported: no reading at all, so no track and no dash.
      const unreported = yield* shown({ windows: [] })
      unreported
        .expect(Locator.attr('data-account-chip', 'codex-default'))
        .toHaveText(/^CO/u)
        .expect(Locator.attr('data-part', 'account-words'))
        .toHaveText('?')
        .expect(Locator.attr('data-part', 'account-meter'))
        .toBeAbsent()
      // Signed out: its word is the next step.
      const signedOut = yield* shown({ windows: [], signedOut: true })
      signedOut.expect(Locator.attr('data-part', 'account-words')).toHaveText('sign in').expect(Locator.attr('data-part', 'account-meter')).toBeAbsent()
      // Off: the word stays, and its known window draws no bar either.
      const off = yield* shown({ enabled: false, windows: [live] })
      off.expect(Locator.attr('data-part', 'account-words')).toHaveText('off').expect(Locator.attr('data-part', 'account-meter')).toBeAbsent()
      // A known percentage keeps its meter and its number.
      const known = yield* shown({ windows: [live] })
      known.expect(Locator.attr('data-part', 'account-words')).toHaveText('88%').expect(Locator.attr('data-part', 'account-meter')).toExist()
    }),
  )

  it.effect('scene: opening the cards re-reads stale accounts; a card with reset windows shows no limit badge', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(RefreshAccounts, loaded([chip()]))
        .click(Locator.attr('data-account-chip', 'codex-default'))
        .expectHas(RefreshAccounts.make({ edits: 0 }))
        .resolve(RefreshAccounts, loaded([chip()]))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expectMount(ResizeCards({}))
        .expectMount(cardsDrag)
        .expect(Locator.attr('data-part', 'account-limit'))
        .toBeAbsent()
        .expect(Locator.attr('data-account-window', 'primary'))
        .toHaveText(/Session.*Reset/)
    }),
  )

  // Council round 2: the card said "Sign in again" in its title and again in the line under it.
  it.effect('scene: a card with nothing to read says "Sign in again" once and keeps the line to the command', () =>
    Effect.gen(function* () {
      const out = chip({ id: 'codex-out', name: 'Codex signed out', windows: [], signedOut: true })
      const s = yield* mounted()
      s.resolve(RefreshAccounts, loaded([out]))
        .click(Locator.attr('data-account-chip', 'codex-out'))
        .resolve(RefreshAccounts, loaded([out]))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expectMount(ResizeCards({}))
        .expectMount(cardsDrag)
        .expect(Locator.text('Sign in again'))
        .toHaveCount(1)
        .expect(Locator.attr('data-part', 'account-unread'))
        .toHaveText(/^Sign in againRun `notre accounts sign-in` for this account\.$/u)
    }),
  )

  // QA rerun 2026-12-12 N6: `Codex (existing login)` read `CEL`, initials of a note rather than of the account, and cut the
  // 390 px meter to `CEL ▪`. A parenthesised note is left out, and a one-word name keeps two letters, never one.
  it.effect('scene: a chip names the account by its initials, punctuation and a parenthesised note left out', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(
        RefreshAccounts,
        loaded([chip(), chip({ id: 'claude-mine', name: 'Claude Mine', kind: 'claude' }), chip({ id: 'copilot', name: 'Copilot', kind: 'copilot' })]),
      )
        .expect(Locator.attr('data-account-chip', 'codex-default'))
        .toHaveText(/^CO(?![A-Z\d])/u)
        .expect(Locator.attr('data-account-chip', 'claude-mine'))
        .toHaveText(/^CM(?![A-Z\d])/u)
        .expect(Locator.attr('data-account-chip', 'copilot'))
        .toHaveText(/^CO2/u)
    }),
  )

  // QA 2026-12-12 #6: `Claude R` and `Claude R2` both drew `CR`, so the bar showed `CR 52%` twice.
  it.effect('scene: two accounts never share a short name: a trailing number stays, a tie takes the next number', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(
        RefreshAccounts,
        loaded([
          chip({ id: 'claude-r', name: 'Claude R', kind: 'claude' }),
          chip({ id: 'claude-r2', name: 'Claude R2', kind: 'claude' }),
          chip({ id: 'claude-rx', name: 'Claude-R', kind: 'claude' }),
        ]),
      )
        .expect(Locator.attr('data-account-chip', 'claude-r'))
        .toHaveText(/^CR(?!\d)/u)
        .expect(Locator.attr('data-account-chip', 'claude-r2'))
        .toHaveText(/^CR2/u)
        .expect(Locator.attr('data-account-chip', 'claude-rx'))
        .toHaveText(/^CR3/u)
    }),
  )

  it.effect('scene: the provider filter shows every provider with an account, and narrows the cards to one', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-account-provider', 'all'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-account-provider', 'claude'))
        .toHaveAttribute('aria-label', 'Claude')
        .expect(Locator.attr('data-account-provider', 'claude'))
        .toHaveAttribute('data-tip', 'Claude')
        .expect(Locator.attr('data-account-card', 'claude-work'))
        .toExist()
        .click(Locator.attr('data-account-provider', 'codex'))
        .expect(Locator.attr('data-account-card', 'claude-work'))
        .toBeAbsent()
        .expect(Locator.attr('data-account-card', 'codex-work'))
        .toExist()
    }),
  )

  it.effect('scene: Refresh re-reads the stale accounts, and the switch turns an account off at once', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-part', 'account-refresh'))
        .expectHas(RefreshAccounts.make({ edits: 0 }))
        .expect(Locator.attr('data-part', 'account-refresh'))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(RefreshAccounts, loaded([chip(), claude, mine]))
        .click(Locator.attr('data-account-enable', 'codex-work'))
        .expectHas(SetEnabled.make({ account: 'codex-work', enabled: false }))
        .expect(Locator.attr('data-account-enable', 'codex-work'))
        .toHaveAttribute('aria-checked', 'false')
        .resolve(SetEnabled, AccountStatusMessage.Refreshed())
        .subscription(chipsRead(1), loaded([chip(), claude, { ...mine, enabled: false }]))
    }),
  )

  // Owner 2026-12-21: Budgets left Settings for its own rail panel; a card's Budgets link still opened Settings.
  it.effect("scene: a card's Budgets link opens the Budgets panel", () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(RefreshAccounts, loaded([chip(), claude, mine]))
        .click(Locator.attr('data-account-chip', 'codex-default'))
        .resolve(RefreshAccounts, loaded([chip(), claude, mine]))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [{ account: 'codex-default', words: 'Keeps 10% of Weekly', exhausted: false }] }))
        .expectMount(ResizeCards({}))
        .expectMount(cardsDrag)
        .click(Locator.attr('data-part', 'account-budgets'))
        .emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'budgets' } }))
    }),
  )

  it.effect('scene: accounts hidden by the person fold into "N hidden", and Show brings one back', () =>
    Effect.gen(function* () {
      const s = yield* opened(['codex-default'])
      s.expect(Locator.attr('data-account-card', 'codex-default'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-hidden-list'))
        .toHaveText(/1 hidden/)
        .click(Locator.text('1 hidden'))
        .click(Locator.attr('data-account-show', 'codex-default'))
        .expectHas(SavePrefs.make({ prefs: { order: [], pinned: [], hidden: [], shortNames: true } }))
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(1), loaded([chip(), claude, mine]))
        .expect(Locator.attr('data-account-card', 'codex-default'))
        .toExist()
    }),
  )

  it.effect('story: a read that started before a chip menu pick keeps the pick, so the next pick saves both', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded([chip()]))
      s.resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
      const pick = (value: string) => {
        s.send(AccountStatusMessage.OpenedChipMenu({ account: 'codex-default' }))
        s.send(AccountStatusMessage.PickedChipAction({ value }))
        return s.send(AccountStatusMessage.SettledChipMenu({ open: false }))
      }
      pick('short-names')
        .expectHas(SavePrefs.make({ prefs: { order: [], pinned: [], hidden: [], shortNames: false } }))
        .keepPending(SavePrefs)
      // The refresh the mount asked for read the preferences before the pick, and answers after it.
      s.resolve(RefreshAccounts, loaded([chip()]))
      assert.isFalse(s.model.prefs.shortNames)
      pick('pin').expectHas(SavePrefs.make({ prefs: { order: [], pinned: ['codex-default'], hidden: [], shortNames: false } }))
      s.resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
      s.resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
      s.subscription(chipsRead(2), loaded([chip()]))
      assert.deepStrictEqual(s.model.prefs, { order: [], pinned: ['codex-default'], hidden: [], shortNames: false })
    }),
  )

  it.effect('story: a read between two saves answers with the first one, and the second choice stays', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded([chip()]))
      s.resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
      s.resolve(RefreshAccounts, loaded([chip()]))
      const pick = (value: string) => {
        s.send(AccountStatusMessage.OpenedChipMenu({ account: 'codex-default' }))
        s.send(AccountStatusMessage.PickedChipAction({ value }))
        return s.send(AccountStatusMessage.SettledChipMenu({ open: false }))
      }
      const first = { order: [], pinned: ['codex-default'], hidden: [], shortNames: true }
      const both = { ...first, shortNames: false }
      pick('pin').keepPending(SavePrefs)
      pick('short-names')
        .expectHas(SavePrefs.make({ prefs: both }))
        .keepPending(SavePrefs)
      // The first write is stored and the chips read again while the second one still waits its turn.
      s.resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
      const edits = s.model.prefsEdits
      s.subscription(chipsRead(1), AccountStatusMessage.Loaded({ chips: [chip()], now, dueAt: null, thread: '', prefs: first, edits }))
      assert.deepStrictEqual(s.model.prefs, both)
      s.resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
      // Nothing waits any more: what the server stores is what the bar shows.
      const stored = { ...both, hidden: ['codex-work'] }
      s.subscription(chipsRead(2), AccountStatusMessage.Loaded({ chips: [chip()], now, dueAt: null, thread: '', prefs: stored, edits: s.model.prefsEdits }))
      assert.deepStrictEqual(s.model.prefs, stored)
    }),
  )

  it('the chip preferences are written one after the other, so the last choice is the one kept', () => {
    assert.strictEqual(SavePrefs.mode, 'queue')
  })

  it.effect('scene: 20 accounts stay on one line: the chips that do not fit fold into "+N", whose popover lists them', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      // The bar measured room for four chips: its `FitChips` mount ends with that count.
      s.subscription(chipsRead(0), loaded(many))
        .resolve(RefreshAccounts, loaded(many))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .mounted(FitChips, { shown: 4, of: 20 })
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-account-chip'))
        .toHaveCount(4)
        .expect(Locator.attr('data-account-chip', 'codex-0'))
        .toExist()
        .expect(Locator.attr('data-account-chip', 'codex-4'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toHaveText('+16')
        .click(Locator.attr('data-part', 'account-overflow'))
        .expect(Locator.attr('data-part', 'account-overflow-list'))
        .toExist()
        .expect(Locator.attr('data-account-overflow-row'))
        .toHaveCount(16)
    }),
  )

  it.effect('scene: the "+N" chip says there is no room in the bar, and its list starts with that line', () =>
    Effect.gen(function* () {
      const chips = many.slice(0, 6)
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded(chips, [], 'all'))
        .resolve(RefreshAccounts, loaded(chips, [], 'all'))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .mounted(FitChips, { shown: 1, of: 6 })
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toHaveAttribute('aria-label', '5 more accounts, no room in the bar')
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toHaveAttribute('data-tip', '5 more accounts, no room in the bar')
        .click(Locator.attr('data-part', 'account-overflow'))
        .expect(Locator.attr('data-part', 'account-overflow-note'))
        .toHaveText('No room in the bar')
        .expect(Locator.attr('data-part', 'account-overflow-list'))
        .toHaveText(/^No room in the bar/u)
        .expect(Locator.attr('data-account-overflow-row'))
        .toHaveCount(5)
    }),
  )

  it.effect('scene: the "+N" chip says one more account has no room in the bar', () =>
    Effect.gen(function* () {
      const chips = many.slice(0, 2)
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded(chips, [], 'all'))
        .resolve(RefreshAccounts, loaded(chips, [], 'all'))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .mounted(FitChips, { shown: 1, of: 2 })
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toHaveAttribute('aria-label', '1 more account, no room in the bar')
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toHaveAttribute('data-tip', '1 more account, no room in the bar')
    }),
  )

  const atLimit = (id: string, name: string) =>
    chip({
      id,
      name,
      windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: 100, resetsAt: now + hour, windowMinutes: 300 }],
      checkedAt: now - 60_000,
    })
  const withRoom = (id: string, used: number) =>
    chip({
      id,
      name: `Room ${id}`,
      windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: used, resetsAt: now + hour, windowMinutes: 300 }],
      checkedAt: now - 60_000,
    })

  it.effect('scene: with room for three of five, the accounts with quota left draw and those at their limit fold', () =>
    Effect.gen(function* () {
      const chips = [atLimit('limit-a', 'Limit A'), atLimit('limit-b', 'Limit B'), withRoom('room-a', 20), withRoom('room-b', 40), withRoom('room-c', 60)]
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded(chips, [], 'all'))
        .resolve(RefreshAccounts, loaded(chips, [], 'all'))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .mounted(FitChips, { shown: 3, of: 5 })
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-account-chip'))
        .toHaveCount(3)
        .expect(Locator.attr('data-account-chip', 'room-a'))
        .toExist()
        .expect(Locator.attr('data-account-chip', 'room-b'))
        .toExist()
        .expect(Locator.attr('data-account-chip', 'room-c'))
        .toExist()
        .expect(Locator.attr('data-account-chip', 'limit-a'))
        .toBeAbsent()
        .expect(Locator.attr('data-account-chip', 'limit-b'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toHaveText('+2')
        .click(Locator.attr('data-part', 'account-overflow'))
        .expect(Locator.attr('data-account-overflow-row', 'limit-a'))
        .toExist()
        .expect(Locator.attr('data-account-overflow-row', 'limit-b'))
        .toExist()
    }),
  )

  it.effect('scene: a pinned account at its limit is drawn first, even with room for only three of five', () =>
    Effect.gen(function* () {
      const chips = [atLimit('limit-a', 'Pinned Limit'), atLimit('limit-b', 'Limit B'), withRoom('room-a', 20), withRoom('room-b', 40), withRoom('room-c', 60)]
      const reading = AccountStatusMessage.Loaded({
        chips,
        now,
        dueAt: null,
        thread: '',
        prefs: { order: [], pinned: ['limit-a'], hidden: [], shortNames: true },
        edits: 0,
        bar: 'all',
        off: 'show',
      })
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), reading)
        .resolve(RefreshAccounts, reading)
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .mounted(FitChips, { shown: 3, of: 5 })
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'account-status'))
        .toHaveText(/^PLlimit/u)
        .expect(Locator.attr('data-account-chip'))
        .toHaveCount(3)
        .expect(Locator.attr('data-account-chip', 'limit-a'))
        .toExist()
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toHaveText('+2')
    }),
  )

  it.effect('scene: a chip added after the bar measured fewer chips is drawn, not folded into "+1"', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      // The bar measured the one chip it had, then a second account is switched on.
      s.subscription(chipsRead(0), loaded([mine]))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .mounted(FitChips, { shown: 1, of: 1 })
        .resolve(RefreshAccounts, loaded([mine, chip()]))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-account-chip'))
        .toHaveCount(2)
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toBeAbsent()
    }),
  )

  it.effect(
    'scene: by default (no ai-accounts.statusBar answer) an account whose quota is unknown stays off the bar, and a signed-out one keeps its "sign in" chip',
    () =>
      Effect.gen(function* () {
        const never = chip({ id: 'codex-never', name: 'Codex never read', windows: [], checkedAt: null })
        const signedOut = chip({ id: 'codex-out', name: 'Codex signed out', windows: [], signedOut: true })
        const unknown = chip({ id: 'codex-shot', name: 'Codex stale' })
        const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
        s.subscription(chipsRead(0), readWithoutSetting([unknown, never, signedOut]))
          .resolve(RefreshAccounts, readWithoutSetting([unknown, never, signedOut]))
          .expectMount(FitChips({}))
          .mounted(FindBar, 'page-statusbar')
          .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
          // `unknown`'s windows all reset since and `never` has none: both read nothing.
          .expect(Locator.attr('data-account-chip', 'codex-shot'))
          .toBeAbsent()
          .expect(Locator.attr('data-account-chip', 'codex-never'))
          .toBeAbsent()
          .expect(Locator.attr('data-account-chip', 'codex-out'))
          .toHaveText(/sign in/)
      }),
  )

  it.effect('scene: ai-accounts.statusBar set to "all" draws every account, the ones that read nothing included', () =>
    Effect.gen(function* () {
      const never = chip({ id: 'codex-never', name: 'Codex never read', windows: [], checkedAt: null })
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded([mine, never], [], 'all'))
        .resolve(RefreshAccounts, loaded([mine, never], [], 'all'))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-account-chip', 'codex-never'))
        .toHaveText(/^CNR/u)
        .expect(Locator.attr('data-account-chip', 'codex-work'))
        .toHaveText(/80%/)
    }),
  )

  const off = chip({ id: 'codex-off', name: 'Codex off', enabled: false, windows: mine.windows, checkedAt: now - 60_000 })
  const out = chip({ id: 'codex-out', name: 'Codex out', windows: [], signedOut: true })
  const low = chip({
    id: 'codex-low',
    name: 'Codex low',
    windows: [{ ...mine.windows[0]!, usedPercent: 95 }],
    checkedAt: now - 60_000,
  })

  // Owner 2026-12-17: "CO off", "CR off", "CV off"… filled the bar with accounts nothing can route to.
  it.effect('scene: by default (no ai-accounts.statusBarOff answer) an account turned off has no chip, yet keeps its card', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), readWithoutSetting([off, mine]))
        .resolve(RefreshAccounts, readWithoutSetting([off, mine]))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-account-chip', 'codex-off'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toBeAbsent()
        .click(Locator.attr('data-account-chip', 'codex-work'))
        .resolve(RefreshAccounts, readWithoutSetting([off, mine]))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expectMount(ResizeCards({}))
        .expectMount(cardsDrag)
        .expect(Locator.attr('data-account-card', 'codex-off'))
        .toHaveAttribute('data-disabled', '')
    }),
  )

  it.effect('scene: chips with the most quota left come first, then signed-out, and off accounts last, whatever the list order', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded([off, out, low, mine], [], 'all'))
        .resolve(RefreshAccounts, loaded([off, out, low, mine], [], 'all'))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'account-status'))
        .toHaveText(/80%.*5%.*sign in.*off/su)
    }),
  )

  it.effect('scene: off accounts fold into "+N" before any account with a reading', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded([off, out, low, mine], [], 'all'))
        .resolve(RefreshAccounts, loaded([off, out, low, mine], [], 'all'))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .mounted(FitChips, { shown: 2, of: 4 })
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-account-chip', 'codex-low'))
        .toExist()
        .expect(Locator.attr('data-account-chip', 'codex-work'))
        .toExist()
        .expect(Locator.attr('data-account-chip', 'codex-off'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-overflow'))
        .toHaveText('+2')
    }),
  )

  it.effect('scene: a pinned off account stays first', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      const pinned = AccountStatusMessage.Loaded({
        chips: [off, out, low, mine],
        now,
        dueAt: null,
        thread: '',
        prefs: { order: [], pinned: ['codex-off'], hidden: [], shortNames: true },
        edits: 0,
        bar: 'all',
        off: 'show',
      })
      s.subscription(chipsRead(0), pinned)
        .resolve(RefreshAccounts, pinned)
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'account-status'))
        .toHaveText(/off.*5%/su)
    }),
  )

  it.effect('scene: a right click on a card opens its account menu, with copy and hide, and the cards stay open', () =>
    Effect.gen(function* () {
      const both = [chip({ launchCommand: 'CODEX_HOME=/profiles/codex codex', profileDir: '/profiles/codex' }), claude, mine]
      const s = yield* openedWith(both)
      const icons = {
        rename: 'pencil',
        check: 'refresh',
        usage: 'chart',
        'copy-command': 'terminal',
        'copy-folder': 'folder',
        hide: 'eyeOff',
        remove: 'trash',
      } as const
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu', { x: 12, y: 34 })
        .expect(Locator.attr('data-account-card-menu-for', 'codex-default'))
        .toExist()
        .expect(Locator.attr('data-part', 'account-cards'))
        .toExist()
        .expect(Locator.attr('data-account-card-menu-for', 'codex-default'))
        .toHaveText(/Rename account.*Check again.*Show usage.*Copy CLI command.*Copy folder path.*Hide from this list.*Remove profile…/su)
      for (const [value, icon] of Object.entries(icons)) {
        s.expect(Locator.attr('data-menu-item', value)).toExist()
        s.expect(Locator.inside(Locator.attr('data-menu-item', value), Locator.attr('data-menu-icon', icon))).toExist()
      }
    }),
  )

  it.effect('scene: a card’s ⋯ button opens the same menu', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-account-card-menu', 'codex-default'))
        .expect(Locator.attr('data-account-card-menu-for', 'codex-default'))
        .toExist()
        .expect(Locator.attr('data-menu-item', 'rename'))
        .toExist()
        .expect(Locator.attr('data-menu-item', 'hide'))
        .toExist()
        .expect(Locator.attr('data-menu-item', 'catalog'))
        .toBeAbsent()
        // The spent card stands alone in its group, so it draws both moves and neither can run.
        .expect(Locator.attr('data-menu-item', 'earlier'))
        .toHaveAttribute('data-disabled', '')
        .expect(Locator.attr('data-menu-item', 'later'))
        .toHaveAttribute('data-disabled', '')
    }),
  )

  it.effect('scene: Hide from this list hides the card, saves `ai-accounts.usageHidden`, and says how many are hidden', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'hide' }))
        .subscription('tick', AccountStatusMessage.SettledCardMenu({ open: false }))
        .expectExact(
          SaveUsageHidden.make({
            accounts: ['codex-default'],
            undo: { name: 'Codex (existing login)', enabled: true, accounts: [] },
          }),
          HtmlCommand.Focus,
        )
        .expect(Locator.attr('data-account-card', 'codex-default'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-hidden-list'))
        .toHaveText(/1 hidden/)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveUsageHidden, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(1), loaded([chip(), claude, mine], [], 'all', null, ['codex-default']))
    }),
  )

  it.effect('scene: a hidden account in use reads in the bottom line and keeps no card', () =>
    Effect.gen(function* () {
      const used = chip({ inUse: true })
      const s = yield* openedWith([used, claude, mine], [], ['codex-default'])
      s.expect(Locator.attr('data-account-card', 'codex-default'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-hidden-list'))
        .toHaveText(/1 hidden · 1 used by this thread/)
    }),
  )

  it.effect('scene: Show takes an account out of both lists, saving only what changed', () =>
    Effect.gen(function* () {
      const s = yield* openedWith([chip(), claude, mine], [], ['codex-default'])
      s.click(Locator.text('1 hidden'))
        .click(Locator.attr('data-account-show', 'codex-default'))
        .expectExact(SaveUsageHidden.make({ accounts: [], undo: null }))
        .expect(Locator.attr('data-account-card', 'codex-default'))
        .toExist()
        .resolve(SaveUsageHidden, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(1), loaded([chip(), claude, mine]))
    }),
  )

  it.effect('scene: Show all empties both hidden lists', () =>
    Effect.gen(function* () {
      const s = yield* openedWith([chip(), claude, mine], ['codex-default'], ['claude-work'])
      s.expect(Locator.attr('data-part', 'account-hidden-list'))
        .toHaveText(/2 hidden/)
        .click(Locator.text('2 hidden'))
        .click(Locator.attr('data-part', 'account-show-all'))
        .expectExact(SavePrefs.make({ prefs: { order: [], pinned: [], hidden: [], shortNames: true } }), SaveUsageHidden.make({ accounts: [], undo: null }))
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .resolve(SaveUsageHidden, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(2), loaded([chip(), claude, mine]))
    }),
  )

  it.effect('scene: Show usage closes the cards and opens the account’s usage panel', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'usage' }))
        .emitted(IslandEvents.OpenPanel({ kind: 'usage', params: { account: 'codex-default' } }))
        .expect(Locator.attr('data-part', 'account-cards'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: rename in place saves a changed name on Enter, and Escape cancels it without closing the cards', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'rename' }))
        .expect(Locator.attr('data-rename', 'codex-default'))
        .toExist()
        .type(Locator.attr('data-rename', 'codex-default'), 'Codex renamed')
        .keydown(Locator.attr('data-rename', 'codex-default'), 'Enter')
        .expectExact(RenameAccount.make({ account: 'codex-default', displayName: 'Codex renamed' }))
        .resolve(RenameAccount, AccountStatusMessage.Refreshed())
        .subscription(chipsRead(1), loaded([chip(), claude, mine]))
      const other = yield* opened()
      other
        .fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'rename' }))
        .type(Locator.attr('data-rename', 'codex-default'), 'Nope')
        .keydown(Locator.attr('data-rename', 'codex-default'), 'Escape')
        .expectExact()
        .expect(Locator.attr('data-rename', 'codex-default'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-cards'))
        .toExist()
    }),
  )

  it.effect('scene: opening another card menu applies a Hide still waiting to settle', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'hide' }))
        .fire(Locator.attr('data-account-card', 'claude-work'), 'contextmenu')
        .expectExact(
          SaveUsageHidden.make({
            accounts: ['codex-default'],
            undo: { name: 'Codex (existing login)', enabled: true, accounts: [] },
          }),
        )
        .expect(Locator.attr('data-account-card', 'codex-default'))
        .toBeAbsent()
        .expect(Locator.attr('data-account-card-menu-for', 'claude-work'))
        .toExist()
        .subscription('tick', AccountStatusMessage.ClosedCardMenu())
        .subscription('tick', AccountStatusMessage.SettledCardMenu({ open: false }))
        .resolve(SaveUsageHidden, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(1), loaded([chip(), claude, mine], [], 'all', null, ['codex-default']))
    }),
  )

  // Escape closes an open card menu first; the cards close on the next Escape, or on an outside press with the menu open.
  // The cards' Popover emits its own RequestedClose, as a person's Escape does; the view maps it.
  it.effect('scene: Escape closes the open card menu first, then the cards', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .expect(Locator.attr('data-account-card-menu-for', 'codex-default'))
        .toExist()
        .childEmit(Popover, 'account-cards', PopoverEvents.RequestedClose({ reason: 'escape-key' }))
        .childEmit(Menu, 'account-card-menu', MenuEvents.Settled({ open: false }))
        .expect(Locator.attr('data-account-card-menu-for', 'codex-default'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-cards'))
        .toExist()
        .childEmit(Popover, 'account-cards', PopoverEvents.RequestedClose({ reason: 'escape-key' }))
        .expect(Locator.attr('data-part', 'account-cards'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an outside press with the card menu open closes the cards and the menu', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .expect(Locator.attr('data-account-card-menu-for', 'codex-default'))
        .toExist()
        .childEmit(Popover, 'account-cards', PopoverEvents.RequestedClose({ reason: 'outside-press' }))
        .expect(Locator.attr('data-part', 'account-cards'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a hide picked just before the cards close is saved once', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'hide' }))
        .subscription('tick', AccountStatusMessage.ClosedCards())
        .expectExact(
          SaveUsageHidden.make({
            accounts: ['codex-default'],
            undo: { name: 'Codex (existing login)', enabled: true, accounts: [] },
          }),
        )
        .subscription('tick', AccountStatusMessage.SettledCardMenu({ open: false }))
        .expectExact(
          SaveUsageHidden.make({
            accounts: ['codex-default'],
            undo: { name: 'Codex (existing login)', enabled: true, accounts: [] },
          }),
        )
        .resolve(SaveUsageHidden, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(1), loaded([chip(), claude, mine], [], 'all', null, ['codex-default']))
    }),
  )

  it.effect('scene: a read that started before a hide does not bring the card back', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'hide' }))
        .subscription('tick', AccountStatusMessage.SettledCardMenu({ open: false }))
        .expectHas(SaveUsageHidden.make({ accounts: ['codex-default'], undo: { name: 'Codex (existing login)', enabled: true, accounts: [] } }))
        .expectHas(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })
        .subscription(chipsRead(0), loaded([chip(), claude, mine]))
        .expect(Locator.attr('data-account-card', 'codex-default'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-hidden-list'))
        .toHaveText(/1 hidden/)
        .resolve(SaveUsageHidden, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(1), loaded([chip(), claude, mine], [], 'all', null, ['codex-default']))
    }),
  )

  it.effect('scene: a card menu keeps its rows while it closes, until it settles', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'check' }))
        .expect(Locator.attr('data-account-card-menu-for', 'codex-default'))
        .toExist()
        .expect(Locator.attr('data-account-card-menu-for', 'codex-default'))
        .toHaveText(/Rename account.*Checking….*Show usage/u)
        .resolve(CheckAccount, AccountStatusMessage.Refreshed())
        .subscription(chipsRead(1), loaded([chip(), claude, mine]))
    }),
  )

  it.effect('scene: Show all with a provider chosen leaves the other provider’s hidden account hidden', () =>
    Effect.gen(function* () {
      const side = chip({ id: 'claude-side', name: 'Claude Side', kind: 'claude', windows: claude.windows, checkedAt: claude.checkedAt })
      const s = yield* openedWith([chip(), claude, side, mine], [], ['codex-default', 'claude-work', 'claude-side'])
      s.click(Locator.attr('data-account-provider', 'claude'))
        .expect(Locator.attr('data-part', 'account-hidden-list'))
        .toHaveText(/2 hidden/)
        .click(Locator.text('2 hidden'))
        .click(Locator.attr('data-part', 'account-show-all'))
        .expectExact(SaveUsageHidden.make({ accounts: ['codex-default'], undo: null }))
        .click(Locator.attr('data-account-provider', 'all'))
        .expect(Locator.attr('data-account-card', 'codex-default'))
        .toBeAbsent()
        .expect(Locator.attr('data-account-card', 'claude-work'))
        .toExist()
        .expect(Locator.attr('data-part', 'account-hidden-list'))
        .toHaveText(/1 hidden/)
        .resolve(SaveUsageHidden, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(1), loaded([chip(), claude, side, mine], [], 'all', null, ['codex-default']))
    }),
  )

  it.effect('scene: Move left is disabled on the first live chip after a pinned one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      const pinned = AccountStatusMessage.Loaded({
        chips: [off, out, low, mine],
        now,
        dueAt: null,
        thread: '',
        prefs: { order: [], pinned: ['codex-off'], hidden: [], shortNames: true },
        edits: 0,
        bar: 'all',
        off: 'show',
      })
      s.subscription(chipsRead(0), pinned)
        .resolve(RefreshAccounts, pinned)
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .fire(Locator.attr('data-account-chip', 'codex-work'), 'contextmenu')
        .expect(Locator.attr('data-menu-item', 'left'))
        .toHaveAttribute('data-disabled', '')
    }),
  )

  it.effect('scene: the bar and the popover show the same most-left order', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-part', 'account-status'))
        .toHaveText(/80%.*5%/su)
        .expect(Locator.attr('data-part', 'account-cards-grid'))
        .toHaveText(/Codex work.*ClaudeWork.*Codex \(existing login\)/su)
    }),
  )

  it.effect('scene: a new reading does not move a card while the cards stay open, and closing and opening applies the new order', () =>
    Effect.gen(function* () {
      const alpha = (used: number) =>
        chip({
          id: 'codex-default',
          name: 'Alpha',
          windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: used, resetsAt: now + hour, windowMinutes: 300 }],
        })
      const beta = (used: number) =>
        chip({
          id: 'claude-work',
          name: 'Beta',
          kind: 'claude',
          windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: used, resetsAt: now + 2 * hour, windowMinutes: 300 }],
        })
      const reading = (alphaUsed: number, betaUsed: number) =>
        AccountStatusMessage.Loaded({
          chips: [alpha(alphaUsed), beta(betaUsed)],
          now,
          dueAt: null,
          thread: '',
          prefs: { order: [], pinned: [], hidden: [], shortNames: true },
          edits: 0,
          bar: 'all',
          off: 'show',
        })
      const s = yield* openedWith([alpha(60), beta(20)])
      s.expect(Locator.attr('data-part', 'account-cards-grid')).toHaveText(/Beta.*Alpha/su)
      // The new reading makes Alpha the one with the most left; the open cards keep Beta in front.
      s.subscription(chipsRead(0), reading(10, 80))
        .expect(Locator.attr('data-part', 'account-cards-grid'))
        .toHaveText(/Beta.*Alpha/su)
      // Closing and opening again takes the new order.
      s.click(Locator.attr('data-account-chip', 'codex-default'))
        .click(Locator.attr('data-account-chip', 'codex-default'))
        .resolve(RefreshAccounts, reading(10, 80))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expectMount(ResizeCards({}))
        .expectMount(cardsDrag)
        .expect(Locator.attr('data-part', 'account-cards-grid'))
        .toHaveText(/Alpha.*Beta/su)
    }),
  )

  it.effect('scene: the sort line switches both ways and keeps the saved order', () =>
    Effect.gen(function* () {
      const reading = (sort: 'most-left' | 'mine') =>
        AccountStatusMessage.Loaded({
          chips: [chip(), claude, mine],
          now,
          dueAt: null,
          thread: '',
          prefs: { order: ['claude-work', 'codex-default'], pinned: [], hidden: [], shortNames: true, sort },
          edits: 0,
          bar: 'all',
          off: 'show',
        })
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), reading('most-left'))
        .resolve(RefreshAccounts, reading('most-left'))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .click(Locator.attr('data-account-chip', 'codex-default'))
        .resolve(RefreshAccounts, reading('most-left'))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expectMount(ResizeCards({}))
        .expectMount(cardsDrag)
        .expect(Locator.attr('data-part', 'account-sort'))
        .toHaveText(/Most left first.*Use my order/su)
        .click(Locator.inside(Locator.attr('data-part', 'account-sort'), Locator.text('Use my order')))
        .expectHas(
          SavePrefs.make({
            prefs: { order: ['claude-work', 'codex-default'], pinned: [], hidden: [], shortNames: true, sort: 'mine' },
            restore: { order: ['claude-work', 'codex-default'], pinned: [], hidden: [], shortNames: true, sort: 'most-left' },
          }),
        )
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .expect(Locator.attr('data-part', 'account-sort'))
        .toHaveText(/My order.*Most left first/su)
        .click(Locator.inside(Locator.attr('data-part', 'account-sort'), Locator.text('Most left first')))
        .expectHas(
          SavePrefs.make({
            prefs: { order: ['claude-work', 'codex-default'], pinned: [], hidden: [], shortNames: true, sort: 'most-left' },
            restore: { order: ['claude-work', 'codex-default'], pinned: [], hidden: [], shortNames: true, sort: 'mine' },
          }),
        )
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .expect(Locator.attr('data-part', 'account-sort'))
        .toHaveText(/Most left first.*Use my order/su)
    }),
  )

  it.effect('scene: a sort from the cards leaves the bar free to follow a new reading', () =>
    Effect.gen(function* () {
      const alpha = (used: number) =>
        chip({
          id: 'codex-default',
          name: 'Alpha',
          windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: used, resetsAt: now + hour, windowMinutes: 300 }],
        })
      const beta = (used: number) =>
        chip({
          id: 'claude-work',
          name: 'Beta',
          kind: 'claude',
          windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: used, resetsAt: now + 2 * hour, windowMinutes: 300 }],
        })
      const reading = (sort: 'most-left' | 'mine', alphaUsed: number, betaUsed: number) =>
        AccountStatusMessage.Loaded({
          chips: [alpha(alphaUsed), beta(betaUsed)],
          now,
          dueAt: null,
          thread: '',
          prefs: { order: ['codex-default', 'claude-work'], pinned: [], hidden: [], shortNames: true, sort },
          edits: 0,
          bar: 'all',
          off: 'show',
        })
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), reading('mine', 80, 60))
        .resolve(RefreshAccounts, reading('mine', 80, 60))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'account-status'))
        .toHaveText(/20%.*40%/su)
        .click(Locator.attr('data-account-chip', 'codex-default'))
        .resolve(RefreshAccounts, reading('mine', 80, 60))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expectMount(ResizeCards({}))
        .expectMount(cardsDrag)
        .click(Locator.inside(Locator.attr('data-part', 'account-sort'), Locator.text('Most left first')))
        .expectHas(
          SavePrefs.make({
            prefs: { order: ['codex-default', 'claude-work'], pinned: [], hidden: [], shortNames: true, sort: 'most-left' },
            restore: { order: ['codex-default', 'claude-work'], pinned: [], hidden: [], shortNames: true, sort: 'mine' },
          }),
        )
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .subscription(chipsRead(1), reading('most-left', 20, 95))
        .expect(Locator.attr('data-part', 'account-status'))
        .toHaveText(/80%.*5%/su)
    }),
  )

  it.effect('story: a Move right in the chip menu switches to mine and carries the notice once', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded([claude, mine]))
        .resolve(RefreshAccounts, loaded([claude, mine]))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
      s.send(AccountStatusMessage.OpenedChipMenu({ account: 'codex-work' }))
        .send(AccountStatusMessage.PickedChipAction({ value: 'right' }))
        .send(AccountStatusMessage.SettledChipMenu({ open: false }))
        .expectHas(
          SavePrefs.make({
            prefs: { order: ['claude-work', 'codex-work'], pinned: [], hidden: [], shortNames: true, sort: 'mine' },
            notice: moveNotice,
            restore: beforeDrop,
          }),
        )
      assert.deepStrictEqual(s.model.heldCards, [])
      s.resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .send(AccountStatusMessage.OpenedChipMenu({ account: 'claude-work' }))
        .send(AccountStatusMessage.PickedChipAction({ value: 'right' }))
        .send(AccountStatusMessage.SettledChipMenu({ open: false }))
        .expectHas(
          SavePrefs.make({
            prefs: { order: ['codex-work', 'claude-work'], pinned: [], hidden: [], shortNames: true, sort: 'mine' },
            restore: minePrefs(['claude-work', 'codex-work']),
          }),
        )
      s.resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
    }),
  )

  it.effect('story: refused chip moves and sort switches restore the previous order immediately', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountStatusNoDeps, {})
      s.subscription(chipsRead(0), loaded([claude, mine]))
        .resolve(RefreshAccounts, loaded([claude, mine]))
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
      const restore = s.model.prefs
      s.send(AccountStatusMessage.OpenedChipMenu({ account: 'codex-work' }))
        .send(AccountStatusMessage.PickedChipAction({ value: 'right' }))
        .send(AccountStatusMessage.SettledChipMenu({ open: false }))
        .expectHas(SavePrefs.make({ prefs: minePrefs(['claude-work', 'codex-work']), notice: moveNotice, restore }))
        .resolve(SavePrefs, AccountStatusMessage.OrderRefused({ prefs: restore }))
      assert.deepStrictEqual(s.model.prefs, restore)
      s.send(AccountStatusMessage.ChangedSort({ sort: 'mine' }))
        .expectHas(SavePrefs.make({ prefs: { ...restore, sort: 'mine' }, restore }))
        .resolve(SavePrefs, AccountStatusMessage.OrderRefused({ prefs: restore }))
      assert.deepStrictEqual(s.model.prefs, restore)
      assert.strictEqual(s.model.prefsSaving, 0)
    }),
  )

  it.effect('SavePrefs shows a move notice only after the write succeeded', () =>
    Effect.gen(function* () {
      const heard: Array<string> = []
      const stop = toasts.subscribe(input => heard.push(input.message))
      let refuse = true
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: () => Effect.die('no invoke'),
        invokeById: () => (refuse ? Effect.fail(new OperationDenied({ operationId: 'config.set', by: 'guard', reason: 'not allowed' })) : Effect.succeed({})),
        stream: () => Stream.empty,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const save = yield* SavePrefs.pipe(Effect.provide(SavePrefs.layer), Effect.provideService(KernelClient, client))
      const prefs = { order: [], pinned: [], hidden: [], shortNames: true }
      const move = { prefs: minePrefs(['claude-work', 'codex-work']), notice: moveNotice, restore: prefs }
      const failed = yield* save(move)
      assert.deepStrictEqual(failed, AccountStatusMessage.OrderRefused({ prefs }))
      assert.match(heard[0] ?? '', /Could not save the order.*Try again/u)
      assert.lengthOf(heard, 1)
      heard.length = 0
      refuse = false
      yield* save(move)
      assert.deepStrictEqual(heard, [moveNotice])
      yield* save({ prefs })
      assert.deepStrictEqual(heard, [moveNotice])
      stop()
    }).pipe(Effect.scoped, Effect.provide(framework)),
  )

  /**
   * The cards dragged into the person's own order: the order is `web.statusChips` alone, so a drop writes the
   * chip preferences and never `accounts.move`, which changes the account the next turn runs on.
   */

  /** The preferences a drop writes: the person's own order, no pin or hidden account touched. */
  const minePrefs = (order: ReadonlyArray<string>) => ({ order: [...order], pinned: [], hidden: [], shortNames: true, sort: 'mine' as const })
  /** The preferences a card drop started from (`loaded`'s own): what a refused write puts back. */
  const beforeDrop = { order: [], pinned: [], hidden: [], shortNames: true }
  /** A card with that much of its one window used: `100` is spent, so a drag can cross the group's edge. */
  const spent = (id: string, name: string, used: number) =>
    chip({
      id,
      name,
      windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: used, resetsAt: now + hour, windowMinutes: 300 }],
      checkedAt: now - 60_000,
    })

  it.effect('scene: a drop on the cards saves the person’s order and the sort, and moves no route', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      // Most left first: Codex work, ClaudeWork, then the spent Codex (existing login).
      s.expect(Locator.attr('data-part', 'account-cards-grid')).toHaveText(/Codex work.*ClaudeWork.*Codex \(existing login\)/su)
      s.mounted(DragRows, { _tag: 'Over', id: 'codex-work', index: 2 })
        .expect(Locator.attr('data-account-card', 'codex-work'))
        .toHaveAttribute('data-dragging', '')
        .expect(Locator.attr('data-drop-edge'))
        .toExist()
      // Dropped at the end, it becomes the last card it may cross: the spent one keeps the last place.
      s.mounted(DragRows, { _tag: 'Drop', id: 'codex-work', index: 2 })
        .expectExact(SavePrefs.make({ prefs: minePrefs(['claude-work', 'codex-work', 'codex-default']), restore: beforeDrop }))
        .expect(Locator.attr('data-dragging'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-cards-grid'))
        .toHaveText(/ClaudeWork.*Codex work.*Codex \(existing login\)/su)
      s.expect(Locator.attr('data-part', 'account-sort')).toHaveText(/My order.*Most left first/su)
      s.resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
    }),
  )

  it.effect('scene: a card dropped among the spent ones becomes the last one with room left', () =>
    Effect.gen(function* () {
      const s = yield* openedWith([
        spent('codex-alpha', 'Alpha', 10),
        spent('codex-beta', 'Beta', 20),
        spent('codex-spent', 'Spent', 100),
        spent('codex-spent-too', 'Spent too', 100),
      ])
      s.expect(Locator.attr('data-part', 'account-cards-grid')).toHaveText(/Alpha.*Beta.*Spent.*Spent too/su)
      s.mounted(DragRows, { _tag: 'Drop', id: 'codex-alpha', index: 3 })
        .expectExact(SavePrefs.make({ prefs: minePrefs(['codex-beta', 'codex-alpha', 'codex-spent', 'codex-spent-too']), restore: beforeDrop }))
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .expect(Locator.attr('data-part', 'account-cards-grid'))
        .toHaveText(/Beta.*Alpha.*Spent.*Spent too/su)
    }),
  )

  it.effect('scene: Alt+ArrowDown, Move later and a drop all give the same order', () =>
    Effect.gen(function* () {
      const moved = SavePrefs.make({ prefs: minePrefs(['claude-work', 'codex-work', 'codex-default']), restore: beforeDrop })
      const keys = yield* opened()
      keys
        .keydown(Locator.attr('data-account-card-menu', 'codex-work'), 'ArrowDown', { alt: true })
        .expectExact(moved)
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
      const menu = yield* opened()
      menu
        .fire(Locator.attr('data-account-card', 'codex-work'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'later' }))
        .expectExact(moved)
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
      const drag = yield* opened()
      drag.mounted(DragRows, { _tag: 'Drop', id: 'codex-work', index: 1 }).expectExact(moved).resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
    }),
  )

  it.effect('scene: a card with no neighbour to change places with moves nowhere', () =>
    Effect.gen(function* () {
      // Codex (existing login) is spent: no card beside it may be crossed, so its two entries are dead and Alt+ArrowUp does nothing.
      const s = yield* opened()
      s.fire(Locator.attr('data-account-card', 'codex-default'), 'contextmenu')
        .childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'earlier' }))
        .expectNone()
      s.keydown(Locator.attr('data-account-card-menu', 'codex-default'), 'ArrowUp', { alt: true }).expectNone()
    }),
  )

  it.effect('scene: a reading that arrives during a drag moves nothing', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const later = loaded([
        chip({ ...mine, windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: 95, resetsAt: now + hour, windowMinutes: 300 }] }),
        claude,
      ])
      s.mounted(DragRows, { _tag: 'Over', id: 'codex-work', index: 2 })
        .subscription(chipsRead(0), later)
        .expect(Locator.attr('data-part', 'account-cards-grid'))
        .toHaveText(/Codex work.*ClaudeWork/su)
        .expect(Locator.attr('data-account-card', 'codex-work'))
        .toHaveAttribute('data-dragging', '')
    }),
  )

  it.effect('scene: dropping back in place leaves automatic sorting on', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.mounted(DragRows, { _tag: 'Drop', id: 'codex-work', index: 0 })
        .expectNone()
        .expect(Locator.attr('data-part', 'account-sort'))
        .toHaveText(/Most left first/su)
    }),
  )

  for (const action of ['keys', 'menu', 'drag']) {
    it.effect(`scene: ${action} saves the visible order after a quota reversal`, () =>
      Effect.gen(function* () {
        const cards = (a: number, c: number) => [spent('codex-a', 'Alpha', a), spent('codex-b', 'Beta', 50), spent('codex-c', 'Gamma', c)]
        const s = yield* openedWith(cards(10, 90))
        if (action === 'drag') s.mounted(DragRows, { _tag: 'Over', id: 'codex-a', index: 1 })
        s.subscription(chipsRead(0), loaded(cards(90, 10)))
          .expect(Locator.attr('data-part', 'account-cards-grid'))
          .toHaveText(/Alpha.*Beta.*Gamma/su)
        if (action === 'drag') s.mounted(DragRows, { _tag: 'Drop', id: 'codex-a', index: 1 })
        else if (action === 'keys') s.keydown(Locator.attr('data-account-card-menu', 'codex-a'), 'ArrowDown', { alt: true })
        else s.fire(Locator.attr('data-account-card', 'codex-a'), 'contextmenu').childEmit(Menu, 'account-card-menu', MenuEvents.Picked({ value: 'later' }))
        s.expectExact(SavePrefs.make({ prefs: minePrefs(['codex-b', 'codex-a', 'codex-c']), restore: beforeDrop }))
          .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
          .expect(Locator.attr('data-part', 'account-cards-grid'))
          .toHaveText(/Beta.*Alpha.*Gamma/su)
      }),
    )
  }

  it.effect('scene: a cancelled drag saves nothing', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.mounted(DragRows, { _tag: 'Over', id: 'codex-work', index: 2 })
        .expect(Locator.attr('data-dragging'))
        .toExist()
        .mounted(DragRows, { _tag: 'Cancel' })
        .expectNone()
        .expect(Locator.attr('data-dragging'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: two cards of different providers change places', () =>
    Effect.gen(function* () {
      const s = yield* openedWith([claude, mine])
      s.expect(Locator.attr('data-part', 'account-cards-grid')).toHaveText(/Codex work.*ClaudeWork/su)
      s.mounted(DragRows, { _tag: 'Drop', id: 'codex-work', index: 1 })
        .expectExact(SavePrefs.make({ prefs: minePrefs(['claude-work', 'codex-work']), restore: beforeDrop }))
        .resolve(SavePrefs, AccountStatusMessage.SavedPrefs())
        .expect(Locator.attr('data-part', 'account-cards-grid'))
        .toHaveText(/ClaudeWork.*Codex work/su)
    }),
  )

  it.effect('scene: a refused order write puts the order back and says why', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.mounted(DragRows, { _tag: 'Drop', id: 'codex-work', index: 2 })
        .expectExact(SavePrefs.make({ prefs: minePrefs(['claude-work', 'codex-work', 'codex-default']), restore: beforeDrop }))
        .resolve(SavePrefs, AccountStatusMessage.OrderRefused({ prefs: beforeDrop }))
        .expect(Locator.attr('data-part', 'account-cards-grid'))
        .toHaveText(/Codex work.*ClaudeWork.*Codex \(existing login\)/su)
        .expect(Locator.attr('data-part', 'account-sort'))
        .toHaveText(/Most left first/su)
    }),
  )

  it.effect('SavePrefs puts the order back with a reason when the write is refused', () =>
    Effect.gen(function* () {
      const heard: Array<string> = []
      const stop = toasts.subscribe(input => heard.push(input.message))
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: () => Effect.die('no invoke'),
        invokeById: () => Effect.fail(new OperationDenied({ operationId: 'config.set', by: 'guard', reason: 'not allowed' })),
        stream: () => Stream.empty,
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const save = yield* SavePrefs.pipe(Effect.provide(SavePrefs.layer), Effect.provideService(KernelClient, client))
      const refused = yield* save({ prefs: minePrefs(['claude-work', 'codex-work']), restore: beforeDrop })
      assert.strictEqual(refused._tag, 'OrderRefused')
      assert.deepStrictEqual(refused._tag === 'OrderRefused' ? refused.prefs : null, beforeDrop)
      assert.lengthOf(heard, 1)
      assert.match(heard[0] ?? '', /^Could not save the order: .+\. Try again\.$/u)
      stop()
    }).pipe(Effect.scoped, Effect.provide(framework)),
  )
})
