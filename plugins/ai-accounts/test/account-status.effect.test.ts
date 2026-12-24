// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import {
  AccountStatusMessage,
  AccountStatusNoDeps,
  FindBar,
  FitChips,
  LoadAccounts,
  LoadRules,
  RefreshAccounts,
  ResizeCards,
  SavePrefs,
  SetEnabled,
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
  rules: [],
  ...over,
})

/**
 * The chips a read answered with: every account drawn, the ones turned off included, unless a test asks for the `known`
 * bar (`ai-accounts.statusBar`).
 */
const loaded = (chips: ReadonlyArray<QuotaChip>, hidden: ReadonlyArray<string> = [], bar: 'known' | 'all' = 'all', dueAt: number | null = null) =>
  AccountStatusMessage.Loaded({ chips, now, dueAt, thread: '', prefs: { order: [], pinned: [], hidden, shortNames: true }, edits: 0, bar, off: 'show' })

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

/** The cards open on three accounts, every first read answered. */
const opened = (hidden: ReadonlyArray<string> = []) =>
  Effect.map(mounted(), s =>
    s
      .resolve(RefreshAccounts, loaded([chip(), claude, mine], hidden))
      .click(Locator.attr('data-account-chip', hidden.includes('codex-default') ? 'claude-work' : 'codex-default'))
      .resolve(RefreshAccounts, loaded([chip(), claude, mine], hidden))
      .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
      // The cards' corner grip: a drag reports one size on release.
      .expectMount(ResizeCards({})),
  )

const mounted = () =>
  Effect.map(HtmlScene.make(AccountStatusNoDeps, {}), s =>
    s
      .resolve(LoadAccounts, loaded([chip()]))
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
            .expectMount(ResizeCards({})),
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
  })

  // Owner 2026-12-11: DSH's usage popover is resizable from its corner; ours had one fixed size.
  it.effect('scene: the cards keep the size their corner grip was dragged or nudged to, saved with the chip preferences', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.mounted(ResizeCards({}), { width: 620, height: 480 })
        .expectHas(SavePrefs.make({ prefs: { order: [], pinned: [], hidden: [], shortNames: true, size: { width: 620, height: 480 } } }))
        .resolve(SavePrefs, AccountStatusMessage.Refreshed())
        .resolve(LoadAccounts, loaded([chip(), claude, mine]))
        .expect(Locator.attr('data-part', 'account-cards'))
        .toHaveAttribute('style', /width:\s?min\(620px.*height:\s?min\(480px/)
        .keydown(Locator.attr('data-part', 'account-cards-grip'), 'ArrowRight')
        .expectHas(SavePrefs.make({ prefs: { order: [], pinned: [], hidden: [], shortNames: true, size: { width: 636, height: 480 } } }))
        .resolve(SavePrefs, AccountStatusMessage.Refreshed())
        .resolve(LoadAccounts, loaded([chip(), claude, mine]))
    }),
  )

  // Owner 2026-12-11: disabling or removing an account in the AI accounts panel left the chips stale until the minute tick.
  it.effect('scene: a write to an account or to the bar settings, anywhere, reads the chips again at once', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      assert.include(s.subscriptions, 'changes')
      s.resolve(RefreshAccounts, loaded([chip()]))
        .subscription('changes', AccountStatusMessage.Refreshed())
        .expectHas(LoadAccounts.make({ edits: 0 }))
        .resolve(LoadAccounts, loaded([]))
        .expect(Locator.attr('data-account-chip', 'codex-default'))
        .toBeAbsent()
    }),
  )

  // Owner 2026-12-19, :7340: accounts.list took 15 to 40 s while a quota reading moved every few seconds, and each change
  // restarted the read, so 24 of 27 reads were cancelled before they answered.
  it.effect('story: the thread focused at the mount is not read twice, another one focused before the bar followed it is', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountStatusNoDeps, {})
      s.resolve(LoadAccounts, loaded([chip()]))
      s.resolve(RefreshAccounts, loaded([chip()]))
      s.resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
      s.send(AccountStatusMessage.Followed({ thread: '' })).expectNone()
      s.send(AccountStatusMessage.Followed({ thread: 'thread-2' }))
        .expectHas(LoadAccounts.make({ edits: 0 }))
        .resolve(LoadAccounts, loaded([chip()]))
    }),
  )

  it.effect('story: a change while the chips are being read waits for that answer, then reads once more', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountStatusNoDeps, {})
      s.resolve(LoadAccounts, loaded([chip()]))
      s.resolve(RefreshAccounts, loaded([chip()]))
      s.resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
      s.send(AccountStatusMessage.Refreshed())
        .expectHas(LoadAccounts.make({ edits: 0 }))
        .keepPending(LoadAccounts)
      s.send(AccountStatusMessage.Refreshed())
      s.send(AccountStatusMessage.Refreshed())
      s.resolve(LoadAccounts, loaded([chip()]))
      s.expectHas(LoadAccounts.make({ edits: 0 }))
      s.resolve(LoadAccounts, loaded([chip({ working: 1 })]))
      assert.strictEqual(s.model.chips[0]?.working, 1)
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
        .expect(Locator.text('Sign in again'))
        .toHaveCount(1)
        .expect(Locator.attr('data-part', 'account-unread'))
        .toHaveText(/^Sign in againRun `notre accounts login` for this account\.$/u)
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
        .resolve(LoadAccounts, loaded([chip(), claude, { ...mine, enabled: false }]))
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
        .click(Locator.attr('data-part', 'account-budgets'))
        .emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'budgets' } }))
    }),
  )

  it.effect('scene: accounts hidden by the person fold into "N hidden by you", and Show brings one back', () =>
    Effect.gen(function* () {
      const s = yield* opened(['codex-default'])
      s.expect(Locator.attr('data-account-card', 'codex-default'))
        .toBeAbsent()
        .expect(Locator.attr('data-part', 'account-hidden-list'))
        .toHaveText(/1 hidden by you/)
        .click(Locator.text('1 hidden by you'))
        .click(Locator.attr('data-account-show', 'codex-default'))
        .expectHas(SavePrefs.make({ prefs: { order: [], pinned: [], hidden: [], shortNames: true } }))
        .resolve(SavePrefs, AccountStatusMessage.Refreshed())
        .resolve(LoadAccounts, loaded([chip(), claude, mine]))
        .expect(Locator.attr('data-account-card', 'codex-default'))
        .toExist()
    }),
  )

  it.effect('story: a read that started before a chip menu pick keeps the pick, so the next pick saves both', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(AccountStatusNoDeps, {})
      s.resolve(LoadAccounts, loaded([chip()]))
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
      s.resolve(SavePrefs, AccountStatusMessage.Refreshed())
      s.resolve(SavePrefs, AccountStatusMessage.Refreshed())
      s.resolve(LoadAccounts, loaded([chip()]))
      s.resolve(LoadAccounts, loaded([chip()]))
      assert.deepStrictEqual(s.model.prefs, { order: [], pinned: ['codex-default'], hidden: [], shortNames: false })
    }),
  )

  it.effect('scene: 20 accounts stay on one line: the chips that do not fit fold into "+N", whose popover lists them', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      // The bar measured room for four chips: its `FitChips` mount ends with that count.
      s.resolve(LoadAccounts, loaded(many))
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

  it.effect('scene: a chip added after the bar measured fewer chips is drawn, not folded into "+1"', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      // The bar measured the one chip it had, then a second account is switched on.
      s.resolve(LoadAccounts, loaded([mine]))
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
        s.resolve(LoadAccounts, readWithoutSetting([unknown, never, signedOut]))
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
      s.resolve(LoadAccounts, loaded([mine, never], [], 'all'))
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
      s.resolve(LoadAccounts, readWithoutSetting([off, mine]))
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
        .expect(Locator.attr('data-account-card', 'codex-off'))
        .toHaveAttribute('data-disabled', '')
    }),
  )

  it.effect('scene: chips with a reading come first, then signed-out, and off accounts last, whatever the list order', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.resolve(LoadAccounts, loaded([off, out, low, mine], [], 'all'))
        .resolve(RefreshAccounts, loaded([off, out, low, mine], [], 'all'))
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'account-status'))
        .toHaveText(/5%.*80%.*sign in.*off/su)
    }),
  )

  it.effect('scene: off accounts fold into "+N" before any account with a reading', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccountStatusNoDeps, {})
      s.resolve(LoadAccounts, loaded([off, out, low, mine], [], 'all'))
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
      s.resolve(LoadAccounts, pinned)
        .resolve(RefreshAccounts, pinned)
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .expect(Locator.attr('data-part', 'account-status'))
        .toHaveText(/off.*5%/su)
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
      s.resolve(LoadAccounts, pinned)
        .resolve(RefreshAccounts, pinned)
        .expectMount(FitChips({}))
        .mounted(FindBar, 'page-statusbar')
        .resolve(LoadRules, AccountStatusMessage.LoadedRules({ rules: [] }))
        .fire(Locator.attr('data-account-chip', 'codex-low'), 'contextmenu')
        .expect(Locator.attr('data-menu-item', 'left'))
        .toHaveAttribute('data-disabled', '')
    }),
  )
})
