import { assert, describe, it } from '@effect/vitest'
import { fixtureClis, type FixtureProfiles } from '@notrecode/cli-testing/fixture-clis'
import { Clock, Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import type { Page } from '@playwright/test'
import { fill, notreCli, openSession, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

const artifacts = new URL('../artifacts', import.meta.url).pathname

/**
 * DSH's account chips in the status bar: each account's provider mark, short name, a meter for the window that limits
 * it, the percent left and the time to that window's reset; a hover card lists every window; a press opens the account
 * cards in the top layer, each with a real Enable switch; an account that is off leaves the bar and keeps its card. The bar is
 * DSH's one 25 px line on a desktop and keeps 44 px targets on a phone.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** The chip menu writes the whole `web.statusChips` value asynchronously behind its draw; wait for the saved value. */
const chipsSaved = (home: string, needle: string) =>
  Effect.gen(function* () {
    let prefs = ''
    yield* Effect.repeat(
      Effect.gen(function* () {
        prefs = yield* notreCli(home, ['config', 'get', 'web.statusChips', '--json'])

        return prefs.replace(/\s+/gu, '').includes(needle)
      }),
      { schedule: Schedule.spaced('250 millis'), until: found => found, times: 40 },
    )

    return prefs
  })
/** DSH's account cards open at 340 px wide (`usage-overview.tsx`, `DEFAULT_WIDTH`). */
const dshCardsWidth = 340
/** DSH's status bar: 20 px items, 2 px padding and its top rule. */
const dshBarHeight = 25

/** Whether an element's own background hides the page behind it: a colour with no alpha below 1. */
const opaque = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).evaluate(element => getComputedStyle(element).backgroundColor)).pipe(
    Effect.map(color => {
      const alpha = /\/\s*([\d.]+%?)\s*\)$|rgba\([^)]*,\s*([\d.]+)\)$/u.exec(color)
      const value = alpha?.[1] ?? alpha?.[2]
      return { color, opaque: color !== 'transparent' && (value === undefined || value === '1' || value === '100%') }
    }),
  )

/** Stand-ins for the official CLIs, signed out unless named: a page re-reads its accounts through them, whatever this machine has installed. */
const onFixtureClis = Effect.fn('on fixture clis')(function* (profiles: FixtureProfiles) {
  const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-account-status-' })
  const clis = yield* fixtureClis({ root, home: root, profiles })

  return { PATH: `${clis}:${process.env.PATH ?? ''}` }
})

/** The scratch plugin whose tool holds a turn until a file exists: a thread that is at work for as long as the test looks. */
const heldTool = new URL('../../../apps/web/test/fixtures/g2-held-tool.ts', import.meta.url).pathname

const Runs = Schema.Struct({ lines: Schema.Array(Schema.String), working: Schema.optionalKey(Schema.Number) })

/** The account's badge says `threads`, and so does the status bar's own count of threads running. */
const badgeAgreesWithBar = Effect.fn('badge agrees with bar')(function* (page: Page, threads: number) {
  const badge = '[data-account-chip="claude-mine"] [data-part="account-working"]'
  yield* seeText(page, '#status-item-runs-here', `${threads} running`)
  yield* seeText(page, badge, `${threads}`)
  assert.strictEqual((yield* Effect.promise(() => page.locator('#status-item-runs-here').innerText())).trim(), `${threads} running`)
  assert.strictEqual((yield* Effect.promise(() => page.locator(badge).innerText())).trim(), `${threads}`)
  // A thread that also ran on another account counts once, so the badges add up to the bar.
  const badges = yield* Effect.promise(() => page.locator('[data-account-chip] [data-part="account-working"]').allInnerTexts())
  assert.strictEqual(
    badges.reduce((sum, text) => sum + Number(text), 0),
    threads,
    `the badges add up to the bar: ${badges.join(', ')}`,
  )
})

describe('web: the account chips in the status bar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws a chip per account with its mark, what is left and its reset, a hover card, the account cards with their rules and menu, and runs the chip menu',
      () =>
        Effect.gen(function* () {
          // Two days and three hours out, so the cards read a reset a person would see (a year-2100 reset read "26687d").
          const now = yield* Clock.currentTimeMillis
          const inTwoDays = now + 51 * 3_600_000
          // Two threads on the account: one at work until the gate opens, one parked on its approval, which no count includes.
          const fs = yield* FileSystem.FileSystem
          const gate = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-account-gate-' }), 'released')
          const { open, home, paths, pageErrors, invoke } = yield* openSession(
            JSON.stringify([
              { match: 'Keep at it', text: ['Working.'], toolCalls: [{ name: 'g2_hold', params: {} }] },
              { match: 'Keep at it', text: ['Done.'] },
              { match: 'Write a note', text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] },
            ]),
            {
              artifacts,
              env: {
                // Both are signed in: an account the stand-ins do not name reads signed out, and no turn may lease it.
                ...(yield* onFixtureClis({
                  'claude-mine': { loggedIn: true },
                  'codex-team': { loggedIn: true, secondary: 100, resetsAtSeconds: Math.floor(inTwoDays / 1000) },
                })),
                NOTRECODE_WEB_PLUGINS: heldTool,
                NOTRECODE_G2_GATE: gate,
                NOTRECODE_G2_GATE_TIMEOUT_MS: '600000',
              },
            },
          )
          // The held turn ends before the dev server goes.
          yield* Effect.addFinalizer(() => fs.writeFileString(gate, 'released').pipe(Effect.ignore))
          yield* invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: ['g2.hold', 'demo.write'] }] })
          yield* invoke('accounts.add', { id: 'claude-mine', kind: 'claude', displayName: 'Claude Mine' })
          // A share of the weekly window from now on, and the whole session window for the next two windows; set before
          // the first reading so the card still reads "Updated just now".
          const quotaRule = (id: string, metric: string, quotaWindow: string, limit: string, extra: ReadonlyArray<string>) =>
            notreCli(home, [
              'budgets',
              'set',
              id,
              '--scope',
              'installation',
              '--metric',
              metric,
              '--window',
              'total',
              '--account',
              'claude-mine',
              '--quota-window',
              quotaWindow,
              '--limit',
              limit,
              ...extra,
            ])
          yield* quotaRule('claude-share', 'quotaShare', 'weekly', '20', [])
          yield* quotaRule('claude-next-two', 'quotaPercent', 'session', '100', ['--windows', '2'])
          yield* notreCli(home, [
            'ops',
            'run',
            'accounts.observeRateLimits',
            JSON.stringify({
              account: 'claude-mine',
              windows: [
                { id: 'five_hour', usedPercent: 72, resetsAt: inTwoDays, status: 'allowed' },
                { id: 'seven_day', usedPercent: 30, resetsAt: inTwoDays, status: 'allowed' },
              ],
            }),
          ])
          // A second account whose plan window is spent: its card is tinted and says so. Codex names no window on its turns,
          // so the reading is the one its app server gives, and the running server asks: it has the stand-ins on its PATH.
          yield* invoke('accounts.add', { id: 'codex-team', kind: 'codex', displayName: 'Codex Team' })
          assert.deepInclude(yield* invoke('accounts.quota', { account: 'codex-team' }), { state: 'known', exhausted: true })
          // A dated reserve on Claude Mine: the card reads the rule as one sentence beside its Budgets link.
          yield* notreCli(home, [
            'budgets',
            'set',
            'claude-reserve',
            '--scope',
            'installation',
            '--metric',
            'quotaPercent',
            '--window',
            'total',
            '--account',
            'claude-mine',
            '--quota-window',
            'weekly',
            '--limit',
            '90',
            '--until',
            new Date(now + 4 * 24 * 3_600_000).toISOString(),
          ])
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'Keep at it')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Working.')
          const thread = new URL(page.url()).searchParams.get('thread') ?? ''
          // The routing a turn on that account records (an external CLI turn leases it the same way).
          yield* notreCli(home, ['ops', 'run', 'accounts.select', JSON.stringify({ kind: 'claude', thread })])
          const other = yield* open(desktop)
          yield* fill(other, '#message-draft', 'Write a note')
          yield* press(other, '#message-draft', 'Enter')
          yield* seeVisible(other, '#approval-title', 45_000)
          const asked = yield* Effect.promise(() => other.locator('#approval').innerText())
          const parked = new URL(other.url()).searchParams.get('thread') ?? ''
          assert.notStrictEqual(parked, thread, 'the parked thread is another one')
          yield* notreCli(home, ['ops', 'run', 'accounts.select', JSON.stringify({ kind: 'claude', thread: parked })])
          yield* Effect.promise(() => other.close())
          const runs = Schema.decodeUnknownSync(Runs)(yield* invoke('runs.statusLines', {}))
          assert.strictEqual(runs.working, 1, `one thread is at work: ${runs.lines.join(' | ')}; the card asks: ${asked}`)
          assert.match(asked, /demo[. ]write/iu, `the other thread asks to run the demo tool: ${runs.lines.join(' | ')}`)
          assert.isTrue(
            runs.lines.some(line => line.includes(parked.slice(0, 8)) && line.includes('waiting for you')),
            `the other waits on its approval: ${runs.lines.join(' | ')}`,
          )
          yield* Effect.promise(() => page.reload())
          yield* badgeAgreesWithBar(page, 1)
          yield* seeText(page, '[data-account-chip="claude-mine"]', 'CM')
          // The provider's mark, as DSH draws it: the maker's drawn glyph in the maker's colour, not a letter.
          const mark = yield* Effect.promise(() =>
            page.locator('[data-account-chip="claude-mine"] [data-mark="claude"]').evaluate(element => {
              const style = getComputedStyle(element)
              return { mask: style.maskImage || style.getPropertyValue('-webkit-mask-image'), color: style.backgroundColor }
            }),
          )
          assert.include(mark.mask, 'data:image/svg+xml', 'the chip draws the Claude mark')
          assert.strictEqual(mark.color, 'rgb(217, 119, 87)', "the Claude mark is Anthropic's colour (maker-anthropic)")
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-account-chip="codex-team"] [data-mark="codex"]').count()), 1)
          // What is left of the window that limits it, as DSH says it: 72 % of the session used is 28 % left, with that
          // window's reset after it.
          yield* seeText(page, '[data-account-chip="claude-mine"] [data-part="account-words"]', '28%')
          assert.match(yield* Effect.promise(() => page.locator('[data-account-chip="claude-mine"] [data-part="account-reset"]').innerText()), /^· \d+d \d+h$/u)
          yield* seeText(page, '[data-account-chip="codex-team"] [data-part="account-words"]', 'limit')
          // DSH's bar: one line of 20 px items, 25 px tall.
          const bar = yield* Effect.promise(() => page.locator('[data-statusbar]').evaluate(element => element.getBoundingClientRect().height))
          assert.isAtMost(bar, dshBarHeight + 1, `the status bar is DSH's height (${bar} px)`)

          yield* paths.shoot(page, 'account-status/account-chips-desktop.png')

          // The hover card: every window with its reset day and time, and whether this thread uses it.
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-mine"]').hover())
          yield* Effect.promise(() => page.locator('[data-account-tip="claude-mine"]').waitFor({ state: 'visible', timeout: 5_000 }))
          const tip = yield* Effect.promise(() => page.locator('[data-account-tip="claude-mine"]').innerText())
          assert.match(tip, /^Claude Mine$/mu)
          assert.match(tip, /: 28% left · resets in \d+d \d+h · \S+ \d{2}:\d{2}$/mu)
          assert.match(tip, /: 70% left · resets in /u)
          assert.include(tip, 'In use by this thread')
          assert.include(tip, '1 thread running')
          assert.isFalse(
            yield* Effect.promise(() =>
              page
                .locator('[data-account-chip="claude-mine"]')
                .getAttribute('title')
                .then(title => title !== null),
            ),
          )
          const tipPaint = yield* opaque(page, '[data-account-tip="claude-mine"]')
          assert.isTrue(tipPaint.opaque, `the hover card is opaque (${tipPaint.color})`)
          yield* paths.shoot(page, 'account-status/account-chip-hover-desktop.png')

          // A press opens the account cards in the top layer, at least DSH's width, opaque.
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-mine"]').click())
          yield* seeText(page, '[data-account-card="claude-mine"]', 'Claude Mine')
          const cards = yield* Effect.promise(() =>
            page.locator('[data-part="account-cards"]').evaluate(element => ({
              width: element.getBoundingClientRect().width,
              topLayer: element.closest('dialog')?.matches(':popover-open, :modal') === true,
            })),
          )
          assert.isAtLeast(cards.width, dshCardsWidth, 'the cards are at least as wide as DSH opens them')
          assert.isTrue(cards.topLayer, 'the cards sit in the top layer, above the page')
          const cardsPaint = yield* opaque(page, '[data-part="account-cards"]')
          assert.isTrue(cardsPaint.opaque, `the cards are opaque (${cardsPaint.color})`)
          const card = yield* Effect.promise(() => page.locator('[data-account-card="claude-mine"]').innerText())
          assert.include(card, '28% left')
          assert.include(card, '70% left')
          // Each window on two lines: what is left and its countdown, then the bar (council r1).
          assert.match(card, /28% left · \d+d \d+h/u)
          assert.include(card, '1 thread running')
          // When they were read, once for the cards, in their foot.
          yield* seeText(page, '[data-part="account-cards-updated"]', 'Updated just now')
          yield* seeText(page, '[data-account-card="codex-team"] [data-part="account-limit"]', 'Limit reached')
          yield* seeText(page, '[data-account-card="codex-team"]', '0% left ·')
          // The rule that holds it, as one sentence, and the way to configure it (owner round 18).
          yield* seeText(page, '[data-account-card="claude-mine"] [data-part="account-rules"]', 'Keeps 10% of Weekly until')
          yield* seeText(page, '[data-account-card="claude-mine"] [data-part="account-rules"]', '20% of Weekly · 0% used')
          yield* seeText(page, '[data-account-card="claude-mine"] [data-part="account-rules"]', 'Uses all of Session for 2 windows · 0 of 2')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-account-card="claude-mine"] [data-part="account-budgets"]').count()), 1)
          yield* paths.shoot(page, 'account-status/account-cards-desktop.png')

          // The enable switch ends each card's header (owner 2026-12-11: the full-width row took a line per card): off takes
          // the chip out of the bar (`ai-accounts.statusBarOff`, `hide` by default) and the card keeps its switch.
          const toggle = (account: string) => Effect.promise(() => page.locator(`[data-account-enable="${account}"]`).click())
          yield* toggle('codex-team')
          yield* Effect.promise(() => page.locator('[data-account-chip="codex-team"]').waitFor({ state: 'detached', timeout: 10_000 }))
          // The chip leaves the bar at once, before the switch's write has landed: read the list until the write shows.
          const stored = yield* Effect.repeat(
            Effect.map(invoke('accounts.list', { kind: 'codex' }), list => JSON.stringify(list)),
            { schedule: Schedule.spaced('250 millis'), until: text => text.replace(/\s+/gu, '').includes('"enabled":false'), times: 40 },
          )
          assert.include(stored.replace(/\s+/gu, ''), '"enabled":false', 'the switch wrote accounts.disable')
          yield* Effect.promise(() =>
            page.locator('[data-account-card="codex-team"][data-disabled] [data-account-enable][aria-checked="false"]').waitFor({ timeout: 5_000 }),
          )
          yield* paths.shoot(page, 'account-status/account-cards-off-desktop.png')
          yield* toggle('codex-team')
          yield* seeText(page, '[data-account-chip="codex-team"] [data-part="account-words"]', 'limit')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('[data-part="account-cards"]').waitFor({ state: 'hidden', timeout: 5_000 }))

          // DSH's chip menu, on a right click.
          const chipMenu = (account: string) =>
            Effect.promise(async () => {
              await page.locator(`[data-account-chip="${account}"]`).click({ button: 'right' })
              await page.locator('#account-chip-menu [data-chip-action]').first().waitFor({ state: 'visible', timeout: 5_000 })
              // Placed against the chip once the chip is measured, a frame after the menu opened.
              await page.waitForFunction(
                () => !['', '0px'].includes(document.getElementById('account-chip-menu')?.parentElement?.style.getPropertyValue('--anchor-width') ?? ''),
                null,
                { timeout: 5_000 },
              )
            })
          const pick = (value: string) =>
            Effect.promise(async () => {
              await page.locator(`#account-chip-menu [data-chip-action="${value}"]`).click()
              await page.locator('#account-chip-menu').waitFor({ state: 'hidden', timeout: 5_000 })
            })
          const order = Effect.promise(() =>
            page.locator('[data-account-chip]').evaluateAll(chips => chips.map(chip => chip.getAttribute('data-account-chip'))),
          )

          // Use this account for this thread: the routing record says a person chose it.
          yield* chipMenu('codex-team')
          yield* paths.shoot(page, 'account-status/account-chip-menu-desktop.png')
          yield* pick('use')
          const routed = JSON.stringify(yield* invoke('accounts.thread', { thread }))
          assert.include(routed, '"account":"codex-team","pinned":true')
          yield* chipMenu('codex-team')
          yield* seeText(page, '#account-chip-menu', 'Stop using it for this thread')
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          // Pin puts it first; Unpin puts it back; Move right is disabled next to the spent account; Hide takes it off
          // the bar until Show all hidden.
          assert.deepStrictEqual(yield* order, ['claude-mine', 'codex-team'])
          yield* chipMenu('codex-team')
          yield* pick('pin')
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector('[data-account-chip]')?.getAttribute('data-account-chip') === 'codex-team', null, {
              timeout: 5_000,
            }),
          )
          yield* chipMenu('codex-team')
          yield* pick('unpin')
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector('[data-account-chip]')?.getAttribute('data-account-chip') === 'claude-mine', null, {
              timeout: 5_000,
            }),
          )
          yield* chipMenu('claude-mine')
          yield* Effect.promise(() => page.locator('#account-chip-menu [data-chip-action="right"]').waitFor({ state: 'visible', timeout: 5_000 }))
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('#account-chip-menu [data-chip-action="right"]').getAttribute('data-disabled')),
            '',
            'Move right is disabled next to the spent account',
          )
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* chipMenu('codex-team')
          yield* pick('hide')
          yield* Effect.promise(() => page.locator('[data-account-chip="codex-team"]').waitFor({ state: 'detached', timeout: 5_000 }))
          yield* chipMenu('claude-mine')
          yield* seeText(page, '#account-chip-menu [data-chip-action="show-hidden"]', 'Show all hidden (1)')
          yield* pick('short-names')
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-mine"]', { hasText: 'CM' }).waitFor({ state: 'detached', timeout: 5_000 }))
          yield* chipMenu('claude-mine')
          yield* pick('show-hidden')
          yield* seeText(page, '[data-account-chip="codex-team"]', 'limit')
          // The preferences are the installation's setting, so a reload (or another page) draws the same bar.
          const prefs = yield* chipsSaved(home, '"hidden":[],"shortNames":false')
          assert.include(prefs.replace(/\s+/gu, ''), '"order":[],"pinned":[],"hidden":[],"shortNames":false')
          yield* Effect.promise(() => page.reload())
          assert.deepStrictEqual(
            yield* Effect.promise(() =>
              page
                .locator('[data-account-chip]')
                .first()
                .waitFor()
                .then(() => page.locator('[data-account-chip]').evaluateAll(chips => chips.map(chip => chip.getAttribute('data-account-chip')))),
            ),
            ['claude-mine', 'codex-team'],
          )

          // A phone: the chips are 44 px targets, a tap opens the cards inside the 390 px screen.
          const small = yield* open(phone)
          yield* Effect.promise(() => small.goto(page.url()))
          // A phone's status bar lives in the open drawer's foot (the shell shows it only in the drawer or with the WebMCP chip).
          yield* Effect.promise(() => small.locator('#open-sidebar').first().click({ timeout: 15_000 }))
          yield* Effect.promise(() => small.locator('[data-sidebar="open"]').waitFor({ timeout: 15_000 }))
          yield* seeText(small, '[data-account-chip="claude-mine"] [data-part="account-words"]', '28%')
          yield* badgeAgreesWithBar(small, 1)
          const target = yield* Effect.promise(() =>
            small.locator('[data-account-chip="claude-mine"]').evaluate(element => element.getBoundingClientRect().height),
          )
          assert.isAtLeast(target, 44, `a chip is a 44 px target on a phone (${target} px)`)
          // The bar is at the foot of the drawer's list and its chips scroll sideways: the picture shows the count and the badge.
          yield* Effect.promise(() => small.locator('#status-item-runs-here').scrollIntoViewIfNeeded())
          yield* Effect.promise(() => small.locator('[data-account-chip="claude-mine"] [data-part="account-working"]').scrollIntoViewIfNeeded())
          for (const shown of ['#status-item-runs-here', '[data-account-chip="claude-mine"] [data-part="account-working"]']) {
            const at = yield* Effect.promise(() => small.locator(shown).boundingBox())
            assert.isTrue(at !== null && at.x >= 0 && at.x + at.width <= 390 && at.y >= 0 && at.y + at.height <= 844, `${shown} is on the 390 px screen`)
          }
          yield* paths.shoot(small, 'account-status/account-chips-phone.png')
          yield* Effect.promise(() => small.locator('[data-account-chip="claude-mine"]').tap())
          yield* seeText(small, '[data-account-card="claude-mine"]', 'Claude Mine')
          const box = yield* Effect.promise(() => small.locator('[data-part="account-cards"]').evaluate(element => element.getBoundingClientRect().toJSON()))
          assert.isAtLeast(box.left, 0, 'the cards stay on screen')
          assert.isAtMost(box.right, phone.width, 'the cards stay on screen')
          const switchHeight = yield* Effect.promise(() =>
            small.locator('[data-account-enable="claude-mine"]').evaluate(element => element.getBoundingClientRect().height),
          )
          assert.isAtLeast(switchHeight, 44, 'the enable switch is a 44 px target on a phone')
          yield* paths.shoot(small, 'account-status/account-cards-phone.png')

          // The AI accounts panel's Usage tab reads the same sentences under the bars, with its Budgets button.
          const usageTab = (on: Page, shot: string) =>
            Effect.gen(function* () {
              yield* Effect.promise(async () => {
                await on.locator('[data-part="account-settings"]').click()
                await on.locator('[data-account-open="claude-mine"]').first().click()
                await on.locator('[data-tab="usage"]').click()
              })
              yield* seeText(on, '[data-tab-panel="usage"] [data-part="account-rules"]', '20% of Weekly · 0% used')
              yield* seeText(on, '[data-tab-panel="usage"] [data-part="account-rules"]', 'Uses all of Session for 2 windows · 0 of 2')
              yield* Effect.promise(() => on.locator('[data-usage-budgets]').scrollIntoViewIfNeeded())
              yield* paths.shoot(on, shot)
            })
          yield* usageTab(small, 'account-status/account-panel-rules-phone.png')
          const budgetsTarget = yield* Effect.promise(() => small.locator('[data-usage-budgets]').evaluate(element => element.getBoundingClientRect().height))
          assert.isAtLeast(budgetsTarget, 44, `Budgets is a 44 px target on a phone (${budgetsTarget} px)`)
          yield* Effect.promise(() => page.locator('[data-account-chip="claude-mine"]').click())
          yield* usageTab(page, 'account-status/account-panel-rules-desktop.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, three CLI runs and Chromium at two viewports.
      120_000,
    )

    it.effect(
      'an account the agent of the thread may not use is refused in words where it was picked, on a desktop and on a phone',
      () =>
        Effect.gen(function* () {
          const { open, home, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hello.'] }]), { artifacts, env: yield* onFixtureClis({}) })
          // Neither account has a reading yet, and by default the bar draws only accounts whose quota it can name.
          yield* notreCli(home, ['config', 'set', 'ai-accounts.statusBar', 'all'])
          for (const id of ['claude-mine', 'claude-spare']) {
            const displayName = id === 'claude-mine' ? 'Claude 1' : 'Claude Spare Office'
            yield* notreCli(home, ['ops', 'run', 'accounts.add', JSON.stringify({ id, kind: 'claude', displayName })])
          }
          yield* notreCli(home, [
            'config',
            'set',
            'agent-loop.agents',
            JSON.stringify([
              { id: 'default', tools: [] },
              { id: 'planner', name: 'Planner', tools: [], harness: 'claude-code', account: 'claude-mine' },
            ]),
          ])
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'Say hello')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hello.')
          const thread = new URL(page.url()).searchParams.get('thread') ?? ''
          yield* notreCli(home, ['config', 'set', 'agent-loop.agent', 'planner', '--thread', thread])
          const use = (on: Page, account: string) =>
            Effect.promise(async () => {
              await on.locator(`[data-account-chip="${account}"]`).click({ button: 'right' })
              await on.locator('#account-chip-menu [data-chip-action="use"]').click()
            })
          const said = 'Planner, the agent of this thread, runs only as claude-mine, so claude-spare was not chosen'
          yield* use(page, 'claude-spare')
          yield* seeText(page, '#toast', said)
          yield* paths.shoot(page, 'account-status/account-refused-desktop.png')
          const chosen = notreCli(home, ['ops', 'run', 'accounts.thread', JSON.stringify({ thread })]).pipe(Effect.map(text => text.replace(/\s+/gu, '')))
          assert.notInclude(yield* chosen, 'claude-spare', 'nothing was stored')
          yield* use(page, 'claude-mine')
          yield* seeText(page, '[data-account-chip="claude-mine"][data-in-use]', '')
          assert.include(yield* chosen, '"account":"claude-mine","pinned":true')

          const small = yield* open(phone)
          yield* Effect.promise(async () => {
            await small.goto(page.url())
            await small.locator('#open-sidebar').first().click({ timeout: 15_000 })
            await small.locator('[data-sidebar="open"]').waitFor({ timeout: 15_000 })
          })
          yield* use(small, 'claude-spare')
          yield* seeText(small, '#toast', said)
          const toast = yield* Effect.promise(() => small.locator('#toast').boundingBox())
          assert.isAtLeast(toast?.x ?? -1, 0, 'the words stay on screen')
          const cut = yield* Effect.promise(() =>
            small
              .locator('#toast span')
              .first()
              .evaluate(words => words.scrollWidth > words.clientWidth),
          )
          assert.isFalse(cut, 'every word can be read, down to where the choice is changed')
          assert.isAtMost((toast?.x ?? 0) + (toast?.width ?? phone.width + 1), phone.width, 'the words stay on screen')
          yield* paths.shoot(small, 'account-status/account-refused-phone.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, a few CLI runs and Chromium at two viewports.
      120_000,
    )

    it.effect(
      'at 390 px sixteen accounts leave the conversation its height and every chip is reachable in More',
      () =>
        Effect.gen(function* () {
          const ids = Array.from({ length: 16 }, (_, index) => `claude-phone-${index + 1}`)
          const profiles = Object.fromEntries(ids.map(id => [id, { loggedIn: true }]))
          const { openAt, invoke, pageErrors } = yield* openSession(JSON.stringify([]), {
            artifacts,
            env: yield* onFixtureClis(profiles),
          })
          yield* invoke('config.set', { key: 'ai-accounts.statusBar', value: 'all' })
          const add = (id: string) => invoke('accounts.add', { id, kind: 'claude', displayName: id })
          yield* add(ids[0]!)
          const { id: thread } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(
            yield* invoke('threads.create', { title: 'Phone quota strip' }),
          )
          yield* invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Room for the conversation' }] })
          const page = yield* openAt(phone, `/?panel=p1&view=thread&thread=${encodeURIComponent(thread)}`)
          const conversationHeight = () =>
            Effect.gen(function* () {
              yield* seeText(page, '#messages', 'Room for the conversation')
              yield* seeVisible(page, '#message-draft', 30_000)
              const scroll = page.locator(`[data-thread-panel="${thread}"] [data-part="thread-scroll"]`)
              const box = yield* Effect.promise(() => scroll.boundingBox())
              assert.isNotNull(box)

              return box?.height ?? 0
            })
          const one = yield* conversationHeight()
          for (const id of ids.slice(1)) yield* add(id)
          yield* Effect.promise(() => page.reload())
          const many = yield* conversationHeight()
          assert.isAtLeast(many, one - 1, 'extra accounts take no space from the closed drawer’s conversation')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-account-chip]:visible').count()), 0)

          // More can scroll. A trial tap checks hit testing after scrolling without opening any card.
          yield* Effect.promise(async () => {
            await page.locator('#open-sidebar').first().tap()
            await page.locator('[data-sidebar="open"]').waitFor()
            for (const id of ids) {
              const chip = page.locator(`[data-statusbar] [data-account-chip="${id}"]`)
              await chip.tap({ trial: true })
            }
          })
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // One scratch server, sixteen fixture accounts and a touch browser.
      120_000,
    )

    it.effect(
      'chips folded into "+N" while the bar was narrow come back once it has room again',
      () =>
        Effect.gen(function* () {
          const { open, home, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hello.'] }]), { artifacts, env: yield* onFixtureClis({}) })
          yield* notreCli(home, ['config', 'set', 'ai-accounts.statusBar', 'all'])
          for (const id of ['claude-mine', 'claude-spare']) yield* notreCli(home, ['ops', 'run', 'accounts.add', JSON.stringify({ id, kind: 'claude' })])
          const page = yield* open(desktop)
          const chips = page.locator('[data-statusbar] [data-account-chip]')
          const overflow = page.locator('[data-statusbar] [data-part="account-overflow"]')
          const barWidth = (width: string) =>
            Effect.promise(() =>
              page.locator('[data-statusbar]').evaluate((bar, value) => {
                if (bar instanceof HTMLElement) bar.style.width = value
              }, width),
            )
          yield* Effect.promise(() => chips.nth(1).waitFor())
          assert.strictEqual(yield* Effect.promise(() => overflow.count()), 0)
          yield* barWidth('200px')
          yield* seeText(page, '[data-statusbar] [data-part="account-overflow"]', '+2')
          yield* paths.shoot(page, 'account-status/chips-folded-desktop.png')
          // Pressing +2 opens the list: it says why they folded, then shows every folded account.
          yield* Effect.promise(() => overflow.click())
          yield* seeText(page, '[data-part="account-overflow-list"] [data-part="account-overflow-note"]', 'No room in the bar')
          const foldedRows = page.locator('[data-part="account-overflow-list"] [data-account-overflow-row]')
          yield* Effect.promise(() => foldedRows.first().waitFor({ state: 'visible', timeout: 5_000 }))
          assert.deepStrictEqual(
            yield* Effect.promise(() => foldedRows.evaluateAll(rows => rows.map(row => row.getAttribute('data-account-overflow-row')).sort())),
            ['claude-mine', 'claude-spare'],
          )
          yield* paths.shoot(page, 'account-status/chips-overflow-list-desktop.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('[data-part="account-overflow-list"]').waitFor({ state: 'hidden', timeout: 5_000 }))
          // Record every drawn-chip count from here, before the bar gets its room back: it may only grow.
          yield* Effect.promise(() =>
            page.evaluate(() => {
              const counts: Array<number> = []
              const read = () => document.querySelectorAll('[data-statusbar] [data-account-chip]').length
              counts.push(read())
              document.body.dataset['chipCounts'] = counts.join(',')
              new MutationObserver(() => {
                const count = read()
                if (counts.at(-1) === count) return
                counts.push(count)
                document.body.dataset['chipCounts'] = counts.join(',')
              }).observe(document.body, { childList: true, subtree: true })
            }),
          )
          yield* barWidth('')
          yield* Effect.promise(() => chips.nth(1).waitFor({ timeout: 5_000 }))
          yield* Effect.promise(() => overflow.waitFor({ state: 'detached', timeout: 5_000 }))
          yield* Effect.promise(() => page.waitForFunction(() => (document.body.dataset['chipCounts'] ?? '').split(',').at(-1) === '2'))
          const chipCounts = (yield* Effect.promise(() => page.evaluate(() => document.body.dataset['chipCounts'] ?? ''))).split(',').map(Number)
          for (let at = 1; at < chipCounts.length; at += 1) {
            assert.isAtLeast(chipCounts[at] ?? 0, chipCounts[at - 1] ?? 0, `drawn chips only grow: ${chipCounts.join(' -> ')}`)
          }
          // A chip that came back after the bar was narrow opens its own chip menu.
          const returning = page.locator('[data-statusbar] [data-account-chip="claude-spare"]')
          yield* Effect.promise(() => returning.waitFor({ state: 'visible', timeout: 5_000 }))
          const returningName = yield* Effect.promise(() => returning.getAttribute('aria-label'))
          yield* Effect.promise(() => returning.click({ button: 'right' }))
          yield* Effect.promise(() => page.locator('#account-chip-menu [data-chip-action="pin"]').waitFor({ state: 'visible', timeout: 5_000 }))
          yield* seeText(page, '#account-chip-menu', `Hide ${returningName ?? ''}`)
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('#account-chip-menu').waitFor({ state: 'hidden', timeout: 5_000 }))
          yield* paths.shoot(page, 'account-status/chips-back-desktop.png')
          // A folded chip has no box for ResizeObserver. Rename it in the cards and give
          // the bar enough room for the new label, but less than the old pair needed.
          yield* Effect.promise(async () => {
            await chips.first().click({ button: 'right' })
            await page.locator('#account-chip-menu [data-chip-action="short-names"]').click()
            await page.locator('#account-chip-menu').waitFor({ state: 'hidden' })
            await returning.filter({ hasText: returningName ?? 'Claude 2' }).waitFor({ timeout: 5000 })
            const host = page.locator('[data-gives-way]:has([data-part="account-status"])')
            const limit = (width: number) =>
              host.evaluate((node, size) => {
                if (node instanceof HTMLElement) node.style.maxWidth = `${size}px`
              }, width)
            const first = await chips.first().evaluate(node => node.getBoundingClientRect().width)
            const second = await returning.evaluate(node => node.getBoundingClientRect().width)
            await limit(first + 44)
            await overflow.filter({ hasText: '+1' }).waitFor({ timeout: 5000 })
            await chips.first().click()
            await page.locator('[data-account-card-menu="claude-spare"]').click()
            await page.locator('[data-account-card-menu-for="claude-spare"] [data-menu-item="rename"]').click()
            const field = page.locator('[data-rename="claude-spare"]')
            await field.fill('B')
            await field.press('Enter')
            await page.locator('[data-account-card="claude-spare"] [data-part="account-card-name"]').filter({ hasText: /^B$/ }).waitFor()
            await page.keyboard.press('Escape')
            await limit(first + second - 20)
            await returning.waitFor({ timeout: 5_000 })
            await overflow.waitFor({ state: 'detached', timeout: 5_000 })
          })
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, a few CLI runs and Chromium.
      120_000,
    )

    it.effect(
      'with many accounts folded at 1280 px, every other status bar item keeps the width it has with one account',
      () =>
        Effect.gen(function* () {
          const { open, home, invoke, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hello.'] }]), {
            artifacts,
            env: yield* onFixtureClis({}),
          })
          yield* notreCli(home, ['config', 'set', 'ai-accounts.statusBar', 'all'])
          yield* invoke('accounts.add', { id: 'claude-mine', kind: 'claude', displayName: 'Claude Mine' })
          const page = yield* open(desktop)
          const settle = () =>
            Effect.promise(() => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
          const widths = () =>
            Effect.promise(() =>
              page.locator('[data-statusbar]').evaluate(bar => {
                const round = (value: number) => Math.round(value * 100) / 100
                const measured: Record<string, number> = {}
                for (const item of Array.from(bar.querySelectorAll('[data-ui-item]'))) {
                  const id = item.getAttribute('data-ui-item') ?? ''
                  if (id === '' || id === 'ai-accounts.status') continue
                  measured[`item:${id}`] = round(item.getBoundingClientRect().width)
                }
                for (const [index, child] of Array.from(bar.children).entries()) {
                  if (child.hasAttribute('data-ui-region')) continue
                  const id = child.id !== '' ? `#${child.id}` : (child.getAttribute('data-part') ?? `${child.tagName.toLowerCase()}:${String(index)}`)
                  measured[`bar:${id}`] = round(child.getBoundingClientRect().width)
                }
                return measured
              }),
            )
          // Only the bar's layout rules are under test here: a scratch home draws the seven other items empty, so
          // give two neighbours of the accounts a fixed-width span before each measurement: one on each side where the
          // bar's order has one, else the two nearest on the side it has.
          const probeNeighbours = () =>
            Effect.promise(() =>
              page.locator('[data-statusbar]').evaluate(bar => {
                for (const old of Array.from(bar.querySelectorAll('[data-bar-probe]'))) old.remove()
                const items = Array.from(bar.querySelectorAll('[data-ui-item]'))
                const at = items.findIndex(item => item.getAttribute('data-ui-item') === 'ai-accounts.status')
                const before = at > 0 ? [items[at - 1]] : []
                const after = items.slice(at + 1)
                const picked = (before.length > 0 ? [...before, ...after.slice(0, 1)] : after.slice(0, 2)).filter((item): item is Element => item !== undefined)
                return picked.map((item, side) => {
                  const span = document.createElement('span')
                  span.setAttribute('data-bar-probe', String(side))
                  span.style.flex = 'none'
                  span.style.width = '120px'
                  span.style.height = '20px'
                  item.append(span)
                  return item.getAttribute('data-ui-item') ?? ''
                })
              }),
            )
          const accountsDrawn = () =>
            Effect.promise(() =>
              page.locator('[data-statusbar]').evaluate(bar => {
                const item = bar.querySelector('[data-ui-item="ai-accounts.status"]')
                const chip = bar.querySelector('[data-account-chip]')
                const overflow = bar.querySelector('[data-part="account-overflow"]')
                if (item === null || chip === null || overflow === null) return null
                const itemBox = item.getBoundingClientRect()
                const overflowBox = overflow.getBoundingClientRect()
                return {
                  chips: bar.querySelectorAll('[data-account-chip]').length,
                  overflowWidth: overflowBox.width,
                  overflowHeight: overflowBox.height,
                  overflowRight: overflowBox.right,
                  itemRight: itemBox.right,
                }
              }),
            )
          yield* Effect.promise(() => page.locator('[data-statusbar] [data-account-chip]').first().waitFor({ timeout: 30_000 }))
          yield* Effect.promise(() => page.locator('#status-items-menu').waitFor({ state: 'visible', timeout: 30_000 }))
          const oneProbe = yield* probeNeighbours()
          assert.lengthOf(oneProbe, 2, `the accounts item has two neighbours to measure: ${JSON.stringify(oneProbe)}`)
          yield* settle()
          const one = yield* widths()
          for (const each of oneProbe) {
            assert.isAbove(one[`item:${each}`] ?? 0, 50, `the neighbour ${each} is real: ${JSON.stringify(one)}`)
          }
          for (let index = 1; index <= 14; index += 1) {
            yield* invoke('accounts.add', { id: `claude-room-${String(index)}`, kind: 'claude', displayName: `Claude Room ${String(index)}` })
          }
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.locator('[data-statusbar] [data-part="account-overflow"]').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => page.locator('#status-items-menu').waitFor({ state: 'visible', timeout: 30_000 }))
          const manyProbe = yield* probeNeighbours()
          assert.deepStrictEqual(manyProbe, oneProbe)
          yield* settle()
          const many = yield* widths()
          const drawn = yield* accountsDrawn()
          assert.isNotNull(drawn, 'the accounts item, a chip and +N are drawn')
          assert.isAbove(drawn?.chips ?? 0, 0, 'at least one account chip is drawn beside +N')
          assert.isAbove(drawn?.overflowWidth ?? 0, 0, '+N is drawn')
          assert.isAtLeast(drawn?.overflowHeight ?? 0, 1, '+N is drawn')
          assert.isAtMost(
            (drawn?.overflowRight ?? Number.POSITIVE_INFINITY) - (drawn?.itemRight ?? 0),
            1,
            `+N ends inside the accounts item: right ${String(drawn?.overflowRight)} vs item right ${String(drawn?.itemRight)}`,
          )
          yield* Effect.logInfo(`account-status widths one=${JSON.stringify(one)} many=${JSON.stringify(many)}`)
          for (const key of [...new Set([...Object.keys(one), ...Object.keys(many)])].sort()) {
            const before = one[key]
            const after = many[key]
            assert.isDefined(before, `${key} is missing with one account: one=${JSON.stringify(one)} many=${JSON.stringify(many)}`)
            assert.isDefined(after, `${key} is missing with many accounts: one=${JSON.stringify(one)} many=${JSON.stringify(many)}`)
            if (before === undefined || after === undefined) continue
            assert.isAtMost(
              Math.abs(after - before),
              1,
              `${key}: ${before} px with one account, ${after} px with many; one=${JSON.stringify(one)} many=${JSON.stringify(many)}`,
            )
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, a few CLI runs and Chromium.
      180_000,
    )
  })
})
