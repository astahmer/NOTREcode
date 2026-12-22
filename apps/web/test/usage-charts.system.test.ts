import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/kernel-test/database'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  notreCli,
  openSession,
  openSettings,
  pageCaller,
  platform,
  seeAttached,
  seeText,
  settingsTab,
  type Viewport,
  writeScreenshotReported,
} from '@notrecode/web-testing'

/**
 * Observe › Usage after dshfiles' Usage page (owner round 28, `plugins/usage/README.md`): Overview,
 * Requests, Quota and Tools over a month of realistic calls. The calls are rows of the session's own database, written
 * next to the running server in the shape `usage.record` writes (six models, two accounts, three projects, four
 * purposes, failures with their reason, timing), against threads and accounts made through their operations; the page
 * reads them through the real `usage.dashboard` and `usage.requests`. `NOTRECODE_SCREENSHOTS=1` writes the pictures under
 * `apps/web/artifacts/usage-panel/`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Created = Schema.Struct({ id: Schema.String, createdAt: Schema.Number })

const day = 86_400_000

const models = [
  { provider: 'anthropic', model: 'anthropic/claude-opus-4.5', account: 'claude-work', input: 3_000_000, output: 15_000_000, weight: 5 },
  { provider: 'anthropic', model: 'anthropic/claude-sonnet-4.5', account: 'claude-work', input: 1_000_000, output: 5_000_000, weight: 4 },
  { provider: 'openai', model: 'openai/gpt-5.1-codex', account: 'codex-team', input: 1_250_000, output: 10_000_000, weight: 4 },
  { provider: 'deepseek', model: 'deepseek/deepseek-v3.2', account: null, input: 280_000, output: 420_000, weight: 2 },
  { provider: 'mistral', model: 'mistral/devstral-2', account: null, input: 400_000, output: 2_000_000, weight: 1 },
  { provider: 'opencode-go', model: 'opencode-go/glm-4.6', account: null, input: 600_000, output: 2_200_000, weight: 1 },
  { provider: 'openrouter', model: 'openrouter/kimi-k2', account: null, input: 500_000, output: 2_000_000, weight: 1 },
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
      const cost = Math.round(((input - cached) * model.input + cached * model.input * 0.1 + output * model.output) / 1_000_000)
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
        cost,
        1,
        purpose,
        failed ? 'failed' : aborted ? 'aborted' : 'succeeded',
        duration,
        aborted ? null : ttft,
        failed ? (next() < 0.6 ? 'rate-limited' : 'overloaded') : aborted ? null : next() < 0.7 ? 'tool-calls' : 'stop',
        at,
      ])
    }
  }
  return rows
}

/** Writes the month into the session's database, beside the server that migrated it. */
const seedMonth = (options: { readonly home: string; readonly rows: ReadonlyArray<ReadonlyArray<string | number | null>> }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const filename = path.join(options.home, 'data', 'notrecode.sqlite')
    yield* Effect.scoped(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql.withTransaction(
          Effect.forEach(
            options.rows,
            row =>
              sql`INSERT INTO usage_entries (provider, model, participant, thread, account, project, input_tokens, output_tokens, cached_tokens,
                cache_write_tokens, cost_micros, measured, purpose, outcome, duration_ms, ttft_ms, reason, at)
                VALUES (${row[0] ?? null}, ${row[1] ?? null}, ${row[2] ?? null}, ${row[3] ?? null}, ${row[4] ?? null}, ${row[5] ?? null}, ${row[6] ?? null},
                  ${row[7] ?? null}, ${row[8] ?? null}, ${row[9] ?? null}, ${row[10] ?? null}, ${row[11] ?? null}, ${row[12] ?? null}, ${row[13] ?? null},
                  ${row[14] ?? null}, ${row[15] ?? null}, ${row[16] ?? null}, ${row[17] ?? null})`,
            { discard: true },
          ),
        )
      }).pipe(Effect.provide(SqlitePlatform.open({ filename }))),
    )
  })

/**
 * The Usage page inside the Settings dialog, reached by role and name: a panel scopes the page's control ids
 * (`usage-more-numbers--<panel>`, `usage-tab-requests--<panel>`), while `#usage` and the cards' ids stay bare.
 */
const usagePage = (page: Page) => page.getByRole('dialog').locator('#usage')

const shoot = (page: Page, name: string) => {
  if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return Effect.void
  return Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = path.join(path.resolve(import.meta.dirname, '..'), 'artifacts', 'usage-panel')
    yield* fs.makeDirectory(directory, { recursive: true })
    // The page scrolls inside the dialog, so a full-page capture is only the window: a tall window shows the whole page.
    const size = page.viewportSize()
    const bytes = yield* Effect.promise(async () => {
      // Every capture starts at the page's tab row, whatever the steps scrolled to.
      const usage = page.locator('[role="dialog"] #usage')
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

describe('web: Observe › Usage', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws a month of calls as dshfiles’ Overview, the request log, the quota of each account and the tools, at 1280 and 390',
      () =>
        Effect.gen(function* () {
          const { open, home, pageErrors } = yield* openSession(JSON.stringify([]))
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
          yield* notreCli(home, ['ops', 'run', 'accounts.add', JSON.stringify({ id: 'claude-work', kind: 'claude', displayName: 'Claude Work' })])
          yield* notreCli(home, ['ops', 'run', 'accounts.add', JSON.stringify({ id: 'codex-team', kind: 'codex', displayName: 'Codex Team' })])
          const resets = now + 3 * 3_600_000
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
          const rows = monthOf(threads, now)
          yield* seedMonth({ home, rows })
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
            // Settings › Usage: the same page at the dialog's width.
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Usage')
            if (viewport.width >= 768) yield* Effect.promise(() => page.locator('#settings-expand').click())
            yield* seeAttached(page, '[role="dialog"] #usage-chart')
            yield* seeText(page, '[role="dialog"] #usage-table', 'claude-opus-4.5')
            yield* seeText(page, '[role="dialog"] #usage-top-threads', 'Port the usage page')
            yield* Effect.promise(() => usagePage(page).getByRole('button', { name: 'More numbers' }).click())
            // The reveal: the eight numbers the cards' clock lines keep out of sight, and the control naming itself back.
            yield* seeText(page, '[role="dialog"] #usage-totals', 'Per day')
            yield* seeAttached(page, '[role="dialog"] #usage-totals [aria-expanded="true"]')
            yield* shoot(page, `${viewport.name}-01-overview.png`)

            yield* Effect.promise(() => page.getByRole('dialog').locator('#usage [data-usage-share="account"]').click())
            yield* seeText(page, '[role="dialog"] #usage-where-map', 'claude-work')
            yield* Effect.promise(() => usagePage(page).getByRole('tab', { name: 'Requests', exact: true }).click())
            yield* seeAttached(page, '[role="dialog"] #usage-requests-table')
            assert.include(page.url(), 'p.usage.tab=requests')
            yield* Effect.promise(() => page.getByRole('dialog').locator('#usage [data-usage-outcome="failed"]').click())
            yield* seeText(page, '[role="dialog"] #usage-requests-table', 'rate-limited')
            yield* shoot(page, `${viewport.name}-02-requests.png`)

            yield* Effect.promise(() => usagePage(page).getByRole('tab', { name: 'Quota', exact: true }).click())
            yield* seeText(page, '[role="dialog"] #usage-quota', 'Claude Work')
            yield* shoot(page, `${viewport.name}-03-quota.png`)

            yield* Effect.promise(() => usagePage(page).getByRole('tab', { name: 'Tools', exact: true }).click())
            // A fresh install has tracing off: the tab names the plugin that fills it instead of failing.
            yield* seeText(page, '[role="dialog"] [data-usage-tools-off]', 'Tools needs tracing')
            yield* shoot(page, `${viewport.name}-04-tools.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // One dev process, three CLI calls, two Chromium pages of four tabs each.
      180_000,
    )
  })
})
