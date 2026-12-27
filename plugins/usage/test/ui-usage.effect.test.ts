// @vitest-environment happy-dom
import { SqliteClient } from '@effect/sql-sqlite-node'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { agent } from '@notrecode/kernel-test/invocation'
import { sqlUsageStore } from '@notrecode/usage/store-sql'
import { usagePlugin } from '@notrecode/usage'
import { usageDashboard, usageRequests } from '@notrecode/usage/contracts'
import { type UsageRecordInput, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import {
  LoadDashboard,
  LoadQuota,
  LoadRequests,
  LoadSkills,
  LoadTools,
  UsageEvents,
  ReadInstance,
  SeedDays,
  UsageMessage,
  UsageNoDeps,
  UsageUrl,
  usageUrl,
} from '../src/ui/usage.ts'
import { defaultFilters } from '../src/ui/usage-model.ts'

/**
 * Observe › Usage after dshfiles' Usage page (owner round 28, `plugins/usage/README.md`). The store is
 * real: `usage.record` writes rows into SQLite, and each screen is built from what `usage.dashboard` and
 * `usage.requests` answer there. No fixture stands in for a number.
 */

const day = 86_400_000
/** A fixed "now" on the test clock, mid-afternoon, so the window holds whole days. */
const now = 1_766_000_000_000

const call = (overrides: Partial<UsageRecordInput>): UsageRecordInput => ({
  provider: 'anthropic',
  model: 'anthropic/opus',
  inputTokens: 1_000,
  outputTokens: 100,
  cachedTokens: 600,
  cacheWriteTokens: 100,
  costMicros: 2_000_000,
  measured: true,
  purpose: 'agent',
  ...overrides,
})

const store = Layer.orDie(sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))))

/**
 * A kernel over that store.
 * SAFETY: `makeKernel` builds the runner's full kernel; these tests drive only the usage operations it carries.
 */
const realKernel = Effect.map(makeKernel([usagePlugin]), kernel => kernel as KernelShape)

const recordAt = (kernel: KernelShape, at: number, input: Partial<UsageRecordInput> & { readonly thread?: string }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at)
    yield* kernel
      .invoke(usageRecord, call(input))
      .pipe(withInvocation(agent('agent:a', { scope: input.thread === undefined ? {} : { thread: input.thread }, correlationId: 'c' })))
  })

/** Two models, two accounts, two threads, a compaction and a failure in this window; one cheaper call the week before. */
const seed = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* recordAt(kernel, now - 9 * day, { costMicros: 1_000_000 })
    yield* recordAt(kernel, now - 2 * day, { thread: 't1', account: 'claude-work', project: '/src/notrecode', ttftMs: 400, durationMs: 4_000 })
    yield* recordAt(kernel, now - day, { thread: 't1', account: 'claude-work', project: '/src/notrecode', ttftMs: 600, durationMs: 6_000 })
    yield* recordAt(kernel, now - day, {
      thread: 't2',
      model: 'openai/gpt',
      provider: 'openai',
      account: 'openai-api',
      project: '/src/web',
      costMicros: 500_000,
      purpose: 'compaction',
    })
    yield* recordAt(kernel, now - 3_600_000, {
      thread: 't2',
      model: 'openai/gpt',
      provider: 'openai',
      outcome: 'failed',
      reason: 'rate-limited',
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      costMicros: 0,
    })
  })

const window = UsageUrl.windowOf(defaultFilters, now)

/** The three `usage.report` groupings the cache hit card draws, from the same kernel as the dashboard. */
const cacheOf = (kernel: KernelShape) =>
  Effect.map(
    Effect.all({
      model: kernel.invoke(usageReport, { groupBy: 'model', ...window }),
      account: kernel.invoke(usageReport, { groupBy: 'account', ...window }),
      harness: kernel.invoke(usageReport, { groupBy: 'participant', ...window }),
    }),
    reports => ({ model: reports.model.groups, account: reports.account.groups, harness: reports.harness.groups }),
  )

const dashboardOf = (kernel: KernelShape) =>
  Effect.map(
    Effect.all([
      kernel.invoke(usageDashboard, {
        ...window,
        grain: 'day',
        group: 'model',
        utcOffsetMinutes: -new Date(now).getTimezoneOffset(),
      }),
      cacheOf(kernel),
    ]),
    ([dashboard, cache]) =>
      UsageMessage.LoadedDashboard({
        key: UsageUrl.dashboardKey(defaultFilters),
        dashboard,
        cache,
        titles: { t1: 'Port the usage page', t2: 'Fix the web build' },
        now,
      }),
  )

describe('Usage overview over the real store', () => {
  it.effect('draws the totals against the previous week, the charts, the table, the calendar and the costliest threads', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, usageUrl.defaults)
        .expect(Locator.attr('data-usage-loading', ''))
        .toExist()
        .resolve(LoadDashboard, yield* dashboardOf(kernel))
        .expect(Locator.attr('id', 'usage-total-cost'))
        // $4.50 this week against $1.00 the week before.
        .toHaveText('Cost$4.50↑ 350%vs previous period')
        .expect(Locator.attr('id', 'usage-total-requests'))
        .toHaveText('Requests4↑ 300%vs previous period')
        .expect(Locator.attr('id', 'usage-chart'))
        .toExist()
        .expect(Locator.attr('id', 'usage-where-map'))
        .toExist()
        .expect(Locator.attr('id', 'usage-calendar-grid'))
        .toExist()
        .expect(Locator.attr('id', 'usage-tokens-chart'))
        .toExist()
        .expect(Locator.attr('id', 'usage-latency-chart'))
        .toExist()
        // The section notes read as words: a formatter's name never lands in the copy.
        .expect(Locator.text('of input tokens read from the cache'))
        .toExist()
        .expect(Locator.text('Time to first token and duration, answered calls'))
        .toExist()
        .expect(Locator.text('UsageFormat.'))
        .toBeAbsent()
        // Costliest first: opus's $4.00 above gpt's $0.50, each with its share of the window.
        .expect(Locator.attr('data-key', 'opus'))
        .toExist()
        .expect(Locator.text('Port the usage page'))
        .toExist()
        .click(HtmlLocator.role('button', { name: /Port the usage page/ }))
        .emitted(UsageEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Port the usage page' } }))
    }).pipe(Effect.provide(store)),
  )

  it.effect('names what caused the cache misses, largest first, against the previous period', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const none = { newText: 0, compaction: 0, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 }
      const textOf = (cause: string) => Locator.attr('data-cause', cause)
      const kernel = yield* realKernel
      yield* recordAt(kernel, now - 9 * day, { cacheMisses: { ...none, newText: 400 } })
      yield* recordAt(kernel, now - day, { cacheMisses: { ...none, newText: 100, compaction: 300 } })
      yield* recordAt(kernel, now - day, { cachedTokens: 800 })
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, usageUrl.defaults)
        .resolve(LoadDashboard, yield* dashboardOf(kernel))
        .expect(textOf('compaction'))
        .toHaveText('After compactionShortened prompt, written again30015.0%↑ 15.0 pt')
        .expect(textOf('newText'))
        .toHaveText('New textMessages, tool results and files1005.0%↓ 35.0 pt')
        .expect(textOf('unclassified'))
        .toHaveText('Not classifiedSubagents and agents that report only totals20010.0%↑ 10.0 pt')
        .expect(Locator.attr('id', 'usage-cache-misses'))
        .toHaveText(/30\.0% of input tokens not read from the cache · ↓ 10\.0 pt since the previous period/)
        .expect(textOf('expired'))
        .toBeAbsent()
    }).pipe(Effect.provide(store)),
  )

  it.effect('shows no change against a period that named no cause', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* realKernel
      yield* recordAt(kernel, now - 9 * day, {})
      yield* recordAt(kernel, now - day, {
        cacheMisses: { newText: 0, compaction: 400, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 },
      })
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, usageUrl.defaults)
        .resolve(LoadDashboard, yield* dashboardOf(kernel))
        .expect(Locator.attr('data-cause', 'compaction'))
        .toHaveText('After compactionShortened prompt, written again40040.0%–')
    }).pipe(Effect.provide(store)),
  )

  it.effect('draws cache hit per model, account and harness from the window’s usage reports, one tab each', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, usageUrl.defaults)
        .resolve(LoadDashboard, yield* dashboardOf(kernel))
        .expect(Locator.attr('id', 'usage-cache-hit'))
        .toExist()
        // One table at a time, behind a tab per group: Model first.
        .expect(HtmlLocator.role('tab', { name: 'Model' }))
        .toHaveAttribute('aria-selected', 'true')
        .expect(Locator.attr('data-group', 'account'))
        .toBeAbsent()
        .expect(Locator.attr('data-group', 'model'))
        .toExist()
        .expect(Locator.text('60%'))
        .toExist()
        .click(HtmlLocator.role('tab', { name: 'Harness' }))
        .expect(HtmlLocator.role('tab', { name: 'Harness' }))
        .toHaveAttribute('aria-selected', 'true')
        .expect(Locator.attr('data-group', 'model'))
        .toBeAbsent()
        .expect(Locator.attr('data-group', 'harness'))
        .toExist()
    }).pipe(Effect.provide(store)),
  )

  it.effect('“Where it went” splits the same window by account and by purpose without another read', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, usageUrl.defaults)
      s.resolve(LoadDashboard, yield* dashboardOf(kernel))
      s.send(UsageMessage.ChoseShare({ share: 'purpose' }))
      const purposes = s.model.dashboard?.shares.purpose.map(share => [share.key, share.costMicros])
      assert.deepStrictEqual(purposes, [
        ['agent', 4_000_000],
        ['compaction', 500_000],
      ])
      assert.strictEqual(s.model.share, 'purpose')
    }).pipe(Effect.provide(store)),
  )

  it.effect('a link names the tab, range, group and purpose it opens on, and a choice writes them back', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=requests&p.usage.range=30d&p.usage.purpose=agent&p.usage.outcome=failed')
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
      assert.deepStrictEqual(
        [s.model.tab, s.model.filters.range, s.model.filters.purpose, s.model.requestFilters.outcome],
        ['requests', '30d', 'agent', 'failed'],
      )
      // The page's write as its Command runs it: this view's values, under this panel's names.
      const written = () => {
        const view = {
          tab: s.model.tab,
          filters: s.model.filters,
          requests: s.model.requestFilters,
          sorts: UsageUrl.sortsOf(s.model),
        }
        s.expectHas(UsageUrl.save({ ...view, mode: 'push' }))
        Effect.runSync(usageUrl.write(UsageUrl.valuesOf(view), 'push'))
        s.resolve(usageUrl.writing, undefined)
      }
      s.send(UsageMessage.ChoseGroup({ group: 'project' }))
      written()
      assert.include(globalThis.location.search, 'p.usage.group=project')
      s.send(UsageMessage.ChoseRange({ range: '7d' }))
      written()
      assert.notInclude(globalThis.location.search, 'p.usage.range=', 'the default range is never written')
      // Each choice switched the one read in flight: settle the last.
      s.resolve(LoadRequests, UsageMessage.FailedLoad({ part: 'requests', key: 'settled', message: '' }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('Custom on the Tools tab keeps the window on screen, never a 1970 day or a negative since', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=tools')
      yield* TestClock.setTime(now)
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
      // Tools reads no dashboard: nothing has told the page the time yet when Custom is picked.
      s.send(UsageMessage.ChoseRange({ range: 'custom' }))
      s.resolve(usageUrl.writing, undefined)
      assert.notStrictEqual(s.model.filters.from, '1970-01-01')
      const window = UsageUrl.windowOf(s.model.filters, now)
      assert.isAtLeast(window.from, 0)
      assert.deepStrictEqual(window, { from: now - 7 * day, to: now })
      s.resolve(LoadTools, UsageMessage.FailedLoad({ part: 'tools', key: 'settled', message: '' }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('keeps the amount a reader types in Custom’s span until the edit is committed', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=tools&p.usage.range=custom&p.usage.last=24h')
      const scene = yield* HtmlScene.make(UsageNoDeps, {})
      const amount = Locator.attr('id', 'usage-span-amount')
      scene
        .resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadTools, UsageMessage.FailedLoad({ part: 'tools', key: 'settled', message: '' }))
        .type(amount, '4')
        .expect(amount)
        .toHaveValue('4')
        .type(amount, '48')
        .expect(amount)
        .toHaveValue('48')
        .change(amount, '48')
        .expect(amount)
        .toHaveValue('48')
        .resolve(usageUrl.writing, undefined)
        .resolve(LoadTools, UsageMessage.FailedLoad({ part: 'tools', key: 'settled', message: '' }))
      // The span keeps 48 once the edit lands: a value it cannot take goes back to it.
      scene.type(amount, '0').change(amount, '0').expect(amount).toHaveValue('48')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('a custom span back from now opens from its link, writes its choice back, and Dates reads the clock', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=tools&p.usage.range=custom&p.usage.last=10m')
      const scene = yield* HtmlScene.make(UsageNoDeps, {})
      scene
        .resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .expect(Locator.attr('data-usage-custom', 'last'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('id', 'usage-span-amount'))
        .toHaveValue('10')
        .resolve(LoadTools, UsageMessage.FailedLoad({ part: 'tools', key: 'settled', message: '' }))
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
      assert.deepStrictEqual(UsageUrl.windowOf(s.model.filters, now), { from: now - 600_000, to: now })
      assert.deepStrictEqual(UsageUrl.windowOf({ ...s.model.filters, last: '6mo' }, now).to, now)
      s.send(UsageMessage.ChoseSpan({ amount: 2, unit: 'h' }))
      const view = { tab: s.model.tab, filters: s.model.filters, requests: s.model.requestFilters, sorts: UsageUrl.sortsOf(s.model) }
      s.expectHas(UsageUrl.save({ ...view, mode: 'push' }))
      Effect.runSync(usageUrl.write(UsageUrl.valuesOf(view), 'push'))
      s.resolve(usageUrl.writing, undefined)
      assert.include(globalThis.location.search, 'p.usage.last=2h')
      // Dates starts from the window on screen, on the clock: the last answer's time is never read.
      s.send(UsageMessage.ChoseCustomKind({ kind: 'dates' }))
      s.expectHas(SeedDays.make({ filters: s.model.filters }))
      s.resolve(SeedDays, UsageMessage.ChoseDays({ from: '2025-12-17', to: '2025-12-17' }))
      s.resolve(usageUrl.writing, undefined)
      assert.deepStrictEqual([s.model.filters.last, s.model.filters.from, s.model.filters.to], ['', '2025-12-17', '2025-12-17'])
      s.resolve(LoadTools, UsageMessage.FailedLoad({ part: 'tools', key: 'settled', message: '' }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('an answer to an older filter set is dropped, never drawn over the newer one', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, usageUrl.defaults)
      const stale = yield* dashboardOf(kernel)
      s.send(UsageMessage.ChoseRange({ range: '30d' }))
      s.resolve(usageUrl.writing, undefined)
      s.send(stale)
      assert.isNull(s.model.dashboard, 'the 7-day answer arrived after the person chose 30 days')
      s.resolve(LoadDashboard, UsageMessage.FailedLoad({ part: 'dashboard', key: 'settled', message: '' }))
      globalThis.history.replaceState(null, '', '/')
    }).pipe(Effect.provide(store)),
  )
})

describe('Usage requests over the real store', () => {
  it.effect('a subscription with no plan price offers to enter it in its own row', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const loaded = yield* dashboardOf(yield* realKernel)
      const row = {
        account: 'plan-a',
        source: { kind: 'unknown' as const, reason: 'The CLI reported no plan.' },
        apiMicros: 2_400_000,
        unpricedModels: [],
        plan: null,
        planMicros: null,
        timesPlan: null,
      }
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadDashboard, {
          ...loaded,
          dashboard: { ...loaded.dashboard, totals: { ...loaded.dashboard.totals, requests: 1 }, subscriptions: { pricedAt: 0, rows: [row] } },
        })
        .expect(Locator.attr('data-account', 'plan-a'))
        .toHaveAttribute('data-tip', /CLI reported no plan/u)
        .expect(Locator.attr('data-account', 'plan-a'))
        .toHaveText('plan-a$2.40 APIAdd plan price')
        .click(HtmlLocator.role('button', { name: 'Add plan price' }))
        .emitted(UsageEvents.RunCommand({ command: 'settings.section', input: { section: 'general', query: 'usage.subscriptions' } }))
    }).pipe(Effect.provide(store)),
  )

  it.effect('a model with no price is named beside the sum, and a plan in euros asks for its rate', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const loaded = yield* dashboardOf(yield* realKernel)
      const partial = {
        account: 'plan-b',
        source: { kind: 'settings' as const },
        apiMicros: 2_600_000,
        unpricedModels: ['gpt-5.1-codex'],
        plan: { amount: 18, currency: 'EUR', usdPerUnit: 1 },
        planMicros: 1_000_000,
        timesPlan: 2.6,
      }
      const noRate = {
        account: 'plan-c',
        source: { kind: 'settings' as const },
        apiMicros: 2_600_000,
        unpricedModels: [],
        plan: { amount: 18, currency: 'EUR' },
        planMicros: 1_000_000,
        timesPlan: null,
      }
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadDashboard, {
          ...loaded,
          dashboard: {
            ...loaded.dashboard,
            totals: { ...loaded.dashboard.totals, requests: 1 },
            subscriptions: {
              pricedAt: 0,
              rows: [
                partial,
                noRate,
                { ...partial, account: 'low', apiMicros: 400_000, unpricedModels: [], timesPlan: 0.4 },
                {
                  ...partial,
                  source: { kind: 'official' as const, provider: 'sample', plan: 'sample', read: '2026-12-27', url: 'https://example.org/' },
                  plan: { amount: 17, currency: 'USD' },
                  account: 'high',
                  apiMicros: 12_000_000,
                  unpricedModels: [],
                  timesPlan: 12,
                },
                { ...partial, account: 'unknown', apiMicros: null, timesPlan: null },
              ],
            },
          },
        })
        .expect(Locator.attr('data-account', 'plan-b'))
        .toHaveAttribute('data-tip', /at least \$1\.60 above the plan.*No API price for gpt-5\.1-codex/u)
        .expect(Locator.attr('data-account', 'plan-b'))
        .toHaveText('plan-b≥ $2.60 API · €1.00 plan · 1 model unpriced≥2.6×')
        .expect(Locator.attr('data-account', 'low'))
        .toHaveAttribute('aria-label', /Your price.*\$0\.60 below the plan/u)
        .expect(Locator.attr('data-account', 'low'))
        .toHaveText('low$0.40 API · €1.00 plan0.4×')
        .expect(Locator.attr('data-account', 'high'))
        .toHaveAttribute('data-tip', /Official price, read .*excludes tax, annual billing and discounts.*\$11\.00 above the plan.*full bar is 3×/u)
        .expect(Locator.attr('data-account', 'high'))
        .toHaveText('high$12.00 API · $1.00 plan12.0×')
        .expect(Locator.attr('data-account', 'unknown'))
        .toHaveAttribute('aria-label', /Comparison unknown.*No API price for gpt-5\.1-codex/u)
        .expect(Locator.attr('data-account', 'unknown'))
        .toHaveText('unknownAPI price unknown · €1.00 plan · 1 model unpriced?')
        .expect(Locator.attr('data-account', 'plan-c'))
        .toHaveText('plan-c$2.60 API · €1.00 planAdd EUR rate')
        .click(HtmlLocator.role('button', { name: 'Add EUR rate' }))
        .emitted(UsageEvents.RunCommand({ command: 'settings.section', input: { section: 'general', query: 'usage.subscriptions' } }))
    }).pipe(Effect.provide(store)),
  )

  it.effect('Quota with no AI account offers the AI accounts panel', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=quota')
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadQuota, UsageMessage.LoadedQuota({ accounts: [] }))
        .resolve(LoadDashboard, yield* dashboardOf(yield* realKernel))
        .expect(Locator.text('No AI account yet'))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Open AI accounts' }))
        .emitted(UsageEvents.OpenPanel({ kind: 'ai-accounts', params: {} }))
    }).pipe(Effect.provide(store)),
  )

  it.effect('Skills counts loads by agents and by people, and lists the installed skills nobody loaded', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=skills')
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(
          LoadSkills,
          UsageMessage.LoadedSkills({
            key: UsageUrl.toolsKey(defaultFilters),
            skills: [
              { skill: 'ask-council', loads: 5, byAgents: 3, lastLoadedAt: now - 2 * 3_600_000 },
              { skill: 'animate', loads: 0, byAgents: 0, lastLoadedAt: null },
            ],
            now,
          }),
        )
        .expect(Locator.attr('data-part', 'usage-skill'))
        .toHaveCount(2)
        .expect(Locator.text('By people'))
        .toExist()
        .expect(Locator.text('animate'))
        .toExist()
        .expect(Locator.text('2h'))
        .toExist()
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('lists each call with its status, counts every outcome, and narrows to the failures', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=requests')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const page = yield* kernel.invoke(usageRequests, { ...UsageUrl.windowOf(defaultFilters, now), limit: 50, offset: 0 })
      const requests = { outcome: '', search: '' } as const
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(
          LoadRequests,
          UsageMessage.LoadedRequests({
            key: UsageUrl.requestsKey(defaultFilters, requests, 0),
            ...page,
            titles: { t2: 'Fix the web build' },
            append: false,
            now,
          }),
        )
        .expect(Locator.attr('data-usage-outcome', ''))
        .toHaveText('All 4')
        .expect(Locator.attr('data-usage-outcome', 'failed'))
        .toHaveText('Failed 1')
        .expect(Locator.attr('data-outcome', 'failed'))
        .toExist()
        .expect(Locator.text('rate-limited'))
        .toExist()
      assert.deepStrictEqual(
        page.requests.map(entry => entry.outcome),
        ['failed', 'succeeded', 'succeeded', 'succeeded'],
      )
      globalThis.history.replaceState(null, '', '/')
    }).pipe(Effect.provide(store)),
  )
})
