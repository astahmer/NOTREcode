import { Context, Effect, Layer } from 'effect'
import type { UsageEntry, UsageGroup, UsageQuery, UsageReport, UsageStoreError } from '@notrecode/runtime-contracts/usage'
import type { UsageRequests, UsageRequestsQuery } from './usage-contracts.ts'
import type { CacheDay } from './usage-cache-falls.ts'
import { type UsageDashboardRead, UsageDashboards, type UsageDashboardRows } from './usage-dashboard.ts'
import { isModelNamed, modelKeyOf } from './usage-model-key.ts'
import { type KeepTurns, type KeptTurns, UsageTurns } from './usage-turns.ts'

/** One recorded call as a thread's route list reads it: who paid, which model, when. */
export interface UsageCall {
  readonly run: string | null
  readonly account: string | null
  readonly provider: string
  readonly model: string
  readonly at: number
}

/** Output tokens whose time is known and the time the model worked for them, tools left out; both 0 when none is. */
export interface UsageSpeedSums {
  readonly outputMs: number
  readonly outputTokens: number
}

/** One thread's timed calls, summed: what `usage.threadTiming` divides. Untimed calls add to no field. */
export interface UsageTimingSums extends UsageSpeedSums {
  readonly ttftCalls: number
  readonly ttftMs: number
}

export interface UsageStoreShape {
  /** Stores one call and answers true, or stores nothing and answers false when `once` names a spend already stored. */
  readonly append: (entry: UsageEntry, once?: string) => Effect.Effect<boolean, UsageStoreError>
  readonly report: (query: UsageQuery) => Effect.Effect<UsageReport, UsageStoreError>
  /** One thread's calls, oldest first, the newest `limit` of them. */
  readonly calls: (query: { readonly thread: string; readonly limit: number }) => Effect.Effect<ReadonlyArray<UsageCall>, UsageStoreError>
  readonly timing: (query: { readonly thread: string }) => Effect.Effect<UsageTimingSums, UsageStoreError>
  /** The measured output of the thread's latest agent run, and its time. */
  readonly lastTurn: (query: { readonly thread: string }) => Effect.Effect<UsageSpeedSums, UsageStoreError>
  /** The kept times of one thread's turns, and the place in its runs they reach (`UsageTurns.ofThread`). */
  readonly turns: (thread: string) => Effect.Effect<KeptTurns, UsageStoreError>
  readonly keepTurns: (turns: KeepTurns) => Effect.Effect<void, UsageStoreError>
  /** The request log: one page newest first, and the per-outcome counts the filters match. */
  readonly requests: (query: UsageRequestsQuery) => Effect.Effect<UsageRequests, UsageStoreError>
  /** `usage.dashboard`'s rows: the calls of both windows added up per slot, and each bar's latencies. */
  readonly dashboard: (read: UsageDashboardRead) => Effect.Effect<UsageDashboardRows, UsageStoreError>
  /** The calls of `[from, to)` added up per UTC day, model, provider and thread: what `usage.cacheFalls` judges. */
  readonly cacheDays: (query: { readonly from: number; readonly to: number }) => Effect.Effect<ReadonlyArray<CacheDay>, UsageStoreError>
  /**
   * Stores imported calls under one source, keyed by the source's own id so a rerun only adds what was never there.
   * `dryRun` reports what would happen and writes nothing.
   */
  readonly importEntries: (input: UsageImportInput) => Effect.Effect<UsageImportResult, UsageStoreError>
}

/** One imported call: the source's own id for it, and the entry as this installation stores it. */
export interface ImportedUsageEntry {
  readonly sourceId: string
  readonly entry: UsageEntry
}

interface UsageImportInput {
  readonly source: string
  readonly entries: ReadonlyArray<ImportedUsageEntry>
  readonly dryRun?: boolean | undefined
}

interface UsageImportResult {
  /** Calls the source named that were not stored yet (would be stored on a `dryRun`). */
  readonly imported: number
  /** Calls already stored under this source. */
  readonly skipped: number
}

/** A request-log page when the query names none: what fits on one screen. */
export const defaultRequestsLimit = 50

/** Whether one call is in the request log's filters, outcome aside: the outcome is what the counts split by. */
const inRequests = (entry: UsageEntry, query: UsageRequestsQuery) => {
  const search = query.search?.trim().toLowerCase() ?? ''
  return (
    (query.from === undefined || entry.at >= query.from) &&
    (query.to === undefined || entry.at < query.to) &&
    (query.purpose === undefined || (entry.purpose ?? 'other') === query.purpose) &&
    (query.thread === undefined || entry.thread === query.thread) &&
    (query.account === undefined || entry.account === query.account) &&
    (search === '' || [entry.model, entry.provider, entry.account ?? '', entry.project ?? ''].some(field => field.toLowerCase().includes(search)))
  )
}

const requestsOf = (entries: ReadonlyArray<UsageEntry>, query: UsageRequestsQuery): UsageRequests => {
  const matching = entries.filter(entry => inRequests(entry, query))
  const outcomes = { succeeded: 0, failed: 0, aborted: 0 }
  for (const entry of matching) outcomes[entry.outcome] += 1
  const offset = query.offset ?? 0
  // Newest first, and the later write first within one millisecond: SQL's `ORDER BY at DESC, id DESC`.
  const requests = matching
    .filter(entry => query.outcome === undefined || entry.outcome === query.outcome)
    .toReversed()
    .toSorted((left, right) => right.at - left.at)
    .slice(offset, offset + (query.limit ?? defaultRequestsLimit))
  return { requests, total: matching.length, outcomes }
}

/** Where usage entries live. Swap the layer (memory, SQL, a remote meter) without touching the operations. */
export class UsageStore extends Context.Service<UsageStore, UsageStoreShape>()('notrecode/observability/UsageStore') {}

const matches = (entry: UsageEntry, query: UsageQuery) =>
  (query.from === undefined || entry.at >= query.from) &&
  (query.to === undefined || entry.at < query.to) &&
  (query.participant === undefined || entry.participant === query.participant) &&
  (query.thread === undefined || entry.thread === query.thread) &&
  (query.run === undefined || entry.run === query.run) &&
  (query.model === undefined || isModelNamed(entry, query.model)) &&
  (query.provider === undefined || entry.provider === query.provider) &&
  (query.account === undefined || entry.account === query.account) &&
  (query.project === undefined || entry.project === query.project)

const keyOf = (entry: UsageEntry, groupBy: UsageQuery['groupBy']): string | null => {
  switch (groupBy) {
    case 'participant':
      return entry.participant
    case 'model':
      return modelKeyOf(entry)
    case 'provider':
      return entry.provider
    case 'account':
      return entry.account
    case 'project':
      return entry.project
    case 'thread':
      return entry.thread ?? null
    case 'run':
      return entry.run ?? null
    // The hour has no column of its own: the key is the hour's start, derived here and in SQL the same way.
    case 'hour':
      return String(Math.floor(entry.at / 3_600_000) * 3_600_000)
  }
}

/**
 * Same order as SQLite's `ORDER BY` on a text column (`BINARY`): nulls first, then the strings' UTF-8 bytes. UTF-8
 * byte order is Unicode scalar order, so this compares code points: JavaScript `<` compares UTF-16 code units, which
 * puts a non-BMP name (`U+10000` is `D800 DC00`) below `U+E000` while SQLite puts it above. Locale collation would
 * disagree with `BINARY` too.
 */
const compareText = (left: string, right: string) => {
  for (let index = 0; index < left.length && index < right.length;) {
    const a = left.codePointAt(index)
    const b = right.codePointAt(index)
    if (a === undefined || b === undefined) break
    if (a !== b) return a < b ? -1 : 1
    index += a > 0xffff ? 2 : 1
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1
}

const compareKeys = (compare: typeof compareText) => (left: { readonly key: string | null }, right: { readonly key: string | null }) => {
  if (left.key === right.key) return 0
  if (left.key === null) return -1
  if (right.key === null) return 1
  return compare(left.key, right.key)
}

/** A report's groups in that order. Only a non-BMP character, or half of one, sorts apart from it: other keys compare natively. */
export const inKeyOrder = (groups: ReadonlyArray<UsageGroup>) =>
  groups.toSorted(
    compareKeys(
      groups.some(group => group.key !== null && /[\ud800-\udfff\u{10000}-\u{10ffff}]/u.test(group.key))
        ? compareText
        : (left, right) => (left < right ? -1 : 1),
    ),
  )

const aggregate = (entries: Iterable<UsageEntry>, query: UsageQuery): UsageReport => {
  const groups = new Map<string | null, UsageGroup>()
  for (const entry of entries) {
    if (!matches(entry, query)) continue
    const key = keyOf(entry, query.groupBy)
    const group = groups.get(key) ?? {
      key,
      calls: 0,
      modelCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costMicros: 0,
      estimatedCalls: 0,
    }
    groups.set(key, {
      key,
      calls: group.calls + 1,
      modelCalls: group.modelCalls + (entry.modelCalls ?? 1),
      inputTokens: group.inputTokens + entry.inputTokens,
      outputTokens: group.outputTokens + entry.outputTokens,
      cachedTokens: group.cachedTokens + entry.cachedTokens,
      cacheWriteTokens: group.cacheWriteTokens + entry.cacheWriteTokens,
      reasoningTokens: group.reasoningTokens + entry.reasoningTokens,
      costMicros: group.costMicros + entry.costMicros,
      estimatedCalls: group.estimatedCalls + (entry.measured ? 0 : 1),
    })
  }
  return { groups: inKeyOrder([...groups.values()]) }
}

const speedOf = (entries: ReadonlyArray<UsageEntry>): UsageSpeedSums => {
  const sums = { outputMs: 0, outputTokens: 0 }
  for (const entry of entries) {
    if (entry.outputMs === undefined || entry.outputTokens === 0) continue
    sums.outputMs += entry.outputMs
    sums.outputTokens += entry.outputTokens
  }
  return sums
}

const timingOf = (entries: ReadonlyArray<UsageEntry>): UsageTimingSums => {
  const sums = { ttftCalls: 0, ttftMs: 0, ...speedOf(entries) }
  for (const entry of entries) {
    if (entry.ttftMs === null) continue
    sums.ttftCalls += 1
    sums.ttftMs += entry.ttftMs
  }
  return sums
}

/** Process-local store: totals vanish on restart. Fine for tests and single-session use. */
export const memoryUsageStore: Layer.Layer<UsageStore> = Layer.sync(UsageStore, () => {
  const entries: Array<UsageEntry> = []
  const imported = new Map<string, Set<string>>()
  const named = new Set<string>()
  const kept = UsageTurns.inMemory()
  return {
    turns: thread => Effect.sync(() => kept.turns(thread)),
    keepTurns: turns => Effect.sync(() => kept.keep(turns)),
    append: (entry, once) =>
      Effect.sync(() => {
        if (once !== undefined && named.has(once)) return false
        if (once !== undefined) named.add(once)
        entries.push(entry)
        return true
      }),
    importEntries: input =>
      Effect.sync(() => {
        const known = imported.get(input.source) ?? new Set<string>()
        const fresh = input.entries.filter(each => !known.has(each.sourceId))
        if (input.dryRun === true) return { imported: fresh.length, skipped: input.entries.length - fresh.length }
        imported.set(input.source, known)
        for (const each of fresh) {
          known.add(each.sourceId)
          entries.push(each.entry)
        }
        return { imported: fresh.length, skipped: input.entries.length - fresh.length }
      }),
    report: query => Effect.sync(() => aggregate(entries, query)),
    requests: query => Effect.sync(() => requestsOf(entries, query)),
    timing: query => Effect.sync(() => timingOf(entries.filter(entry => entry.thread === query.thread))),
    lastTurn: query =>
      Effect.sync(() => {
        const agent = entries.filter(entry => entry.thread === query.thread && entry.purpose === 'agent').toSorted((left, right) => left.at - right.at)
        const run = agent.at(-1)?.run
        const since = agent.findLast(entry => entry.run !== run)?.at ?? 0
        return speedOf(run === undefined ? [] : agent.filter(entry => entry.run === run && entry.at >= since))
      }),
    dashboard: read => Effect.sync(() => UsageDashboards.rowsOf(read, entries)),
    cacheDays: query =>
      Effect.sync(() => {
        const days = new Map<string, CacheDay>()
        for (const entry of entries) {
          if (entry.at < query.from || entry.at >= query.to) continue
          const day = Math.floor(entry.at / 86_400_000) * 86_400_000
          const model = modelKeyOf(entry)
          const thread = entry.thread ?? null
          const key = JSON.stringify([day, entry.provider, model, thread])
          const found = days.get(key) ?? {
            day,
            provider: entry.provider,
            model,
            thread,
            modelCalls: 0,
            inputTokens: 0,
            cachedTokens: 0,
            misses: { newText: 0, compaction: 0, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 },
          }
          days.set(key, {
            ...found,
            modelCalls: found.modelCalls + (entry.modelCalls ?? 1),
            inputTokens: found.inputTokens + entry.inputTokens,
            cachedTokens: found.cachedTokens + entry.cachedTokens,
            misses: UsageDashboards.sumMisses([{ misses: found.misses }, { misses: UsageDashboards.entryMisses(entry) }]),
          })
        }
        return [...days.values()]
      }),
    calls: query =>
      Effect.sync(() =>
        entries
          .filter(entry => entry.thread === query.thread)
          .toSorted((left, right) => left.at - right.at)
          .slice(-query.limit)
          .map(entry => ({ run: entry.run ?? null, account: entry.account, provider: entry.provider, model: entry.model, at: entry.at })),
      ),
  }
})
