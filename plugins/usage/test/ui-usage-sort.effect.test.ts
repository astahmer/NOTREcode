// @vitest-environment happy-dom
import { SqliteClient } from '@effect/sql-sqlite-node'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { sqlUsageStore } from '@notrecode/usage/store-sql'
import { usagePlugin } from '@notrecode/usage'
import { usageDashboard } from '@notrecode/usage/contracts'
import { Effect, Layer } from 'effect'
import type { UsageEntry } from '@notrecode/runtime-contracts/usage'
import { defaultFilters, type QuotaAccount, type RequestFilters, type UsageFilters, type UsageTab } from '../src/ui/usage-model.ts'
import { LoadDashboard, LoadQuota, LoadRequests, LoadTools, ReadInstance, UsageMessage, UsageNoDeps, UsageUrl, usageUrl } from '../src/ui/usage.ts'

/**
 * The Usage panel's tables sort by their column headers: Tools, Requests and the Quota list. A header is a button, so
 * clicking it sorts by that column and clicking it again turns the order around; the sorted column shows an arrow and
 * carries `aria-sort`. The order lives in the panel's own typed URL state (`p.usage.<panel>.requestsSort`) like every
 * other list sort, so a link, a reload and Back land on the same order, and two Usage panels keep their own.
 */

const now = 1_766_000_000_000
const day = 86_400_000

/** One table's order, as the panel holds it and as the address bar spells it (`cost:desc`). */
interface TableSort {
  readonly column: string
  readonly direction: 'asc' | 'desc'
}

/** The orders a panel holds: one per table. */
interface Sorts {
  readonly requests: TableSort
  readonly tools: TableSort
  readonly skills: TableSort
  readonly quota: TableSort
}

/** The order a panel opens with: newest call first, busiest operation first, most loaded skill first, accounts A to Z. */
const opening: Sorts = {
  requests: { column: 'when', direction: 'desc' },
  tools: { column: 'calls', direction: 'desc' },
  skills: { column: 'loads', direction: 'desc' },
  quota: { column: 'name', direction: 'asc' },
}

const entry = (overrides: Partial<UsageEntry>): UsageEntry => ({
  provider: 'anthropic',
  model: 'anthropic/opus',
  participant: 'agent:a',
  thread: 't1',
  account: 'claude-work',
  project: '/src/notrecode',
  inputTokens: 1_000,
  outputTokens: 100,
  cachedTokens: 400,
  cacheWriteTokens: 100,
  reasoningTokens: 0,
  costMicros: 3_000_000,
  measured: true,
  purpose: 'agent',
  outcome: 'succeeded',
  durationMs: 9_000,
  ttftMs: 900,
  reason: null,
  at: now - day,
  ...overrides,
})

/** Three calls whose cost order is not their time order: newest first is opus at $3.00. */
const requests: ReadonlyArray<UsageEntry> = [
  entry({}),
  entry({ provider: 'openai', model: 'openai/gpt', account: 'openai-api', costMicros: 1_000_000, at: now - 2 * day }),
  entry({ provider: 'meta', model: 'meta/llama', account: null, costMicros: 2_000_000, at: now - 3 * day }),
]

const requestFilters = { outcome: '', search: '' } as const

const requestsLoaded = () =>
  UsageMessage.LoadedRequests({
    key: UsageUrl.requestsKey(defaultFilters, requestFilters, 0),
    requests,
    total: requests.length,
    outcomes: { succeeded: requests.length, failed: 0, aborted: 0 },
    titles: { t1: 'Port the usage page' },
    append: false,
    now,
  })

/** Three operations whose call order (`usage.record` busiest) is not their p95 order, nor their size order. */
const operations = [
  {
    operationId: 'runs.start',
    plugin: 'runs',
    calls: 10,
    failures: 1,
    callers: { agent: 1 },
    p50Ms: 5,
    p95Ms: 2,
    bytesOut: 2_048,
    p50Bytes: 200,
    p95Bytes: 400,
  },
  // A server that does not measure answers yet sends no sizes.
  { operationId: 'usage.record', plugin: 'observability', calls: 100, failures: 0, callers: { agent: 1 }, p50Ms: 1, p95Ms: 40 },
  {
    operationId: 'threads.list',
    plugin: 'threads',
    calls: 50,
    failures: 0,
    callers: { agent: 1 },
    p50Ms: 3,
    p95Ms: 9,
    bytesOut: 900_000,
    p50Bytes: 18_000,
    p95Bytes: 20_000,
  },
] as const

const toolsLoaded = () => UsageMessage.LoadedTools({ key: UsageUrl.toolsKey(defaultFilters), operations })

const account = (id: string, name: string, usedPercent: number): QuotaAccount => ({
  id,
  kind: 'subscription',
  name,
  provider: 'anthropic',
  enabled: true,
  state: 'known',
  plan: 'max',
  checkedAt: now,
  // Every account of one kind reports its windows under the same ids.
  windows: [{ id: 'five_hour', label: 'Session', usedPercent, resetsAt: now + day }],
})

const quotaLoaded = () => UsageMessage.LoadedQuota({ accounts: [account('z', 'Zed', 95), account('a', 'Alpha', 10), account('b', 'Beta', 60)] })

const store = Layer.orDie(sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))))

/** SAFETY: `makeKernel` builds the runner's full kernel; this test drives only the usage operations it carries. */
const realKernel = Effect.map(makeKernel([usagePlugin]), kernel => kernel as KernelShape)

/** The dashboard read the Quota tab starts beside `accounts.list`; an empty store leaves every figure at zero. */
const dashboardLoaded = (kernel: KernelShape) =>
  Effect.map(
    kernel.invoke(usageDashboard, {
      ...UsageUrl.windowOf(defaultFilters, now),
      grain: 'day',
      group: 'model',
      utcOffsetMinutes: -new Date(now).getTimezoneOffset(),
    }),
    dashboard => UsageMessage.LoadedDashboard({ key: UsageUrl.dashboardKey(defaultFilters), dashboard, titles: {}, now }),
  )

/** The rows on screen, in the order they are drawn: the one thing a table's sort has to change. */
const shown = (s: { all: (locator: Locator.Locator) => ReadonlyArray<Locator.Node> }, part: string) =>
  s.all(Locator.attr('data-part', part)).map(row => Locator.textOf(row))

const sortOf = (name: string) => new URLSearchParams(globalThis.location.search).get(name)

/**
 * The write the page runs for a chosen sort: a sort is a deliberate choice, so it adds a history entry, and it names
 * every order the panel holds, so choosing one table's order never clears another's.
 */
const writeBack = (
  s: { expectHas: (target: any) => void; resolve: (target: any, value: any) => void },
  view: { readonly tab: UsageTab; readonly filters: UsageFilters; readonly requests: RequestFilters },
  sorts: Sorts,
) => {
  const values = { ...view, sorts }
  s.expectHas(UsageUrl.save({ ...values, mode: 'push' }))
  Effect.runSync(usageUrl.write(UsageUrl.valuesOf(values), 'push'))
  s.resolve(usageUrl.writing, undefined)
}

describe('Usage tables sort by their headers', () => {
  it.effect('a Requests header sorts the log, clicking it again turns the order around, and the arrow and the URL follow', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=requests')
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadRequests, requestsLoaded())
      const view = { tab: 'requests', filters: defaultFilters, requests: requestFilters } as const
      // Newest first until someone asks otherwise: the read's own order, with the arrow on When.
      assert.include(shown(s, 'usage-request')[0] ?? '', 'anthropic/opus')
      s.expect(Locator.attr('aria-sort', 'descending')).toExist()
      // A header is a button, so the keyboard reaches it and Enter activates it.
      s.expect(HtmlLocator.role('button', { name: /Cost/ })).toExist()
      s.click(Locator.attr('data-sort', 'cost'))
      s.expect(Locator.attr('data-sort', 'cost')).toHaveText('Cost ↓')
      assert.include(shown(s, 'usage-request')[0] ?? '', 'anthropic/opus')
      assert.include(shown(s, 'usage-request')[2] ?? '', 'openai/gpt')
      writeBack(s, view, { ...opening, requests: { column: 'cost', direction: 'desc' } })
      assert.strictEqual(sortOf('p.usage.requestsSort'), 'cost:desc')
      // The same header again: the other way round, the arrow turned with it.
      s.click(Locator.attr('data-sort', 'cost')).expect(Locator.attr('data-sort', 'cost')).toHaveText('Cost ↑')
      assert.include(shown(s, 'usage-request')[0] ?? '', 'openai/gpt')
      assert.include(shown(s, 'usage-request')[2] ?? '', 'anthropic/opus')
      writeBack(s, view, { ...opening, requests: { column: 'cost', direction: 'asc' } })
      assert.strictEqual(sortOf('p.usage.requestsSort'), 'cost:asc')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('a link carries the order it names, and a column nobody sorted by yet starts the way its words read', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=requests&p.usage.requestsSort=cost:asc')
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadRequests, requestsLoaded())
      assert.deepStrictEqual(s.model.requestsSort, { column: 'cost', direction: 'asc' })
      // A name starts A to Z on its first click.
      s.send(UsageMessage.ChoseSort({ table: 'requests', column: 'model' }))
      assert.deepStrictEqual(s.model.requestsSort, { column: 'model', direction: 'asc' })
      writeBack(
        s,
        { tab: s.model.tab, filters: s.model.filters, requests: s.model.requestFilters },
        { ...opening, requests: { column: 'model', direction: 'asc' } },
      )
      assert.strictEqual(sortOf('p.usage.requestsSort'), 'model:asc')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('a Tools header sorts the operations by a percentile, by name or by the bytes they sent', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=tools')
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadTools, toolsLoaded())
      const view = { tab: 'tools', filters: defaultFilters, requests: requestFilters } as const
      // Busiest first until someone asks otherwise.
      assert.include(shown(s, 'usage-tool')[0] ?? '', 'usage.record')
      s.click(Locator.attr('data-sort', 'p95'))
      assert.include(shown(s, 'usage-tool')[0] ?? '', 'usage.record')
      assert.include(shown(s, 'usage-tool')[2] ?? '', 'runs.start')
      writeBack(s, view, { ...opening, tools: { column: 'p95', direction: 'desc' } })
      assert.strictEqual(sortOf('p.usage.toolsSort'), 'p95:desc')
      s.click(Locator.attr('data-sort', 'operation'))
      assert.include(shown(s, 'usage-tool')[0] ?? '', 'runs.start')
      writeBack(s, view, { ...opening, tools: { column: 'operation', direction: 'asc' } })
      assert.strictEqual(sortOf('p.usage.toolsSort'), 'operation:asc')
      s.click(Locator.attr('data-sort', 'bytes'))
      writeBack(s, view, { ...opening, tools: { column: 'bytes', direction: 'desc' } })
      assert.include(shown(s, 'usage-tool')[0] ?? '', 'threads.list')
      assert.include(shown(s, 'usage-tool')[0] ?? '', '878.9 KiB')
      assert.include(shown(s, 'usage-tool')[1] ?? '', '2.0 KiB')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('Tools sorts failures by how many and by how often, each its own column', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=tools')
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      // Many failures among many calls, against few failures that are most of a rare operation's calls.
      const flaky = [
        { operationId: 'usage.record', plugin: 'observability', calls: 1_000, failures: 40, callers: { agent: 1 }, p50Ms: 1, p95Ms: 2 },
        { operationId: 'runs.start', plugin: 'runs', calls: 4, failures: 3, callers: { agent: 1 }, p50Ms: 1, p95Ms: 2 },
        { operationId: 'threads.list', plugin: 'threads', calls: 50, failures: 0, callers: { agent: 1 }, p50Ms: 1, p95Ms: 2 },
      ]
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadTools, UsageMessage.LoadedTools({ key: UsageUrl.toolsKey(defaultFilters), operations: flaky }))
      const view = { tab: 'tools', filters: defaultFilters, requests: requestFilters } as const
      s.click(Locator.attr('data-sort', 'failures'))
      assert.include(shown(s, 'usage-tool')[0] ?? '', 'usage.record')
      writeBack(s, view, { ...opening, tools: { column: 'failures', direction: 'desc' } })
      s.click(Locator.attr('data-sort', 'fail-rate'))
      assert.include(shown(s, 'usage-tool')[0] ?? '', 'runs.start')
      assert.include(shown(s, 'usage-tool')[0] ?? '', '75%')
      writeBack(s, view, { ...opening, tools: { column: 'fail-rate', direction: 'desc' } })
      assert.strictEqual(sortOf('p.usage.toolsSort'), 'fail-rate:desc')
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('Quota orders its accounts by the column it shows, and the shown arrow says which way', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=quota')
      const kernel = yield* realKernel
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadQuota, quotaLoaded())
        .resolve(LoadDashboard, yield* dashboardLoaded(kernel))
      const view = { tab: 'quota', filters: defaultFilters, requests: requestFilters } as const
      // Accounts read A to Z until someone asks otherwise.
      assert.include(shown(s, 'usage-account')[0] ?? '', 'Alpha')
      s.expect(Locator.attr('data-usage-sort', 'name')).toHaveText('Account ↑')
      // A window warns from 80 % used, so Zed's 95 % reads warning while Alpha's 10 % stays accent.
      s.expect(Locator.inside(HtmlLocator.role('meter', { name: 'Session: 95% used' }), Locator.attr('data-tone', 'warning')))
        .toExist()
        .expect(Locator.inside(HtmlLocator.role('meter', { name: 'Session: 10% used' }), Locator.attr('data-tone', 'accent')))
        .toExist()
      s.click(Locator.attr('data-usage-sort', 'used')).expect(Locator.attr('data-usage-sort', 'used')).toHaveText('Used ↓')
      assert.include(shown(s, 'usage-account')[0] ?? '', 'Zed')
      writeBack(s, view, { ...opening, quota: { column: 'used', direction: 'desc' } })
      assert.strictEqual(sortOf('p.usage.quotaSort'), 'used:desc')
      // The same column again: the other way round.
      s.click(Locator.attr('data-usage-sort', 'used')).expect(Locator.attr('data-usage-sort', 'used')).toHaveText('Used ↑')
      assert.include(shown(s, 'usage-account')[0] ?? '', 'Alpha')
      writeBack(s, view, { ...opening, quota: { column: 'used', direction: 'asc' } })
      assert.strictEqual(sortOf('p.usage.quotaSort'), 'used:asc')
      globalThis.history.replaceState(null, '', '/')
    }).pipe(Effect.provide(store)),
  )
})
