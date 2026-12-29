import { Participants, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { repeatPass } from '@notrecode/storage/repeated-pass'
import { Cause, Duration, Effect, Option } from 'effect'
import { type RunStorage, runsPrune, runsStorage } from './contracts.ts'
import { conversionAllowedIn, keepLists } from './shared-values.ts'
import type { ListForm } from './storage-contracts.ts'
import { runsArchiveSteps, runsReclaimSpace } from './storage-contracts.ts'

/** `runs.retention`: settled runs older than `olderThanDays` (default 30) are pruned daily, except the `keepLatest` newest. */
export interface RunsRetention {
  readonly olderThanDays?: number
  readonly keepLatest?: number
  /** Settled `agent.turn` runs whose step results move to segments, by days since their last update. Default 7. */
  readonly archiveStepsAfterDays?: number
}

/** `runs.storageWarning`: when the run journal passes either threshold, the inbox is told once per `warnEvery`. */
export interface RunsStorageWarning {
  /** Run rows, child runs included. Default 10 000. */
  readonly maxRuns?: number
  /** Bytes of artifacts (recorded system prompts) run records hold. Default 512 MiB. */
  readonly maxHeldBytes?: number
  /** How often the journal is measured. Default 1 day. */
  readonly checkEvery?: Duration.Input
  /** How often a storage still past the threshold notifies again. Default 7 days. */
  readonly warnEvery?: Duration.Input
}

const housekeeper = { id: 'runs:housekeeping', kind: 'service' } as const

/** Background work waits this long after boot, so a one-shot CLI command never pays for it. */
const startAfter = Duration.minutes(1)

const retentionEvery = Duration.days(1)

const healthSource = { retention: 'runs.retention', storage: 'runs.storage' } as const

const mebibyte = 1024 * 1024

const asMegabytes = (bytes: number) => `${Math.round(bytes / mebibyte)} MiB`

/** What a retention prunes, with `runs.prune`'s own defaults filled in. */
const effective = (retention: RunsRetention) => ({ olderThanDays: retention.olderThanDays ?? 30, keepLatest: retention.keepLatest ?? 0 })

/** Suggested to a user who configured no retention: a month, and the 100 newest runs whatever their age. */
const suggested = { olderThanDays: 30, keepLatest: 100 }

/** The prune a user would run by hand: what the configured retention does, else the suggestion. */
const pruneCommand = (retention: RunsRetention | undefined) => {
  const prune = retention === undefined ? suggested : effective(retention)
  return `notre runs prune --older-than-days ${prune.olderThanDays} --keep-latest ${prune.keepLatest} --yes`
}

/**
 * Calls `health.report` by id: the runs plugin does not depend on observability, and without the health plugin the
 * finding stays in the log.
 */
const reportHealth = (input: {
  readonly source: string
  readonly problem: string
  readonly hint: string
  readonly status: 'failed' | 'recovered'
  readonly error?: string
  readonly expectedEveryMillis?: number
  readonly notifyEveryMillis?: number
}) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (Option.isNone(yield* Effect.option(kernel.operation('health.report')))) {
      if (input.status === 'failed') yield* Effect.logWarning(`${input.problem}. ${input.hint}`)
      return
    }
    yield* kernel.invokeEncoded('health.report', input)
  }).pipe(Effect.catchCause(cause => Effect.logWarning(`runs: reporting ${input.source} to health failed`, cause)))

/** Gives the space the prune and the archives freed back to the disk, in short steps; never a full VACUUM on its own. */
const reclaim = Effect.gen(function* () {
  const kernel = yield* Kernel
  const reclaimed = yield* kernel.invoke(runsReclaimSpace, {})
  yield* Effect.annotateCurrentSpan({ reclaimSkipped: reclaimed.skipped ?? 'no', pagesFreed: reclaimed.pagesFreed })
  if (reclaimed.skipped === 'switchPending')
    yield* Effect.logInfo('runs: reclaiming free space waits for the one-time switch: invoke runs.compactDatabase with confirm: true in a quiet window')
  if (reclaimed.skipped === 'runActive') yield* Effect.logInfo('runs: reclaiming free space skipped while a run is running; the next sweep retries')
}).pipe(Effect.catchCause(cause => Effect.logWarning('runs: reclaiming free space failed; the next sweep retries', cause)))

/** One `runs.prune` with the configured retention, through the kernel so the artifacts plugin releases what the runs held. */
const sweep = (retention: RunsRetention) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const prune = effective(retention)
    const moved = yield* kernel.invoke(runsArchiveSteps, { olderThanDays: retention.archiveStepsAfterDays ?? 7, apply: true })
    yield* Effect.annotateCurrentSpan({ stepsArchived: moved.steps })
    const pruned = yield* Participants.asPartOf('runs')(
      kernel.invoke(runsPrune, { olderThanDays: prune.olderThanDays, keepLatest: prune.keepLatest, confirm: true }),
    )
    yield* Effect.annotateCurrentSpan({ pruned: pruned.pruned.length })
    yield* reclaim
    yield* reportHealth({
      source: healthSource.retention,
      problem: 'the daily run prune failed',
      hint: pruneHint(retention),
      status: 'recovered',
      expectedEveryMillis: Duration.toMillis(retentionEvery),
    })
  }).pipe(
    Effect.tapCause(cause =>
      reportHealth({
        source: healthSource.retention,
        problem: 'the daily run prune failed',
        hint: pruneHint(retention),
        status: 'failed',
        expectedEveryMillis: Duration.toMillis(retentionEvery),
        error: Cause.pretty(cause),
      }),
    ),
    Effect.withSpan('runs retention sweep'),
  )

const pruneHint = (retention: RunsRetention) =>
  `Run \`${pruneCommand(retention)}\` to see the refusal; a run still live or with a saga pending is never pruned. The next sweep runs in a day.`

type Handle = Pick<KernelHandleShape, 'retired'>

/** Applies `runs.retention` once a day, a minute after boot at the earliest. Exists only when retention is configured. */
const retentionLoop = (retention: RunsRetention, handle: Handle) =>
  repeatPass({ name: 'runs:retention', handle, every: retentionEvery, startAfter, settings: JSON.stringify(retention) }, sweep(retention)).pipe(
    withInvocation({ participant: housekeeper, scope: {}, correlationId: 'runs:retention' }),
  )

const thresholds = (warning: RunsStorageWarning) => ({
  maxRuns: warning.maxRuns ?? 10_000,
  maxHeldBytes: warning.maxHeldBytes ?? 512 * mebibyte,
})

/** What is past the threshold, in words; `null` when nothing is. */
const storageFinding = (storage: RunStorage, warning: RunsStorageWarning) => {
  const limits = thresholds(warning)
  const over = [
    ...(storage.runs > limits.maxRuns ? [`${storage.runs} runs (limit ${limits.maxRuns})`] : []),
    ...(storage.heldBytes > limits.maxHeldBytes ? [`${asMegabytes(storage.heldBytes)} of recorded prompts (limit ${asMegabytes(limits.maxHeldBytes)})`] : []),
  ]
  return over.length === 0 ? null : `run storage holds ${over.join(' and ')}; ${storage.settled} settled runs can be pruned`
}

const storageHint = (retention: RunsRetention | undefined) =>
  retention === undefined
    ? `Run \`${pruneCommand(retention)}\` to delete settled runs, or prune daily with \`notre config set runs.retention '{"olderThanDays":30,"keepLatest":100}'\`. Raise runs.storageWarning to silence this.`
    : `Run \`${pruneCommand(retention)}\` now, or lower runs.retention (it prunes daily). Raise runs.storageWarning to silence this.`

const storageEvery = (warning: RunsStorageWarning) => warning.checkEvery ?? '1 day'

const check = (options: { readonly warning: RunsStorageWarning; readonly retention: RunsRetention | undefined }) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const storage = yield* kernel.invoke(runsStorage, {})
    yield* Effect.annotateCurrentSpan({ runs: storage.runs, heldBytes: storage.heldBytes })
    const finding = storageFinding(storage, options.warning)
    const report = {
      source: healthSource.storage,
      problem: 'run storage is past its warning threshold',
      hint: storageHint(options.retention),
      expectedEveryMillis: Duration.toMillis(storageEvery(options.warning)),
    }
    yield* finding === null
      ? reportHealth({ ...report, status: 'recovered' })
      : reportHealth({
          ...report,
          status: 'failed',
          error: finding,
          notifyEveryMillis: Duration.toMillis(options.warning.warnEvery ?? '7 days'),
        })
  }).pipe(
    Effect.tapCause(cause => Effect.logWarning('runs: measuring run storage failed; the next check retries', cause)),
    Effect.withSpan('runs storage check'),
  )

/** Measures the run journal every `checkEvery`, a minute after boot at the earliest; reports to health, which notifies once per `warnEvery`. */
const storageCheckLoop = ({
  handle,
  ...options
}: {
  readonly warning: RunsStorageWarning
  readonly retention: RunsRetention | undefined
  readonly handle: Handle
}) =>
  repeatPass({ name: 'runs:storage', handle, every: storageEvery(options.warning), startAfter, settings: JSON.stringify(options) }, check(options)).pipe(
    withInvocation({ participant: housekeeper, scope: {}, correlationId: 'runs:storage' }),
  )

/**
 * Keeps the lists runs repeat as `runs.shareLists` says, once no earlier server is left. Every start and settings change
 * looks: a walk that was cut, or a setting turned round before it ended, must not wait for a day, and with nothing left
 * to do a look reads one row. A replaced setup stops between two steps; the next one goes on.
 */
const listsLoop = Effect.fnUntraced(function* ({ form, handle }: { readonly form: ListForm; readonly handle: Handle }) {
  let wait = yield* conversionAllowedIn
  yield* Effect.raceFirst(keepLists(form, { pause: '100 millis' }), handle.retired).pipe(
    Effect.catchCause(cause => Effect.logWarning('runs: converting stored plugin and tool lists stopped; it goes on from there later', cause)),
    Effect.tap(() => Effect.sync(() => (wait = Duration.days(1)))),
    repeatWhileCurrent(
      handle,
      Effect.suspend(() => Effect.sleep(wait)),
      { waitFirst: true },
    ),
  )
})

/** The runs plugin's background upkeep: retention, the storage warning, and health reports. */
export class Housekeeping {
  static readonly retentionLoop = retentionLoop
  static readonly storageCheckLoop = storageCheckLoop
  static readonly listsLoop = listsLoop
  static readonly reportHealth = reportHealth
}
