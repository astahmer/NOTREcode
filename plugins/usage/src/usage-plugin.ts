import { EventBus, EventTopic } from '@notrecode/events-bus/bus'
import { repeatPass } from '@notrecode/storage/repeated-pass'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { ensureRecentBackup } from '@notrecode/runtime-contracts/recent-backup'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import {
  type UsageEntry,
  type UsageGroup,
  usageCopyRows,
  usageCorrectCopies,
  usageRecord,
  usageReport,
  UsageStoreError,
} from '@notrecode/runtime-contracts/usage'
import { callLimit, decodeEnded, runStats } from './usage-run-stats.ts'
import { Clock, Effect, FileSystem, Option, Path, Schedule, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type ThreadRoute,
  type ThreadTiming,
  type ThreadUsage,
  UsageArchiveFailure,
  usageArchive,
  usageCheck,
  usageCorrect,
  usageCacheFalls,
  usageDashboard,
  usageImport,
  usageQuotaRises,
  usagePutBack,
  usageRestore,
  usageRequests,
  usageRunStats,
  usageThread,
  usageThreadRoutes,
  usageThreadTiming,
  usageWatchThread,
} from './usage-contracts.ts'
import { defaultDshUsagePath, readDshUsage } from './usage-import-dsh.ts'
import { archiveUsage, planUsageArchive, prunableUsageSegments, pruneArchivedUsage, restoreUsage } from './usage-archive.ts'
import { readQuotaForecast } from './quota-forecast-read.ts'
import { usageQuotaForecast } from './usage-forecast-contracts.ts'
import { decodeQuotaHistory, quotaRises } from './usage-quota-rises.ts'
import { UsageCheck } from './usage-check.ts'
import { UsageCorrect } from './usage-correct.ts'
import { UsageDashboards } from './usage-dashboard.ts'
import { cacheAlertPass } from './usage-cache-alert.ts'
import { expiredDays, judgeCacheFalls } from './usage-cache-falls.ts'
import { UsageHours } from './usage-hours.ts'
import { UsageRefill } from './usage-refill.ts'
import { threadMeter, usageCommand, usagePanel, usagePhonePlace, usageSettingsLink, usageShowCommand } from './ui-metadata.ts'
import { type UsageCall, type UsageSpeedSums, UsageStore, type UsageTimingSums } from './usage-store.ts'
import { UsageThreadSums } from './usage-thread-sums.ts'
import { type TurnTimes, UsageTurns } from './usage-turns.ts'

/** The most turns one thread's routes read: `runs.list`'s own ceiling. */
const turnsRead = 1000

/** `runs.countByKind`'s answer: turns are counted by run kind rather than by model calls (one turn can have several). */
const decodeKindCounts = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ kind: Schema.String, runs: Schema.Number })))

/** A call was recorded in this thread. A repeated, imported or restored call says nothing: no figure moved just now. */
const recordedTopic = EventTopic.make({ name: 'usage.recorded', schema: Schema.Struct({ thread: Schema.String }) })

/** The shortest time between two readings `usage.watchThread` sends: an agent loop can record several calls a second. */
const watchPause = '2 seconds'

/** The most calls one thread's route list reads: the newest ones, which hold the route in use now. */
const routeCallsRead = 5000

/** `runs.list`'s turns, with the window each covered: a turn ended on the route of its last call inside it. */
const decodeTurns = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ createdAt: Schema.Number, updatedAt: Schema.Number })))

/** `threads.model`'s history, only what a route needs: the model and effort each change moved to, and when. */
const decodeChanges = Schema.decodeUnknownEffect(
  Schema.Struct({
    changes: Schema.Array(
      Schema.Struct({
        runId: Schema.optionalKey(Schema.NullOr(Schema.String)),
        to: Schema.Struct({ provider: Schema.optionalKey(Schema.String), model: Schema.String, effort: Schema.NullOr(Schema.String) }),
        at: Schema.Number,
      }),
    ),
  }),
)

type ModelChangeAt = { readonly run: string | null; readonly model: string; readonly effort: string | null; readonly at: number }

/** `small` from the `scripted` provider is `scripted/small`; a recorder that already wrote the full id keeps it. */
const fullModel = (call: UsageCall) => (call.model.includes('/') ? call.model : `${call.provider}/${call.model}`)

// A CLI can meter a call before its answer posts the change. Match that turn first, then the history at call time.
const effortAt = (changes: ReadonlyArray<ModelChangeAt>, call: UsageCall, model: string) => {
  const turn = call.run === null ? undefined : changes.find(change => change.run === call.run && change.model === model && change.at >= call.at)
  const previous = changes.findLast(change => change.at <= call.at && change.model === model)
  return (previous?.run === call.run && call.run !== null ? previous : (turn ?? previous))?.effort ?? null
}

/**
 * A thread's calls folded into its routes (account, model, effort), each with its span, calls and turns, the route of
 * the newest call first. Turns are counted where they ended: on the route of the last call inside each turn's window.
 */
const routesOf = (options: {
  readonly calls: ReadonlyArray<UsageCall>
  readonly changes: ReadonlyArray<ModelChangeAt>
  readonly turns: ReadonlyArray<{ readonly createdAt: number; readonly updatedAt: number }> | null
}): ReadonlyArray<ThreadRoute> => {
  const routes = new Map<string, ThreadRoute>()
  const keyAt: Array<{ readonly at: number; readonly key: string }> = []
  for (const call of options.calls) {
    const model = fullModel(call)
    const effort = effortAt(options.changes, call, model)
    const key = JSON.stringify([call.account, model, effort])
    keyAt.push({ at: call.at, key })
    const route = routes.get(key)
    routes.set(
      key,
      route === undefined
        ? {
            account: call.account,
            provider: call.provider,
            model,
            effort,
            firstAt: call.at,
            lastAt: call.at,
            calls: 1,
            turns: options.turns === null ? null : 0,
            turnRanges: [],
          }
        : { ...route, lastAt: Math.max(route.lastAt, call.at), calls: route.calls + 1 },
    )
  }
  // Turns numbered from the thread's first, so the header can say "turns 1–12" for one model and "13–20" for the next.
  const ordered = (options.turns ?? []).toSorted((left, right) => left.createdAt - right.createdAt)
  for (const [index, turn] of ordered.entries()) {
    const number = index + 1
    const last = keyAt.findLast(entry => entry.at >= turn.createdAt && entry.at <= turn.updatedAt)
    const route = last === undefined ? undefined : routes.get(last.key)
    if (last === undefined || route === undefined) continue
    const previous = route.turnRanges.at(-1)
    const turnRanges =
      previous !== undefined && previous.to === number - 1
        ? [...route.turnRanges.slice(0, -1), { from: previous.from, to: number }]
        : [...route.turnRanges, { from: number, to: number }]
    routes.set(last.key, { ...route, turns: (route.turns ?? 0) + 1, turnRanges })
  }
  return [...routes.values()].toSorted((left, right) => right.lastAt - left.lastAt)
}

/** Tokens per second to one decimal; unknown, never 0, when nothing was measured. */
const speed = (sums: UsageSpeedSums) => (sums.outputMs === 0 || sums.outputTokens === 0 ? null : Math.round((sums.outputTokens / sums.outputMs) * 10_000) / 10)

/** One thread's usage row as the meter line reads it: a thread nothing recorded for costs nothing yet. */
const threadUsage = (options: { readonly turns: number | null; readonly usage: UsageGroup | undefined; readonly lastTurn: UsageSpeedSums }): ThreadUsage => {
  const usage = options.usage
  const tokensPerSecond = speed(options.lastTurn)
  if (usage === undefined)
    return {
      turns: options.turns,
      steps: 0,
      tokens: 0,
      cacheHit: null,
      costMicros: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      tokensPerSecond,
    }
  return {
    turns: options.turns,
    steps: usage.modelCalls,
    tokens: usage.inputTokens + usage.outputTokens,
    // Two decimals: at 99 % a whole percent hides the difference between a 1 % and a 0.1 % miss (owner 2026-12-11).
    // OpenCode calls stored until 2026-12-26 left the cached tokens out of the input: their whole prompt is not known, nor its share.
    cacheHit: usage.inputTokens === 0 || usage.cachedTokens > usage.inputTokens ? null : Math.round((usage.cachedTokens / usage.inputTokens) * 10_000) / 100,
    costMicros: usage.costMicros,
    uncachedInputTokens: Math.max(0, usage.inputTokens - usage.cachedTokens - usage.cacheWriteTokens),
    cachedInputTokens: usage.cachedTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    outputTokens: usage.outputTokens,
    tokensPerSecond,
  }
}

/** The store's sums as the popover reads them: an average or a speed over nothing measured is unknown. */
const threadTiming = (sums: UsageTimingSums, turns: TurnTimes | null): ThreadTiming => ({
  // The very time the speed divides by, so the popover's two rows agree; a call's duration holds its tools.
  llmMs: sums.outputMs === 0 ? null : sums.outputMs,
  toolMs: turns === null ? null : turns.toolMs,
  turnMs: turns === null ? null : turns.activeMs + turns.waitingMs,
  activeMs: turns === null ? null : turns.activeMs,
  ttftMs: sums.ttftCalls === 0 ? null : Math.round(sums.ttftMs / sums.ttftCalls),
  tokensPerSecond: speed(sums),
})

/** What the `usage` built-in's settings hand the plugin. */
export interface UsagePluginOptions {
  /** `usage.archive`'s window when the call names none. Default {@link defaultArchiveOlderThanDays}. */
  readonly archiveOlderThanDays?: number | undefined
  /** Archive and prune once a day, starting a minute after boot. Default true. */
  readonly archiveDaily?: boolean | undefined
  /** Add the days archived without their threads up again, from five minutes after boot. Default false; off with `archiveDaily: false` too. */
  readonly archiveRefill?: boolean | undefined
  /**
   * An applying pass deletes calls only after a verified backup younger than a day (`installation.recentBackup`),
   * reused or taken first, and refuses without one. Default false; an installation turns it on.
   */
  readonly requireBackup?: boolean | undefined
  /**
   * The cache alert: `usage.cacheFalls` and an hourly look that reports a model whose cache hit fell (health source
   * `usage.cache`). Default on with the thresholds in {@link cacheAlertDefaults}; `enabled: false` stops the look.
   */
  readonly cacheAlert?:
    | {
        readonly enabled?: boolean | undefined
        /** Percentage points the hit must fall below its usual. Default 1.5. */
        readonly dropPoints?: number | undefined
        /** Model calls a day needs to count. Default 500. */
        readonly minCalls?: number | undefined
        /** Also warn when much text was paid for again because its cache had expired. Default false. */
        readonly expired?: boolean | undefined
        /** How many times the usual expired text a day must be to rise. Default 2. */
        readonly expiredFactor?: number | undefined
        /** Expired tokens a day must also exceed to rise. Default 5,000,000. */
        readonly expiredTokens?: number | undefined
      }
    | undefined
}

/** The alert's defaults: a fall of 1.5 points on a day with 500 calls or more; expired text off, rising at 2 times and 5,000,000 tokens. */
const cacheAlertDefaults = { dropPoints: 1.5, minCalls: 500, expired: false, expiredFactor: 2, expiredTokens: 5_000_000 } as const

const archiver = { id: 'usage:archive', kind: 'service' } as const
const cacheAlerter = { id: 'usage:cache-alert', kind: 'service' } as const

/** How old the backup an applying pass relies on may be. */
const backupMaxAgeHours = 24

/** The owner's window (2026-12-20): calls stay row-level for 30 days, then live on as hourly sums and cold segments. */
const defaultArchiveOlderThanDays = 30

/** The daily pass waits this long after boot, so a one-shot CLI command never pays for it. */
const archiveStartAfter = '1 minute'
const archiveEvery = '1 day'

/**
 * The hours stored before the sums existed are added up later still, past everything a start does, with a pause after each
 * small step. Then the old days are filled the same way.
 */
const buildStartAfter = '5 minutes'
const buildPause = '25 millis'
const refillBackupEvery = '1 hour'

const decodeDatabaseFiles = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ file: Schema.String })))

const archiveFailure = (message: string, hint: string) => new UsageArchiveFailure({ message, hint })

/**
 * `usage.record`, `usage.report` and `usage.thread` over whichever `UsageStore` the entry point provides. A model plugin
 * records after each call (or a `finalize` contribution does it for any operation that returns usage).
 */
export const makeUsagePlugin = (options: UsagePluginOptions = {}) =>
  definePlugin({
    id: 'usage',
    version: '1.0.0',
    operations: [
      usageRecord,
      usageReport,
      usageDashboard,
      usageCacheFalls,
      usageRequests,
      usageRunStats,
      usageThread,
      usageWatchThread,
      usageThreadTiming,
      usageThreadRoutes,
      usageQuotaRises,
      usageQuotaForecast,
      usageImport,
      usageArchive,
      usageRestore,
      usagePutBack,
      usageCheck,
      usageCorrect,
      usageCopyRows,
      usageCorrectCopies,
    ],
    setup: Effect.gen(function* () {
      const store = yield* UsageStore
      // Without a bus (a smoke, a bench) `usage.watchThread` still sends the figures once.
      const bus = Option.getOrUndefined(yield* Effect.serviceOption(EventBus))
      // Only a SQLite store has calls to archive; a memory store (tests, smokes) answers with a failure.
      const sqlStore = yield* Effect.serviceOption(SqlClient.SqlClient)
      const archiveContext = Option.all({
        sql: sqlStore,
        fs: yield* Effect.serviceOption(FileSystem.FileSystem),
        path: yield* Effect.serviceOption(Path.Path),
      })
      // Segments sit beside the database file, so a home moved or restored as a whole keeps its archive.
      const archiving = <A, E>(use: (directory: string) => Effect.Effect<A, E, SqlClient.SqlClient | FileSystem.FileSystem | Path.Path | Kernel>) =>
        Option.match(archiveContext, {
          onNone: () => Effect.fail(archiveFailure('this usage store has no SQLite table to archive', 'Run it against an installation: notre usage archive.')),
          onSome: context =>
            context.sql`SELECT file FROM pragma_database_list WHERE name = 'main'`.pipe(
              Effect.flatMap(decodeDatabaseFiles),
              Effect.mapError(error =>
                archiveFailure(`could not find the database file: ${error.message}`, 'Check the database is open and readable, then retry.'),
              ),
              Effect.flatMap(([main]) =>
                main === undefined || main.file === ''
                  ? Effect.fail(archiveFailure('an in-memory database has no folder to archive beside', 'Run it against an installation: notre usage archive.'))
                  : Effect.succeed(context.path.join(context.path.dirname(main.file), 'archive', 'usage')),
              ),
              Effect.flatMap(use),
              Effect.provideService(SqlClient.SqlClient, context.sql),
              Effect.provideService(FileSystem.FileSystem, context.fs),
              Effect.provideService(Path.Path, context.path),
            ),
        })
      const failed = (what: string) => (error: { readonly message: string }) =>
        archiveFailure(
          `${what}: ${error.message}`,
          'Check that <dataDir>/archive is writable and the segments are intact, then retry; usage.archive without apply shows what it would take.',
        )
      const archivePass = Effect.fn('usage archive pass')(function* (input: { readonly olderThanDays?: number | undefined; readonly apply: boolean }) {
        const olderThanDays = input.olderThanDays ?? options.archiveOlderThanDays ?? defaultArchiveOlderThanDays
        const now = yield* Clock.currentTimeMillis
        const dryRun = !input.apply
        return yield* archiving(directory =>
          Effect.gen(function* () {
            const plan = yield* planUsageArchive({ olderThanDays, now })
            if (!dryRun) yield* archiveUsage({ olderThanDays, now, directory })
            const prunable = dryRun ? [] : yield* prunableUsageSegments()
            if (prunable.length > 0 && options.requireBackup === true) {
              const backup = yield* ensureRecentBackup({ maxAgeHours: backupMaxAgeHours })
              yield* Effect.logInfo(
                `usage archive: deleting the calls of ${prunable.length} segment(s) under ${directory}, backed up in ${backup.archive}${backup.taken ? ' (taken now)' : ''}`,
                prunable.map(segment => `${segment.file} sha256:${segment.sha256} rows:${segment.rows}`),
              )
            }
            const deleted = prunable.length === 0 ? 0 : (yield* pruneArchivedUsage({ directory })).deleted
            yield* Effect.annotateCurrentSpan({ 'usage.archive.rows': plan.rows, 'usage.archive.deleted': deleted, 'usage.archive.dryRun': dryRun })

            return { dryRun, olderThanDays, cutoff: plan.cutoff, days: plan.days, rows: plan.rows, deleted, directory }
          }).pipe(Effect.mapError(failed('the usage archive stopped'))),
        )
      })
      // Once per start: a stopped one goes on with the days still left, and a home with none asks one small question.
      const refillPass = archiving(directory =>
        Effect.gen(function* () {
          if ((yield* UsageRefill.days).length === 0) return
          // It never starts a backup of its own: it waits until some other pass or a person made one.
          if (options.requireBackup === true)
            yield* ensureRecentBackup({ maxAgeHours: backupMaxAgeHours, take: false }).pipe(
              Effect.tapError(error => Effect.logInfo(`usage archive: the old days wait for a backup, asked again in an hour: ${error.message}`)),
              Effect.retry(Schedule.spaced(refillBackupEvery)),
            )
          yield* UsageRefill.run({ directory, pause: buildPause })
        }).pipe(Effect.mapError(failed('the old days could not be filled'))),
      ).pipe(Effect.catchCause(cause => Effect.logWarning('usage archive: filling the old days failed; the next start goes on', cause)))
      // Reports read those hours call by call until then. A new generation of this plugin goes on where this one stops: a changed
      // setting starts one, so switching the filling off stops it too.
      if (Option.isSome(archiveContext)) {
        const handle = yield* KernelHandle
        const fills = options.archiveDaily !== false && options.archiveRefill === true
        const build = Effect.sleep(buildStartAfter).pipe(
          // The threads first: one open page asks for them again and again.
          Effect.andThen(UsageThreadSums.build({ pause: buildPause })),
          Effect.andThen(UsageHours.build({ pause: buildPause })),
          Effect.provideService(SqlClient.SqlClient, archiveContext.value.sql),
          // The old days wait for the last hour: a build that failed leaves them to the next start.
          Effect.andThen(fills ? refillPass : Effect.void),
          Effect.catchCause(cause => Effect.logWarning('usage: adding up the hours of stored calls failed; the next start goes on', cause)),
          withInvocation({ participant: archiver, scope: {}, correlationId: 'usage:refill' }),
        )
        yield* Effect.forkScoped(Effect.flatMap(handle.ready, kernel => Effect.provideService(Effect.raceFirst(handle.retired, build), Kernel, kernel)))
      }
      // A store with no database file has nothing to archive: only a SQLite home runs the daily pass.
      if (options.archiveDaily !== false && Option.isSome(archiveContext)) {
        const handle = yield* KernelHandle
        const olderThanDays = options.archiveOlderThanDays ?? defaultArchiveOlderThanDays
        const daily = repeatPass(
          { name: 'usage:archive', handle, every: archiveEvery, startAfter: archiveStartAfter, settings: JSON.stringify({ olderThanDays }) },
          archivePass({ apply: true }).pipe(
            Effect.tap(pass => Effect.logInfo(`usage archive: ${pass.rows} call(s) archived, ${pass.deleted} deleted`)),
            Effect.tapCause(cause => Effect.logWarning('usage archive: the daily pass failed; it retries in a day', cause)),
          ),
        ).pipe(
          Effect.provideService(SqlClient.SqlClient, archiveContext.value.sql),
          withInvocation({ participant: archiver, scope: {}, correlationId: 'usage:archive' }),
        )
        yield* Effect.forkScoped(Effect.flatMap(handle.ready, kernel => Effect.provideService(daily, Kernel, kernel)))
      }

      // The hourly look at the cache hit, after the first minutes of a boot. It needs only the database the calls are read from:
      // the archive's file system and path are not used here, so a store with a database alone still gets the look.
      if (options.cacheAlert?.enabled !== false && Option.isSome(sqlStore)) {
        const handle = yield* KernelHandle
        const dropPoints = options.cacheAlert?.dropPoints ?? cacheAlertDefaults.dropPoints
        const minCalls = options.cacheAlert?.minCalls ?? cacheAlertDefaults.minCalls
        const expired = options.cacheAlert?.expired ?? cacheAlertDefaults.expired
        const expiredFactor = options.cacheAlert?.expiredFactor ?? cacheAlertDefaults.expiredFactor
        const expiredTokens = options.cacheAlert?.expiredTokens ?? cacheAlertDefaults.expiredTokens
        const alert = repeatPass(
          {
            name: 'usage:cache-alert',
            handle,
            every: '1 hour',
            startAfter: '10 minutes',
            settings: JSON.stringify({ dropPoints, minCalls, expired, expiredFactor, expiredTokens }),
          },
          cacheAlertPass({ expired }).pipe(
            Effect.tapCause(cause => Effect.logWarning('usage cache alert: the hourly look failed; it retries in an hour', cause)),
          ),
        ).pipe(
          Effect.provideService(SqlClient.SqlClient, sqlStore.value),
          withInvocation({ participant: cacheAlerter, scope: {}, correlationId: 'usage:cache-alert' }),
        )
        yield* Effect.forkScoped(Effect.flatMap(handle.ready, kernel => Effect.provideService(alert, Kernel, kernel)))
      }

      return [
        contribute(usageCacheFalls).impl({
          name: 'store',
          run: Effect.fn('usage cache falls')(function* (input) {
            const at = input.at ?? (yield* Clock.currentTimeMillis)
            const day = at - (at % 86_400_000)
            // Counted up to `at`, not to the end of the day: the calls after the judged moment are not known yet.
            const rows = yield* store.cacheDays({ from: day - expiredDays * 86_400_000, to: at + 1 })

            return judgeCacheFalls(rows, {
              at,
              dropPoints: options.cacheAlert?.dropPoints ?? cacheAlertDefaults.dropPoints,
              minCalls: options.cacheAlert?.minCalls ?? cacheAlertDefaults.minCalls,
              expiredFactor: options.cacheAlert?.expiredFactor ?? cacheAlertDefaults.expiredFactor,
              expiredTokens: options.cacheAlert?.expiredTokens ?? cacheAlertDefaults.expiredTokens,
            })
          }),
        }),
        contribute(usageRecord).impl({
          name: 'store',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const thread = input.thread ?? invocation.scope.thread
              const entry: UsageEntry = {
                provider: input.provider,
                model: input.model,
                participant: input.participant ?? invocation.participant.id,
                account: input.account ?? null,
                project: input.project ?? invocation.scope.project ?? null,
                inputTokens: input.inputTokens,
                outputTokens: input.outputTokens,
                cachedTokens: input.cachedTokens,
                cacheWriteTokens: input.cacheWriteTokens ?? 0,
                ...(input.cacheMisses === undefined ? {} : { cacheMisses: input.cacheMisses }),
                reasoningTokens: input.reasoningTokens ?? 0,
                ...(input.modelCalls === undefined || input.modelCalls === 1 ? {} : { modelCalls: input.modelCalls }),
                costMicros: input.costMicros,
                measured: input.measured,
                purpose: input.purpose ?? 'other',
                outcome: input.outcome ?? 'succeeded',
                durationMs: input.durationMs ?? null,
                ttftMs: input.ttftMs ?? null,
                ...(input.outputMs === undefined ? {} : { outputMs: input.outputMs }),
                reason: input.reason ?? null,
                at: yield* Clock.currentTimeMillis,
              }
              const recorded: UsageEntry =
                thread === undefined ? { ...entry, run: invocation.correlationId } : { ...entry, thread, run: invocation.correlationId }
              const added = yield* store.append(recorded, input.once)

              if (!added) return { ...recorded, repeated: true as const }

              if (bus !== undefined && thread !== undefined) yield* bus.publish(recordedTopic, { thread })

              return recorded
            }),
        }),
        contribute(usageReport).impl({ name: 'store', run: query => store.report(query) }),
        contribute(usageRunStats).impl({
          name: 'store',
          run: Effect.fn('usage run statistics')(function* ({ limit, from, to, account }) {
            const kernel = yield* Kernel
            const ended = yield* kernel.invokeEncoded('runs.list', { states: ['completed', 'cancelled', 'failed'], limit }).pipe(
              Effect.flatMap(decodeEnded),
              Effect.orElseSucceed(() => null),
            )
            if (ended === null) return { sampled: null, rows: [] }
            const turns = ended.filter(t => UsageTurns.isTurn(t) && (from === undefined || t.updatedAt >= from) && (to === undefined || t.updatedAt < to))
            const calls = turns.length === 0 ? [] : yield* store.runCalls(turns)
            if (calls.length > callLimit)
              return yield* Effect.fail(
                new UsageStoreError({ reason: 'Too many model calls for this sample.', hint: 'Request fewer runs with a smaller limit.' }),
              )

            const selected = account === undefined ? null : new Set(calls.filter(c => c.account === account).map(c => c.run))
            const oldest = ended.at(-1)?.updatedAt
            const coverage = ended.length === limit && oldest !== undefined && oldest > (from ?? 0) ? { since: oldest } : {}
            return { ...coverage, sampled: ended.length, rows: runStats(selected === null ? turns : turns.filter(t => selected.has(t.runId)), calls) }
          }),
        }),
        contribute(usageRequests).impl({ name: 'store', run: query => store.requests(query) }),
        contribute(usageDashboard).impl({
          name: 'store',
          run: Effect.fn('usage dashboard')(function* (query) {
            // The window and the one before it, in one read: the deltas compare against the previous window of the same length.
            const plan = UsageDashboards.plan(query)
            const rows = yield* store.dashboard(plan)
            yield* Effect.annotateCurrentSpan({ 'usage.threads': rows.threads.length })

            return UsageDashboards.fold(plan, rows)
          }),
        }),
        contribute(usageThread).impl({
          name: 'store',
          run: Effect.fn('usage thread')(function* (input) {
            const kernel = yield* Kernel
            // Turns are the runs plugin's: without it the figure is unknown, never a zero.
            const [turns, report, lastTurn] = yield* Effect.all(
              [
                kernel.invokeEncoded('runs.countByKind', { threadId: input.threadId }).pipe(
                  Effect.flatMap(decodeKindCounts),
                  Effect.map(counts => counts.filter(UsageTurns.isTurn).reduce((sum, count) => sum + count.runs, 0)),
                  Effect.orElseSucceed(() => null),
                ),
                store.report({ groupBy: 'thread', thread: input.threadId }),
                store.lastTurn({ thread: input.threadId }),
              ],
              { concurrency: 2 },
            )

            return threadUsage({ turns, usage: report.groups[0], lastTurn })
          }),
        }),
        contribute(usageWatchThread).impl({
          name: 'store',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                const kernel = yield* Kernel
                // Open before the first reading, so a call recorded during it is not missed.
                const recorded = bus === undefined ? Stream.empty : yield* bus.subscribe(recordedTopic)
                // A reading that failed is left out and the watch stays open: the next recorded call reads again.
                const reading = kernel.invoke(usageThread, input).pipe(
                  Effect.asSome,
                  Effect.catchCause(cause => Effect.as(Effect.logWarning('usage: the figures of a watched thread could not be read', cause), Option.none())),
                )
                const again = recorded.pipe(
                  // A lag may have dropped a call of this thread.
                  Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value.thread === input.threadId),
                  Stream.as(undefined),
                )

                return Stream.concat(Stream.succeed(undefined), again).pipe(
                  // The calls recorded while a reading is made or the pause runs ask for one more reading, after it.
                  Stream.buffer({ capacity: 1, strategy: 'sliding' }),
                  Stream.flatMap(() => Stream.concat(Stream.fromEffect(reading), Stream.drain(Stream.fromEffect(Effect.sleep(watchPause))))),
                  Stream.filter(Option.isSome),
                  Stream.map(found => found.value),
                )
              }),
            ),
        }),
        contribute(usageThreadTiming).impl({
          name: 'store',
          run: Effect.fn('usage thread timing')(function* (input) {
            const kernel = yield* Kernel
            const sums = yield* store.timing({ thread: input.threadId })
            // Tool time and turn time are the runs plugin's journal: without it the figures are unknown, never zeros.
            const turns = yield* UsageTurns.ofThread(input.threadId).pipe(
              Effect.provideService(Kernel, kernel),
              Effect.provideService(UsageStore, store),
              Effect.catch(error => (error._tag === 'UsageStoreError' ? Effect.fail(error) : Effect.succeed(null))),
            )
            yield* Effect.annotateCurrentSpan({ 'usage.llmMs': sums.outputMs })

            return threadTiming(sums, turns)
          }),
        }),
        contribute(usageThreadRoutes).impl({
          name: 'store',
          run: Effect.fn('usage thread routes')(function* (input) {
            const kernel = yield* Kernel
            // The thread history and the turns are optional peers: without them a route has no effort and no turn count.
            const [calls, changes, turns] = yield* Effect.all(
              [
                store.calls({ thread: input.threadId, limit: routeCallsRead }),
                kernel.invokeEncoded('threads.model', { thread: input.threadId }).pipe(
                  Effect.flatMap(decodeChanges),
                  Effect.map(model =>
                    model.changes.map(change => ({
                      run: change.runId ?? null,
                      model: change.to.provider === undefined || change.to.model.includes('/') ? change.to.model : `${change.to.provider}/${change.to.model}`,
                      effort: change.to.effort,
                      at: change.at,
                    })),
                  ),
                  Effect.orElseSucceed(() => []),
                ),
                kernel.invokeEncoded('runs.list', { threadId: input.threadId, kind: 'agent.turn', limit: turnsRead }).pipe(
                  Effect.flatMap(decodeTurns),
                  Effect.orElseSucceed(() => null),
                ),
              ],
              { concurrency: 3 },
            )

            return { routes: routesOf({ calls, changes, turns }) }
          }),
        }),
        contribute(usageQuotaRises).impl({
          name: 'store',
          run: Effect.fn('usage quota rises read')(function* (input) {
            const kernel = yield* Kernel
            // The readings are ai-accounts': without it the quota is unknown, never an empty history.
            const history = yield* kernel.invokeEncoded('accounts.quotaHistory', { account: input.account, from: input.from, to: input.to }).pipe(
              Effect.flatMap(decodeQuotaHistory),
              Effect.map(found => found.readings),
              Effect.orElseSucceed(() => null),
            )
            if (history === null) return { readings: null, rises: [] }
            const rises = yield* quotaRises({ store, account: input.account, readings: history })
            yield* Effect.annotateCurrentSpan({ 'usage.readings': history.length, 'usage.rises': rises.length })

            return { readings: history, rises }
          }),
        }),
        contribute(usageQuotaForecast).impl({ name: 'accounts', run: () => readQuotaForecast() }),
        contribute(usageImport).impl({
          name: 'dsh',
          run: Effect.fn('usage import')(function* (input) {
            const path = input.path ?? (yield* defaultDshUsagePath)
            const read = yield* readDshUsage({ path })
            const dryRun = input.dryRun === true
            const stored = yield* store.importEntries({ source: input.source, entries: read.entries, dryRun })
            yield* Effect.annotateCurrentSpan({ 'usage.imported': stored.imported, 'usage.source': input.source })

            return {
              source: input.source,
              path,
              dryRun,
              total: read.total,
              imported: stored.imported,
              skipped: stored.skipped,
              excluded: read.excluded,
              from: read.from,
              to: read.to,
              inputTokens: read.inputTokens,
              cachedTokens: read.cachedTokens,
              cacheWriteTokens: read.cacheWriteTokens,
              outputTokens: read.outputTokens,
              reasoningTokens: read.reasoningTokens,
              costMicros: read.costMicros,
            }
          }),
        }),
        contribute(usageArchive).impl({
          name: 'sqlite',
          run: input => archivePass({ olderThanDays: input.olderThanDays, apply: input.apply === true }),
        }),
        contribute(usageRestore).impl({
          name: 'sqlite',
          run: input =>
            archiving(directory =>
              restoreUsage({ month: input.month, directory }).pipe(
                Effect.map(restored => ({ month: input.month, ...restored })),
                Effect.mapError(failed(`the restore of ${input.month} stopped`)),
              ),
            ),
        }),
        contribute(usagePutBack).impl({
          name: 'sqlite',
          run: input =>
            archiving(() =>
              UsageRefill.putBack(input.days).pipe(
                Effect.mapError(failed(`putting ${input.days} back stopped`)),
                Effect.filterOrFail(
                  ({ days, left }) => days.length + left.length > 0,
                  () =>
                    archiveFailure(
                      `no day of ${input.days} has old sums to restore`,
                      'Only days that `usage.archive.refill` filled keep them, until they are restored. Try the month, such as 2026-10.',
                    ),
                ),
              ),
            ),
        }),
        contribute(usageCheck).impl({
          name: 'sqlite',
          run: input =>
            Option.match(archiveContext, {
              onNone: () => Effect.fail(archiveFailure('this usage store has no SQLite table to check', 'Run it against an installation: notre usage check.')),
              onSome: ({ sql }) =>
                UsageCheck.run({ days: input.days, pause: buildPause }).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.mapError(error =>
                    archiveFailure(
                      `the check of ${input.days} stopped: ${String(error)}`,
                      'It changed nothing: run it again, or check one day such as 2026-12-24 to find where it stops.',
                    ),
                  ),
                ),
            }),
        }),
        contribute(usageCorrect).impl({
          name: 'sqlite',
          run: input =>
            Option.match(archiveContext, {
              onNone: () =>
                Effect.fail(archiveFailure('this usage store has no SQLite table to correct', 'Run it against an installation: notre usage correct.')),
              onSome: ({ sql }) =>
                UsageCorrect.run({
                  days: input.days,
                  apply: input.apply === true,
                  putBack: input.putBack === true,
                  pause: buildPause,
                  changed: thread => (bus === undefined ? Effect.void : bus.publish(recordedTopic, { thread })),
                }).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.mapError(error =>
                    archiveFailure(
                      `the correction of ${input.days} stopped: ${String(error)}`,
                      ('hint' in error ? error.hint : undefined) ??
                        'Every call is changed whole or not at all, so run it again: it goes on with the ones that are left.',
                    ),
                  ),
                ),
            }),
        }),
        // Its own store keeps no copies: the plugins that do correct theirs in a `finalize`.
        contribute(usageCopyRows).impl({ name: 'none', run: () => Effect.succeed({ rows: 0 }) }),
        contribute(usageCorrectCopies).impl({ name: 'none', run: correction => Effect.succeed(correction) }),
        contributeUi({ plugin: 'usage', entries: [usagePanel, usagePhonePlace, usageSettingsLink, threadMeter, usageCommand, usageShowCommand] }),
      ]
    }),
  })

export const usagePlugin = makeUsagePlugin()
