import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { activity, runKind } from '@notrecode/runs/authoring'
import { migrate } from '@notrecode/storage'
import { Cause, Clock, Effect, Exit, Predicate, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { watchtowerReport, watchtowerScan, watchtowerSources, WatchtowerStorageFailure } from './contracts.ts'
import { WeeklyOptions } from './options.ts'
import { makeStore, migrations } from './store.ts'
import { makeReportWriter } from './write-report.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const dayMillis = 24 * 60 * 60 * 1000

/** The id the schedule's trigger is registered under: one restart updates that trigger instead of adding a second. */
export const watchtowerScheduleId = 'watchtower-weekly'

/** What the weekly run did: `skipped` when every watched source was scanned within `intervalDays` and `force` was not set. */
export const WeeklyResult = Schema.Struct({
  skipped: Schema.Boolean,
  scanId: Schema.NullOr(Schema.String),
  reportId: Schema.NullOr(Schema.String),
})

/** How the plugin keeps its own time, instead of cron or launchd starting the run. */
export const WeeklySchedule = Schema.Struct({
  /** Off unless set, because a scan fetches every watched repository. */
  enabled: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Keep the weekly run on the plugin’s own trigger. Off by default: a scan fetches every watched repository.',
  }),
  /** How often the trigger runs. Default `1 day`; the run still skips while every source is inside `intervalDays`. */
  cadence: Schema.optionalKey(Schema.String).annotate({
    description: 'How often the trigger runs (`1 day`, `12 hours`). Default 1 day; the run itself still skips while every source is inside `intervalDays`.',
  }),
})
export type WeeklySchedule = typeof WeeklySchedule.Type

const WeeklyInput = Schema.Struct({ force: Schema.optionalKey(Schema.Boolean), offline: Schema.optionalKey(Schema.Boolean) })

/** The scan's journaled output: enough to write the receipt without re-reading the store. */
const ScanActivity = Schema.Struct({ scanId: Schema.String, sourcesScanned: Schema.Number, newItems: Schema.Number })
const ReportActivity = Schema.Struct({ reportId: Schema.String, written: Schema.NullOr(Schema.String) })
/** The receipt's journaled id: a resumed run replays it instead of minting a second one. */
const ReceiptActivity = Schema.Struct({ id: Schema.String })

/**
 * Opens the run's receipt under `id`. The id is journaled with the row, so a run resumed after a crash replays this step
 * and finishes the receipt it already opened instead of leaving it `started` forever beside a second one. `ON CONFLICT DO
 * NOTHING` covers the one replay that finds the row already there: a crash between the insert and the activity's commit.
 */
const openReceipt = (sql: SqlClient.SqlClient) => (receipt: { readonly id: string; readonly startedAt: number }) =>
  sql`INSERT INTO watchtower_runs (id, started_at) VALUES (${receipt.id}, ${receipt.startedAt}) ON CONFLICT (id) DO NOTHING`.pipe(
    Effect.asVoid,
    Effect.mapError(
      error =>
        new WatchtowerStorageFailure({
          message: `the weekly run's receipt could not be opened: ${error.message}`,
          hint: 'run `notre doctor` to check the data folder is writable and has free space, then retry; earlier scans are unchanged',
        }),
    ),
  )

/** What a receipt keeps besides the run's own result. */
interface ReceiptFacts {
  readonly sourcesScanned: number
  readonly newItems: number
  readonly reportPath: string | null
}

const noFacts: ReceiptFacts = { sourcesScanned: 0, newItems: 0, reportPath: null }

/** One bounded line: the receipt is a receipt, not a log. */
const describeCause = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  const message =
    error instanceof Error ? error.message : typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : String(error)
  return message.split('\n', 1)[0]?.slice(0, 500) ?? 'the scheduled run failed'
}

/**
 * Registers the schedule the plugin owns: a `timer` trigger (`every` `cadence`) whose action starts the weekly run, under
 * one fixed id, so a restart updates it instead of adding another. Registering happens once the generation is live (a
 * setup cannot call the kernel), and the setting's off state disables the trigger it created.
 */
export const registerSchedule = Effect.fn('schedule register')(function* (kernel: KernelShape, input: { readonly enabled: boolean; readonly cadence: string }) {
  const call = (operation: string, payload: Schema.Json) =>
    kernel
      .invokeEncoded(operation, payload)
      .pipe(withInvocation({ participant: { id: `automation:${watchtowerScheduleId}`, kind: 'automation' }, scope: {}, correlationId: watchtowerScheduleId }))
  // The disabled schedule is checked by every CLI process. Only this plugin creates its fixed id.
  // Forget a confirmed miss before enabling, even if the process dies just after creating the trigger.
  const sql = yield* SqlClient.SqlClient
  const [previous] = yield* sql<{ readonly generation: number; readonly missing: number }>`
    SELECT generation, missing FROM watchtower_schedule WHERE id = ${watchtowerScheduleId}`
  if (input.enabled)
    yield* sql`INSERT INTO watchtower_schedule VALUES (${watchtowerScheduleId}, 1, 0)
      ON CONFLICT(id) DO UPDATE SET generation = generation + 1, missing = 0`
  else if (previous?.missing === 1) return
  // Read first: a mutation that fails (disabling or updating a trigger that was never created) is friction the
  // self-improve plugin records, and a fresh installation would report one on every boot.
  const existing = yield* Effect.result(call('triggers.get', { id: watchtowerScheduleId }))
  if (!input.enabled) {
    // A trigger this plugin never created is not ours to delete: disabling is the reversible stop.
    if (existing._tag === 'Success') yield* Effect.ignore(call('triggers.disable', { id: watchtowerScheduleId }))
    else if (existing.failure._tag === 'OperationFailed' && Predicate.isTagged(existing.failure.error, 'TriggerNotFound'))
      // A late miss from another boot must not hide a schedule enabled meanwhile.
      yield* sql`INSERT INTO watchtower_schedule VALUES (${watchtowerScheduleId}, 0, 1)
        ON CONFLICT(id) DO UPDATE SET missing = 1 WHERE generation = ${previous?.generation ?? 0}`
    return
  }
  const spec = {
    name: 'watchtower weekly scan',
    source: { type: 'timer', config: { every: input.cadence } },
    action: { _tag: 'StartRun', kind: 'watchtower.weekly', input: {} },
  }
  yield* call(existing._tag === 'Success' ? 'triggers.update' : 'triggers.create', { id: watchtowerScheduleId, ...spec })
  yield* call('triggers.enable', { id: watchtowerScheduleId })
})

/**
 * Run kind `watchtower.weekly`: scan, then render (and optionally write) the report, each a journaled activity, so a
 * crash between them resumes at the report instead of scanning twice. It only calls watchtower operations, so it needs
 * `@notrecode/runs` and `watchtowerPlugin` loaded beside it. With `schedule.enabled` the plugin registers its own `timer`
 * trigger (`watchtowerScheduleId`) that starts it; without it, cron or launchd can (`notre op run runs.start
 * '{"kind":"watchtower.weekly","input":{}}'`), and the interval check makes a daily trigger cheap. Every run records a
 * receipt (`watchtower.runs`): started and finished, how many sources it scanned, what they added, the report path and why
 * it failed, opened by a journaled activity so a crash still leaves the trace and a resumed run finishes that same one.
 */
export const watchtowerWeeklyPlugin = (options: WeeklyOptions = {}, schedule: WeeklySchedule = {}) =>
  definePlugin({
    id: 'watchtower-weekly',
    version: '0.1.0',
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(WeeklyOptions)(options)
      const wanted = yield* Schema.decodeUnknownEffect(WeeklySchedule)(schedule)
      const sql = yield* SqlClient.SqlClient
      const writeReport = yield* makeReportWriter
      const store = makeStore(sql)
      // The receipts table lives in the watchtower database; applying its migrations here keeps the weekly run usable
      // without `watchtowerPlugin`'s rows, and is a no-op when that plugin already ran them.
      yield* migrate({ plugin: 'watchtower', migrations })
      const intervalMillis = (settings.intervalDays ?? 7) * dayMillis

      const handle = yield* KernelHandle
      yield* Effect.forkScoped(
        handle.ready.pipe(
          Effect.flatMap(kernel =>
            Effect.gen(function* () {
              const operations = yield* kernel.operations
              if (!operations.some(operation => operation.id === 'runs.body')) return
              yield* registerSchedule(kernel, { enabled: wanted.enabled === true, cadence: wanted.cadence ?? '1 day' })
            }),
          ),
          Effect.catchCause(cause =>
            Effect.logWarning(
              'watchtower: the schedule could not be registered (is the triggers plugin loaded?); the weekly run still starts from cron or `notre runs start`',
              cause,
            ),
          ),
        ),
      )

      const body = (input: typeof WeeklyInput.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const due = yield* activity(
            'due',
            Effect.gen(function* () {
              const sources = yield* kernel.invoke(watchtowerSources, {})
              const now = yield* Clock.currentTimeMillis

              // Per source, not the newest one: a manual scan of one source must not defer every stale one. A source with
              // no scan yet is due, and an empty list is nothing to scan, so it stays skipped unless `force` was set.
              return input.force === true || sources.some(entry => entry.lastScanAt === null || now - entry.lastScanAt >= intervalMillis)
            }),
            { output: Schema.Boolean },
          )
          if (!due) return { result: { skipped: true, scanId: null, reportId: null }, facts: noFacts }
          const scanned = yield* activity(
            'scan',
            Effect.map(kernel.invoke(watchtowerScan, input.offline === undefined ? {} : { offline: input.offline }), result => ({
              scanId: result.scanId,
              sourcesScanned: result.sources.length,
              newItems: result.sources.reduce((total, source) => total + source.commits.length + source.changelog.length + source.featuresAdded.length, 0),
            })),
            { output: ScanActivity },
          )
          const reported = yield* activity(
            'report',
            // The setting names the file, so the run writes it itself: nobody is there to answer a question.
            Effect.gen(function* () {
              const { reportId, markdown } = yield* kernel.invoke(watchtowerReport, {})
              const written = settings.reportPath === undefined ? null : yield* writeReport(settings.reportPath, markdown)

              return { reportId, written }
            }),
            { output: ReportActivity },
          )

          return {
            result: { skipped: false, scanId: scanned.scanId, reportId: reported.reportId },
            facts: { sourcesScanned: scanned.sourcesScanned, newItems: scanned.newItems, reportPath: reported.written },
          }
        })

      return runKind({
        kind: 'watchtower.weekly',
        description: `Scan every watched project and render the comparison report, unless every one was scanned within the last ${settings.intervalDays ?? 7} days (force: true scans anyway). Runs only when the person or a schedule started it.`,
        // The weekly run is `watchtower.scan` then `watchtower.report`, journaled: the scan is what spends (a clone or a
        // fetch per watched source on the owner's machine), so starting it needs the scan capability. Cron and the owner
        // start it locally, where no grant applies.
        startOperation: watchtowerScan.id,
        input: WeeklyInput,
        output: WeeklyResult,
        run: input =>
          Effect.gen(function* () {
            const receipt = yield* activity(
              'receipt-id',
              Effect.gen(function* () {
                const startedAt = yield* Clock.currentTimeMillis
                const id = `weekly-${startedAt.toString(36)}-${WallClock.randomId().slice(0, 8)}`
                yield* openReceipt(sql)({ id, startedAt })

                return { id }
              }),
              { output: ReceiptActivity },
            )
            const exit = yield* Effect.exit(body(input))
            const finishedAt = yield* Clock.currentTimeMillis
            if (Exit.isSuccess(exit)) {
              yield* store.finishRun({ id: receipt.id, finishedAt, ...exit.value.facts, error: null })
              return exit.value.result
            }
            yield* store.finishRun({ id: receipt.id, finishedAt, ...noFacts, error: describeCause(exit.cause) })
            return yield* Effect.failCause(exit.cause)
          }),
      }).map(whenLoaded)
    }),
  })
