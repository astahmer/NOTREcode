import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/kernel-test/database'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  notreCli,
  openSettings,
  pageCaller,
  platform,
  pressKey,
  seeAttached,
  seeCount,
  seeText,
  settingsTab,
  type Viewport,
  writeScreenshotReported,
} from '@notrecode/web-testing'
import { inBrowser, liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Observe › Usage after dshfiles' Usage page (owner round 28, `plugins/usage/README.md`): Overview,
 * Requests, Quota and Tools over a month of realistic calls. The calls are rows of the session's own database, written
 * next to the running server in the shape `usage.record` writes (seven models the model catalog prices, three accounts,
 * three projects, four purposes, failures with their reason, timing), against threads and accounts made through their
 * operations; the page reads them through the real `usage.dashboard` and `usage.requests`. `NOTRECODE_SCREENSHOTS=1`
 * writes the pictures under `plugins/usage/artifacts/usage-panel/`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Created = Schema.Struct({ id: Schema.String, createdAt: Schema.Number })

/** `models.catalog.cost`'s answer, as far as the fixture reads it. */
const Costs = Schema.Struct({ costs: Schema.Array(Schema.NullOr(Schema.Int)) })

/** `usage.dashboard`'s subscription rows, as far as this test reads them. */
const Estimates = Schema.Struct({
  subscriptions: Schema.optionalKey(Schema.Struct({ rows: Schema.Array(Schema.Struct({ account: Schema.String, apiMicros: Schema.NullOr(Schema.Int) })) })),
})

const day = 86_400_000

const models = [
  { provider: 'anthropic', model: 'anthropic/claude-opus-4.5', account: 'claude-work', weight: 5 },
  { provider: 'anthropic', model: 'anthropic/claude-sonnet-4.6', account: 'claude-work', weight: 4 },
  { provider: 'openai', model: 'openai/gpt-5.6', account: 'codex-team', weight: 4 },
  { provider: 'mistral', model: 'mistral/mistral-large-4', account: 'vibe-seat', weight: 1 },
  { provider: 'deepseek', model: 'deepseek/deepseek-v4-pro', account: null, weight: 2 },
  { provider: 'opencode-go', model: 'opencode-go/minimax-m4', account: null, weight: 1 },
  { provider: 'openrouter', model: 'openrouter/moonshotai/kimi-k2.6', account: null, weight: 1 },
] as const

const projects = ['/home/me/dev/notrecode', '/home/me/dev/dshfiles', '/home/me/dev/site'] as const

/** A fixed seed, so every run draws the same month. */
const random = (seed: number) => {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

/** What caused a call's cache misses, for two of the providers here; the others name none. */
const causesOf = (options: { readonly provider: string; readonly purpose: string; readonly missed: number; readonly index: number; readonly back: number }) => {
  if (options.missed === 0 || (options.provider !== 'anthropic' && options.provider !== 'openai')) return null
  const none = { newText: 0, compaction: 0, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 }
  if (options.purpose === 'compaction') return JSON.stringify({ ...none, compaction: options.missed })
  if (options.index === 0) return JSON.stringify({ ...none, firstCall: options.missed })
  // The last week loses more to expiry than the one before it, so the change column has something to say.
  const again = Math.round(options.missed * (options.back < 7 ? 0.5 : 0.25))
  const cause = options.index % 5 === 0 ? 'rewritten' : options.index % 11 === 0 ? 'switched' : 'expired'
  return JSON.stringify({ ...none, newText: options.missed - again, [cause]: again })
}

/** A month of calls ending now, busier on weekdays, in the threads given. */
const monthOf = (threads: ReadonlyArray<{ readonly id: string; readonly project: string }>, now: number) => {
  const next = random(28)
  const weights = models.flatMap(model => Array.from({ length: model.weight }, () => model))
  const rows: Array<ReadonlyArray<string | number | null>> = []
  for (let back = 34; back >= 0; back--) {
    const date = new Date(now - back * day)
    const weekend = date.getDay() === 0 || date.getDay() === 6
    const calls = Math.round((weekend ? 6 : 18) * (0.5 + next()))
    for (let index = 0; index < calls; index++) {
      const at = Math.min(now - 60_000, now - back * day - Math.floor(next() * 10 * 3_600_000))
      const model = weights[Math.floor(next() * weights.length)] ?? models[0]
      const thread = threads[Math.floor(next() * threads.length)] ?? threads[0]
      const roll = next()
      const purpose = roll < 0.78 ? 'agent' : roll < 0.88 ? 'compaction' : roll < 0.96 ? 'summary' : 'other'
      const failed = next() < 0.05
      const aborted = !failed && next() < 0.03
      const input = failed ? 0 : Math.round(20_000 + next() * 140_000)
      const cached = failed ? 0 : Math.round(input * (0.35 + next() * 0.55))
      const written = failed ? 0 : Math.round((input - cached) * next() * 0.4)
      const output = failed ? 0 : Math.round(400 + next() * 6_000)
      const ttft = failed ? null : Math.round(350 + next() * 2_400)
      const duration = Math.round((ttft ?? 200) + next() * 24_000)
      rows.push([
        model.provider,
        model.model,
        'local:owner',
        thread?.id ?? null,
        model.account,
        thread?.project ?? null,
        input,
        output,
        cached,
        written,
        // Priced by the catalog below, so a call's cost is what `models.catalog.cost` gives its tokens.
        0,
        1,
        purpose,
        failed ? 'failed' : aborted ? 'aborted' : 'succeeded',
        duration,
        aborted ? null : ttft,
        failed ? (next() < 0.6 ? 'rate-limited' : 'overloaded') : aborted ? null : next() < 0.7 ? 'tool-calls' : 'stop',
        at,
        causesOf({ provider: model.provider, purpose, missed: input - cached, index, back }),
      ])
    }
  }
  return rows
}

/**
 * Every call's cost as the model catalog gives it. A fixture with rates of its own would contradict one of the page's
 * two figures; the calls and the subscription estimate must count the same dollars.
 */
const priceRows = (options: {
  readonly invoke: (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json>
  readonly rows: ReadonlyArray<ReadonlyArray<string | number | null>>
}) =>
  Effect.gen(function* () {
    const priced = yield* options.invoke('models.catalog.cost', {
      calls: options.rows.map(row => ({
        provider: String(row[0]),
        model: String(row[1]),
        inputTokens: Number(row[6]),
        cachedTokens: Number(row[8]),
        cacheWriteTokens: Number(row[9]),
        outputTokens: Number(row[7]),
      })),
    })
    const { costs } = Schema.decodeUnknownSync(Costs)(priced)

    return options.rows.map((row, index) => [...row.slice(0, 10), costs[index] ?? 0, ...row.slice(11)])
  })

/** What the recorded calls of each account cost: what the page's totals add up, per account. */
const recordedCosts = (home: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const filename = path.join(home, 'data', 'notrecode.sqlite')
    const rows = yield* Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        return yield* sql<{ readonly account: string; readonly micros: number }>`SELECT account, SUM(cost_micros) AS micros
          FROM usage_entries WHERE account IS NOT NULL GROUP BY account`
      }).pipe(Effect.provide(SqlitePlatform.open({ filename }))),
    )

    return new Map(rows.map(row => [row.account, row.micros]))
  })

/** Writes the month into the session's database, beside the server that migrated it. */
const seedMonth = (options: { readonly now: number; readonly home: string; readonly rows: ReadonlyArray<ReadonlyArray<string | number | null>> }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const filename = path.join(options.home, 'data', 'notrecode.sqlite')
    yield* Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        // A recorded Claude status can say Max without telling the two monthly prices apart.
        const auth = JSON.stringify({ account: 'lab', state: 'authenticated', method: 'claude.ai', detail: 'Signed in', plan: 'max', checkedAt: options.now })
        yield* sql`UPDATE ai_accounts_state SET auth = ${auth} WHERE account_id = 'lab'`
        yield* sql.withTransaction(
          Effect.forEach(
            options.rows,
            row =>
              sql`INSERT INTO usage_entries (provider, model, participant, thread, account, project, input_tokens, output_tokens, cached_tokens,
                cache_write_tokens, cost_micros, measured, purpose, outcome, duration_ms, ttft_ms, reason, at, cache_misses)
                VALUES (${row[0] ?? null}, ${row[1] ?? null}, ${row[2] ?? null}, ${row[3] ?? null}, ${row[4] ?? null}, ${row[5] ?? null}, ${row[6] ?? null},
                  ${row[7] ?? null}, ${row[8] ?? null}, ${row[9] ?? null}, ${row[10] ?? null}, ${row[11] ?? null}, ${row[12] ?? null}, ${row[13] ?? null},
                  ${row[14] ?? null}, ${row[15] ?? null}, ${row[16] ?? null}, ${row[17] ?? null}, ${row[18] ?? null})`,
            { discard: true },
          ),
        )
      }).pipe(Effect.provide(SqlitePlatform.open({ filename }))),
    )
  })

/**
 * The Usage panel, reached by role and name: a panel scopes the page's control ids (`usage-more-numbers--<panel>`,
 * `usage-tab-requests--<panel>`), while `#usage` and the cards' ids stay bare.
 */
const usagePage = (page: Page) => page.locator('#usage')

/** The pictures stay with the plugin they prove. */
const picturesIn = (path: Path.Path) => path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'usage', 'artifacts', 'usage-panel')

const shoot = (page: Page, name: string) => {
  if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return Effect.void
  return Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = picturesIn(path)
    yield* fs.makeDirectory(directory, { recursive: true })
    // The page scrolls inside its panel, so a full-page capture is only the window: a tall window shows the whole page.
    const size = page.viewportSize()
    const bytes = yield* Effect.promise(async () => {
      // Every capture starts at the page's tab row, whatever the steps scrolled to.
      const usage = page.locator('#usage')
      if ((await usage.count()) > 0)
        await usage.evaluate(element => {
          for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) parent.scrollTop = 0
        })
      if (size !== null) await page.setViewportSize({ width: size.width, height: 2_400 })
      const shot = await page.screenshot({ animations: 'disabled' })
      if (size !== null) await page.setViewportSize(size)
      return shot
    })
    yield* writeScreenshotReported({ file: path.join(directory, name), bytes })
  })
}

/** One card alone, for the cards a tall window still leaves below its edge. */
const shootCard = (page: Page, options: { readonly card: string; readonly name: string }) => {
  if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return Effect.void
  return Effect.gen(function* () {
    const path = yield* Path.Path
    const bytes = yield* Effect.promise(() => page.locator(options.card).screenshot({ animations: 'disabled' }))
    yield* writeScreenshotReported({ file: path.join(picturesIn(path), options.name), bytes })
  })
}

/** The panel moved from the side dock to the main area by its header, so the desktop pictures show its wide layout too. */
const widen = (page: Page) => {
  if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return Effect.void
  return Effect.promise(async () => {
    const from = await page.locator('[data-wb-dock]:has(#usage) [data-wb-dock-handle]').first().boundingBox()
    const to = await page.locator('[data-wb-center]').first().boundingBox()
    if (from === null || to === null) throw new Error('the docked Usage panel or the main area is not drawn')
    const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 }
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(start.x + 12, start.y + 8, { steps: 4 })
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 })
    await page.mouse.up()
    await page.locator('[data-wb-center] #usage-chart').waitFor({ timeout: 30_000 })
  })
}

describe('web: Observe › Usage', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws a month of calls as dshfiles’ Overview, the request log, the quota of each account and the tools, at 1280 and 390',
      () =>
        Effect.gen(function* () {
          const { open, home, invoke, pageErrors } = yield* openLiveSession(JSON.stringify([]))
          const setup = yield* open(viewports[0]!)
          const call = yield* pageCaller(setup)
          const titles = ['Port the usage page from dshfiles', 'Fix the flaky web build', 'Write the release notes', 'Plan the fleet view']
          const threads = []
          // The server's clock, as the last thread it made reads it: the month ends there, so the page's 7 days hold it.
          let now = 0
          for (const [index, title] of titles.entries()) {
            const created = Schema.decodeUnknownSync(Created)((yield* call('threads.create', { title })).body)
            threads.push({ id: created.id, project: projects[index % projects.length] ?? projects[0] })
            now = created.createdAt
          }
          yield* invoke('plugins.configure', {
            id: 'usage',
            config: {
              subscriptions: {
                'claude-work': { amount: 25, currency: 'USD' },
                'codex-team': { amount: 82, currency: 'EUR', usdPerUnit: 1.08 },
              },
            },
          })
          yield* invoke('accounts.add', { id: 'claude-work', kind: 'claude', displayName: 'Claude Work' })
          yield* invoke('accounts.add', { id: 'codex-team', kind: 'codex' })
          // A subscription nobody entered a plan price for: its row offers to, beside what its calls would have cost.
          yield* invoke('accounts.add', { id: 'vibe-seat', kind: 'vibe' })
          yield* invoke('accounts.add', { id: 'lab', kind: 'claude' })
          const resets = now + 3 * 3_600_000
          // The gateway's own reading: no page may write it, so the CLI does.
          yield* notreCli(home, [
            'ops',
            'run',
            'accounts.observeRateLimits',
            JSON.stringify({
              account: 'claude-work',
              windows: [
                { id: 'five_hour', usedPercent: 64, resetsAt: resets, status: 'allowed' },
                { id: 'seven_day', usedPercent: 38, resetsAt: resets + 3 * day, status: 'allowed' },
              ],
            }),
          ])
          yield* notreCli(home, [
            'ops',
            'run',
            'accounts.observeRateLimits',
            JSON.stringify({ account: 'codex-team', windows: [{ id: 'five_hour', usedPercent: 91, resetsAt: resets, status: 'allowed' }] }),
          ])
          const rows = yield* priceRows({ invoke, rows: monthOf(threads, now) })
          yield* seedMonth({ home, rows, now })
          // The card's figures are the recorded ones: per account they agree to the cent, so neither contradicts Totals.
          const estimates = Schema.decodeUnknownSync(Estimates)(yield* invoke('usage.dashboard', { from: 0, to: now + day }))
          const recorded = yield* recordedCosts(home)
          for (const row of estimates.subscriptions?.rows ?? [])
            assert.strictEqual(
              Math.round((row.apiMicros ?? -1) / 10_000),
              Math.round((recorded.get(row.account) ?? -1) / 10_000),
              `${row.account}'s API price is what its own calls recorded`,
            )
          yield* Effect.promise(() => setup.close())

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            if (viewport.width >= 768) {
              // The rail's Usage tab docks the page in the narrow side pane: the charts take their one-column layout.
              yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item][data-tip="Usage"]').click({ timeout: 30_000 }))
              yield* seeAttached(page, '[data-wb-body] #usage-chart')
              yield* shoot(page, `${viewport.name}-00-narrow-dock.png`)
              yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item][data-tip="Usage"]').click())
            }
            // Settings › Usage is a link to the panel, the page's one home (4aa925b29be).
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Usage')
            yield* seeAttached(page, '#usage-chart')
            // The dialog stays over the panel its row opened, which only a real browser's click notices: Escape puts it away.
            yield* pressKey(page, 'Escape')
            yield* seeCount(page, '[data-ui-region="shell.overlays"] [role="presentation"][data-open]', 0)
            if (viewport.width >= 768) yield* widen(page)
            yield* seeText(page, '#usage-table', 'claude-opus-4.5')
            yield* seeText(page, '#usage-subscriptions', 'Add plan price')
            const card = page.locator('#usage-subscriptions')
            const work = card.locator('[data-account="claude-work"]')
            const team = card.locator('[data-account="codex-team"]')
            yield* Effect.promise(async () => {
              assert.include((await work.getAttribute('data-tip')) ?? '', 'Your price of')
              assert.include((await card.locator('[data-account="vibe-seat"]').getAttribute('data-tip')) ?? '', 'CLI reported no plan')
              assert.include((await work.getAttribute('aria-label')) ?? '', '$25.00 a month')
              assert.include((await work.getAttribute('aria-label')) ?? '', 'above the plan')
              assert.include((await team.getAttribute('aria-label')) ?? '', '1 EUR = $1.08')
              assert.include((await team.getAttribute('aria-label')) ?? '', 'below the plan')
              assert.notInclude((await team.getAttribute('data-tip')) ?? '', 'full bar')
              // The in-process page has no layout, media queries or native focus-visible.
              if (!inBrowser) return
              assert.isTrue(await card.evaluate(node => node.scrollWidth <= node.clientWidth))
              const max = card.locator('[data-account="lab"]')
              const basic = max.getByRole('button', { name: '5× · $100' })
              const higher = max.getByRole('button', { name: '20× · $200' })
              if (viewport.touch) {
                for (const choice of [basic, higher]) assert.isAtLeast((await choice.boundingBox())?.height ?? 0, 44)
                const enter = card.getByRole('button', { name: 'Add plan price' })
                assert.isAtLeast((await enter.boundingBox())?.height ?? 0, 44)
                await work.tap()
                assert.include(await work.evaluate(node => getComputedStyle(node, '::after').content), 'above the plan')
              } else {
                await work.focus()
                await page.keyboard.press('Tab')
                assert.isTrue(await team.evaluate(node => document.activeElement === node))
                await page.locator('[data-shell-tip]:popover-open').filter({ hasText: '1 EUR = $1.08' }).waitFor({ timeout: 5000 })
                await page.keyboard.press('Escape')
                await basic.focus()
                await page.keyboard.press('Tab')
                assert.isTrue(await higher.evaluate(node => document.activeElement === node))
              }
            })
            yield* seeText(page, '#usage-top-threads', 'Port the usage page')
            yield* seeText(page, '#usage-cache-misses-table', 'Cache expired')
            yield* Effect.promise(() => usagePage(page).getByRole('button', { name: 'More numbers' }).click())
            // The reveal: the eight numbers the cards' clock lines keep out of sight, and the control naming itself back.
            yield* seeText(page, '#usage-totals', 'Per day')
            yield* seeAttached(page, '#usage-totals [aria-expanded="true"]')
            yield* shoot(page, `${viewport.name}-01-overview.png`)
            yield* shootCard(page, { card: '#usage-cache-misses', name: `${viewport.name}-05-cache-misses.png` })

            // The final viewport chooses a price after the screenshots. Reloading the dashboard must keep the EUR override.
            if (inBrowser && viewport.touch)
              yield* Effect.promise(async () => {
                const max = card.locator('[data-account="lab"]')
                await max.getByRole('button', { name: '20× · $200' }).tap()
                await card.locator('[data-account="lab"][data-tip*="Your price"]').waitFor({ timeout: 8000 })
                assert.include((await max.getAttribute('data-tip')) ?? '', '$200.00')
                assert.include((await team.getAttribute('data-tip')) ?? '', '€82.00')
              })

            yield* Effect.promise(() => page.locator('#usage [data-usage-share="account"]').click())
            yield* seeText(page, '#usage-where-map', 'claude-work')
            yield* Effect.promise(() => usagePage(page).getByRole('tab', { name: 'Requests', exact: true }).click())
            yield* seeAttached(page, '#usage-requests-table')
            assert.match(page.url(), /[?&]p\.usage\.[^.=&]+\.tab=requests/, 'the panel keeps its tab in the address bar')
            yield* Effect.promise(() => page.locator('#usage [data-usage-outcome="failed"]').click())
            yield* seeText(page, '#usage-requests-table', 'rate-limited')
            yield* shoot(page, `${viewport.name}-02-requests.png`)

            yield* Effect.promise(() => usagePage(page).getByRole('tab', { name: 'Quota', exact: true }).click())
            yield* seeText(page, '#usage-quota', 'Claude Work')
            yield* shoot(page, `${viewport.name}-03-quota.png`)

            yield* Effect.promise(() => usagePage(page).getByRole('tab', { name: 'Tools', exact: true }).click())
            // A fresh install has tracing off: the tab names the plugin that fills it instead of failing.
            yield* seeText(page, '#usage [data-usage-tools-off]', 'Tools needs tracing')
            yield* shoot(page, `${viewport.name}-04-tools.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
