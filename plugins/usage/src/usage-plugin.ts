import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { definePlugin } from '@notrecode/kernel/plugin'
import { ensureRecentBackup } from '@notrecode/runtime-contracts/recent-backup'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { type UsageEntry, type UsageGroup, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import type { messagesList } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type ThreadRoute,
  type ThreadTiming,
  type ThreadUsage,
  UsageArchiveFailure,
  usageArchive,
  usageDashboard,
  usageImport,
  usageQuotaRises,
  usageRestore,
  usageRequests,
  usageThread,
  usageThreadRoutes,
  usageThreadTiming,
} from './usage-contracts.ts'
import { defaultDshUsagePath, readDshUsage } from './usage-import-dsh.ts'
import { archiveUsage, planUsageArchive, prunableUsageSegments, pruneArchivedUsage, restoreUsage } from './usage-archive.ts'
import { decodeQuotaHistory, quotaRises } from './usage-quota-rises.ts'
import { UsageDashboards } from './usage-dashboard.ts'
import { UsageHours } from './usage-hours.ts'
import { threadMeter, usageCommand, usagePanel, usageSettingsLink } from './ui-metadata.ts'
import { type UsageCall, UsageStore, type UsageTimingSums } from './usage-store.ts'

/** The most turns one thread's timing and routes read: `runs.list`'s own ceiling. */
const turnsRead = 1000

/** `runs.countByKind`'s answer: turns are counted by run kind rather than by model calls (one turn can have several). */
const decodeKindCounts = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ kind: Schema.String, runs: Schema.Number })))

/** An external CLI turn (`agent.external.<id>`), not the background wait its runtime parks beside it. */
const isExternalTurn = (kind: string) => kind.startsWith('agent.external.') && !kind.endsWith('.background')

const isTurn = (run: { readonly kind: string }) => run.kind === 'agent.turn' || isExternalTurn(run.kind)

/** The most calls one thread's route list reads: the newest ones, which hold the route in use now. */
const routeCallsRead = 5000

/** `runs.list`'s turns, with the window each covered: a turn ended on the route of its last call inside it. */
const decodeTurns = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ createdAt: Schema.Number, updatedAt: Schema.Number })))

/** `runs.list`'s turns, only their ids: each turn's journal holds its tool calls. */
const decodeRunIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ runId: Schema.String })))

/** `runs.timeline`'s entries, only what a tool call's span needs. */
/** `runs.timeline`'s entries and its waiting split, only what a tool call's span and the turn times need. */
const decodeTimeline = Schema.decodeUnknownEffect(
  Schema.Struct({
    activeMs: Schema.Number,
    waitingMs: Schema.Number,
    entries: Schema.Array(Schema.Struct({ kind: Schema.String, name: Schema.String, durationMillis: Schema.NullOr(Schema.Number) })),
  }),
)

/** The agent loop's tool step in the journal: `step:<n>:tool:<i>:<operation>`, and its approved retry. */
const toolStep = /^step:\d+:tool:\d+(?::|$)/

/** How many turns' journals one timing read opens at once. */
const journalReads = 8

/** `runs.list`'s rows with their kind: an external CLI turn is found by its kind's prefix. */
/** `runs.list`'s rows with their kind and window: an external CLI turn is found by its kind's prefix. */
const decodeRunRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ runId: Schema.String, kind: Schema.String, createdAt: Schema.Number, updatedAt: Schema.Number })),
)

/** `messages.list` pages (text view), only what a tool call's span needs: who posted it, when, and its call ids. */
const MessagePage = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      at: Schema.Number,
      parts: Schema.Array(Schema.Struct({ _tag: Schema.String, callId: Schema.optionalKey(Schema.String) })),
    }),
  ),
  next: Schema.NullOr(Schema.Number),
})
const decodeMessagePage = Schema.decodeUnknownEffect(MessagePage)

/**
 * Tool time of external CLI turns: their CLI journals no tool step, but posts each call and its result as messages under
 * the turn's run id, so a call lasted from the message carrying it to the one carrying its result (owner 2026-12-11:
 * Thread statistics showed no Tool time on a thread of Claude Code turns).
 */
const externalToolMs = Effect.fn('usage external tool time')(function* (kernel: Kernel['Service'], threadId: string, runIds: ReadonlySet<string>) {
  if (runIds.size === 0) return 0
  const calls = new Map<string, number>()
  let total = 0
  const read = (input: typeof messagesList.input.Type) => kernel.invokeEncoded('messages.list', input).pipe(Effect.flatMap(decodeMessagePage))
  // Each turn's messages by its run id, which is indexed: the thread's other messages are never read.
  const turns = yield* Effect.forEach(
    runIds,
    runId => MessagePages.whole(read, { query: { thread: threadId, view: 'text', correlationId: runId }, why: 'the tool calls of one turn' }),
    { concurrency: 4 },
  )
  for (const message of turns.flat())
    for (const part of message.parts) {
      if (part.callId === undefined) continue
      if (part._tag === 'ToolCall') calls.set(part.callId, message.at)
      const started = part._tag === 'ToolResult' ? calls.get(part.callId) : undefined
      if (started !== undefined && message.at >= started) total += message.at - started
    }

  return total
})

/** `threads.model`'s history, only what a route needs: the model and effort each change moved to, and when. */
const decodeChanges = Schema.decodeUnknownEffect(
  Schema.Struct({
    changes: Schema.Array(Schema.Struct({ to: Schema.Struct({ model: Schema.String, effort: Schema.NullOr(Schema.String) }), at: Schema.Number })),
  }),
)

type ModelChangeAt = { readonly model: string; readonly effort: string | null; readonly at: number }

/** `small` from the `scripted` provider is `scripted/small`; a recorder that already wrote the full id keeps it. */
const fullModel = (call: UsageCall) => (call.model.includes('/') ? call.model : `${call.provider}/${call.model}`)

/** The effort the thread asked for at the call: the last change to the call's model at or before it. */
const effortAt = (changes: ReadonlyArray<ModelChangeAt>, model: string, at: number) =>
  changes.findLast(change => change.at <= at && change.model === model)?.effort ?? null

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
    const effort = effortAt(options.changes, model, call.at)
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

/** One thread's usage row as the meter line reads it: a thread nothing recorded for costs nothing yet. */
const threadUsage = (options: { readonly turns: number | null; readonly usage: UsageGroup | undefined }): ThreadUsage => {
  const usage = options.usage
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
    }
  return {
    turns: options.turns,
    steps: usage.modelCalls,
    tokens: usage.inputTokens + usage.outputTokens,
    // Two decimals: at 99 % a whole percent hides the difference between a 1 % and a 0.1 % miss (owner 2026-12-11).
    cacheHit: usage.inputTokens === 0 ? null : Math.round((usage.cachedTokens / usage.inputTokens) * 10_000) / 100,
    costMicros: usage.costMicros,
    uncachedInputTokens: Math.max(0, usage.inputTokens - usage.cachedTokens - usage.cacheWriteTokens),
    cachedInputTokens: usage.cachedTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    outputTokens: usage.outputTokens,
  }
}

/** The store's sums as the popover reads them: an average or a speed over nothing measured is unknown. */
const threadTiming = (
  sums: UsageTimingSums,
  toolMs: number | null,
  turns: { readonly turnMs: number | null; readonly activeMs: number | null },
): ThreadTiming => ({
  llmMs: sums.timedCalls === 0 ? null : sums.durationMs,
  toolMs,
  turnMs: turns.turnMs,
  activeMs: turns.activeMs,
  ttftMs: sums.ttftCalls === 0 ? null : Math.round(sums.ttftMs / sums.ttftCalls),
  tokensPerSecond: sums.decodeMs === 0 || sums.decodeTokens === 0 ? null : Math.round((sums.decodeTokens / sums.decodeMs) * 10_000) / 10,
})

/** What the `usage` built-in's settings hand the plugin. */
export interface UsagePluginOptions {
  /** `usage.archive`'s window when the call names none. Default {@link defaultArchiveOlderThanDays}. */
  readonly archiveOlderThanDays?: number | undefined
  /** Archive and prune once a day, starting a minute after boot. Default true. */
  readonly archiveDaily?: boolean | undefined
  /**
   * An applying pass deletes calls only after a verified backup younger than a day (`installation.recentBackup`),
   * reused or taken first, and refuses without one. Default false; an installation turns it on.
   */
  readonly requireBackup?: boolean | undefined
}

const archiver = { id: 'usage:archive', kind: 'service' } as const

/** How old the backup an applying pass relies on may be. */
const backupMaxAgeHours = 24

/** The owner's window (2026-12-20): calls stay row-level for 30 days, then live on as hourly sums and cold segments. */
const defaultArchiveOlderThanDays = 30

/** The daily pass waits this long after boot, so a one-shot CLI command never pays for it. */
const archiveStartAfter = '1 minute'
const archiveEvery = '1 day'

/** The hours stored before the sums existed are added up later still, past everything a start does, with a pause after each small step. */
const buildStartAfter = '5 minutes'
const buildPause = '25 millis'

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
      usageRequests,
      usageThread,
      usageThreadTiming,
      usageThreadRoutes,
      usageQuotaRises,
      usageImport,
      usageArchive,
      usageRestore,
    ],
    setup: Effect.gen(function* () {
      const store = yield* UsageStore
      // Only a SQLite store has calls to archive; a memory store (tests, smokes) answers with a failure.
      const archiveContext = Option.all({
        sql: yield* Effect.serviceOption(SqlClient.SqlClient),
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
                  ? Effect.fail(
                      archiveFailure('an in-memory database has no directory to archive beside', 'Run it against an installation: notre usage archive.'),
                    )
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
      // Reports read those hours call by call until then. A new generation of this plugin goes on where this one stops.
      if (Option.isSome(archiveContext)) {
        const handle = yield* KernelHandle
        const build = Effect.andThen(Effect.sleep(buildStartAfter), UsageHours.build({ pause: buildPause })).pipe(
          Effect.catchCause(cause => Effect.logWarning('usage: adding up the hours of stored calls failed; the next start goes on', cause)),
          Effect.provideService(SqlClient.SqlClient, archiveContext.value.sql),
        )
        yield* Effect.forkScoped(Effect.andThen(handle.ready, Effect.raceFirst(handle.retired, build)))
      }
      // A store with no database file has nothing to archive: only a SQLite home runs the daily pass.
      if (options.archiveDaily !== false && Option.isSome(archiveContext)) {
        const handle = yield* KernelHandle
        const daily = Effect.andThen(
          Effect.sleep(archiveStartAfter),
          archivePass({ apply: true }).pipe(
            Effect.tap(pass => Effect.logInfo(`usage archive: ${pass.rows} call(s) archived, ${pass.deleted} deleted`)),
            Effect.catchCause(cause => Effect.logWarning('usage archive: the daily pass failed; it retries in a day', cause)),
            repeatWhileCurrent(handle, archiveEvery),
          ),
        ).pipe(withInvocation({ participant: archiver, scope: {}, correlationId: 'usage:archive' }))
        yield* Effect.forkScoped(Effect.flatMap(handle.ready, kernel => Effect.provideService(daily, Kernel, kernel)))
      }

      return [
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
                reason: input.reason ?? null,
                at: yield* Clock.currentTimeMillis,
              }
              const recorded: UsageEntry =
                thread === undefined ? { ...entry, run: invocation.correlationId } : { ...entry, thread, run: invocation.correlationId }
              const added = yield* store.append(recorded, input.once)

              return added ? recorded : { ...recorded, repeated: true as const }
            }),
        }),
        contribute(usageReport).impl({ name: 'store', run: query => store.report(query) }),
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
            const [turns, report] = yield* Effect.all(
              [
                kernel.invokeEncoded('runs.countByKind', { threadId: input.threadId }).pipe(
                  Effect.flatMap(decodeKindCounts),
                  Effect.map(counts => counts.filter(isTurn).reduce((sum, count) => sum + count.runs, 0)),
                  Effect.orElseSucceed(() => null),
                ),
                store.report({ groupBy: 'thread', thread: input.threadId }),
              ],
              { concurrency: 2 },
            )

            return threadUsage({ turns, usage: report.groups[0] })
          }),
        }),
        contribute(usageThreadTiming).impl({
          name: 'store',
          run: Effect.fn('usage thread timing')(function* (input) {
            const kernel = yield* Kernel
            // Tool time and turn time are the runs plugin's journal: without it the figures are unknown, never zeros.
            const journaled = kernel.invokeEncoded('runs.list', { threadId: input.threadId, kind: 'agent.turn', limit: turnsRead }).pipe(
              Effect.flatMap(decodeRunIds),
              Effect.flatMap(runs =>
                Effect.forEach(
                  runs,
                  run =>
                    kernel.invokeEncoded('runs.timeline', { runId: run.runId }).pipe(
                      Effect.flatMap(decodeTimeline),
                      Effect.map(timeline => ({
                        toolMs: timeline.entries.reduce(
                          (sum, entry) => (entry.kind === 'activity' && toolStep.test(entry.name) ? sum + (entry.durationMillis ?? 0) : sum),
                          0,
                        ),
                        activeMs: timeline.activeMs,
                        waitingMs: timeline.waitingMs,
                      })),
                    ),
                  { concurrency: journalReads },
                ),
              ),
              Effect.map(sums =>
                sums.reduce(
                  (total, sum) => ({
                    toolMs: total.toolMs + sum.toolMs,
                    activeMs: total.activeMs + sum.activeMs,
                    waitingMs: total.waitingMs + sum.waitingMs,
                  }),
                  { toolMs: 0, activeMs: 0, waitingMs: 0 },
                ),
              ),
              Effect.orElseSucceed(() => null),
            )
            // External turns, when the threads plugin can be read; without it they add nothing. Their CLI journals no
            // waits, so their wall time counts as active.
            const external = kernel.invokeEncoded('runs.list', { threadId: input.threadId, limit: turnsRead }).pipe(
              Effect.flatMap(decodeRunRows),
              Effect.flatMap(runs => {
                const turns = runs.filter(run => isExternalTurn(run.kind))
                return externalToolMs(kernel, input.threadId, new Set(turns.map(run => run.runId))).pipe(
                  Effect.map(toolMs => ({
                    toolMs,
                    activeMs: turns.reduce((sum, run) => sum + Math.max(0, run.updatedAt - run.createdAt), 0),
                  })),
                )
              }),
              Effect.orElseSucceed(() => ({ toolMs: 0, activeMs: 0 })),
            )
            const [sums, fromJournal, cli] = yield* Effect.all([store.timing({ thread: input.threadId }), journaled, external], { concurrency: 3 })
            const tools = fromJournal === null ? null : fromJournal.toolMs + cli.toolMs
            const active = fromJournal === null ? null : fromJournal.activeMs + cli.activeMs
            const turn = fromJournal === null ? null : fromJournal.activeMs + fromJournal.waitingMs + cli.activeMs
            yield* Effect.annotateCurrentSpan({ 'usage.timedCalls': sums.timedCalls })

            return threadTiming(sums, tools, { turnMs: turn, activeMs: active })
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
                  Effect.map(model => model.changes.map(change => ({ model: change.to.model, effort: change.to.effort, at: change.at }))),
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
        contributeUi({ plugin: 'usage', entries: [usagePanel, usageSettingsLink, threadMeter, usageCommand] }),
      ]
    }),
  })

export const usagePlugin = makeUsagePlugin()
