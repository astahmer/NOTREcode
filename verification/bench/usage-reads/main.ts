import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { Console, Effect, Layer, Stdio } from 'effect'
import { SqlClient } from 'effect/sql'
import { UsageDashboards } from '../../../plugins/usage/src/usage-dashboard.ts'
import { sqlUsageStore } from '../../../plugins/usage/src/usage-store-sql.ts'
import { UsageStore } from '../../../plugins/usage/src/usage-store.ts'

/**
 * How long each question the Usage page, `notre usage` and the operations ask holds the one thread of a server, and how
 * long its answer takes, on made-up calls at the size of a used home.
 *
 *   node verification/bench/usage-reads/main.ts make <file> [threads an hour, 46]
 *   node verification/bench/usage-reads/main.ts read <file> [rounds, 5]
 *
 * `make` writes the calls with this checkout's tables; `read` opens the file with this checkout's store, so a copy of a
 * file made before a change also measures the change's migration.
 */
const hourMs = 3_600_000
const dayMs = 24 * hourMs
/** The last instant of the made-up calls: a fixed one, so two runs ask the same questions. */
const now = Date.UTC(2026, 11, 25, 6, 20)
const storedDays = 30
const archivedDays = 90
const callsPerHour = 505
/** One thread made this share of all calls, as the lead's thread did. */
const longThread = 'thread-long'

/** A repeatable stream of numbers in [0, 1): mulberry32. */
const randomFrom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
}

const make = (threadsPerHour: number) =>
  Effect.gen(function* () {
    yield* UsageStore
    const sql = yield* SqlClient.SqlClient
    const random = randomFrom(7)
    const pick = (count: number) => Math.floor(random() * count)
    const calls = (from: number, until: number, perHour: number) =>
      Effect.gen(function* () {
        for (let hour = from; hour < until; hour += hourMs) {
          const base = Math.floor(hour / hourMs) * 7
          const rows = Array.from({ length: perHour }, () => {
            const long = random() < 0.02
            const thread = long ? 0 : base + pick(threadsPerHour)
            const cli = thread % 5
            const failed = random() < 0.02
            const input = 40_000 + pick(120_000)
            const cached = Math.floor(input * random())
            return {
              at: hour + pick(Math.min(hourMs, until - hour)),
              provider: cli < 3 ? 'claude-code' : 'codex',
              model: cli < 3 ? (random() < 0.9 ? 'claude-opus-5-5' : 'claude-haiku-5-5') : 'gpt-5.5-codex',
              participant: cli < 3 ? 'agent:claude-code' : 'agent:codex',
              thread: long ? longThread : `thread-${thread}-7b7f-4b0a-9300-63d11fd37930`,
              account: `account_${thread % 12}_51c00034cc344e32b404`,
              project: `/home/someone/dev/project-${thread % 9}`,
              input_tokens: input,
              output_tokens: pick(4000),
              cached_tokens: cached,
              cache_write_tokens: pick(2000),
              reasoning_tokens: pick(500),
              model_calls: 1,
              cost_micros: pick(90_000),
              measured: random() < 0.97 ? 1 : 0,
              purpose: random() < 0.95 ? 'agent' : 'other',
              outcome: failed ? 'failed' : 'succeeded',
              duration_ms: 1000 + pick(60_000),
              ttft_ms: 300 + pick(5000),
              reason: null,
              run_id: `run-${thread}-${Math.floor(hour / hourMs)}-0a51-4b0a-9300-63d11fd37930`,
              cache_misses:
                random() < 0.5
                  ? JSON.stringify({ newText: input - cached, compaction: 0, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 })
                  : null,
            }
          }).toSorted((left, right) => left.at - right.at)
          yield* sql.withTransaction(
            Effect.forEach(
              Array.from({ length: Math.ceil(rows.length / 40) }, (_, index) => rows.slice(index * 40, index * 40 + 40)),
              chunk => sql`INSERT INTO usage_entries ${sql.insert(chunk)}`,
            ),
          )
        }
      })
    // Calls archived before the sums kept thread and participant: fewer of them, and only their sums are left.
    const archiveEnd = now - (now % dayMs) - storedDays * dayMs
    yield* sql.withTransaction(
      Effect.forEach(
        Array.from({ length: archivedDays }, (_, index) => archiveEnd - (index + 1) * dayMs),
        start =>
          Effect.gen(function* () {
            const day = new Date(start).toISOString().slice(0, 10)
            yield* sql`INSERT INTO usage_archive_segments (file, day, first_id, last_id, rows, sha256, bytes, archived_at, pruned_at)
            VALUES (${`${day}.jsonl.zst`}, ${day}, 0, 0, 8500, '', 0, 1, 1)`
            for (let row = 0; row < 48; row++)
              yield* sql`INSERT INTO usage_hourly ${sql.insert({
                hour: `${day}T${String(row % 24).padStart(2, '0')}:00`,
                provider: 'claude-code',
                model: 'claude-opus-5-5',
                account: `account_${row}_51c00034cc344e32b404`,
                project: `/home/someone/dev/project-${row % 9}`,
                purpose: 'agent',
                outcome: 'succeeded',
                source: '',
                calls: 177,
                model_calls: 177,
                input_tokens: 17_700_000,
                output_tokens: 354_000,
                cached_tokens: 8_000_000,
                cache_write_tokens: 177_000,
                reasoning_tokens: 40_000,
                cost_micros: 7_000_000,
                estimated_calls: 5,
                timed_calls: 177,
                duration_ms: 5_000_000,
                duration_max_ms: 61_000,
                ttft_calls: 177,
                ttft_ms: 500_000,
                ttft_max_ms: 5300,
              })}`
          }),
      ),
    )
    yield* calls(archiveEnd, now, callsPerHour)
    yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`
    const [made] = yield* sql<{ readonly calls: number }>`SELECT COUNT(*) AS calls FROM usage_entries`
    yield* Console.log(`${made?.calls} calls over ${storedDays} days, ${threadsPerHour} threads an hour, ${archivedDays} archived days`)
  })

/** The longest the event loop stood still while `work` ran, and how long `work` took, in milliseconds. */
const timed = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let longest = 0
    let running = true
    let last = performance.now()
    const beat = () => {
      const at = performance.now()
      longest = Math.max(longest, at - last)
      last = at
      if (running) setImmediate(beat)
    }
    yield* Effect.callback<void>(resume => {
      setImmediate(() => resume(Effect.void))
    })
    const started = performance.now()
    last = started
    setImmediate(beat)
    const answer = yield* work
    const took = performance.now() - started
    yield* Effect.callback<void>(resume => {
      setImmediate(() => {
        running = false
        resume(Effect.void)
      })
    })

    return { answer, longest, took }
  })

const median = (values: ReadonlyArray<number>) => values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)] ?? 0
const digits = (value: number) => value.toFixed(value < 10 ? 1 : 0).padStart(6)

const questions = Effect.map(UsageStore, store => {
  const windows = [
    ['7 days', { from: now - 7 * dayMs, to: now }],
    ['30 days', { from: now - 30 * dayMs, to: now }],
    ['all', {}],
  ] as const
  const groups = ['model', 'provider', 'account', 'project', 'participant', 'thread', 'hour', 'run'] as const
  const overview = (days: number, over: { readonly grain?: 'hour' | 'day' | 'week'; readonly account?: string; readonly utcOffsetMinutes?: number } = {}) => {
    const plan = UsageDashboards.plan({ from: now - days * dayMs, to: now, ...over })
    return Effect.map(store.dashboard(plan), rows => UsageDashboards.fold(plan, rows))
  }
  const account = 'account_3_51c00034cc344e32b404'

  return [
    ...windows.flatMap(([name, window]) => groups.map(groupBy => [`report by ${groupBy}, ${name}`, store.report({ groupBy, ...window })] as const)),
    ['report by thread, one account, all', store.report({ groupBy: 'thread', account })],
    ['report by model, one model, all', store.report({ groupBy: 'model', model: 'gpt-5.5-codex' })],
    ['report by model, longest thread', store.report({ groupBy: 'model', thread: longThread })],
    ['report by run, longest thread', store.report({ groupBy: 'run', thread: longThread })],
    ['report by thread, longest thread', store.report({ groupBy: 'thread', thread: longThread })],
    ['timing, longest thread', store.timing({ thread: longThread })],
    ['overview, 1 day by hour', overview(1, { grain: 'hour' })],
    ['overview, 7 days', overview(7)],
    ['overview, 15 days by hour', overview(15, { grain: 'hour' })],
    ['overview, 30 days', overview(30)],
    ['overview, 30 days, one account', overview(30, { account })],
    ['overview, 30 days, half-hour zone', overview(30, { utcOffsetMinutes: 330 })],
    ['overview, 1 year', overview(365)],
    ['requests, newest', store.requests({})],
    ['requests, one account', store.requests({ account })],
    ['requests, failed', store.requests({ outcome: 'failed' })],
    ['requests, search', store.requests({ search: 'codex' })],
    ['requests, search finds nothing', store.requests({ search: 'nothing-has-this-name' })],
    ['requests, page 2,000', store.requests({ offset: 100_000 })],
    ['requests, longest thread', store.requests({ thread: longThread })],
  ] as const
})

const read = (rounds: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const size = Effect.map(
      sql<{ readonly bytes: number }>`SELECT (SELECT page_count FROM pragma_page_count()) - (SELECT freelist_count FROM pragma_freelist_count()) AS bytes`,
      rows => ((rows[0]?.bytes ?? 0) * 4096) / 1e6,
    )
    const before = yield* size
    const opened = yield* timed(Layer.build(sqlUsageStore))
    yield* Console.log(
      `open: longest hold ${digits(opened.longest)} ms, ready after ${digits(opened.took)} ms, database ${before.toFixed(1)} -> ${(yield* size).toFixed(1)} MB`,
    )
    yield* Console.log('longest hold ms | answer ms | question')
    const store = opened.answer
    yield* Effect.gen(function* () {
      for (const [name, ask] of yield* questions) {
        const runs = yield* Effect.forEach(Array.from({ length: rounds }), () => timed(ask))
        yield* Console.log(`${digits(median(runs.map(run => run.longest)))} | ${digits(median(runs.map(run => run.took)))} | ${name}`)
      }
    }).pipe(Effect.provide(store))
  })

const program = Effect.gen(function* () {
  const [mode, file = '', count] = yield* (yield* Stdio.Stdio).args
  const database = SqliteClient.layer({ filename: file })
  if (mode === 'make') yield* make(Number(count ?? 46)).pipe(Effect.provide(Layer.provideMerge(sqlUsageStore, database)))
  else yield* Effect.scoped(read(Number(count ?? 5))).pipe(Effect.provide(database))
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
