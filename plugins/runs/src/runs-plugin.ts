import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { type InvokeError, OperationDenied, type PlanDrift, type WireError } from '@notrecode/kernel/errors'
import type { PlanExplanation } from '@notrecode/kernel/explain'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { following } from '@notrecode/kernel/following'
import { CallerGrant, callerIsPerson, callerRootedAtOwner, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle, type KernelShape, type Pin, type PinRef, PlanObserver } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Host } from '@notrecode/host'
import { processState } from '@notrecode/kernel/process-state'
import { EventBus, EventTopic } from '@notrecode/events-bus/bus'
import { migrate } from '@notrecode/storage'
import { Cause, Clock, Deferred, Duration, Effect, Fiber, Match, Option, PubSub, Schedule, Schema, type Scope, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { ApprovalDecision, type ApprovalRemember } from './approval.ts'
import { AwakeTime } from './awake-time.ts'
import {
  type BatchDecision,
  ApprovalChanged,
  ChildRunFailed,
  JournalError,
  type RecoveryReport,
  RunNotFound,
  type StaleEpoch,
  RunStateConflict,
  RunSuspended,
  type RunDetail,
  type RunEventBody,
  type RunSummary,
  type StoppedBy,
  runsApprove,
  runsAsked,
  runsDecideMany,
  runsBody,
  runsCancel,
  runsDrive,
  runsGet,
  runsFence,
  runsLease,
  runsKinds,
  runsList,
  runsPause,
  runsReconcile,
  runsRecover,
  runsRelease,
  runsReject,
  runsResume,
  runsRetry,
  runsSignal,
  runsStart,
  runsWatch,
  runsChildren,
  runsCompensate,
  runsDriving,
  runsSkip,
  runsTimeline,
  runsDiffRecords,
  runsRecord,
  runsReplay,
  runsFork,
  runsForkInput,
  runsPrune,
  runsStorage,
  runsElsewhere,
  runsElsewhereLines,
  runsStatusLines,
  runsWatchLifecycle,
  type ElsewhereProbes,
  type RunForked,
  type RunTreeEntry,
  type SignalDelivery,
  SkipRejected,
  UnknownRunKind,
  WaitOutcome,
  RunStates,
} from './contracts.ts'
import { type EventTail, makeEventTail } from './event-tail.ts'
import { runsChangedSince } from './changed-since.ts'
import { runsCountByKind } from './count-by-kind.ts'
import { planPool, runsPool } from './pool.ts'
import { RunHandoverFailed, runsHandedOver, runsHandover, runsTakeOver } from '@notrecode/runtime-contracts/run-handover'
import { runsRested } from './rested.ts'
import { runActivity } from './activity.ts'
import { describe } from './run-control.ts'
import { elsewhereChecked } from './elsewhere.ts'
import type { ElsewhereProbeBudgets } from './elsewhere-probe.ts'
import { runLeftovers } from './leftovers.ts'
import { Housekeeping, type RunsRetention, type RunsStorageWarning } from './housekeeping.ts'
import { makeDatabaseVacuum, makeVacuumOperations } from './database-vacuum.ts'
import { makeRunArchive, type RunArchive } from './run-archive.ts'
import { RunSlots, type SlotLine } from './run-slots.ts'
import { forceStopGuard } from '@notrecode/runtime-contracts/force-stop'
import { runsHostHeld, runsTakeHeld } from '@notrecode/runtime-contracts/held-runs'
import { SlotWords } from './slot-place.ts'
import { ensureRecentBackup } from '@notrecode/runtime-contracts/recent-backup'
import { buildTimeline } from './timeline.ts'
import { RunRecords } from './records.ts'
import { journalOrder, replayRun } from './replay.ts'
import { type Journal, makeJournal, migrations, type ProjectScope, type RunRow, type RunSummaryRow, type SignalRow } from './journal.ts'
import { type LifecycleView, type MachineEvent, RunLifecycle, viewOf } from './run-machine.ts'
import { parkedStates } from './run-schemas.ts'
import { type ChildStatus, CurrentRunScope, type RunScopeShape, type SagaAttempt } from './run-scope.ts'
import { runsSimulate, simulateRuns } from './simulate.ts'
import { statusLines } from './status-lines.ts'
import { keepLists, listStorage } from './shared-values.ts'
import { type ListForm, runsArchiveSteps, runsCompactDatabase, runsReclaimSpace, runsStoreLists } from './storage-contracts.ts'
import { elsewherePanel, elsewhereStatusItem, rightsPanel, poolChip, runChip, runRowKind, runsPanel, runsSettings, runsStatusItem } from './ui-metadata.ts'
import { WaitRequests } from './wait-requests.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { DrivingSettings, HostLifetime } from '@notrecode/runtime-contracts/services'

/** A decision lives in the journal under its wait key. `{ value }` is the pre-decision envelope, kept so an older run can resume after rePin. */
const RecordedDecision = Schema.Struct({ decision: ApprovalDecision, owner: Schema.optionalKey(Schema.String) })
const StoredApproval = Schema.Union([RecordedDecision, Schema.Struct({ value: Schema.String })])
const decodeStoredApproval = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredApproval))
const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))
const encodeDecision = Schema.encodeEffect(Schema.fromJsonString(RecordedDecision))
const decodeWaitOutcome = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ value: WaitOutcome })))
const encodeWaitOutcome = Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ value: WaitOutcome })))
const decisionOfStored = (stored: typeof StoredApproval.Type): ApprovalDecision =>
  'decision' in stored ? stored.decision : { _tag: 'Approved', by: stored.value }

/** `RunSummary` with writable fields, so a field the run does not carry is left out. */
type SummaryFields = { -readonly [Key in keyof RunSummary]: RunSummary[Key] }

/** `runs.start`'s input with writable fields, so a fork names a thread only when its source had one. */
type StartInput = { -readonly [Key in keyof typeof runsStart.input.Type]: (typeof runsStart.input.Type)[Key] }

const pinOf = (row: RunRow): PinRef => ({ identity: row.pin_identity, plugins: row.pin_plugins })

/**
 * The plugins a plan runs on. Observers sit off the result path, and a pinned call is admitted by the current
 * generation's guards, so neither makes a run depend on the plugin that contributed it.
 */
const pluginsOf = (plan: PlanExplanation) => plan.steps.filter(step => step.phase !== 'observe' && step.phase !== 'admit').map(step => step.plugin)

/** `sessions@0.1.0` → `sessions`: a pin names plugins with their version, a run's dependencies by id. */
const pluginIdOf = (key: string) => {
  const at = key.lastIndexOf('@')
  return at > 0 ? key.slice(0, at) : key
}

/** The removed plugins a run depends on; every one of them when the run never recorded its dependencies. */
const removedDependencies = (row: RunRow, removed: ReadonlyArray<string>) => {
  const dependsOn = row.depends_on
  if (dependsOn === null) return removed
  return removed.filter(key => dependsOn.includes(pluginIdOf(key)))
}

const missingFrom = (row: RunRow, pin: PinRef) => row.pin_plugins.filter(key => !pin.plugins.includes(key))

type DriftDecision = { readonly _tag: 'Continue' | 'Repin' | 'Stop'; readonly removed: ReadonlyArray<string> }

/** What a new run of `kind` depends on before it drives: the plugins its body's plan runs on. Null when unknown. */
const kindDependencies = (kernel: KernelShape, kind: string) =>
  Effect.flatMap(Effect.service(CurrentInvocation), invocation =>
    kernel.explain(runsBody, invocation, { runId: '', kind, input: null }).pipe(
      Effect.map(plan => [...new Set(pluginsOf(plan))].sort()),
      Effect.orElseSucceed(() => null),
    ),
  )

/** The agent fields a turn run's input carries, null where it holds none; a run of any other kind decodes to none. */
const decodeTurnAgent = Schema.decodeUnknownOption(
  Schema.Struct({
    agent: Schema.String,
    model: Schema.optionalKey(Schema.NullOr(Schema.String)),
    selectedModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
    account: Schema.optionalKey(Schema.NullOr(Schema.String)),
    sessionAccount: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
)

/** Who asked for a turn, as its input keeps it (`user`), and the background work that woke it (`wake`), if any. */
const decodeTurnSender = Schema.decodeUnknownOption(Schema.Struct({ user: Schema.Struct({ kind: Schema.String }), wake: Schema.optionalKey(Schema.Json) }))

/** A turn that answers a message a person sent. One a CLI's background work woke keeps that person as `user`, but nobody waits on it. */
const sentByPerson = (row: RunRow) =>
  Option.exists(decodeTurnSender(row.input), turn => turn.user.kind === 'human' && (turn.wake === undefined || turn.wake === null))

/** The fleet worker a run's input was bound to (`execution.workerId`); a run bound nowhere decodes to none. */
const decodeRunHost = Schema.decodeUnknownOption(Schema.Struct({ execution: Schema.optionalKey(Schema.Struct({ workerId: Schema.String })) }))

/** How many background tasks a background-work run waits on (`input.tasks`); any other run decodes to none. */
const decodeBackgroundTasks = Schema.decodeUnknownOption(Schema.Struct({ tasks: Schema.Number }))

/** A run's list summary from its row and lifecycle; a list row brings its input's agent and worker already read. */
const summaryOf = (row: Omit<RunSummaryRow, 'snapshot'>, view: LifecycleView): RunSummary => {
  const base: SummaryFields = {
    runId: row.run_id,
    kind: row.kind,
    threadId: row.thread_id,
    state: view.state,
    reason: row.held_back ?? view.reason,
    pendingApproval: view.pendingApproval,
    pendingWait: view.pendingWait,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at,
  }
  if (row.parent_run_id !== null) base.parentRunId = row.parent_run_id
  if (row.compensation !== null) base.compensation = { state: row.compensation, error: row.compensation_error }
  if (row.timeout_millis !== null) base.timeoutMillis = row.timeout_millis
  if (view.stoppedBy !== null) base.stoppedBy = view.stoppedBy
  if (row.agent_id !== null)
    base.agent =
      row.agent_account === null ? { id: row.agent_id, model: row.agent_model } : { id: row.agent_id, model: row.agent_model, account: row.agent_account }
  if (row.host !== null) base.host = row.host
  if (row.background_tasks !== null) base.backgroundTasks = row.background_tasks
  if (row.held_back !== null && row.held_shown > 0)
    base.held = {
      needsYou: row.held_shown === 2,
      why: row.held_why ?? row.held_back,
      command: row.held_command ?? `notre runs resume ${row.run_id}`,
      project: row.held_project,
      untrusted: row.held_untrusted === 1,
    }
  return base
}

/** One full row's summary: its input decoded here, the way a list reads it in SQL (`RunSummaryRow`). */
const summary = (row: RunRow): RunSummary => {
  const turn = decodeTurnAgent(row.input)
  const bound = decodeRunHost(row.input)
  const tasks = decodeBackgroundTasks(row.input)
  return summaryOf(
    {
      run_id: row.run_id,
      kind: row.kind,
      thread_id: row.thread_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_activity_at: row.last_activity_at,
      parent_run_id: row.parent_run_id,
      compensation: row.compensation,
      compensation_error: row.compensation_error,
      timeout_millis: row.timeout_millis,
      held_back: row.held_back,
      held_shown: row.held_shown,
      held_why: row.held_why,
      held_command: row.held_command,
      held_project: row.held_project,
      held_untrusted: row.held_untrusted,
      hidden: row.hidden,
      agent_id: Option.isSome(turn) ? turn.value.agent : null,
      agent_model: Option.isSome(turn) ? (turn.value.model ?? turn.value.selectedModel ?? null) : null,
      agent_account: Option.isSome(turn) ? (row.account ?? turn.value.account ?? turn.value.sessionAccount ?? null) : null,
      host: Option.isSome(bound) ? (bound.value.execution?.workerId ?? null) : null,
      background_tasks: Option.isSome(tasks) ? tasks.value.tasks : null,
    },
    RunLifecycle.read(row.snapshot),
  )
}

/** The event a parent's child wait listens for. */
const childEvent = (childRunId: string) => `run.child:${childRunId}`

/**
 * A child's drive that broke under its parent (`RunNotFound | RunStateConflict | StaleEpoch | InvokeError`): a typed
 * failure the parent's reason keeps, with the child failure's own recovery path rather than a defect.
 */
const childFailure = (
  spec: { readonly childRunId: string; readonly kind: string },
  error: { readonly _tag: string; readonly message: string; readonly hint?: string | null | undefined },
): ChildRunFailed => {
  const hint = typeof error.hint === 'string' && error.hint.length > 0 ? error.hint : undefined
  const fields = {
    childRunId: spec.childRunId,
    reason: describe(error),
    message: `child run ${spec.childRunId} of kind ${spec.kind} could not be driven: ${error._tag}: ${error.message}`,
  }
  return hint === undefined ? new ChildRunFailed(fields) : new ChildRunFailed({ ...fields, hint })
}

/** A failed run keeps its committed work so `runs.retry` can finish it; a kind opts in to compensating failures on its own. */
const defaultCompensateOn: ReadonlyArray<'failed' | 'cancelled'> = ['cancelled']

/** A saga step that undid an activity: journaled under this name, so a repeat or a restart skips it. */
const compensationName = (name: string) => `compensate:${name}`
const compensationResult = '{"value":null}'

/** What a timed-out run says: it is cancelled (final), so the recovery is a new run with a longer timeout. */
const timeoutReason = (millis: number | null) =>
  `timed out: the run exceeded its ${millis === null ? '?' : `${millis} ms`} timeout; start it again with a larger timeoutMillis (runs.start) or raise its kind's timeout`

/** The participant a cancel or pause came from, and the surface it came in through: what a stop signal carries. */
type StoppedByRecord = { readonly by: string; readonly as: StoppedBy['as']; readonly via?: NonNullable<StoppedBy['via']>; readonly thread?: string }

/** Who a cancel or pause signal says stopped the run, and from where; a signal journaled before `as` or `via` existed reads as a service. */
const stopperOf = (payload: { readonly by: string; readonly as?: StoppedBy['as']; readonly via?: StoppedBy['via']; readonly thread?: string }): StoppedBy => ({
  id: payload.by,
  as: payload.as ?? 'service',
  ...(payload.via === undefined ? {} : { via: payload.via }),
  ...(payload.thread === undefined ? {} : { thread: payload.thread }),
})

/** Redrives one run gets after a restart unless the installation configures more. */
const defaultMaxRedrives = 3

/**
 * What a run past its redrive cap says. A restart recovery redrove it this many times and it did not get past the same
 * point, so the harness stops driving it; a person starts it again deliberately, once it is worth another try.
 */
const redriveCapReason = (input: { readonly runId: string; readonly redrives: number; readonly maxRedrives: number; readonly notes: ReadonlyArray<string> }) =>
  `stopped redriving: ${input.redrives} restarts did not get it past the same point (maxRedrives ${input.maxRedrives}); ${input.notes.map(note => `${note}; `).join('')}read it with \`notre runs show ${input.runId} --json\`, fix what stops it, then run it again with \`notre runs retry ${input.runId}\` — or raise \`plugins.builtin.runs.config.maxRedrives\``

/**
 * What a stranded run says when the process recovering it no longer loads a plugin it pinned: no server can continue it
 * on the code it started on, so a person runs it again on the current plugins.
 */
const pluginsGoneReason = (input: { readonly runId: string; readonly removed: ReadonlyArray<string> }) =>
  `stopped at a restart: ${input.removed.join(', ')} ${input.removed.length === 1 ? 'is' : 'are'} no longer loaded, so this server cannot continue it on the plugins it started on; run it again on the current plugins with \`notre runs retry ${input.runId} --re-pin\``

/** Starts the reason of a run a watchdog failed: its command hangs and no drive continues it. */
const stalledPrefix = 'stalled: '

/** What the stall watchdog records on a run nothing heard of for too long: its exclusive slot is freed either way. */
const stalledReason = (runId: string, millis: number) =>
  `${stalledPrefix}no heartbeat or progress for ${Math.round(millis / 60_000)} min while it stayed running, so its exclusive slot was freed; read it with \`notre runs show ${runId}\` and run it again with \`notre runs retry ${runId}\``

/** What the hung-call watchdog records on a run whose tool call never answered: the coordinator reads it as the child's reason. */
const hungCallReason = (input: { readonly runId: string; readonly key: string; readonly label: string | null; readonly millis: number }) =>
  `${stalledPrefix}its ${input.label ?? 'tool'} call ${input.key} got no result for ${Math.round(input.millis / 60_000)} min and nothing else moved, so the run was stopped; read it with \`notre runs show ${input.runId}\` and run it again with \`notre runs retry ${input.runId}\``

type LifecycleEvent = Extract<RunEventBody, { readonly _tag: 'Lifecycle' }>

/** A run's lifecycle as its journal event; a cancelled or paused one also says who stopped it, an answered one who answered. */
const lifecycleEvent = (view: LifecycleView, answered?: LifecycleEvent['answered']): LifecycleEvent => {
  const event = {
    _tag: 'Lifecycle' as const,
    state: view.state,
    reason: view.reason,
    pendingApproval: view.pendingApproval,
    pendingWait: view.pendingWait,
  }
  const stopped = view.stoppedBy !== null && (view.state === 'cancelled' || view.state === 'paused') ? { ...event, stoppedBy: view.stoppedBy } : event
  return answered === undefined ? stopped : { ...stopped, answered }
}

const conflict = (runId: string, state: RunSummary['state'], message: string) => new RunStateConflict({ runId, state, message })

/**
 * Why a caller may not start a run of a kind. `Missing`: the kind declares a start operation the caller's grant lacks.
 * `Undeclared`: the plugin declared none, so a caller that reached this installation through a server is refused (fail
 * closed) until the kind says what it costs. `OwnerOnly`: the kind is the owner's alone and the caller is not the owner.
 * `Unreadable`: the kind registry or the run could not be read, so the grant could not be checked: refused too, never
 * waved through.
 */
type StartRefusal =
  | { readonly _tag: 'Missing'; readonly startOperation: string }
  | { readonly _tag: 'Undeclared' }
  | { readonly _tag: 'OwnerOnly' }
  | { readonly _tag: 'Unreadable'; readonly source: string; readonly cause: string }

/** The denial text for a refusal: `what` names the run, kind or child the caller asked for. */
const startRefusalText = (what: string, refusal: StartRefusal) => {
  if (refusal._tag === 'Unreadable')
    return {
      reason: `${what} could not be checked against this caller's grant: ${refusal.source} could not be read (${refusal.cause}); retry, and if it keeps failing run \`notre doctor\` on the installation`,
      hint: `Retry the call. If ${refusal.source} stays unreadable, run \`notre doctor\` on the installation and check the runs database under NOTRECODE_HOME.`,
    }
  if (refusal._tag === 'OwnerOnly')
    return {
      reason: `${what} is owner-only: only the installation owner, or a trigger, agent or task the owner started, may start it; no grant, guest or other installation covers it: start it as the owner, with \`notre runs start\` on the installation or from the owner's web session`,
      hint: 'Start it as the owner: `notre runs start` on the installation, or from the owner’s web session.',
    }
  return refusal._tag === 'Missing'
    ? {
        reason: `${what} spends ${refusal.startOperation}, which this caller was not granted: grant it with \`notre pair --expose ${refusal.startOperation}\` (or \`--scope ui\`) for a paired device, or add ${refusal.startOperation} to server.expose for a token`,
        hint: `Grant ${refusal.startOperation} to this caller: \`notre pair --expose ${refusal.startOperation}\` (or \`--scope ui\`) for a paired device, or add it to server.expose for a token.`,
      }
    : {
        reason: `${what} declares no startOperation, so a caller that reached this installation over a server may not start it: the plugin that registers it must name the operation a caller needs (\`startOperation: 'agent.run'\`), or \`startOperation: null\` for a kind any exposed caller may start`,
        hint: `Ask the plugin that registers this run kind to declare \`startOperation\` (the operation a user calls to start it), or \`startOperation: null\` when any exposed caller may start it, then retry. The person at the keyboard can start it without a grant.`,
      }
}

/**
 * Kernel pins of runs started in this process and parked since (waiting for approval, paused). Holding the pin keeps
 * the pinned generation alive, so a hot reload while a run waits does not turn its approval into `PlanDrift`: the run
 * resumes on the plugins it started with. Outlives generations (the runs plugin's own setup runs again on each one).
 */
type ParkedPins = Map<string, Pin>

/** What driving a run can fail with: the engine's own refusals and journal, and the kernel refusing the pinned call. */
type EngineError = RunNotFound | RunStateConflict | JournalError | StaleEpoch | InvokeError

/** A committed activity's undo, collected by a saga replay. */
interface Compensation {
  readonly name: string
  readonly repeatable: boolean
  readonly undo: (context: SagaAttempt) => Effect.Effect<void, unknown>
}

const startedEvent = (options: { readonly name: string; readonly idempotencyKey: string; readonly attempt: number; readonly repeatable: boolean }) => ({
  _tag: 'Activity' as const,
  name: options.name,
  idempotencyKey: options.idempotencyKey,
  status: 'started' as const,
  error: null,
  attempt: options.attempt,
  ...(options.repeatable ? { repeatable: true } : {}),
})

const isParked = (state: RunSummary['state']) => state === 'waitingApproval' || state === 'waiting' || state === 'paused'

/**
 * One lock per run, per database, per process. Keyed on the `SqlClient` and not on the plugin instance: a config apply
 * resolves the builtins again, so the next generation carries a new `runsPlugin()` whose drivers, recovery and timer
 * fiber must still exclude the previous generation's in-flight driver. A held lock is a live driver in this process.
 */
const driverLocks = processState({ key: '@notrecode/runs/runs-plugin#driverLocks', make: () => new WeakMap<SqlClient.SqlClient, ProcessDrivers>() })

/**
 * This process's drivers on one database: the per-run locks and the lease owner id. Every generation shares them, so a
 * reload never makes this process look like another one to its own leases.
 */
interface ProcessDrivers {
  readonly locks: Map<string, Semaphore.Semaphore>
  readonly owner: string
  /** Set by `runs.handover`: every drive in this process stops at its next step boundary, leaving the run to another. */
  handingOver: boolean
  /**
   * The server that takes the runs: its pid, its plugins as `id@version`, and the kinds it continues although a plugin
   * they pinned is gone. Undefined when it takes every run (its own successor).
   */
  taker: { readonly pid: number; readonly plugins: ReadonlySet<string>; readonly repins: ReadonlySet<string> } | undefined
  /**
   * The runs this process let go of while it hands over, in order, so a reader's position in the list is its version;
   * `grew` ends when the next one is added.
   */
  readonly letGo: { readonly runIds: Array<string>; grew: Deferred.Deferred<void> }
  /**
   * Runs whose drive was told to stop for a hand-over and has not given its lease up yet: they are named even when this
   * process stopped handing over in between, or nobody would drive them.
   */
  readonly stopping: Set<string>
  /** When this process first opened the journal: a lease that lapsed before it is boot recovery's to redrive. */
  bootedAt: number | undefined
  /**
   * Runs a recovery pass left to another process's live lease, each with the instant the lapse sweep may settle it. The
   * recovery watch asks again at that lease's deadline and redrives the run (long jobs resume), so the sweep leaves it
   * alone until then; a watch that stopped (a failed pass) never comes back, and the sweep resumes the run after that.
   * `rearmed`: the sweep saw the instant pass once and gave the watch one more grace from then, because a clock that
   * jumped (a host waking from sleep) wakes the sweep and the watch together.
   */
  readonly awaitingRecovery: Map<string, { readonly settleAfter: number; readonly rearmed: boolean }>
  /**
   * Runs a recovery pass in flight listed and has not reached yet, or still rides: the lapse sweep leaves them to it. A
   * pass rides each run it adopts to its end (hours, for a CLI turn), so the sweep cannot wait for the whole pass.
   */
  readonly recovering: Set<string>
  /**
   * The drive of each run this process drives now, ended by a force stop that took the run from it (`runs.cancel` `force`)
   * and by a live wait that found another claim on the run.
   */
  readonly forceStops: Map<string, Deferred.Deferred<void>>
  /** The agent turns this process has waiting for one of the installation's slots (`maxRunningTurns`). */
  readonly slots: SlotLine
  /** The runs this process created: beside a live server, the only ones a command a person watches drives on its own. */
  readonly created: Set<string>
  /**
   * The runs this process wrote down and is about to drive (`deferDrive`), until that drive ends. A recovery pass takes
   * what an earlier process left: one of these taken in between would answer `running` to the caller that waits for it.
   */
  readonly starting: Set<string>
}

/** How long the recovery watch has, after a lease's deadline, to start the pass that takes the run. */
const recoveryGraceMillis = 5_000

/** How long a turn its stopped server left `running` keeps its slot: a restart resumes it within seconds. */
const strandedTurnMillis = 120_000

/** How long a waiting turn keeps its place without its server saying so again: ten polls, so a slow one loses nothing. */
const inLineMillis = 10_000

const driversOf = (sql: SqlClient.SqlClient) => {
  const existing = driverLocks.get(sql)
  if (existing !== undefined) return existing
  const created: ProcessDrivers = {
    locks: new Map(),
    owner: WallClock.randomId(),
    handingOver: false,
    taker: undefined,
    letGo: { runIds: [], grew: Deferred.makeUnsafe<void>() },
    stopping: new Set(),
    bootedAt: undefined,
    awaitingRecovery: new Map(),
    recovering: new Set(),
    forceStops: new Map(),
    slots: RunSlots.make(),
    created: new Set(),
    starting: new Set(),
  }
  driverLocks.set(sql, created)
  return created
}

/** What `advance` did: drove the run, or (recovery only) left it to the live driver of another process. */
type Advanced =
  | { readonly _tag: 'Advanced'; readonly run: RunSummary }
  | { readonly _tag: 'Leased'; readonly owner: string; readonly until: number }
  /** Recovery failed the run instead of driving it: past its redrive cap, or a plugin it pinned is no longer loaded. */
  | { readonly _tag: 'Capped'; readonly run: RunSummary }
  /** Not claimed: this process applies other settings than the run's project. */
  | { readonly _tag: 'Held'; readonly run: RunSummary; readonly held: HeldBack }

/** Why a run waits for its own project, and the command that runs it there. */
interface HeldBack {
  readonly project: string | null
  readonly message: string
  readonly hint: string
  /** The reason in plain words, for the run's own thread and the inbox, and the bare command. */
  readonly why: string
  readonly command: string
  /** The check itself failed, so it is made again without anybody asking; false when only a person can run it. */
  readonly again: boolean
  /** Trusting the project is what is missing. */
  readonly untrusted: boolean
  readonly difference: NonNullable<SettingsDifference>
}
type SettingsDifference = Effect.Success<ReturnType<typeof DrivingSettings.Service.differs>>
/** One generation of a live server: `differs` says why it would not drive a project's runs, or nothing when it does. */
interface LiveServer {
  readonly differs: (project: string) => Effect.Effect<SettingsDifference>
  /** The plugins it runs on; null while it boots, and for a server of a build that does not say. */
  readonly pin: PinRef | null
}
/** Why a held run waits, in the words its thread and the inbox show. The other settings can be the server's own folder's: the project may set nothing. */
const plainReason = (hold: {
  readonly kind: string
  readonly unread: boolean
  readonly untrusted: boolean
  readonly hosted: boolean
  readonly undo: boolean
}): string => {
  const what = hold.kind === 'agent.turn' ? 'this turn' : 'this run'
  const [not, start] = hold.undo
    ? [`the steps of ${what} were not undone`, `the steps of ${what} wait to be undone`]
    : [`${what} was not started`, `${what} waits to be started`]
  if (hold.unread) return `This project's settings could not be checked, so ${not} yet.`
  if (hold.untrusted) return `This project has its own settings and is not trusted yet, so ${not} here.`
  if (hold.hosted) return `This project has other settings than this server, so ${start} with the project's own.`
  return `This project has other settings than this server, so ${not} here.`
}

const heldFor = (run: {
  readonly runId: string
  readonly kind: string
  readonly project: string | null
  readonly difference: NonNullable<SettingsDifference>
  /** This server starts the run in its own project by itself (`runs.hostHeld`), again until a process there took it. */
  readonly hosted?: boolean
  /** What waits is the undo of a settled run's steps, not its next step. */
  readonly undo?: boolean
}): HeldBack => {
  const { why, unread, untrusted } = run.difference
  const hosted = run.hosted === true
  const whose = run.project ?? 'its project'
  const resume = run.undo === true ? `notre runs compensate ${run.runId} --yes` : `notre runs resume ${run.runId}`
  const command = run.project === null ? resume : `cd '${run.project.replaceAll("'", `'\\''`)}' && ${resume}`
  const said = run.project === null ? `\`${command}\` in its project folder` : `\`${command}\``
  const cause = unread
    ? `the settings of ${whose} could not be checked (${why})`
    : untrusted
      ? `${whose} has its own settings and is not trusted`
      : `the process about to run it has other settings than ${whose} (${why})`

  return {
    project: run.project,
    message: `${run.undo === true ? `undoing run ${run.runId}` : `run ${run.runId}`} waits: ${cause}`,
    hint: unread
      ? `It is checked again by itself. Run it now with its own settings: ${said}`
      : hosted
        ? `It is started there by itself. Run it now with its own settings: ${said}`
        : `Run it with its own settings: ${said}`,
    why: plainReason({ kind: run.kind, unread, untrusted, hosted, undo: run.undo === true }),
    command,
    again: unread || hosted,
    untrusted,
    difference: run.difference,
  }
}

/** The operation that starts an agent's turn: the start operation its run kinds declare. */
const turnOperation = 'agent.run'

/** A run a short command wrote down, or recorded an answer or a stop for, and left to the server of its home. */
const leftToServer = EventTopic.make({ name: 'runs.leftToServer', schema: Schema.Struct({ runId: Schema.String, force: Schema.Boolean }) })
type LeftToServer = typeof leftToServer.schema.Type
/** How long a command waits to see the server apply the answer or stop it recorded, before it says that it is still to come. */
const applyPatienceMillis = 5_000
/** After this long without a server taking the run, a command that waits for it says so once. */
const pickUpNoticeMillis = 45_000
/** How long a run one server refused may still be taken by another server of the home, before a command reports it as waiting. */
const heldPatienceMillis = 1_000
/** The same for a run whose project's settings could not be read: long enough for the first few checks made again. */
const heldAgainPatienceMillis = 15_000
/** A run being started in its own project is told as held only after this many checks (about 7 s): a process needs a moment to boot. */
const quietHostedTries = 3

/** How often a server says it still takes left runs, and how old its last word may be: a killed server's pid can be reused. */
const takerSeenEvery = '1 minute'
const takerSeenWithinMillis = 5 * 60_000
/** How long an answer waits for a booting server to say which plugins it runs on, and how often it looks. */
const takerPinPatienceMillis = 3_000
const takerPinPoll = '20 millis'

/** Who a wake from the timer fiber is recorded as. */
const timerParticipant = { id: 'runs:timer', kind: 'service' } as const
/** Who wakes a parent when its child run settles. */
const childParticipant = 'runs:child'

type MutableCreateRun = { -readonly [Key in keyof Parameters<Journal['createRun']>[0]]: Parameters<Journal['createRun']>[0][Key] }

const makeEngine = (options: {
  readonly journal: Journal
  /** Published after every event this process writes: `runs.watch` reads on. */
  readonly wake: PubSub.PubSub<void>
  /** The newest events, read once for every `runs.watch`. */
  readonly tail: EventTail
  /** Published after every signal this process records: a live drive looks for its cancel or its answer. */
  readonly signalled: PubSub.PubSub<void>
  readonly timers: PubSub.PubSub<void>
  readonly pollInterval: Duration.Input
  readonly timerPollInterval: Duration.Input
  readonly parkedPins: ParkedPins
  readonly drivers: ProcessDrivers
  readonly goesFirst: (threadId: string) => Effect.Effect<boolean, never, Kernel>
  readonly leaseMillis: number
  readonly heartbeatMillis: number
  /** How many restarts may redrive one run before recovery fails it instead (`maxRedrives`, default 3). */
  readonly maxRedrives: number
  /** How long a running run may go without an update or progress event before the watchdog fails it as stalled; null is off. */
  readonly stallAfterMillis: number | null
  /** How long a tool call may go without a result, while the run reports nothing else, before its run fails as stalled; null is off. */
  readonly hungCallAfterMillis: number | null
  /** Run records (`runs.record`): the plugin set at start and what each step recorded. */
  readonly records: boolean
  /**
   * Whether this boot owns run recovery of the home: only it resumes a run whose driver went away. Another process
   * leaves such a run to the live server or the next boot instead of failing it.
   */
  readonly recoversRuns: boolean
  /**
   * Set in a short command beside a live server (`HostLifetime.takesRuns: false`): this process never claims a run, it tells
   * the server which one to take. A drive here would end with the command and take the turn's CLI down with it.
   */
  readonly leave: ((run: LeftToServer) => Effect.Effect<void>) | undefined
  /**
   * Set in a short command whose project no live server takes runs of: the project, and why. A run it only writes down says
   * so from its first moment, so a command that ends before it drives the run leaves no silent one behind.
   */
  readonly notTaken: { readonly project: string; readonly difference: NonNullable<SettingsDifference> } | undefined
  /** Why a run of this project would run here under other settings than its own (`DrivingSettings.differs`); `undefined` when it would not. */
  readonly differs: (project: string) => Effect.Effect<SettingsDifference>
  /** The servers live on this home now, one entry per generation that still runs. */
  readonly servers: Effect.Effect<ReadonlyArray<LiveServer>, JournalError>
  /** The same for the server with this pid, from what it wrote down of its settings (`run_takers`). */
  readonly differsAt: (options: { readonly project: string; readonly pid: number }) => Effect.Effect<SettingsDifference, JournalError>
  /**
   * How many held runs a server lets run in processes of their own projects at once (`runs.hostHeld`); 0 in any other
   * process, and where the installation turned it off.
   */
  readonly hostedRuns: number
  /** Starts a process for a held run (`HostLifetime.hostHeld`); `undefined` where this process starts none. */
  readonly hostHeld: (typeof HostLifetime.Service)['hostHeld']
  /** Whether a person trusts this project, so its settings may be applied without asking; false when that is unknown. */
  readonly trusted: (project: string) => Effect.Effect<boolean>
  /** The project this process was booted for; null when it runs with none. */
  readonly bootedIn: string | null
  /**
   * Set in a process that drives its own runs and is no server (`HostLifetime.takesRuns` absent: a REPL, a TUI, a turn a
   * person waits for). While a server is live it leaves every run it did not create to it: it wakes none, times none out
   * and settles none. Asked each time, because a server can start or end while the person works.
   */
  readonly guest: { readonly leave: (run: LeftToServer) => Effect.Effect<void> } | undefined
  /**
   * Why the calling environment may not start a kind, or `undefined` when it may: checked again when a run is created
   * outside `runs.start` (`runs.fork`) and when a body starts a child, so neither is a way around the gate.
   */
  readonly startRefusal: (kind: string) => Effect.Effect<StartRefusal | undefined, never, Kernel>
  /** Where a prune writes each run's journal before deleting it; `None` for a database with no file beside it. */
  readonly archive: Option.Option<RunArchive>
  /** A prune deletes only behind a verified backup younger than a day (`installation.recentBackup`), else refuses. */
  readonly requireBackup: boolean
  /** Lives as long as this generation: the drives of runs taken over from another server run in it. */
  readonly scope: Scope.Scope
}) => {
  const {
    journal,
    wake,
    tail,
    signalled,
    pollInterval,
    timerPollInterval,
    parkedPins,
    leaseMillis,
    heartbeatMillis,
    maxRedrives,
    stallAfterMillis,
    hungCallAfterMillis,
  } = options
  const { locks, owner } = options.drivers
  const { guest, leave, servers } = options
  /** No such thread, or no threads plugin to ask: the thread names no project. Any other failure leaves it unknown. */
  const isAbsentThread = (failure: WireError) =>
    failureTagOf(failure) === 'ThreadNotFound' || (failure._tag === 'ResolutionError' && failure.kind === 'UnknownOperation')
  /**
   * Whether the run's project, or its thread's, sets approvals, trust or a sandbox `differs` says are not applied. Read by id,
   * as `recoveryScope` does: `@notrecode/runs` may not import `@notrecode/threads`.
   */
  const heldBack = <E>(
    row: RunRow,
    differs: (project: string) => Effect.Effect<SettingsDifference, E>,
    undo = false,
  ): Effect.Effect<HeldBack | undefined, E, Kernel> =>
    Effect.gen(function* () {
      const hold = (project: string | null, difference: NonNullable<SettingsDifference>) =>
        heldFor({ runId: row.run_id, kind: row.kind, project, difference, undo })
      const projects = new Set(row.project === null ? [] : [row.project])
      if (row.thread_id !== null) {
        const thread = yield* Effect.result((yield* Kernel).invokeEncoded('threads.get', { thread: row.thread_id }))
        if (thread._tag === 'Success') {
          const project = threadProjectOf(thread.success)
          if (project !== undefined && project !== null) projects.add(project)
        } else if (!isAbsentThread(thread.failure))
          return hold(row.project, { why: `its thread could not be read: ${failureTagOf(thread.failure)}`, unread: true, untrusted: false })
      }
      for (const project of projects) {
        const difference = yield* differs(project)
        if (difference !== undefined) return hold(project, difference)
      }

      return undefined
    })
  /** Why whoever would drive a run started here does not apply `project`'s settings: this process, or every server it leaves its runs to. */
  const startDiffers = (project: string): Effect.Effect<SettingsDifference> =>
    Effect.gen(function* () {
      if (options.notTaken?.project === project) return options.notTaken.difference
      const live = leave === undefined ? [] : yield* servers
      if (live.length === 0) return yield* options.differs(project)
      const differences = yield* Effect.forEach(live, there => there.differs(project))

      return differences.includes(undefined) ? undefined : differences[0]
    }).pipe(
      Effect.catchTag('JournalError', error =>
        Effect.succeed({ why: `the running servers could not be read: ${error.message}`, unread: true, untrusted: false }),
      ),
    )
  /** The project of a turn's thread, or `undefined` when there is no such thread, it names no project or it cannot be read. */
  const projectOfThread = (threadId: string) => Effect.map(threadFactsOf(threadId), facts => facts?.project)
  /**
   * The guard of `agent.run`. A turn records its thread's project, so the caller's is compared here, on the call: one
   * whose settings neither this process nor a server applies is refused, instead of leaving a waiting run in the way of
   * the reader's thread. In its own project the turn waits as any run does (`heldBack`).
   */
  const senderGuard = (input: typeof Schema.Json.Type) =>
    Effect.gen(function* () {
      const sender = (yield* CurrentInvocation).scope.project
      const threadId = Option.getOrUndefined(Schema.decodeUnknownOption(TurnThread)(input))?.threadId
      if (sender === undefined || threadId === undefined) return Verdict.defer
      // A command of the sender's own project applies its settings: it drives the turn itself, as before.
      const difference = (yield* options.differs(sender)) === undefined ? undefined : yield* startDiffers(sender)
      if (difference === undefined) return Verdict.defer
      const project = yield* projectOfThread(threadId)
      if (project === undefined || project === sender) return Verdict.defer
      const { why, unread } = difference

      return Verdict.deny(
        unread
          ? `the turn was not started: whether ${sender}, where this call comes from, has settings of its own could not be checked (${why}). Retry, or start it from ${project}, the thread's own project`
          : `the turn was not started: ${sender}, where this call comes from, has other settings than the process about to run it (${why}). Start it from ${project}, the thread's own project`,
      )
    })
  /**
   * The project a turn's run records: its thread's, where its work happens, not the caller's. A caller's whose settings
   * are not applied here stays on the run, which then waits: a start that never passed `agent.run` met no guard.
   */
  const turnSeat = (threadId: string, caller: string | null) =>
    Effect.gen(function* () {
      const facts = yield* threadFactsOf(threadId)
      const project = facts?.project
      const hidden = facts?.temporary === true
      if (project === undefined || project === caller) return { project: caller, hidden }
      if (caller !== null && (yield* startDiffers(caller)) !== undefined) return { project: caller, hidden }

      return { project, hidden }
    })
  /** Runs this process refused because their project's settings could not be read. */
  const heldHere = new Set<string>()
  /** The held runs this process checks again: a command that owns no recovery ends soon, so it takes on its own only. */
  const heldRunsToCheck = (among: ReadonlyArray<string> | undefined) => {
    // The server that takes the runs over checks them all.
    if (options.drivers.handingOver) return []
    return options.recoversRuns && among === undefined ? undefined : [...heldHere]
  }
  const writeHold = (runId: string, held: HeldBack, { queued = false, ...check }: { readonly queued?: boolean; readonly afterMillis?: number } = {}) =>
    journal.holdBack({
      ...check,
      runId,
      owner,
      reason: `${held.message}. ${held.hint}`,
      why: held.why,
      command: held.command,
      project: held.project,
      untrusted: held.untrusted,
      again: held.again,
      queued,
    })
  /** Tells the run's thread and the inbox how its hold stands: held, and for whom, or over. */
  const tellHold = (row: RunRow): Effect.Effect<void, JournalError, Kernel> =>
    Effect.gen(function* () {
      const told = summary(row)
      const event = lifecycleEvent(RunLifecycle.read(row.snapshot))
      yield* journal.appendEvent(row.run_id, told.held === undefined ? event : { ...event, reason: told.reason, held: told.held })
      yield* (yield* Kernel)
        .invoke(runsAsked, told)
        .pipe(
          Effect.catchCause(cause =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(`run ${row.run_id} could not tell the inbox whether it is held back; the thread still shows it`, cause),
          ),
        )
    })
  /** Says that a hold people were told of is over: the thread stops showing it, and the inbox stops counting it. */
  const tellHoldOver = (runId: string) =>
    Effect.gen(function* () {
      if (yield* journal.takeHoldShown(runId)) yield* tellHold(yield* load(runId))
    })
  /**
   * Whether a process of the run's own project would move it on by itself: it was to be driven, or an answer, a wake or a
   * request to ask again waits for it, or the undo of its steps had begun. A parked run somebody resumed by name is theirs to start there.
   */
  const movesAlone = (row: RunRow) =>
    Effect.gen(function* () {
      const view = RunLifecycle.read(row.snapshot)
      if (view.state === 'queued' || view.state === 'running') return true
      if (RunStates.isTerminal(view.state)) return row.compensation === 'pending' || row.compensation === 'running'
      return view.pendingApproval?.live === true || (yield* journal.pendingSignals(row.run_id)).length > 0
    })
  /** Whether the settings of the run's own project may be applied by themselves: they are known, and a person trusts it. */
  const mayHost = ({ project, difference }: HeldBack) =>
    options.hostedRuns > 0 && !difference.unread && project !== null ? options.trusted(project) : Effect.succeed(false)
  /** Asks the host for a process of the run's own project; one that could not be started is asked for again. */
  const startInProject = (runId: string, project: string) =>
    Effect.gen(function* () {
      return (yield* (yield* Kernel).invoke(runsHostHeld, { runId, project, limit: options.hostedRuns })).outcome
    }).pipe(
      Effect.catchCause(cause =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.as(Effect.logWarning(`run ${runId} could not be started in its own project ${project}; it is tried again`, cause), 'failed' as const),
      ),
    )
  /**
   * `claim` for a drive: a run whose project has other settings than this process applies is written down as waiting, never
   * taken. A server starts it in a process of that project instead, when a person trusts the project.
   */
  const claimToDrive = (row: RunRow, request: Parameters<Journal['claim']>[0], undo = false) =>
    Effect.gen(function* () {
      const refused = leave === undefined ? yield* heldBack(row, options.differs, undo) : undefined
      if (refused === undefined) {
        heldHere.delete(row.run_id)

        return { _tag: 'Asked' as const, epoch: yield* claim(request) }
      }
      const { project, difference } = refused
      const hostIn = (yield* mayHost(refused)) && (yield* movesAlone(row)) ? (project ?? undefined) : undefined
      // Written down before the process starts: it takes only a run it finds held.
      const waits = hostIn !== undefined && row.held_back === null && (yield* writeHold(row.run_id, refused))
      const outcome = hostIn === undefined ? 'noHost' : yield* startInProject(row.run_id, hostIn)
      const held = outcome === 'noHost' ? refused : heldFor({ runId: row.run_id, kind: row.kind, project, difference, hosted: true, undo })
      const news = yield* writeHold(row.run_id, held, { queued: outcome === 'busy' })
      if (news || waits)
        yield* outcome === 'started'
          ? Effect.logInfo(`run ${row.run_id} is started in its own project ${project ?? ''}`)
          : Effect.logWarning(`${held.message}. ${held.hint}`)
      if (outcome !== 'started' || row.held_tries >= quietHostedTries)
        yield* Effect.forEach(yield* journal.takeHoldsToShow({ runId: row.run_id, owner }), tellHold, { discard: true })
      if (held.again) {
        heldHere.add(row.run_id)
        // The timer fiber may be asleep past the next check.
        yield* PubSub.publish(options.timers, undefined)
      }

      return { _tag: 'Held' as const, held }
    })
  const refusedHere = (row: RunRow, held: HeldBack) =>
    new RunStateConflict({ runId: row.run_id, state: RunLifecycle.read(row.snapshot).state, message: held.message, hint: held.hint })
  /** Whether a live server can continue a run on its plugins, by the rule its own drive follows (`driftDecision`). */
  const continuesOn = (row: RunRow, there: LiveServer) =>
    Effect.gen(function* () {
      const { pin } = there
      if (pin === null || pin.identity === row.pin_identity) return true

      return (yield* driftDecision(row, missingFrom(row, pin)))._tag !== 'Stop'
    })
  /**
   * The live servers, once one that can continue `row` or every one of them said its plugins: a server that boots is
   * listed before it knows them. One that stays silent past the patience counts as able, so its runs can be answered.
   */
  const serversFor = (row: RunRow) =>
    Effect.gen(function* () {
      const until = (yield* Clock.currentTimeMillis) + takerPinPatienceMillis
      while (true) {
        const live = yield* servers
        const silent = live.some(there => there.pin === null)
        if (!silent || (yield* Clock.currentTimeMillis) >= until) return live
        const said = yield* Effect.filter(live, there => (there.pin === null ? Effect.succeed(false) : continuesOn(row, there)))
        if (said.length > 0) return live
        yield* Effect.sleep(takerPinPoll)
      }
    })
  /**
   * How this process hands `runId` to the server, or `undefined` when the run is its own to drive. A run no live server
   * drives, because its project has settings none of them applies or it needs a plugin none of them has, is not left to
   * them: they would only hold it.
   */
  const leaverOf = (runId: string) =>
    Effect.gen(function* () {
      if (leave !== undefined || guest === undefined || options.drivers.created.has(runId)) return leave
      if ((yield* servers).length === 0) return undefined
      const row = yield* load(runId)
      const live = yield* serversFor(row)
      for (const there of live) if ((yield* continuesOn(row, there)) && (yield* heldBack(row, there.differs)) === undefined) return guest.leave

      return undefined
    })
  /** Kept only where it is read; a server creates runs for as long as it lives. */
  const ownRun = (runId: string) =>
    Effect.sync(() => {
      if (guest !== undefined) options.drivers.created.add(runId)
    })
  /**
   * Every drive, recovery and settle starts here, so this is where a process that leaves its runs to the server stops. Only
   * a claim that ends a run (a stop, a stall) calls it directly; one that runs its work goes through `claimToDrive`.
   */
  const claim = (request: Parameters<Journal['claim']>[0]): Effect.Effect<Option.Option<number>, JournalError | RunNotFound | RunStateConflict, Kernel> =>
    leave === undefined
      ? Effect.gen(function* () {
          const claimed = yield* journal.claim(request)
          if (Option.isSome(claimed) && claimed.value.heldShown) yield* tellHoldOver(request.runId)

          return Option.map(claimed, taken => taken.epoch)
        })
      : Effect.flatMap(load(request.runId), row =>
          Effect.fail(
            new RunStateConflict({
              runId: request.runId,
              state: RunLifecycle.read(row.snapshot).state,
              message: `run ${request.runId} belongs to the server running on this home; a short command does not drive it`,
              hint: `Ask the server: \`notre runs resume ${request.runId}\`, \`notre runs retry ${request.runId}\` and \`notre runs cancel ${request.runId}\` go to it.`,
            }),
          ),
        )
  const releasePin = (runId: string) =>
    Effect.suspend(() => {
      const pin = parkedPins.get(runId)
      parkedPins.delete(runId)
      return pin === undefined ? Effect.void : pin.release
    })
  /** Keeps a parked run's pin; a run that moved on (completed, failed, cancelled, running elsewhere) lets its generation close. */
  const settlePin = (row: RunRow) => (isParked(RunLifecycle.read(row.snapshot).state) ? Effect.void : releasePin(row.run_id))

  /** The plugin set a run starts on, with each plugin's kernel hash: what `runs.diffRecords` compares first. */
  const recordStart = (runId: string): Effect.Effect<void, never, Kernel> =>
    options.records
      ? Effect.gen(function* () {
          const generation = yield* (yield* Kernel).generation
          const plugins = generation.plugins.map(plugin => ({ id: plugin.id, version: plugin.version, hash: plugin.hash ?? '' }))
          yield* journal.putRecord({ runId, name: RunRecords.startEntry, data: { plugins } })
        }).pipe(Effect.catch(error => Effect.logWarning(`run ${runId} could not record its plugins; runs.record will miss them`, error)))
      : Effect.void

  const load = (runId: string) =>
    Effect.flatMap(
      journal.loadRun(runId),
      Option.match({
        onNone: () => Effect.fail(new RunNotFound({ runId, message: `no run ${runId}; \`notre runs list\` shows the runs this installation holds` })),
        onSome: Effect.succeed,
      }),
    )

  /** A drive's handle on one claimed run: every write is fenced on `epoch`. */
  const makeCursor = (row: RunRow, epoch: number, kernel?: KernelShape) => {
    const runId = row.run_id
    let snapshot = row.snapshot
    const view = () => RunLifecycle.read(snapshot)

    /** Tells whoever follows `runs.asked` about this run's live request. The wait never depends on it: a failure is logged. */
    const tellAsked =
      kernel === undefined
        ? Effect.void
        : load(runId).pipe(
            Effect.flatMap(current => kernel.invoke(runsAsked, summary(current))),
            Effect.catchCause(cause =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning(`run ${runId} could not tell the inbox about its request; the thread still shows it`, cause),
            ),
            Effect.asVoid,
          )

    /** Persists accepted events; a rejected one (already applied, or illegal now) changes nothing. */
    const transition = (event: MachineEvent, output?: typeof Schema.Json.Type, answered?: LifecycleEvent['answered']) =>
      Effect.gen(function* () {
        const step = RunLifecycle.apply(snapshot, event)
        if (!step.accepted) return false
        yield* journal.saveSnapshot({ runId, epoch, snapshot: step.persisted, event: lifecycleEvent(step.view, answered), output })

        snapshot = step.persisted
        return true
      })

    const decisionOf = (key: string) =>
      Effect.flatMap(
        journal.findActivity(runId, key),
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: stored => Effect.map(Effect.orDie(decodeStoredApproval(stored)), envelope => Option.some(decisionOfStored(envelope))),
        }),
      )

    const outcomeOf = (key: string) =>
      Effect.flatMap(
        journal.findActivity(runId, key),
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: stored => Effect.map(Effect.orDie(decodeWaitOutcome(stored)), envelope => Option.some(envelope.value)),
        }),
      )

    const commitOutcome = (key: string, outcome: WaitOutcome) =>
      Effect.gen(function* () {
        const result = yield* Effect.orDie(encodeWaitOutcome({ value: outcome }))
        // The outcome and its wait row settle in one transaction: a crash between them left a row that still looked
        // open, so the run parked next to it and the timer spun on its past due date.
        yield* journal.commitActivity({ runId, epoch, name: key, idempotencyKey: `${runId}/${key}`, result, settlesWait: key })
      })

    const commitDecision = (key: string, decision: ApprovalDecision) =>
      Effect.gen(function* () {
        const result = yield* Effect.orDie(encodeDecision({ decision, owner: options.drivers.owner }))
        yield* journal.commitActivity({ runId, epoch, name: key, idempotencyKey: `${runId}/${key}`, result })
      })

    /** A signal for a wait that is no longer pending is consumed without effect, which makes redelivery harmless. */
    const applySignal = (signal: SignalRow) =>
      Effect.gen(function* () {
        const current = view()
        const pending = current.state === 'waitingApproval' ? current.pendingApproval : null
        if (pending !== null && pending.key === signal.payload.key) {
          if (signal.kind === 'approve') {
            if (Option.isNone(yield* decisionOf(pending.key)))
              yield* commitDecision(
                pending.key,
                signal.payload.remember === undefined
                  ? { _tag: 'Approved', by: signal.payload.by }
                  : { _tag: 'Approved', by: signal.payload.by, remember: signal.payload.remember },
              )
            yield* transition({ type: 'approve' }, undefined, { kind: 'approve', by: signal.payload.by })
          }
          if (signal.kind === 'reject') {
            // A body that handles rejections keeps running; the journaled decision is what it reads on resume.
            if (pending.onReject === 'return') {
              const decision: ApprovalDecision =
                signal.payload.reason === undefined
                  ? { _tag: 'Rejected', by: signal.payload.by }
                  : { _tag: 'Rejected', by: signal.payload.by, reason: signal.payload.reason }
              if (Option.isNone(yield* decisionOf(pending.key))) yield* commitDecision(pending.key, decision)
              yield* transition({ type: 'rejectSoft' }, undefined, { kind: 'reject', by: signal.payload.by })
            } else {
              yield* transition({ type: 'reject', reason: signal.payload.reason ?? 'rejected' }, undefined, { kind: 'reject', by: signal.payload.by })
            }
          }
        }
        const waiting = current.state === 'waiting' ? current.pendingWait : null
        if (signal.kind === 'wake' && waiting !== null && waiting.key === signal.payload.key) {
          // A child wait has no outcome of its own: the body reads the child's state when it resumes.
          if (waiting.kind !== 'child' && Option.isNone(yield* outcomeOf(waiting.key))) {
            const at = yield* Clock.currentTimeMillis
            const outcome: WaitOutcome =
              signal.payload.reason === 'event'
                ? {
                    _tag: 'Received',
                    at,
                    by: signal.payload.by,
                    data: signal.payload.data ?? null,
                    ...(signal.payload.person === undefined ? {} : { person: signal.payload.person }),
                  }
                : waiting.kind === 'event'
                  ? { _tag: 'TimedOut', at }
                  : { _tag: 'Fired', at }
            yield* commitOutcome(waiting.key, outcome)
          }
          yield* transition({ type: 'wake' })
          yield* journal.settleWait(runId, waiting.key)
        }
        if (signal.kind === 'cancel') yield* transition({ type: 'cancel', reason: signal.payload.reason ?? 'cancelled', stoppedBy: stopperOf(signal.payload) })
        if (signal.kind === 'pause') yield* transition({ type: 'pause', stoppedBy: stopperOf(signal.payload) })
        yield* journal.consumeSignal({ runId, epoch, signalId: signal.signal_id })
      })

    const drain = Effect.flatMap(journal.pendingSignals(runId), signals => Effect.forEach(signals, applySignal, { discard: true }))

    const withKernel = <A, E>(effect: Effect.Effect<A, E, Kernel>): Effect.Effect<A, E> =>
      kernel === undefined ? Effect.die('runs: a child run needs the kernel of the drive') : Effect.provideService(effect, Kernel, kernel)

    const scope = (mode: 'forward' | 'compensate' = 'forward', compensations: Array<Compensation> = []): RunScopeShape => {
      let approvals = 0
      let waits = 0
      let children = 0
      let progressFailed = false
      const boundary = Effect.andThen(
        drain,
        // A handed-over process stops here too: the run stays `running`, the lease goes with this drive, the next server resumes it.
        Effect.suspend(() => {
          if (view().state !== 'running') return Effect.fail(new RunSuspended())
          if (!options.drivers.handingOver) return Effect.void
          // Not known this time: the run goes on here, and its next step asks again.
          const stays = Effect.orElseSucceed(withKernel(staysHere(runId)), () => true)
          return Effect.flatMap(stays, staying => {
            // Read again: the server that was to take the run may have gone meanwhile.
            if (staying || !options.drivers.handingOver) return Effect.void
            options.drivers.stopping.add(runId)
            return Effect.fail(new RunSuspended())
          })
        }),
      )
      // The attempts earlier drives made of each activity: a drive after a restart numbers its own after them.
      const earlierStarts = new Map<string, { readonly starts: number; readonly cutOff: boolean }>()
      const earlierOf = (idempotencyKey: string, repeatable: boolean) =>
        Effect.suspend(() => {
          const known = earlierStarts.get(idempotencyKey)
          if (known !== undefined) return Effect.succeed(known)
          return Effect.tap(journal.activityStarts({ runId, idempotencyKey, repeatable }), earlier =>
            Effect.sync(() => earlierStarts.set(idempotencyKey, earlier)),
          )
        })
      const started: RunScopeShape['started'] = (name, idempotencyKey, attempt, repeatable) =>
        Effect.flatMap(earlierOf(idempotencyKey, repeatable), earlier =>
          Effect.as(journal.appendEvent(runId, startedEvent({ name, idempotencyKey, attempt: earlier.starts + attempt, repeatable })), earlier.cutOff),
        )
      const failed: RunScopeShape['failed'] = (name, idempotencyKey, error, attempt) =>
        Effect.flatMap(earlierOf(idempotencyKey, false), earlier =>
          journal.appendEvent(runId, { _tag: 'Activity', name, idempotencyKey, status: 'failed', error, attempt: earlier.starts + attempt }),
        )
      const stopRequested =
        mode !== 'forward'
          ? Effect.never
          : Effect.scoped(
              Effect.gen(function* () {
                const subscription = yield* PubSub.subscribe(signalled)
                while (true) {
                  const signals = yield* journal
                    .pendingSignals(runId)
                    .pipe(
                      Effect.catch(error => Effect.logWarning(`run ${runId} could not read pending signals; waiting for a wake`, error).pipe(Effect.as([]))),
                    )
                  const cancel = signals.find(signal => signal.kind === 'cancel')
                  if (cancel !== undefined) return stopperOf(cancel.payload)

                  yield* Effect.raceFirst(PubSub.take(subscription), Effect.sleep(pollInterval))
                }
              }),
            )
      const takenOver = Effect.gen(function* () {
        const now = yield* load(runId)
        const { state, reason } = RunLifecycle.read(now.snapshot)
        if (now.epoch === epoch || state === 'cancelled') return false
        // Nobody continues a run a stall check failed: a drive that left it alone would leave its hung command running.
        if (state === 'failed' && reason?.startsWith(stalledPrefix) === true) return false
        // A force stop claims the run before it applies the cancel it recorded: that claim ends the work, nobody continues it.

        return !(yield* journal.pendingSignals(runId)).some(signal => signal.kind === 'cancel')
      }).pipe(
        Effect.catch(error =>
          Effect.as(Effect.logWarning(`run ${runId} could not read who drives it; its drive leaves as if nobody took it over`, error), false),
        ),
      )
      /**
       * A live wait answers a process that outlives this drive (an agent CLI), and any answer lets that process go on. Once
       * another claim drives the run, the answer is that drive's to give: this one ends without giving any. 2026-12-25: a
       * server whose claim had lapsed told the CLI "no answer" while the person still read the question.
       */
      const leaveToNewerClaim = Effect.logInfo(`run ${runId} is driven by a newer claim; this drive ends without answering what it waited for`).pipe(
        Effect.annotateLogs({ event: 'runs.drive.superseded', runId, epoch }),
        Effect.andThen(
          Effect.suspend(() => {
            const drive = options.drivers.forceStops.get(runId)
            return drive === undefined ? Effect.void : Deferred.succeed(drive, undefined)
          }),
        ),
        Effect.andThen(Effect.never),
      )
      return {
        runId,
        epoch,
        mode,
        takenOver,
        recording: options.records,
        progress: event => {
          if (mode !== 'forward' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(event.key)) return Effect.void
          const label = event.label !== null && /^[A-Za-z0-9_.:-]{1,128}$/.test(event.label) ? event.label : null
          const bound = {
            ...(event.phase === 'started' && event.background === true ? { background: true } : {}),
            ...(event.phase === 'started' && event.timeoutMillis !== undefined && Number.isSafeInteger(event.timeoutMillis) && event.timeoutMillis > 0
              ? { timeoutMillis: event.timeoutMillis }
              : {}),
          }
          return Effect.catch(journal.appendProgress(runId, epoch, { _tag: 'Progress', key: event.key, label, phase: event.phase, ...bound }), error => {
            if (progressFailed) return Effect.void
            progressFailed = true
            return Effect.logWarning(`run ${runId} could not record progress`, error)
          })
        },
        // A record is evidence, not state: failing to store one is logged and the run goes on.
        record: (name, data) =>
          Effect.catch(journal.putRecord({ runId, name, data }), error =>
            Effect.logWarning(`run ${runId} could not record ${name}; runs.record will miss it`, error),
          ),
        // A label for people, not state: failing to store it is logged and the run goes on.
        runsOn: account =>
          mode !== 'forward'
            ? Effect.void
            : Effect.catch(journal.setAccount({ runId, epoch, account }), error => Effect.logWarning(`run ${runId} could not record its account`, error)),
        verify: () => Effect.void,
        lookup: name => journal.findActivity(runId, name),
        boundary,
        stopRequested,
        started,
        failed,
        commit: (name, idempotencyKey, result, compensable) => journal.commitActivity({ runId, epoch, name, idempotencyKey, result, compensable }),
        registerCompensation: (name, undo, repeatable = false) =>
          Effect.sync(() => {
            if (!compensations.some(entry => entry.name === name)) compensations.push({ name, undo, repeatable })
          }),
        pendingSkip: name =>
          Effect.map(
            journal.pendingSkip(runId, name),
            Option.map(signal => ({ signalId: signal.signal_id, value: signal.payload.data ?? null })),
          ),
        settleSkip: (name, idempotencyKey, signalId, outcome) =>
          Effect.andThen(
            outcome._tag === 'Accepted'
              ? journal.commitActivity({ runId, epoch, name, idempotencyKey, result: outcome.result, status: 'skipped' })
              : failed(name, idempotencyKey, outcome.error, 1),
            journal.consumeSignal({ runId, epoch, signalId }),
          ),
        nextApprovalKey: Effect.sync(() => `approval:${++approvals}`),
        approval: (original, reason, onReject, request) =>
          Effect.gen(function* () {
            let key = original
            // Keep each answer in the journal. A late delivery has its original key
            // and cannot decide a new question on a different driver.
            for (let renewal = 1; ; renewal++) {
              const stored = yield* journal.findActivity(runId, key)
              if (Option.isNone(stored)) break
              const envelope = yield* Effect.orDie(decodeStoredApproval(stored.value))
              const decision = decisionOfStored(envelope)
              if (request?.untilActivity === undefined || decision._tag === 'Rejected' || mode !== 'forward') return decision
              if ('owner' in envelope && envelope.owner === options.drivers.owner) return decision
              if (Option.isSome(yield* journal.findActivity(runId, request.untilActivity))) return decision
              key = `${original}:renew:${renewal}`
            }
            if (mode === 'compensate') return yield* new RunSuspended()
            yield* boundary
            yield* transition({
              type: 'approvalRequested',
              key,
              reason: WaitRequests.sentence(reason, request),
              onReject: onReject === 'return' ? 'return' : null,
              request: request === undefined ? null : WaitRequests.requestOf(request, yield* Clock.currentTimeMillis),
              live: null,
            })
            // An approval delivered before the wait was persisted is applied here instead of being lost.
            yield* drain
            const decided = yield* decisionOf(key)
            if (Option.isSome(decided)) return decided.value
            return yield* new RunSuspended()
          }),
        liveApproval: (key, reason, request, settledElsewhere) =>
          Effect.gen(function* () {
            const already = yield* decisionOf(key)
            if (Option.isSome(already)) return (yield* takenOver) ? yield* leaveToNewerClaim : already.value
            if (mode === 'compensate') return yield* new RunSuspended()
            yield* boundary
            // Subscribed before the wait is persisted, so an answer recorded in between still wakes this drive.
            const answered = yield* PubSub.subscribe(signalled)
            yield* transition({
              type: 'approvalRequested',
              key,
              reason: WaitRequests.sentence(reason, request),
              onReject: 'return',
              request: WaitRequests.requestOf(request, yield* Clock.currentTimeMillis),
              live: true,
            })
            yield* tellAsked
            // An answer given on another surface approves this same wait, recorded as the signal `runs.approve` records,
            // so the loop below applies it like any other answer; a card answered first makes this record nothing. A
            // rejection there (what asked is gone) is recorded as `runs.reject` records it.
            if (settledElsewhere !== undefined)
              yield* Effect.forkScoped(
                settledElsewhere.pipe(
                  Effect.flatMap(answered =>
                    Effect.gen(function* () {
                      // What asked is gone for this drive only: the one that goes on with the run holds the same wait, and an
                      // answer to it can still arrive (2026-12-24: a server that woke up late withdrew the open question).
                      if (answered.rejected !== undefined && (options.drivers.handingOver || (yield* takenOver))) return
                      yield* journal.recordSignal({
                        runId,
                        signalId: `answer:${key}:${view().approvalRequests}`,
                        kind: answered.rejected === undefined ? 'approve' : 'reject',
                        payload: { key, by: answered.by, reason: answered.rejected ?? 'answered' },
                      })
                    }),
                  ),
                  Effect.catchCause(cause => Effect.logWarning(`run ${runId} could not record the answer given elsewhere for ${key}`, cause)),
                ),
              )
            // This drive keeps its lease and its process while it waits: `kick` hands an answer here (an answer from
            // another process is read at the next poll) instead of driving the run again.
            while (true) {
              yield* drain
              const decided = yield* decisionOf(key)
              if (Option.isNone(decided) && view().state === 'waitingApproval') {
                if (WaitRequests.hasLapsed(view().pendingApproval, yield* Clock.currentTimeMillis)) {
                  yield* journal.recordSignal({
                    runId,
                    signalId: `answer:${key}:${view().approvalRequests}`,
                    kind: 'reject',
                    payload: { key, ...WaitRequests.lapsed },
                  })
                  continue
                }
                yield* Effect.raceFirst(PubSub.take(answered), Effect.sleep(pollInterval))
                continue
              }
              if (Option.isSome(decided) && (yield* takenOver)) return yield* leaveToNewerClaim
              yield* tellAsked

              return Option.isSome(decided) ? decided.value : yield* new RunSuspended()
            }
          }).pipe(
            Effect.scoped,
            Effect.catchTags({
              StaleEpoch: () => leaveToNewerClaim,
              // Handed over before it could ask: the next server asks, and this drive stays until its process lets the run go.
              RunSuspended: suspended => (options.drivers.handingOver && view().state === 'running' ? Effect.never : Effect.fail(suspended)),
            }),
          ),
        nextWaitKey: Effect.sync(() => `wait:${++waits}`),
        wait: (key, spec) =>
          Effect.gen(function* () {
            const already = yield* outcomeOf(key)
            if (Option.isSome(already)) return already.value
            if (mode === 'compensate') return yield* new RunSuspended()
            yield* boundary
            const now = yield* Clock.currentTimeMillis
            // A deadline that already passed (a replay after a long restart, a timer of 0) settles without parking.
            if (spec.until !== null && spec.until <= now) {
              const outcome: WaitOutcome = spec.kind === 'timer' ? { _tag: 'Fired', at: now } : { _tag: 'TimedOut', at: now }
              yield* commitOutcome(key, outcome)
              return outcome
            }
            yield* journal.recordWait({ runId, key, kind: spec.kind, until: spec.until, event: spec.event })
            yield* transition({ type: 'waitRequested', key, kind: spec.kind, until: spec.until, event: spec.event, reason: spec.reason ?? null })
            if (spec.until !== null) yield* PubSub.publish(options.timers, undefined)
            if (spec.kind === 'event' && spec.event !== null) {
              const latched = yield* journal.takeLatchedEvent({ runId, event: spec.event })
              if (Option.isSome(latched))
                yield* journal.recordSignal({
                  runId,
                  signalId: `wake:${key}`,
                  kind: 'wake',
                  payload:
                    latched.value.data === null
                      ? { key, by: latched.value.by, reason: 'event' }
                      : { key, by: latched.value.by, reason: 'event', data: latched.value.data },
                })
            }
            // An event delivered before the wait was persisted is applied here instead of being lost.
            yield* drain
            const decided = yield* outcomeOf(key)
            if (Option.isSome(decided)) return decided.value
            return yield* new RunSuspended()
          }),
        nextChildKey: Effect.sync(() => `child:${++children}`),
        child: spec => withKernel(ensureChild({ parent: row, childRunId: spec.childRunId, kind: spec.kind, input: spec.input })),
        awaitChild: childRunId =>
          Effect.gen(function* () {
            // A fresh key per wait: the child may park again after a retry, and each wait takes one wake.
            const key = `child-wait:${childRunId.slice(runId.length + 1)}:${WallClock.randomId().slice(0, 8)}`
            const event = childEvent(childRunId)
            yield* journal.recordWait({ runId, key, kind: 'child', until: null, event })
            yield* transition({ type: 'waitRequested', key, kind: 'child', until: null, event, reason: null })
            // The child may have settled between the parent's look and the parked wait: wake now instead of never.
            const child = yield* journal.loadRun(childRunId)
            if (Option.isSome(child) && RunStates.isTerminal(RunLifecycle.read(child.value.snapshot).state))
              yield* journal.recordSignal({ runId, signalId: `wake:${key}`, kind: 'wake', payload: { key, by: childParticipant, reason: 'child' } })
            yield* drain
            if (view().state === 'running') return
            return yield* new RunSuspended()
          }),
        compensateChild: childRunId => withKernel(compensateRun(childRunId, { rePin: false })),
      }
    }

    return { view, transition, drain, scope }
  }

  /**
   * Collects the plugins a forward drive calls into, and stores them before each activity commits, so every committed
   * step's plugins are on the row by the time recovery reads it. A run that never recorded any (from before the column)
   * keeps none: what its earlier steps called is unknown, so recovery keeps counting every plugin it pinned.
   */
  const trackDependencies = (row: RunRow) => {
    if (row.depends_on === null) return undefined
    const plugins = new Set(row.depends_on)
    let stored = plugins.size
    return {
      observe: (plan: PlanExplanation) => {
        for (const plugin of pluginsOf(plan)) plugins.add(plugin)
      },
      record: Effect.suspend(() => {
        const size = plugins.size
        if (size === stored) return Effect.void
        return journal.recordDependencies({ runId: row.run_id, plugins: [...plugins].sort() }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              stored = size
            }),
          ),
        )
      }),
    }
  }

  /** Runs on the run's pin (the kernel refused with PlanDrift otherwise); every nested call inherits the pin. */
  const drive = (input: typeof runsDrive.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const row = yield* load(input.runId)
      const cursor = makeCursor(row, input.epoch, kernel)
      if (input.mode === 'compensate') return yield* runCompensations(row, input.epoch, cursor)
      // A stop recorded before the body failed is how the run ended: `failed` would let whoever retries a failure undo it.
      const fail = (reason: string) =>
        Effect.gen(function* () {
          const stopped = (yield* journal.pendingSignals(row.run_id)).some(signal => signal.kind === 'cancel')
          if (stopped) yield* cursor.drain
          if (!stopped || cursor.view().state === 'running') yield* cursor.transition({ type: 'fail', reason })

          return Option.none<typeof Schema.Json.Type>()
        })
      const dependencies = trackDependencies(row)
      const scope = cursor.scope()
      const tracked: RunScopeShape =
        dependencies === undefined
          ? scope
          : {
              ...scope,
              commit: (name, idempotencyKey, result, compensable) =>
                Effect.andThen(dependencies.record, scope.commit(name, idempotencyKey, result, compensable)),
            }
      const body = kernel.invoke(runsBody, { runId: row.run_id, kind: row.kind, input: row.input }).pipe(
        Effect.provideService(CurrentRunScope, tracked),
        Effect.provideService(PlanObserver, dependencies?.observe),
        Effect.map(Option.some),
        Effect.catchTags({
          RunSuspended: () => Effect.succeedNone,
          RunBodyFailed: error => fail(error.message),
          ResolutionError: error =>
            fail(error.kind === 'MissingImpl' ? `no plugin registers run kind ${row.kind}; install it, then runs.retry` : `${error._tag}: ${error.message}`),
          OperationDenied: error => fail(`${error._tag}: ${error.reason}`),
          ApprovalRequired: error => fail(`${error._tag}: ${error.reason}`),
          InvalidInput: error => fail(`${error._tag}: ${error.message}`),
        }),
        Effect.map(result => ({ _tag: 'Body' as const, result })),
        Effect.ensuring(
          dependencies === undefined
            ? Effect.void
            : Effect.catch(dependencies.record, error => Effect.logWarning(`run ${row.run_id} could not record the plugins it depends on`, error)),
        ),
      )
      // A hung activity without a timeout of its own still ends: the race interrupts the body at the deadline.
      const deadline = row.deadline_at
      const outcome =
        deadline === null
          ? yield* body
          : yield* Effect.raceFirst(
              body,
              Effect.flatMap(Clock.currentTimeMillis, now =>
                Effect.as(Effect.sleep(Duration.millis(Math.max(0, deadline - now))), { _tag: 'TimedOut' as const }),
              ),
            )
      if (outcome._tag === 'TimedOut') {
        yield* journal.recordSignal({
          runId: row.run_id,
          signalId: 'cancel',
          kind: 'cancel',
          payload: { key: null, by: timerParticipant.id, as: 'timeout', reason: timeoutReason(row.timeout_millis) },
        })
        yield* cursor.drain
        return {}
      }
      const result = outcome.result
      if (Option.isNone(result)) return {}
      yield* cursor.drain
      if (cursor.view().state === 'running') yield* cursor.transition({ type: 'finish' }, result.value)

      return {}
    }).pipe(Effect.withSpan('run drive', { attributes: { runId: input.runId, epoch: input.epoch, mode: input.mode ?? 'forward' } }))

  const lastFailure = (events: ReadonlyArray<{ readonly body: RunEventBody }>, idempotencyKey: string): string | null => {
    const body = events.findLast(
      entry => entry.body._tag === 'Activity' && entry.body.idempotencyKey === idempotencyKey && entry.body.status === 'failed',
    )?.body

    return body?._tag === 'Activity' ? (body.error ?? null) : null
  }

  /**
   * The saga: replays the body in compensate mode (committed activities register their undo, the first step that never
   * committed ends the replay), then runs the undos newest first. Each is journaled as `compensate:<name>`, so a repeat
   * or a restart continues where the last one stopped; a failing undo stops the saga as `failed`. An undo that started and
   * never ended is told so (`cutOff`): one that cannot reconcile on its key fails, and a person decides whether it repeats.
   */
  const runCompensations = (row: RunRow, epoch: number, cursor: ReturnType<typeof makeCursor>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const runId = row.run_id
      const collected: Array<Compensation> = []
      const replay = yield* kernel.invoke(runsBody, { runId, kind: row.kind, input: row.input }).pipe(
        Effect.provideService(CurrentRunScope, cursor.scope('compensate', collected)),
        Effect.as(Option.none<string>()),
        Effect.catchTags({
          RunSuspended: () => Effect.succeedNone,
          RunBodyFailed: () => Effect.succeedNone,
          ResolutionError: error => Effect.succeedSome(`${error._tag}: ${error.message}`),
          OperationDenied: error => Effect.succeedSome(`${error._tag}: ${error.reason}`),
          ApprovalRequired: error => Effect.succeedSome(`${error._tag}: ${error.reason}`),
          InvalidInput: error => Effect.succeedSome(`${error._tag}: ${error.message}`),
        }),
      )
      if (Option.isSome(replay)) {
        yield* journal.setCompensation({ runId, epoch, state: 'failed', steps: 0, error: `the saga replay failed: ${replay.value}` })
        return {}
      }
      const steps = [...collected].reverse()
      yield* journal.setCompensation({ runId, epoch, state: 'running', steps: steps.length, error: null })
      for (const step of steps) {
        const name = compensationName(step.name)
        if (Option.isSome(yield* journal.findActivity(runId, name))) continue
        const idempotencyKey = `${runId}/${name}`
        const earlier = yield* journal.activityStarts({ runId, idempotencyKey, repeatable: step.repeatable })
        const attempt = earlier.starts + 1
        yield* journal.appendEvent(runId, startedEvent({ name, idempotencyKey, attempt, repeatable: step.repeatable }))
        const failure = earlier.starts === 0 ? null : lastFailure(yield* journal.runEvents(runId), idempotencyKey)
        const undone = step.undo({ cutOff: earlier.cutOff, failure })
        const exit = yield* Effect.exit(undone.pipe(Effect.withSpan('run compensate', { attributes: { runId, name: step.name } })))
        if (exit._tag === 'Failure') {
          const error = `${name}: ${describe(Cause.squash(exit.cause))}`
          yield* journal.appendEvent(runId, { _tag: 'Activity', name, idempotencyKey, status: 'failed', error, attempt })
          yield* journal.setCompensation({ runId, epoch, state: 'failed', steps: steps.length, error })
          return {}
        }
        yield* journal.commitActivity({ runId, epoch, name, idempotencyKey, result: compensationResult })
      }
      yield* journal.setCompensation({ runId, epoch, state: 'done', steps: steps.length, error: null })

      return {}
    })

  /**
   * After a run settled in a drive: a cancelled run cancels its live children, and a failed or cancelled run whose
   * committed activities declared compensations starts its saga when its kind's `compensateOn` includes that state. Any
   * process may stop a run, so the undo asks whether this one applies the project's settings, like a drive does.
   */
  const afterSettled = (row: RunRow, epoch: number, pin: PinRef) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const state = RunLifecycle.read(row.snapshot).state
      if (state === 'cancelled') yield* cancelChildren(row.run_id)
      if ((state !== 'failed' && state !== 'cancelled') || row.compensation !== null) return
      if ((yield* journal.compensableCount(row.run_id)) === 0) return
      const kinds = yield* kernel.invoke(runsKinds, {}, { pin })
      const compensateOn = kinds.find(entry => entry.kind === row.kind)?.compensateOn ?? defaultCompensateOn
      if (!compensateOn.includes(state)) return
      const refused = yield* heldBack(row, options.differs, true)
      const error = refused === undefined ? null : `${refused.message}. ${refused.hint}`
      yield* journal.setCompensation({ runId: row.run_id, epoch, state: 'pending', steps: 0, error })
      if (refused === undefined) return yield* Effect.asVoid(kernel.invoke(runsDrive, { runId: row.run_id, epoch, mode: 'compensate' }, { pin }))
      yield* Effect.logWarning(error ?? '')
      if (refused.project === null || !(yield* mayHost(refused))) return
      // The process that undoes it takes the run over, so this one lets go first.
      yield* journal.releaseLease({ runId: row.run_id, epoch })
      yield* startInProject(row.run_id, refused.project)
    })

  /** A child that cannot be cancelled now is logged, not fatal: the parent is cancelled either way. */
  const cancelChildren = (parentRunId: string): Effect.Effect<void, JournalError, Kernel> =>
    Effect.gen(function* () {
      const children = yield* journal.children(parentRunId)
      yield* Effect.forEach(
        children.filter(child => !RunStates.isTerminal(RunLifecycle.read(child.snapshot).state)),
        child =>
          Effect.andThen(
            journal.recordSignal({
              runId: child.run_id,
              signalId: 'cancel',
              kind: 'cancel',
              payload: { key: null, by: childParticipant, as: 'parent', reason: `parent ${parentRunId} was stopped` },
            }),
            Effect.catchCause(cancelChild(child.run_id), cause =>
              Effect.logWarning(`child ${child.run_id} of stopped run ${parentRunId} was not stopped yet; stop it with runs.cancel`, cause),
            ),
          ),
        { discard: true },
      )
    })

  /** A child left `running` by an interrupted inline drive has no driver: take it over if no live driver holds it. */
  const cancelChild = (runId: string): Effect.Effect<RunSummary, EngineError, Kernel> =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      if (RunLifecycle.read(row.snapshot).state !== 'running') return yield* kick(runId)
      const foreign = row.owner !== null && row.owner !== owner && (row.lease_until ?? 0) > (yield* Clock.currentTimeMillis)
      if (foreign) return summary(row)
      const taken = yield* exclusiveIfFree(runId, advance(runId, { rePin: false, steal: true }))

      return Option.getOrElse(taken, () => summary(row))
    })

  /**
   * The child of `parent` named `childRunId`: created once on the parent's pin and thread, then driven (inline, under
   * its own lock) until it settles or parks. A child another fiber drives is reported as it stands.
   */
  const ensureChild = (spec: {
    readonly parent: RunRow
    readonly childRunId: string
    readonly kind: string
    readonly input: typeof Schema.Json.Type
  }): Effect.Effect<ChildStatus, JournalError | OperationDenied | ChildRunFailed, Kernel> =>
    Effect.gen(function* () {
      // A child is a run of its own kind, so `runs.start`'s rule covers it: the caller must be granted what that kind
      // spends. Checked before the row exists, so a refused child writes nothing.
      const refusal = yield* options.startRefusal(spec.kind)
      if (refusal !== undefined) {
        const text = startRefusalText(`the child run ${spec.childRunId} of kind ${spec.kind}`, refusal)
        return yield* new OperationDenied({ operationId: runsStart.id, by: 'granted-kind', reason: text.reason, hint: text.hint })
      }
      const kernel = yield* Kernel
      const existing = yield* journal.loadRun(spec.childRunId)
      if (Option.isNone(existing)) {
        const initial = RunLifecycle.initial(spec.childRunId)
        // A child never inherits the parent's deadline: its kind's default timeout, its own timer.
        const kinds = yield* kernel.invoke(runsKinds, {}, { pin: pinOf(spec.parent) })
        const timeoutMillis = kinds.find(entry => entry.kind === spec.kind)?.timeoutMillis
        yield* exclusive(
          spec.childRunId,
          Effect.gen(function* () {
            const created = yield* journal.createRun({
              runId: spec.childRunId,
              kind: spec.kind,
              threadId: spec.parent.thread_id,
              input: spec.input,
              snapshot: initial.persisted,
              pin: pinOf(spec.parent),
              parentRunId: spec.parent.run_id,
              timeoutMillis,
              project: spec.parent.project,
              dependsOn: yield* kindDependencies(kernel, spec.kind),
              hidden: spec.parent.hidden === 1,
            })
            if (created) yield* ownRun(spec.childRunId)
            if (created) yield* journal.appendEvent(spec.childRunId, lifecycleEvent(initial.view))
            if (created) yield* recordStart(spec.childRunId)
            if (created && timeoutMillis !== undefined) yield* PubSub.publish(options.timers, undefined)
          }),
        )
      }
      const run = yield* exclusiveAdvance(spec.childRunId, { rePin: false, steal: false })
      const row = yield* load(run.runId)
      const compensable = (yield* journal.compensableCount(row.run_id)) > 0

      const status: ChildStatus = { state: run.state, reason: run.reason, output: row.output, compensable }
      return status
    }).pipe(
      Effect.catch((error): Effect.Effect<ChildStatus, JournalError | OperationDenied | ChildRunFailed> =>
        error._tag === 'JournalError' || error._tag === 'OperationDenied' ? Effect.fail(error) : Effect.fail(childFailure(spec, error)),
      ),
      Effect.withSpan('run child drive', { attributes: { runId: spec.childRunId, kind: spec.kind } }),
    )

  const lockOf = (runId: string) => {
    const lock = locks.get(runId) ?? Semaphore.makeUnsafe(1)
    locks.set(runId, lock)
    return lock
  }

  /** One driver per run in this process; across processes the claim epoch fences a superseded driver. */
  const exclusive = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) => Effect.suspend(() => lockOf(runId).withPermit(effect))

  /** `None` when a driver in this process holds the run: it is live, not stranded. */
  const exclusiveIfFree = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) => Effect.suspend(() => lockOf(runId).withPermitsIfAvailable(1)(effect))

  const advanced = (run: RunSummary): Advanced => ({ _tag: 'Advanced', run })

  /** Read on the current plugins: a re-pinned run continues on them, so their declaration of the kind is the one that counts. */
  const repinsOnDrift = (kind: string) =>
    Effect.gen(function* () {
      const kinds = yield* (yield* Kernel).invoke(runsKinds, {})

      return kinds.find(entry => entry.kind === kind)?.repinOnDrift === true
    })

  /**
   * The one rule for a run whose pinned plugins changed, for recovery and an explicit resume or retry alike. Removed
   * plugins it never depended on are ignored (`Continue`); a removed dependency stops it (`Stop`: recovery fails it, an
   * explicit call refuses with PlanDrift), unless its kind declares `repinOnDrift` (`Repin`).
   */
  const driftDecision = (row: RunRow, gone: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const removed = removedDependencies(row, gone)
      if (removed.length === 0) return { _tag: 'Continue', removed } satisfies DriftDecision
      const repins = yield* repinsOnDrift(row.kind)

      return { _tag: repins ? 'Repin' : 'Stop', removed } satisfies DriftDecision
    })

  /**
   * Whether the server that takes the runs would fail this one or hold it back: `driftDecision`'s rule and
   * `claimToDrive`'s, asked before the run leaves. A project's own plugin is loaded where that project is open, and the
   * next server may never load it. Whether the kind re-pins is the taker's to say too: a kind only that plugin registers
   * is unknown there, whatever it declares here. The same goes for a project's own approvals and sandbox.
   */
  const staysHere = (runId: string) =>
    Effect.gen(function* () {
      const { taker } = options.drivers
      if (taker === undefined) return false
      const found = yield* journal.loadRun(runId)
      if (Option.isNone(found)) return false
      const row = found.value
      const missing = row.pin_plugins.filter(key => !taker.plugins.has(key))

      if (removedDependencies(row, missing).length > 0 && !taker.repins.has(row.kind)) return true
      return (yield* heldBack(row, project => options.differsAt({ project, pid: taker.pid }))) !== undefined
    })

  /**
   * Keeps the claim's lease live while this process drives; returns once a newer claim superseded it, which ends the
   * drive (`superseded`). A beat that fails
   * (another process held SQLite's write lock past the busy timeout) is retried at the next one: ending here let the
   * lease lapse under a live drive, and the next recovery took the run from it.
   */
  const heartbeat = (runId: string, epoch: number) =>
    Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(Duration.millis(heartbeatMillis))
        const beat = yield* journal
          .heartbeat({ runId, epoch, leaseMillis })
          .pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning(`run ${runId} missed a lease heartbeat; retrying at the next one`, cause), true)))
        if (!beat) return
      }
    })

  /**
   * Ends once the heartbeat found a newer claim on the run. A drive that went on after losing its lease kept what it held:
   * its connection to a warm CLI session, which then never counted as idle (2026-12-23, 30 of 47 sessions).
   */
  const superseded = (beating: Fiber.Fiber<void>, claim: { readonly runId: string; readonly epoch: number }) =>
    Effect.andThen(
      Fiber.join(beating),
      Effect.logInfo(`run ${claim.runId} is driven by a newer claim; this drive ends`).pipe(
        Effect.annotateLogs({ event: 'runs.drive.superseded', runId: claim.runId, epoch: claim.epoch }),
      ),
    )

  /**
   * Gives a run up. While this process hands over, the run is marked and named to whoever takes the runs. One not known to
   * be drivable there is not named, like in `boundary`: once its lease is free, the sweep finds it.
   */
  const letGoOf = (held: { readonly runId: string; readonly epoch: number }) =>
    Effect.gen(function* () {
      const { handingOver, letGo, stopping } = options.drivers
      const handsOver = stopping.delete(held.runId) || (handingOver && !(yield* Effect.orElseSucceed(staysHere(held.runId), () => true)))
      if (handsOver) yield* Effect.ignore(journal.markHandedOver({ runId: held.runId, owner }))
      // A release that failed leaves the lease to lapse: whoever is told of the run meanwhile leaves it to the sweep.
      yield* Effect.ignore(journal.releaseLease(held))
      if (!handsOver) return
      const { grew } = letGo
      letGo.runIds.push(held.runId)
      letGo.grew = Deferred.makeUnsafe<void>()
      yield* Deferred.succeed(grew, undefined)
    })

  /**
   * Claims the run, applies `event` and pending signals, then drives it if it is running. `steal: false` leaves a
   * `running` run alone: another driver (here or in another process) owns it and drains signals at its next boundary.
   * `respectLease` (recovery) answers `Leased` while another process's lease on it is live. A `queued` run is taken by one
   * caller only: its starter and the lapse sweep of another process may both come for it. `redrive` (recovery only)
   * counts this drive against the run's cap first, so a run that keeps dying across restarts cannot loop forever.
   */
  const advanceOrLeased = (
    runId: string,
    request: {
      readonly event?: 'resume' | 'retry' | 'reask'
      readonly rePin: boolean
      readonly steal: boolean
      readonly respectLease?: boolean
      readonly redrive?: boolean
    },
  ): Effect.Effect<Advanced, EngineError, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const row = yield* load(runId)
      const state = RunLifecycle.read(row.snapshot).state
      const handedOver = row.handed_over === 1
      // Written down by a short command that left it to this server: nobody drove it, so it has no plan to keep and this
      // first drive is no recovery.
      const neverDriven = handedOver && state === 'queued'
      if (request.event === 'retry' && state !== 'failed') return yield* conflict(runId, state, `run ${runId} is ${state}; only a failed run can be retried`)
      if (request.event === 'retry' && row.compensation !== null)
        return yield* conflict(runId, state, `run ${runId} was compensated (${row.compensation}); start a new run instead of retrying it`)
      if (RunLifecycle.isFinal(state) || (!request.steal && state === 'running')) return advanced(summary(row))
      // A run another process drives is not stranded, whatever its plan: checked before drift, then again by the claim.
      if (
        request.respectLease === true &&
        row.owner !== null &&
        row.owner !== owner &&
        row.lease_until !== null &&
        row.lease_until > (yield* Clock.currentTimeMillis)
      )
        return { _tag: 'Leased', owner: row.owner, until: row.lease_until } satisfies Advanced
      // A drifted pin goes through `driftDecision`, the same for every caller. An explicit resume or retry it stops fails
      // before it changes anything; recovery cannot ask anyone: the
      // generation a stranded run pinned lives only in the process that started it, so after a restart onto a new build
      // (the same plugins, a changed operation surface) it continues on this process's plugins, and with a pinned plugin
      // gone it fails below, saying how to run it again. Reporting the drift alone left the run `running` with no driver
      // for good (2026-12-15 17:17, a handover from 479686af to 63fd1e25). A kick checks too: claiming first applied the
      // wake, then the drive refused the pin, and the run sat `running` with no driver (2026-12-16 02:36). A run pinned
      // to this process's current generation cannot drift, so it skips the check.
      const drift =
        !request.rePin && !neverDriven && row.pin_identity !== (yield* kernel.generation).identity
          ? yield* kernel.invoke(runsKinds, {}, { pin: pinOf(row) }).pipe(
              Effect.as(Option.none<PlanDrift>()),
              Effect.catchTag('PlanDrift', drifted => Effect.succeed(Option.some(drifted))),
            )
          : Option.none<PlanDrift>()
      const decision = Option.isSome(drift) ? Option.some(yield* driftDecision(row, drift.value.removed)) : Option.none<DriftDecision>()
      const lostDependencies = Option.isSome(decision) && decision.value._tag === 'Stop' ? decision.value.removed : []
      // Plugins only the run's own project has are no loss when the run is not this process's to drive: it is held below, and
      // a process of that project, which loads them, takes it.
      if (
        lostDependencies.length > 0 &&
        request.redrive !== true &&
        Option.isSome(drift) &&
        (leave !== undefined || (yield* heldBack(row, options.differs)) === undefined)
      )
        return yield* Effect.fail(drift.value)
      const rePin = request.rePin || neverDriven || Option.isSome(drift)
      const respectLease = request.respectLease === true || (!request.steal && state === 'queued')
      const asked = yield* claimToDrive(row, { runId, owner, leaseMillis, respectLease })
      if (asked._tag === 'Held') {
        yield* settlePin(row)
        // Someone who names the run hears why at once; a start, an answer and a recovery find it waiting with the reason.
        if ((request.event === 'resume' || request.event === 'retry') && request.redrive !== true && (asked.held.difference.unread || !asked.held.again))
          return yield* refusedHere(row, asked.held)
        return { _tag: 'Held', run: summary(yield* load(runId)), held: asked.held } satisfies Advanced
      }
      const claimed = asked.epoch
      if (Option.isNone(claimed)) {
        if (request.respectLease !== true) return advanced(summary(yield* load(runId)))
        return { _tag: 'Leased', owner: row.owner ?? 'unknown', until: row.lease_until ?? 0 } satisfies Advanced
      }
      const epoch = claimed.value
      // Interrupted or done, the drive gives the run up at once; only a crash leaves the lease to lapse.
      yield* Effect.addFinalizer(() => letGoOf({ runId, epoch }))
      const beating = yield* Effect.forkScoped(heartbeat(runId, epoch))
      const cursor = makeCursor(row, epoch, kernel)
      // A parked pass woken while a newer pass of its key is driven yields to it: driving both would break the
      // one-pass-per-key rule (and the unique index), so the older one ends cancelled, with the newer one named.
      if (row.exclusive_key !== null && !RunLifecycle.isFinal(cursor.view().state)) {
        const holder = yield* journal.liveExclusive(row.exclusive_key)
        if (Option.isSome(holder) && holder.value !== runId) {
          yield* cursor.transition({ type: 'cancel', reason: `superseded by ${holder.value}, a newer run of ${row.exclusive_key}`, stoppedBy: null })
          const yielded = yield* load(runId)
          yield* afterSettled(yielded, epoch, pinOf(row))
          yield* settlePin(yielded)
          return advanced(summary(yielded))
        }
      }
      if (lostDependencies.length > 0) {
        if (cursor.view().state === 'queued') yield* cursor.transition({ type: 'start' })
        yield* cursor.transition({ type: 'fail', reason: pluginsGoneReason({ runId, removed: lostDependencies }) })
        const stopped = yield* load(runId)
        yield* afterSettled(stopped, epoch, pinOf(row))
        yield* settlePin(stopped)
        return { _tag: 'Capped', run: summary(stopped) } satisfies Advanced
      }
      if (Option.isSome(decision) && decision.value._tag === 'Repin')
        yield* Effect.logInfo(`run ${runId} re-pinned on this server's plugins: its kind ${row.kind} declares repinOnDrift`).pipe(
          Effect.annotateLogs({ event: 'runs.recover.repinned', runId, kind: row.kind, removed: decision.value.removed.join(', ') }),
        )
      else if (Option.isSome(drift)) yield* Effect.logInfo(`run ${runId} continues on this server's plugins: the generation it pinned is not loaded here`)
      // A recovery drive counts against the run's cap before it does any work: past it the run fails here, with the
      // reason `runs.get` shows and the command that starts it again, instead of being driven on every restart.
      // A live wait that was handed over is waiting for a person, so it cannot have got anywhere: moving it counts nothing,
      // or a question left open over a few server updates would end its run.
      const movedWait = request.event === 'reask' && handedOver
      if (request.redrive === true && !neverDriven && !movedWait) {
        const redrives = yield* journal.countRedrive({ runId, epoch, handedOver })
        if (redrives > maxRedrives) {
          // Nobody drives this run again, so what it left running outside this process ends first. A release that breaks
          // is logged and the run still fails: leaving it `running` would have every restart come back here.
          const { notes } = yield* kernel.invoke(runsRelease, { runId, kind: row.kind }).pipe(
            Effect.timeout('30 seconds'),
            Effect.catchCause(cause =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.as(Effect.logWarning('what a capped run left running could not be stopped', { runId, kind: row.kind, cause }), { notes: [] }),
            ),
          )
          // A stranded run is `queued` or `running`; from `queued` the machine needs `start` before it can `fail`.
          if (cursor.view().state === 'queued') yield* cursor.transition({ type: 'start' })
          yield* cursor.transition({ type: 'fail', reason: redriveCapReason({ runId, redrives, maxRedrives, notes }) })
          const capped = yield* load(runId)
          yield* afterSettled(capped, epoch, pinOf(row))
          yield* settlePin(capped)
          return { _tag: 'Capped', run: summary(capped) } satisfies Advanced
        }
      }
      // A live wait whose drive is gone: an answer recorded meanwhile is applied first, so the new drive reads it; an
      // unanswered one runs again, and its body asks again (its owner re-attaches to what asked, or settles the turn).
      if (request.event === 'reask') {
        yield* cursor.drain
        if (cursor.view().state === 'waitingApproval' && cursor.view().pendingApproval?.live === true) yield* cursor.transition({ type: 'reask' })
      } else if (request.event !== undefined) yield* cursor.transition({ type: request.event })
      // A retry restarts the clock: the deadline moves to now + the stored timeout instead of being overdue at once.
      if (request.event === 'retry') {
        yield* journal.rearmDeadline({ runId, epoch })
        yield* PubSub.publish(options.timers, undefined)
      }
      // A retried parent retries its failed children first; the body then finds them completed or parked again.
      if (request.event === 'retry') {
        const failedChildren = (yield* journal.children(runId)).filter(child => RunLifecycle.read(child.snapshot).state === 'failed')
        yield* Effect.forEach(failedChildren, child => exclusiveAdvance(child.run_id, { event: 'retry', rePin: request.rePin, steal: true }), { discard: true })
      }
      yield* cursor.drain
      if (cursor.view().state === 'queued') yield* cursor.transition({ type: 'start' })
      const pin = rePin ? yield* Effect.acquireRelease(kernel.pin, held => held.release) : pinOf(row)
      const pinRef = { identity: pin.identity, plugins: pin.plugins }
      // A parked run takes the new pin too: its approval is refused on drifted plugins, so rePin is how it moves.
      if (pin.identity !== row.pin_identity) yield* journal.repin({ runId, epoch, pin })
      if (cursor.view().state === 'running')
        yield* untilStopped(runId, Effect.raceFirst(kernel.invoke(runsDrive, { runId, epoch }, { pin: pinRef }), superseded(beating, { runId, epoch })))
      const settled = yield* load(runId)
      // A newer claim took the run (a force stop, or a resume elsewhere): settling it is that claim's work.
      if (settled.epoch !== epoch) return advanced(summary(settled))
      yield* afterSettled(settled, epoch, pinRef)
      const after = yield* load(runId)
      yield* settlePin(after)

      return advanced(summary(after))
    }).pipe(Effect.scoped)

  /** Every caller but recovery takes the run regardless of leases: an explicit resume supersedes the old driver by epoch. */
  const advance = (
    runId: string,
    request: { readonly event?: 'resume' | 'retry' | 'reask'; readonly rePin: boolean; readonly steal: boolean },
  ): Effect.Effect<RunSummary, EngineError, Kernel> =>
    Effect.flatMap(advanceOrLeased(runId, request), result =>
      result._tag === 'Leased' ? Effect.die(`run ${runId} was leased although the lease was not respected`) : Effect.succeed(result.run),
    )

  /**
   * A run that settled wakes the parent waiting for it. Called after the run's lock is released, so the parent's drive
   * can take the child's lock again when its body looks at the child.
   */
  const notifyParent = (run: RunSummary): Effect.Effect<void, never, Kernel> =>
    run.parentRunId === undefined || !RunStates.isTerminal(run.state)
      ? Effect.void
      : Effect.gen(function* () {
          const waits = yield* journal.waitingFor({ event: childEvent(run.runId), runId: run.parentRunId })
          yield* Effect.forEach(waits, wait => wakeWait({ runId: wait.run_id, key: wait.key }, { by: childParticipant, reason: 'child' }), { discard: true })
        }).pipe(
          // runs.recover redelivers a lost wake (settledChildWaits), so a failure here only delays the parent.
          Effect.catchCause(cause =>
            Effect.logWarning(`run ${run.runId} settled but could not wake its parent ${run.parentRunId}; runs.recover retries it`, cause),
          ),
        )

  /**
   * Tells whoever follows runs (`runs.rested`) that a run no caller's operation carries waits again or ended. It reads
   * the run now: one that moved on since is announced by what moved it. A follower that breaks never fails the drive.
   */
  const announceRested = (runId: string): Effect.Effect<void, never, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const run = summary(yield* load(runId))
      if (run.state === 'queued' || run.state === 'running') return
      yield* kernel.invoke(runsRested, { run })
    }).pipe(
      withInvocation({ participant: timerParticipant, scope: {}, correlationId: `runs:rested:${runId}` }),
      Effect.provideService(CallerGrant, undefined),
      Effect.catchCause(cause =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(`run ${runId} waits again or ended, but nobody could be told; see it with \`notre runs get ${runId}\``, cause),
      ),
    )

  /** `advance` under the run's lock, then the parent learns about a child that settled. */
  const exclusiveAdvance = (runId: string, request: { readonly event?: 'resume' | 'retry' | 'reask'; readonly rePin: boolean; readonly steal: boolean }) =>
    Effect.tap(exclusive(runId, advance(runId, request)), notifyParent)

  /**
   * Drives until the run ends or this process is told to stop it: a force stop took the run, or a hand-over gives it up.
   * The stop is registered before the body's first step, or one that arrives during that step would find no drive. The
   * race answers once the body it cut has closed, so the lease goes only when nothing here works on the run any more.
   */
  const untilStopped = <A, E, R>(runId: string, body: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { forceStops } = options.drivers
        const stop = yield* Effect.acquireRelease(
          Effect.tap(Deferred.make<void>(), made => Effect.sync(() => forceStops.set(runId, made))),
          made =>
            Effect.sync(() => {
              if (forceStops.get(runId) === made) forceStops.delete(runId)
            }),
        )
        yield* Effect.raceFirst(body, Deferred.await(stop))
      }),
    )

  /**
   * `runs.cancel` with `force`: a running run whose drive never reaches an activity boundary (a hung turn) is claimed
   * past the drive's lease. The new epoch refuses the old drive's lease renewals and writes; a drive in this process is
   * ended at once. The recorded cancel is applied as on a driverless run. Anything but a running run takes `kick`.
   */
  const forceStop = (runId: string): Effect.Effect<RunSummary, EngineError, Kernel> =>
    Effect.gen(function* () {
      const leaver = yield* leaverOf(runId)
      if (leaver !== undefined) return yield* applyElsewhere({ runId, force: true }, leaver)
      const row = yield* load(runId)
      if (RunLifecycle.read(row.snapshot).state !== 'running') return yield* kick(runId)
      const kernel = yield* Kernel
      const claimed = yield* claim({ runId, owner, leaseMillis, respectLease: false })
      if (Option.isNone(claimed)) return yield* kick(runId)
      const epoch = claimed.value
      yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
      const drive = options.drivers.forceStops.get(runId)
      if (drive !== undefined) yield* Deferred.succeed(drive, undefined)
      const taken = yield* load(runId)
      const cursor = makeCursor(taken, epoch, kernel)
      yield* cursor.drain
      const settled = yield* load(runId)
      yield* afterSettled(settled, epoch, pinOf(taken))
      yield* settlePin(settled)

      return summary(yield* load(runId))
    }).pipe(Effect.scoped, Effect.tap(notifyParent), Effect.withSpan('run force stop', { attributes: { runId } }))

  /** The kinds whose runs are agent turns: the ones `agent.run` starts, which `maxRunningTurns` counts. */
  const turnKinds = Effect.gen(function* () {
    const kinds = yield* (yield* Kernel).invoke(runsKinds, {})

    return kinds.flatMap(entry => (entry.startOperation === turnOperation ? [entry.kind] : []))
  })

  /** The runs, each turn that waits for a slot, on whichever server, with its place in the installation's line as its reason. */
  const withSlotReasons = (runs: ReadonlyArray<RunSummary>) =>
    Effect.gen(function* () {
      if (!runs.some(run => run.state !== 'running' && !RunLifecycle.isFinal(run.state))) return runs
      // Nearly always nobody stands in line, and every list with a waiting run comes here: the kinds are asked for only then.
      const turns = yield* journal.line()
      if (turns.length === 0) return runs
      const working = yield* journal.working({ kinds: yield* turnKinds, strandedMillis: strandedTurnMillis })
      const places = RunSlots.places({ turns, working, limit: options.drivers.slots.limit })

      return runs.map(run => {
        // A held run says why it is held: a free slot would not start it.
        const place = run.held === undefined ? places.get(run.runId) : undefined
        return place === undefined ? run : { ...run, place, reason: SlotWords.sentence(place) }
      })
    })

  const withSlotReason = (run: RunSummary) => Effect.map(withSlotReasons([run]), ([read]) => read ?? run)

  /** Whether the run's thread is marked to go first in the line for a slot (`runs.goesFirst`, set per thread). */
  const goesFirst = (row: RunRow): Effect.Effect<boolean, never, Kernel> => (row.thread_id === null ? Effect.succeed(false) : options.goesFirst(row.thread_id))

  /**
   * Drives a run that is not running yet with `use`: an agent turn under `maxRunningTurns` first waits for a slot of the
   * installation. `person`: a person asked for it, so it never waits behind agents; its lease counts it for the others.
   * A child a turn drives inline (`runChild`) and a turn recovery resumes do not come through here: the first would wait
   * on its own parent, the second had its slot before its server stopped. Both count.
   */
  const inSlot = <A, E, R, A2, E2, R2>(input: {
    readonly row: RunRow
    readonly person: boolean
    readonly use: Effect.Effect<A, E, R>
    readonly onGone: Effect.Effect<A2, E2, R2>
  }) =>
    Effect.gen(function* () {
      const line = options.drivers.slots
      // A command that leaves its runs to the server drives none, so it takes no slot either: `use` refuses at its claim.
      if (line.limit === undefined || input.person || leave !== undefined) return yield* input.use
      const kinds = yield* turnKinds
      if (!kinds.includes(input.row.kind)) return yield* input.use
      const runId = input.row.run_id
      let epoch: number | undefined
      return yield* RunSlots.withSlot({
        line,
        runId,
        createdAt: input.row.created_at,
        written: yield* journal.writtenAs(runId),
        goesFirst: goesFirst(input.row).pipe(Effect.provideService(Kernel, yield* Kernel)),
        retryEvery: pollInterval,
        reserve: Effect.fnUntraced(function* (turn) {
          // A server handing its port over starts nothing more: the next one finds the turn queued and drives it.
          if (options.drivers.handingOver) return 'full' as const
          const answer = yield* journal.reserveSlot({ ...turn, owner, leaseMillis, limit: line.limit, kinds, strandedMillis: strandedTurnMillis })
          if (answer._tag === 'held') epoch = answer.epoch

          return answer._tag
        }),
        // A server handing over starts none of them, so its turns hold up no other server's: the next one lines them up again.
        stand: turns =>
          options.drivers.handingOver ? journal.leaveLine(turns.map(turn => turn.runId)) : journal.standInLine({ turns, forMillis: inLineMillis }),
        leave: Effect.ignore(journal.leaveLine([runId])),
        // A drive claims the run under a new epoch and gives its lease up itself, so this only frees one that never drove.
        // The timer fiber may have read this lease and be asleep until it ends, while the run's settings are due to be read again.
        release: Effect.suspend(() =>
          epoch === undefined
            ? Effect.void
            : Effect.ignore(Effect.flatMap(journal.releaseLease({ runId, epoch }), freed => (freed ? PubSub.publish(options.timers, undefined) : Effect.void))),
        ),
        use: input.use,
        onGone: input.onGone,
      })
    })

  /**
   * A queued run is driven, an agent turn once it has a slot. A kick on a turn already waiting, or one with a cancel
   * recorded, applies its signals without driving it, and a turn that settled so leaves the line.
   */
  const kickQueued = (row: RunRow): Effect.Effect<RunSummary, EngineError, Kernel> =>
    Effect.gen(function* () {
      const line = options.drivers.slots
      const runId = row.run_id
      if (RunSlots.isWaiting({ line, runId }) || (yield* cancelRecorded(runId))) {
        const settled = yield* settleDriverless(runId)
        if (Option.isSome(settled) && RunLifecycle.isFinal(settled.value.state)) yield* RunSlots.withdraw({ line, runId })
        return yield* withSlotReason(Option.getOrElse(settled, () => summary(row)))
      }
      return yield* inSlot({
        row,
        person: sentByPerson(row),
        use: exclusiveAdvance(runId, { rePin: false, steal: false }),
        onGone: Effect.map(load(runId), summary),
      })
    })

  const cancelRecorded = (runId: string) => Effect.map(journal.pendingSignals(runId), signals => signals.some(signal => signal.kind === 'cancel'))

  /**
   * `runs.resume` and `runs.retry`: a turn that is not running starts again, so it waits for a slot unless a person asked.
   * Any other state is answered at once: a running run is taken over in place, and a refusal never waits.
   */
  const driveAgain = (runId: string, request: { readonly event: 'resume' | 'retry'; readonly rePin: boolean }) =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      const state = RunLifecycle.read(row.snapshot).state
      const use = exclusiveAdvance(runId, { ...request, steal: true })
      const starts = request.event === 'retry' ? state === 'failed' && row.compensation === null : state === 'queued' || isParked(state)
      if (!starts || RunSlots.isWaiting({ line: options.drivers.slots, runId })) return yield* use
      return yield* inSlot({ row, person: yield* callerIsPerson, use, onGone: Effect.map(load(runId), summary) })
    })

  /** The pinned plugins a run's owed compensation runs on that this process cannot load; empty when it owes none or can. */
  const compensationOutOfReach = (row: RunRow): Effect.Effect<ReadonlyArray<string>, EngineError, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if (row.compensation !== null || row.pin_identity === (yield* kernel.generation).identity) return []
      if ((yield* journal.compensableCount(row.run_id)) === 0) return []
      return yield* kernel.invoke(runsKinds, {}, { pin: pinOf(row) }).pipe(
        Effect.as<ReadonlyArray<string>>([]),
        Effect.catchTag('PlanDrift', drifted => Effect.succeed(drifted.removed.length > 0 ? drifted.removed : [drifted.expected])),
      )
    })

  /** Tells the server about a signal this command recorded, and waits a moment to report what it made of it. */
  const applyElsewhere = (run: LeftToServer, leaveTo: (run: LeftToServer) => Effect.Effect<void>): Effect.Effect<RunSummary, EngineError> =>
    Effect.gen(function* () {
      yield* leaveTo(run)
      const until = (yield* Clock.currentTimeMillis) + applyPatienceMillis
      while (true) {
        const row = yield* load(run.runId)
        const applied = (yield* journal.pendingSignals(run.runId)).length === 0
        // Applied and moved on: a run the server is still driving is reported at its next stop, or when patience ends.
        if (RunStates.isTerminal(row.state) || (applied && row.state !== 'queued' && row.state !== 'running')) return summary(row)
        if ((yield* Clock.currentTimeMillis) >= until)
          return applied ? summary(row) : { ...summary(row), reason: 'recorded; the server running on this home applies it at the run’s next step' }
        yield* Effect.sleep(pollInterval)
      }
    })

  /** Follows a run to its next stop, whoever drives it. */
  const followRun = (runId: string): Effect.Effect<RunSummary, EngineError> =>
    Effect.gen(function* () {
      const since = yield* Clock.currentTimeMillis
      let told = false
      let heldSince: number | undefined
      while (true) {
        const row = yield* load(runId)
        if (row.state !== 'queued' && row.state !== 'running') return summary(row)
        // Refused by one server for its project's settings, and no other took it meanwhile: it waits with the reason.
        if (row.held_back === null) heldSince = undefined
        else {
          heldSince ??= yield* Clock.currentTimeMillis
          const patience = row.held_again_at === null ? heldPatienceMillis : heldAgainPatienceMillis
          if ((yield* Clock.currentTimeMillis) - heldSince >= patience) return summary(row)
        }
        if (!told && row.epoch === 0 && (yield* Clock.currentTimeMillis) - since > pickUpNoticeMillis) {
          told = true
          yield* Effect.logWarning(`run ${runId} still waits for the server on this home to take it; follow it with \`notre runs show ${runId}\``)
        }
        yield* Effect.sleep(pollInterval)
      }
    })

  /** Leaves a run this command wrote down to the server and follows it to its next stop, as driving it here would. */
  const followElsewhere = (runId: string, leaveTo: (run: LeftToServer) => Effect.Effect<void>): Effect.Effect<RunSummary, EngineError> =>
    Effect.andThen(leaveTo({ runId, force: false }), followRun(runId))

  /** A start whose settings check failed waits for the next few checks, so a command that starts a run and ends gets its result. */
  const followHeld = (run: RunSummary): Effect.Effect<RunSummary, EngineError> =>
    run.state !== 'queued'
      ? Effect.succeed(run)
      : Effect.flatMap(load(run.runId), row => (row.held_again_at === null ? Effect.succeed(run) : followRun(run.runId)))

  /** The server's side: takes a run a short command left to it, exactly as if the call had been made here. */
  const takeLeft = (run: LeftToServer): Effect.Effect<void, never, Kernel> =>
    options.drivers.handingOver
      ? Effect.void
      : Effect.asVoid(run.force ? forceStop(run.runId) : kick(run.runId)).pipe(
          Effect.withSpan('run take left', { attributes: { runId: run.runId } }),
          Effect.catchCause(cause =>
            Effect.logWarning(`run ${run.runId}, left to this server by a command, could not be taken; run \`notre runs resume ${run.runId}\``, cause),
          ),
        )

  /** After a signal: applies it at once to a parked run; a running run applies it at its next activity boundary. */
  const kick = (runId: string): Effect.Effect<RunSummary, EngineError, Kernel> =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      const view = RunLifecycle.read(row.snapshot)
      if (RunLifecycle.isFinal(view.state)) return summary(row)
      const leaver = yield* leaverOf(runId)
      if (leaver !== undefined) return yield* applyElsewhere({ runId, force: false }, leaver)
      // A run held back for its project's settings is never driven here, but it can be stopped here.
      if (view.state === 'queued' && row.held_back !== null && (yield* journal.pendingSignals(runId)).some(signal => signal.kind === 'cancel')) {
        const stopped = yield* settleDriverless(runId)
        if (Option.isSome(stopped)) return stopped.value
      }
      if (view.state === 'queued' && options.drivers.slots.limit !== undefined && (yield* turnKinds).includes(row.kind)) return yield* kickQueued(row)
      if (view.state === 'running') {
        // A live drive applies the signal at its next activity boundary; a run whose drive is gone has none, so the
        // signal is applied here or a cancel would be recorded and never seen.
        if (row.lease_until !== null && row.lease_until > (yield* Clock.currentTimeMillis)) return summary(row)
        return Option.getOrElse(yield* settleDriverless(runId), () => summary(row))
      }
      // A cancel on a parked run whose driver is gone settles it without driving the body, so it needs none of the
      // plugins the run was pinned on. `notre runs stop` boots only the core profile, so driving there refused an agent
      // turn `notre -p` started (PlanDrift) and left the cancel recorded but never applied.
      const cancelled = isParked(view.state) && (yield* cancelRecorded(runId))
      if (cancelled) {
        const missing = yield* compensationOutOfReach(row)
        // Settling would mark the run cancelled and then refuse its compensation here; the cancel waits for a process
        // that loads the plugins its compensation runs on. One of the run's own project is started below, or named.
        if (missing.length > 0 && (yield* heldBack(row, options.differs)) === undefined)
          return {
            ...summary(row),
            reason: `cancel recorded: undoing its finished steps needs ${missing.join(', ')}, which this process does not load; it applies when \`notre serve\` (or the process that started it) runs with them`,
          }
        const settled = missing.length > 0 ? Option.none<RunSummary>() : yield* settleDriverless(runId)
        if (Option.isSome(settled)) return settled.value
      }
      if (view.state === 'waitingApproval' && view.pendingApproval?.live === true) {
        // The drive that asked still holds the run and reads the answer itself: driving it again would start a second
        // body beside it. Only a wait whose driver is gone is settled here.
        if (row.lease_until !== null && row.lease_until > (yield* Clock.currentTimeMillis)) return summary(row)
        return yield* exclusiveAdvance(runId, { event: 'reask', rePin: false, steal: false })
      }
      const use = exclusiveAdvance(runId, { rePin: false, steal: false })
      if (cancelled || !isParked(view.state)) return yield* use
      const person = yield* callerIsPerson
      // The signal is recorded, and the turn applies it once it has its slot; a person's own answer does not wait for one.
      if (!person && RunSlots.isWaiting({ line: options.drivers.slots, runId })) return yield* withSlotReason(summary(row))
      return yield* inSlot({ row, person, use, onGone: Effect.map(load(runId), summary) })
    })

  /**
   * A `running` run no drive holds (its process ended): claims it if no live lease or driver here has it, and applies
   * its pending signals without driving the body, so a cancel settles it. `None` when a live driver holds it.
   */
  const settleDriverless = (runId: string) =>
    exclusiveIfFree(
      runId,
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const claimed = yield* claim({ runId, owner, leaseMillis, respectLease: true })
        if (Option.isNone(claimed)) return Option.none<RunSummary>()
        const epoch = claimed.value
        yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
        const row = yield* load(runId)
        const cursor = makeCursor(row, epoch, kernel)
        yield* cursor.drain
        const settled = yield* load(runId)
        yield* afterSettled(settled, epoch, pinOf(row))
        yield* settlePin(settled)

        return Option.some(summary(yield* load(runId)))
      }).pipe(Effect.scoped),
    ).pipe(
      Effect.map(Option.flatten),
      Effect.tap(run => (Option.isSome(run) ? notifyParent(run.value) : Effect.void)),
    )

  /**
   * `runs.compensate`: claims a failed, cancelled or completed run and runs its saga (again, when one failed). A saga
   * that is done returns at once. `respectLease` (recovery) leaves a run another live process drives.
   */
  const compensateRun = (
    runId: string,
    request: { readonly rePin: boolean; readonly respectLease?: boolean },
  ): Effect.Effect<RunSummary, EngineError, Kernel> =>
    exclusive(
      runId,
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const row = yield* load(runId)
        const state = RunLifecycle.read(row.snapshot).state
        if (!RunStates.isTerminal(state)) return yield* conflict(runId, state, `run ${runId} is ${state}; stop it with runs.cancel before compensating it`)
        if (row.compensation === 'done') return summary(row)
        if (!request.rePin) yield* kernel.invoke(runsKinds, {}, { pin: pinOf(row) })
        const asked = yield* claimToDrive(row, { runId, owner, leaseMillis, respectLease: request.respectLease === true }, true)
        if (asked._tag === 'Held') return yield* refusedHere(row, asked.held)
        const claimed = asked.epoch
        if (Option.isNone(claimed)) return summary(row)
        const epoch = claimed.value
        yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
        const beating = yield* Effect.forkScoped(heartbeat(runId, epoch))
        const pin = request.rePin ? yield* Effect.acquireRelease(kernel.pin, held => held.release) : pinOf(row)
        if (pin.identity !== row.pin_identity) yield* journal.repin({ runId, epoch, pin })
        if (row.compensation === null) yield* journal.setCompensation({ runId, epoch, state: 'pending', steps: 0, error: null })
        yield* Effect.raceFirst(
          kernel.invoke(runsDrive, { runId, epoch, mode: 'compensate' }, { pin: { identity: pin.identity, plugins: pin.plugins } }),
          superseded(beating, { runId, epoch }),
        )

        return summary(yield* load(runId))
      }).pipe(Effect.scoped),
    ).pipe(Effect.withSpan('run compensate', { attributes: { runId } }))

  /**
   * `runs.skip`: records the replacement value for the failed activity and retries the run; the body validates it with
   * the activity's output Schema when it gets there. A rejected value leaves the run failed and answers SkipRejected.
   */
  const skip = (input: typeof runsSkip.input.Type) =>
    Effect.gen(function* () {
      const run = yield* exclusive(
        input.runId,
        Effect.gen(function* () {
          const row = yield* load(input.runId)
          const state = RunLifecycle.read(row.snapshot).state
          if (state !== 'failed') return yield* conflict(input.runId, state, `run ${input.runId} is ${state}; only an activity of a failed run can be skipped`)
          const events = yield* journal.runEvents(input.runId)
          const last = events.findLast(entry => entry.body._tag === 'Activity' && entry.body.name === input.activity)
          const committed = yield* journal.findActivity(input.runId, input.activity)
          if (last === undefined || last.body._tag !== 'Activity' || last.body.status !== 'failed' || Option.isSome(committed))
            return yield* conflict(input.runId, state, `activity ${input.activity} of run ${input.runId} did not fail; runs.timeline lists its failed activity`)
          yield* journal.recordSignal({
            runId: input.runId,
            signalId: `skip:${input.activity}:${WallClock.randomId()}`,
            kind: 'skip',
            payload: { key: input.activity, by: yield* caller, data: input.value },
          })
          return yield* advance(input.runId, { event: 'retry', rePin: input.rePin ?? false, steal: true })
        }),
      )
      yield* notifyParent(run)
      const marker = `runs.skip value for ${input.activity}`
      if (run.state === 'failed' && run.reason !== null && run.reason.includes(marker))
        return yield* new SkipRejected({ runId: input.runId, activity: input.activity, message: run.reason })

      return run
    }).pipe(Effect.withSpan('run skip', { attributes: { runId: input.runId, activity: input.activity } }))

  const childrenOf = (runId: string) =>
    Effect.gen(function* () {
      yield* load(runId)
      const tree: Array<RunTreeEntry> = []
      const visit = (parent: string, depth: number): Effect.Effect<void, JournalError> =>
        Effect.gen(function* () {
          if (depth > 8) return
          // Depth first in creation order: each child is listed before its own children.
          yield* Effect.forEach(
            yield* journal.children(parent),
            child =>
              Effect.andThen(
                Effect.sync(() => tree.push({ ...summary(child), depth })),
                visit(child.run_id, depth + 1),
              ),
            { discard: true },
          )
        })
      yield* visit(runId, 1)

      return tree
    })

  const timeline = (runId: string) =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      const [events, waits, signals, children] = yield* Effect.all([
        journal.runEvents(runId),
        journal.runWaits(runId),
        journal.runSignals(runId),
        journal.children(runId),
      ])

      return buildTimeline({ run: summary(row), events, waits, signals, children: children.map(summary), now: yield* Clock.currentTimeMillis })
    })

  const caller = Effect.map(Effect.service(CurrentInvocation), invocation => invocation.participant.id)

  /** The caller of a cancel or pause, as the run records who stopped it: the participant, and the surface it came from. */
  const stopper = Effect.map(Effect.service(CurrentInvocation), invocation => {
    const record: StoppedByRecord = {
      by: invocation.participant.id,
      as: invocation.participant.kind === 'human' ? ('person' as const) : invocation.participant.kind === 'agent' ? ('agent' as const) : ('service' as const),
    }
    const via = invocation.channel === undefined ? record : { by: record.by, as: record.as, via: invocation.channel }
    return invocation.scope.thread === undefined
      ? via
      : { by: via.by, as: via.as, ...(via.via === undefined ? {} : { via: via.via }), thread: invocation.scope.thread }
  })

  /**
   * The answer a wait already recorded, if any: the journaled decision a loser reads back. `key` names the wait when the
   * caller gave one; without it the run's latest approval wait (`approvalRequests`) is the one an answer can land on.
   */
  const answerDecision = (runId: string, key: string | undefined, request: number) =>
    Effect.map(journal.answerSignals(runId), rows => {
      const match = rows.findLast(row => (key === undefined ? row.signal_id.endsWith(`:${request}`) : row.payload.key === key))
      return match === undefined
        ? null
        : { kind: match.kind === 'reject' ? ('reject' as const) : ('approve' as const), by: match.payload.by, at: match.received_at }
    })

  /**
   * Approve and reject target the pending wait; one signal id names the wait for both kinds (`answer:<key>:<n>`), so the
   * first answer wins and every later one is idempotent on the approval (D6) and reports the winning decision.
   */
  const answer = (input: {
    readonly runId: string
    readonly approval?: string | undefined
    readonly kind: 'approve' | 'reject'
    readonly reason?: string
    readonly remember?: ApprovalRemember | undefined
  }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const row = yield* load(input.runId)
      const view = RunLifecycle.read(row.snapshot)
      const key = input.approval ?? view.pendingApproval?.key
      const pending = view.state === 'waitingApproval' && key !== undefined && view.pendingApproval?.key === key
      if (!pending) {
        const decided = yield* answerDecision(input.runId, key, view.approvalRequests)
        const settled = key !== undefined && Option.isSome(yield* journal.findActivity(input.runId, key))
        if (decided !== null) return { recorded: false, run: summary(row), decision: decided }
        if (settled || RunLifecycle.isFinal(view.state) || view.state === 'failed') return { recorded: false, run: summary(row), decision: null }
        return yield* conflict(
          input.runId,
          view.state,
          `run ${input.runId} is not waiting for approval ${key ?? '(none)'}; read the pending approval with runs.get`,
        )
      }
      // An answer resumes the run on its pinned plugins, here or on the server it is left to. Recorded where nobody can
      // resume it, it is used up and the run waits for good: check first, so a refusal changes nothing. A drive that is
      // still waiting reads the answer itself, whatever the plugins here or on a server.
      const read = view.pendingApproval?.live === true && row.lease_until !== null && row.lease_until > (yield* Clock.currentTimeMillis)
      const left = (yield* leaverOf(input.runId)) !== undefined
      if (left && !read) {
        const live = yield* serversFor(row)
        const able = yield* Effect.filter(live, there => continuesOn(row, there))
        if (live.length > 0 && able.length === 0) {
          const lacks = [...new Set(live.flatMap(there => (there.pin === null ? [] : removedDependencies(row, missingFrom(row, there.pin)))))]
          return yield* new RunStateConflict({
            runId: input.runId,
            state: view.state,
            message: `run ${input.runId} needs ${lacks.join(', ')}, which the server running on this home does not load, so it cannot continue the run`,
            hint: 'Start the server with those plugins and answer again, answer it in a terminal that loads them (its /approve), or stop it with `notre runs cancel <id>`; nothing was changed.',
          })
        }
      }
      const pinned = yield* Effect.result(left || read ? Effect.void : kernel.invoke(runsKinds, {}, { pin: pinOf(row) }))
      if (pinned._tag === 'Failure' && pinned.failure._tag === 'PlanDrift')
        return yield* new RunStateConflict({
          runId: input.runId,
          state: view.state,
          message: `run ${input.runId} was started on different plugins in another process, so this one cannot resume it (${pinned.failure.removed.length > 0 ? `not loaded here: ${pinned.failure.removed.join(', ')}` : `expected ${pinned.failure.expected}, found ${pinned.failure.actual}`})`,
          hint: 'Start the server with those plugins (`notre serve`, from a shell with the environment and plugin files the run was started with) and answer again, answer it in the terminal that started it (its /approve), or stop it there with `notre runs cancel <id>`; nothing was changed here.',
        })
      if (pinned._tag === 'Failure') return yield* pinned.failure
      // Answered after its end, whatever the answer was: the agent learns that it lapsed, and the caller that nothing was approved.
      const lapsed = WaitRequests.hasLapsed(view.pendingApproval, yield* Clock.currentTimeMillis)
      const by = lapsed ? WaitRequests.lapsed.by : yield* caller
      const kind = lapsed ? 'reject' : input.kind
      const reason = lapsed ? WaitRequests.lapsed.reason : input.reason
      const answered = reason === undefined ? { key, by } : { key, by, reason }
      // A yes to a described change is for that change alone, however it was sent.
      const remember = view.pendingApproval?.request?.change === undefined && !lapsed ? input.remember : undefined
      const payload = remember === undefined ? answered : { ...answered, remember }
      const recorded = yield* journal.recordSignal({
        runId: input.runId,
        signalId: `answer:${key}:${view.approvalRequests}`,
        kind,
        payload,
      })
      if (recorded) return { recorded, run: yield* kick(input.runId), decision: { kind, by, at: yield* Clock.currentTimeMillis } }
      const decision = yield* answerDecision(input.runId, key, view.approvalRequests)

      return { recorded, run: yield* kick(input.runId), decision }
    })

  /**
   * Multiplayer M6: an approval binds to the request the person read. A wait that now asks for another call (its digest
   * differs) refuses the approval before anything is recorded; no digest, or a wait with no request, binds nothing.
   */
  const boundTo = (runId: string, request: string | undefined) =>
    Effect.gen(function* () {
      if (request === undefined) return
      const asked = RunLifecycle.read((yield* load(runId)).snapshot).pendingApproval
      if (asked?.request === undefined || asked.request.digest === request) return
      return yield* new ApprovalChanged({
        runId,
        approval: asked.key,
        message: `the ${asked.request.tool} call run ${runId} waits on changed since you read it, so this approval was not recorded`,
      })
    })

  const watch = (input: typeof runsWatch.input.Type) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before the first read, so an event committed in between still wakes the watcher.
        const subscription = yield* PubSub.subscribe(wake)
        const limit = 256
        const page = (after: number) =>
          Effect.gen(function* () {
            const { rows, next } = yield* tail.read(journal, { runId: input.runId, threadId: input.threadId, after, limit })
            if (rows.length > 0) {
              const events = rows.map(row => ({ cursor: row.seq, runId: row.run_id, at: row.at, event: row.body }))
              return [events, Option.some(next)] as const
            }
            // Writes from this process wake at once; writes from other processes are picked up by the poll.
            yield* Effect.raceFirst(PubSub.take(subscription), Effect.andThen(Effect.sleep(pollInterval), tail.moved))

            return [[], Option.some(next)] as const
          })
        // Another process may have written since the last read: a new watcher starts on what the journal holds now.
        yield* tail.moved
        const start = input.after ?? (input.fromNow === true ? yield* journal.latestSeq : 0)
        yield* following(runsWatch)

        return Stream.paginate(start, page)
      }),
    )

  /**
   * Resumes `listed` only if nothing touched it since it was listed: no driver in this process holds it, and its claim
   * epoch and state are unchanged (a run started or driven here since then is live, not stranded).
   */
  const resumeStranded = (listed: RunRow) => {
    const resume = Effect.map(
      exclusiveIfFree(
        listed.run_id,
        Effect.gen(function* () {
          const row = yield* load(listed.run_id)

          const state = RunLifecycle.read(row.snapshot).state
          if (row.epoch !== listed.epoch || (state !== 'queued' && state !== 'running')) return Option.none<Advanced>()
          return Option.some(yield* advanceOrLeased(listed.run_id, { event: 'resume', rePin: false, steal: true, respectLease: true, redrive: true }))
        }),
      ),
      Option.flatten,
    ).pipe(
      // A redriven or a capped run both reach their parent: one moves it on, the other settles it as failed.
      Effect.tap(result => (Option.isSome(result) && result.value._tag !== 'Leased' ? notifyParent(result.value.run) : Effect.void)),
    )
    // A `running` turn had its slot before its server stopped and counts since; a queued one never had one.
    if (listed.state !== 'queued') return resume
    return waitedHere(listed, inSlot({ row: listed, person: sentByPerson(listed), use: resume, onGone: Effect.succeed(Option.none<Advanced>()) }))
  }

  /**
   * A live approval wait whose drive died with its process: a new drive asks again, so what asked (a CLI under its
   * keeper) gets the answer, or the body settles the turn when nothing that asked is left. It never answers.
   * The call that answers returns before the turn ends, so followers hear of its end from here.
   */
  const askAgain = (runId: string) =>
    exclusiveIfFree(runId, advanceOrLeased(runId, { event: 'reask', rePin: false, steal: false, respectLease: true, redrive: true })).pipe(
      Effect.tap(result =>
        Option.isSome(result) && result.value._tag !== 'Leased' ? Effect.andThen(notifyParent(result.value.run), announceRested(runId)) : Effect.void,
      ),
    )

  /** A turn already waiting for a slot in this process is live: recovery leaves it to its own wait. */
  const waitedHere = <E, R>(listed: RunRow, drive: Effect.Effect<Option.Option<Advanced>, E, R>) =>
    Effect.suspend(() => (RunSlots.isWaiting({ line: options.drivers.slots, runId: listed.run_id }) ? Effect.succeed(Option.none<Advanced>()) : drive))

  /** `resumeStranded` for the passes no caller waits on run by run: followers hear of each run as it rests, not when the pass ends. */
  const takeBack = (listed: RunRow) =>
    Effect.tap(resumeStranded(listed), result => (Option.isSome(result) && result.value._tag !== 'Leased' ? announceRested(listed.run_id) : Effect.void))

  const asksLive = (row: RunRow) => {
    const view = RunLifecycle.read(row.snapshot)

    return view.state === 'waitingApproval' && view.pendingApproval?.live === true
  }

  /**
   * A run that settled but whose saga was never decided: it is `failed` or `cancelled`, has a committed compensable
   * step and still no compensation state, so the saga pass never looks at it. Claim it like a drive would and let
   * `afterSettled` decide it, on the run's own pin.
   */
  const decideSaga = (runId: string) =>
    Effect.map(
      exclusiveIfFree(
        runId,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const row = yield* load(runId)
          const state = RunLifecycle.read(row.snapshot).state
          if (row.compensation !== null || (state !== 'failed' && state !== 'cancelled')) return Option.none<Advanced>()
          const kinds = yield* kernel.invoke(runsKinds, {}, { pin: pinOf(row) })
          const compensateOn = kinds.find(entry => entry.kind === row.kind)?.compensateOn ?? defaultCompensateOn
          if (!compensateOn.includes(state)) return Option.none<Advanced>()
          const claimed = yield* claim({ runId, owner, leaseMillis, respectLease: true })
          if (Option.isNone(claimed)) return Option.none<Advanced>()
          const epoch = claimed.value
          yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
          yield* afterSettled(row, epoch, pinOf(row))

          return Option.some(advanced(summary(yield* load(runId))))
        }).pipe(Effect.scoped),
      ),
      Option.flatten,
    )

  /**
   * A parked run whose signal was recorded but never applied: a crash between the two (`B4`) leaves it there, and no
   * list calls it stranded. Driving it applies the signal, exactly like the kick that never ran.
   */
  const driveParked = (listed: RunRow) =>
    waitedHere(
      listed,
      inSlot({
        row: listed,
        person: false,
        use: exclusiveIfFree(listed.run_id, advanceOrLeased(listed.run_id, { rePin: false, steal: false, respectLease: true })),
        onGone: Effect.succeed(Option.none<Advanced>()),
      }),
    ).pipe(Effect.tap(result => (Option.isSome(result) && result.value._tag === 'Advanced' ? notifyParent(result.value.run) : Effect.void)))

  /**
   * How one listed run's recovery went, as `runs.recover` reports it. A run past its redrive cap is reported under
   * `failed`, with the reason it now carries: recovery could not resume it, and only a person can start it again.
   */
  const recoveredAs = (runId: string) => (listed: Option.Option<Advanced>) =>
    Option.match(listed, {
      onNone: () => ({ _tag: 'live' as const }),
      onSome: (result: Advanced) =>
        Match.valueTags(result, {
          Advanced: ({ run }) => ({ _tag: 'resumed' as const, run }),
          Capped: ({ run }) => ({ _tag: 'failed' as const, failure: { runId, error: run.reason ?? 'redrive cap reached' } }),
          Held: ({ held }) => ({ _tag: 'held' as const, held: { runId, project: held.project, hint: `${held.message}. ${held.hint}` } }),
          Leased: ({ owner: holder, until }) => ({ _tag: 'leased' as const, lease: { runId, owner: holder, until } }),
        }),
    })

  /** A recovery that failed: drift keeps its own tag (the caller can re-pin), anything else is a failure. */
  const failedAs = (runId: string) => (error: EngineError) =>
    Effect.succeed(
      error._tag === 'PlanDrift'
        ? { _tag: 'drifted' as const, drift: { runId, added: error.added, removed: error.removed } }
        : { _tag: 'failed' as const, failure: { runId, error: `${error._tag}: ${error.message}` } },
    )

  /** A run recovery could resume: the states a legacy run parks or runs in. A settled one is left to its project silently. */
  const resumableState = new Set(['queued', 'running', 'waiting', 'waitingApproval', 'paused'])

  /**
   * The window recovery works in: the invocation's project scope, and the runs from before `runs.project` existed that
   * this project adopts through their thread. A runtime with no project scope recovers every run, as before; a legacy
   * run whose thread belongs elsewhere is reported parked instead of being resumed here.
   */

  /** A wire failure's own tag: an operation's typed error sits encoded inside `OperationFailed`. */
  const TaggedFailure = Schema.Struct({ _tag: Schema.String })
  const taggedFailure = Schema.decodeUnknownOption(TaggedFailure)
  const TurnThread = Schema.Struct({ threadId: Schema.String })
  const ThreadProject = Schema.Struct({ project: Schema.NullOr(Schema.String) })
  const ThreadFacts = Schema.Struct({ project: Schema.NullOr(Schema.String), temporary: Schema.optionalKey(Schema.Boolean) })
  /** The project a thread records, from the encoded answer of `threads.get`; `undefined` when the answer is not one. */
  const threadProjectOf = (value: Schema.Json): string | null | undefined =>
    Option.getOrUndefined(Option.map(Schema.decodeUnknownOption(ThreadProject)(value), decoded => decoded.project))
  const threadFactsOf = (threadId: string) =>
    Effect.gen(function* () {
      const thread = yield* Effect.result((yield* Kernel).invokeEncoded('threads.get', { thread: threadId }))
      if (thread._tag === 'Failure') return undefined

      return Option.getOrUndefined(
        Option.map(Schema.decodeUnknownOption(ThreadFacts)(thread.success), decoded => ({
          project: decoded.project ?? undefined,
          temporary: decoded.temporary === true,
        })),
      )
    })

  const failureTagOf = (failure: { readonly _tag: string; readonly error?: unknown }): string =>
    failure._tag === 'OperationFailed'
      ? Option.getOrElse(
          Option.map(taggedFailure(failure.error), tagged => tagged._tag),
          () => failure._tag,
        )
      : failure._tag

  const threadGone = (threadId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const read = yield* Effect.result(kernel.invokeEncoded('threads.get', { thread: threadId }))

      return read._tag === 'Failure' && failureTagOf(read.failure) === 'ThreadNotFound'
    })

  const hiddenThreadGone = (row: RunRow) => (row.hidden === 1 && row.thread_id !== null ? threadGone(row.thread_id) : Effect.succeed(false))

  const cancelHiddenRun = (row: RunRow) =>
    Effect.gen(function* () {
      yield* journal.recordSignal({
        runId: row.run_id,
        signalId: 'cancel',
        kind: 'cancel',
        payload: { key: null, by: 'runs:recovery', as: 'service', reason: 'its temporary thread was removed; the hidden run cannot continue' },
      })
      yield* settleDriverless(row.run_id)
    })

  const recoveryScope: Effect.Effect<
    { readonly scope: ProjectScope | undefined; readonly parked: ReadonlyArray<RecoveryReport['parked'][number]> },
    JournalError,
    Kernel
  > = Effect.gen(function* () {
    const project = (yield* CurrentInvocation).scope.project
    if (project === undefined) return { scope: undefined, parked: [] }
    const legacy = yield* journal.legacyRuns
    if (legacy.length === 0) return { scope: { project, inherited: [] }, parked: [] }
    const kernel = yield* Kernel
    const resolved = yield* Effect.forEach(
      legacy,
      row =>
        Effect.gen(function* () {
          if (row.thread_id === null)
            return {
              row,
              adopted: undefined,
              parked: {
                runId: row.run_id,
                project: null,
                hint: `run ${row.run_id} records no project and no thread, so no project runtime adopts it: resume it with runs.resume from the runtime of its project`,
              },
            }
          // Read by id: `@notrecode/runs` may not import `@notrecode/threads` (a workspace cycle), and the encoded
          // failure keeps the operation's own tag inside `OperationFailed`.
          const thread = yield* Effect.result(kernel.invokeEncoded('threads.get', { thread: row.thread_id }))
          const threadProject = thread._tag === 'Failure' ? undefined : threadProjectOf(thread.success)

          if (thread._tag === 'Failure' || threadProject === undefined)
            return {
              row,
              adopted: undefined,
              parked: {
                runId: row.run_id,
                project: null,
                hint: `run ${row.run_id} records no project and its thread cannot be read (${
                  thread._tag === 'Failure' ? failureTagOf(thread.failure) : 'InvalidInput'
                }): install the threads plugin, or resume it with runs.resume from the runtime of its project`,
              },
            }
          if (threadProject === project) return { row, adopted: row.run_id, parked: undefined }
          return {
            row,
            adopted: undefined,
            parked:
              threadProject === null
                ? {
                    runId: row.run_id,
                    project: null,
                    hint: `run ${row.run_id} records no project and its thread records none: resume it with runs.resume from the runtime of its project`,
                  }
                : {
                    runId: row.run_id,
                    project: threadProject,
                    hint: `run ${row.run_id} belongs to ${threadProject}: that project's runtime resumes it`,
                  },
          }
        }),
      { concurrency: 4 },
    )

    return {
      scope: { project, inherited: resolved.flatMap(entry => (entry.adopted === undefined ? [] : [entry.adopted])) },
      parked: resolved.flatMap(entry => (entry.parked === undefined || !resumableState.has(entry.row.state) ? [] : [entry.parked])),
    }
  })

  /** A lease the pass left to its owner: the lapse sweep takes the run once it lapses, without waiting for the pass. */
  const awaitLease = (result: ReturnType<ReturnType<typeof recoveredAs>>) =>
    Effect.sync(() => {
      if (result._tag === 'leased')
        options.drivers.awaitingRecovery.set(result.lease.runId, { settleAfter: result.lease.until + recoveryGraceMillis, rearmed: false })
    })

  const recover = (input: { readonly concurrency?: number }) =>
    Effect.gen(function* () {
      const { scope, parked: parkedLegacy } = yield* recoveryScope
      const at = yield* Clock.currentTimeMillis
      // One whose starter never came is the lapse sweep's after a lease time, and this pass's again.
      const startsHere = (row: RunRow) => row.state === 'queued' && options.drivers.starting.has(row.run_id) && row.updated_at > at - leaseMillis
      const listed = (yield* journal.listRuns({ states: ['queued', 'running'], scope, limit: 1000 })).filter(row => !startsHere(row))
      // Running ones first: a queued turn may wait for a slot, and would hold the pass while they sit with no driver.
      const stranded = [...listed.filter(row => row.state === 'running'), ...listed.filter(row => row.state !== 'running')]
      // A row joins `recovering` when the pass reaches it, not when it is listed: a row still waiting behind runs the
      // pass rides for hours stays visible to the lapse sweep, so a lease that lapses meanwhile is resumed there.
      const results = yield* Effect.forEach(
        stranded,
        row =>
          Effect.suspend(() => {
            options.drivers.recovering.add(row.run_id)
            return Effect.gen(function* () {
              if (yield* hiddenThreadGone(row)) {
                yield* cancelHiddenRun(row)
                return Option.some(advanced(summary(yield* load(row.run_id))))
              }

              return yield* takeBack(row)
            })
          }).pipe(
            Effect.map(recoveredAs(row.run_id)),
            Effect.tap(awaitLease),
            Effect.catch(failedAs(row.run_id)),
            Effect.ensuring(Effect.sync(() => options.drivers.recovering.delete(row.run_id))),
          ),
        { concurrency: input.concurrency ?? 4 },
      )
      const now = yield* Clock.currentTimeMillis
      const deadWaits = (yield* journal.listRuns({ states: ['waitingApproval'], scope, limit: 1000 })).filter(
        row => RunLifecycle.read(row.snapshot).pendingApproval?.live === true && (row.lease_until === null || row.lease_until <= now),
      )
      const reasked = yield* Effect.forEach(
        deadWaits,
        row => askAgain(row.run_id).pipe(Effect.map(recoveredAs(row.run_id)), Effect.catch(failedAs(row.run_id))),
        { concurrency: input.concurrency ?? 4 },
      )
      results.push(...reasked)
      // A parked run a crash left with an unconsumed signal: driving it drains the signal like the kick that never ran.
      // A signal for a wait that is no longer pending is consumed without effect, so a redelivery would do the same.
      const parked = yield* journal.parkedWithSignals(scope)
      const applied = yield* Effect.forEach(parked, row => driveParked(row).pipe(Effect.map(recoveredAs(row.run_id)), Effect.catch(failedAs(row.run_id))), {
        concurrency: input.concurrency ?? 4,
      })
      results.push(...applied)
      // Sagas a crash interrupted continue where their journal stopped; a run another process drives is left to it.
      const sagas = yield* journal.listRuns({ compensations: ['pending', 'running'], scope, limit: 1000 })
      const compensated = yield* Effect.forEach(
        sagas.filter(row => RunStates.isTerminal(RunLifecycle.read(row.snapshot).state)),
        row =>
          compensateRun(row.run_id, { rePin: false, respectLease: true }).pipe(
            Effect.map(run => ({ _tag: 'resumed' as const, run })),
            Effect.catch(error =>
              Effect.succeed(
                error._tag === 'PlanDrift'
                  ? { _tag: 'drifted' as const, drift: { runId: row.run_id, added: error.added, removed: error.removed } }
                  : { _tag: 'failed' as const, failure: { runId: row.run_id, error: `${error._tag}: ${error.message}` } },
              ),
            ),
          ),
        { concurrency: input.concurrency ?? 4 },
      )
      results.push(...compensated)
      // A run that settled but whose saga was never decided (a crash between the settle and `afterSettled`'s first write):
      // nothing lists it as a pending saga, so the pass above never looks at it. Decide it now.
      const undecided = yield* journal.undecidedSagas(scope)
      const decided = yield* Effect.forEach(
        undecided,
        row => decideSaga(row.run_id).pipe(Effect.map(recoveredAs(row.run_id)), Effect.catch(failedAs(row.run_id))),
        { concurrency: input.concurrency ?? 4 },
      )
      results.push(...decided)
      // A signal that landed on a run already settled: the drive that would have consumed it died first, and the run
      // will never apply it. Consuming it is the whole effect, so recovery closes that window without a drive.
      const settledSignals = yield* journal.settledWithSignals(scope)
      yield* Effect.forEach(settledSignals, row => journal.consumeSignals(row.run_id), { concurrency: input.concurrency ?? 4, discard: true })
      // A child that settled while its parent's wake was lost (a crash in between) wakes the parent now.
      const lostWakes = yield* journal.settledChildWaits(scope)
      yield* Effect.forEach(
        lostWakes,
        wait =>
          wakeWait({ runId: wait.run_id, key: wait.key }, { by: childParticipant, reason: 'child' }).pipe(
            Effect.catchCause(cause => Effect.logWarning(`run ${wait.run_id} could not be woken by its settled child; resume it with runs.resume`, cause)),
          ),
        { discard: true },
      )

      const report: RecoveryReport = {
        resumed: results.flatMap(result => (result._tag === 'resumed' ? [result.run] : [])),
        drifted: results.flatMap(result => (result._tag === 'drifted' ? [result.drift] : [])),
        failed: results.flatMap(result => (result._tag === 'failed' ? [result.failure] : [])),
        leased: results.flatMap(result => (result._tag === 'leased' ? [result.lease] : [])),
        parked: [...parkedLegacy, ...results.flatMap(result => (result._tag === 'held' ? [result.held] : []))],
      }
      for (const run of [...report.resumed, ...report.drifted, ...report.failed]) options.drivers.awaitingRecovery.delete(run.runId)
      return report
    }).pipe(Effect.withSpan('runs recover'))

  /**
   * The runs this runtime drives at this instant: a live lease it owns. A project the daemon hosts may be unloaded only
   * when this is empty, so a turn waiting on a question (still `running`) keeps it loaded (opencode `:1177`).
   */
  const driving = () => Effect.map(journal.drivenBy({ owner }), rows => ({ runIds: rows.map(row => row.run_id) }))

  /** The journal's error under the name the hand-over's contracts declare. */
  const handoverError = ({ operation, message, hint }: JournalError) => Effect.fail(new RunHandoverFailed({ operation, message, hint }))

  /** `runs.handover`: the runs driven now, each to stop at its next step boundary (see `boundary`). */
  const handover = (input: typeof runsHandover.input.Type) =>
    Effect.gen(function* () {
      if (input.takeBack === true) {
        options.drivers.handingOver = false
        options.drivers.taker = undefined
        return { runIds: [...options.drivers.stopping], staying: [] }
      }
      // Read the driven runs before stopping new work: a drive that reaches its boundary while this query runs releases
      // its lease, and the runs handed over are the ones this process drove at this moment.
      const rows = yield* journal.drivenBy({ owner })
      options.drivers.taker =
        input.taker === undefined ? undefined : { pid: input.taker.pid, plugins: new Set(input.taker.plugins), repins: new Set(input.taker.repins) }
      options.drivers.handingOver = true
      const driven = rows.map(row => row.run_id)
      // A check that fails keeps that one run here; the others still move.
      const staying = yield* Effect.filter(driven, runId => Effect.orElseSucceed(staysHere(runId), () => true))
      const runIds = driven.filter(runId => !staying.includes(runId))
      yield* Effect.forEach(runIds, runId => journal.markHandedOver({ runId, owner }), { discard: true })
      // Without a newer claim the drive ends with the run as it is, and gives it up like one that reached its next step.
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each run is marked as stopping right before its own drive is told to end
      for (const runId of input.detached ?? []) {
        const drive = options.drivers.forceStops.get(runId)
        if (drive === undefined || staying.includes(runId)) continue
        options.drivers.stopping.add(runId)
        yield* Deferred.succeed(drive, undefined)
      }

      return { runIds, staying }
    }).pipe(Effect.catchTag('JournalError', handoverError))

  /** `runs.handedOver`: the runs let go of past `after`, as soon as there is one. */
  const handedOver = (input: typeof runsHandedOver.input.Type) =>
    Effect.gen(function* () {
      const { letGo } = options.drivers
      while (letGo.runIds.length <= input.after) yield* Deferred.await(letGo.grew)

      return { runIds: letGo.runIds.slice(input.after), next: letGo.runIds.length }
    })

  const start = (input: typeof runsStart.input.Type) => startSeeded(input, Effect.void)

  /** `runs.start`, with `seed` written right after the run row (a fork copies the steps it keeps there). */
  const startSeeded = (
    input: typeof runsStart.input.Type,
    seed: Effect.Effect<void, JournalError | StaleEpoch>,
    /** The project the run acts on: a fork keeps its source's, a turn takes its thread's, any other start the caller's project scope. */
    projectOf?: string | null,
    hiddenOf?: boolean,
  ) =>
    Effect.gen(function* () {
      // `runs.start` checks this in its admit guard; a fork creates a run without passing through it.
      const refusal = yield* options.startRefusal(input.kind)
      if (refusal !== undefined) {
        const text = startRefusalText(`starting run kind ${input.kind}`, refusal)
        return yield* new OperationDenied({ operationId: runsStart.id, by: 'granted-kind', reason: text.reason, hint: text.hint })
      }
      const kernel = yield* Kernel
      const kinds = yield* kernel.invoke(runsKinds, {})
      if (!kinds.some(entry => entry.kind === input.kind)) {
        const known = kinds.map(entry => entry.kind).sort()
        return yield* new UnknownRunKind({
          kind: input.kind,
          known,
          message: `no plugin registers run kind ${input.kind}; use one of [${known.join(', ')}] or install the plugin that provides it`,
        })
      }
      const isTurn = kinds.some(entry => entry.kind === input.kind && entry.startOperation === turnOperation)
      const caller = (yield* CurrentInvocation).scope.project ?? null
      const seat =
        hiddenOf !== undefined
          ? { project: caller, hidden: hiddenOf }
          : isTurn && input.threadId !== undefined
            ? yield* turnSeat(input.threadId, caller)
            : { project: caller, hidden: false }
      const project = projectOf !== undefined ? projectOf : seat.project
      const runId = input.runId ?? WallClock.randomId()
      const pin = yield* kernel.pin
      const initial = RunLifecycle.initial(runId)
      const timeoutMillis = input.timeoutMillis ?? kinds.find(entry => entry.kind === input.kind)?.timeoutMillis
      // A turn under `maxRunningTurns` is journaled like a deferred start, then driven through `kick`, which waits for a slot.
      const waitsForSlot = options.drivers.slots.limit !== undefined && isTurn
      // Created under the run's lock, so recovery never sees it `queued` and unheld.
      const started = yield* exclusive(
        runId,
        Effect.gen(function* () {
          // A journaled child (`parentRunId`) is a tree and cancel-cascade relation, not a pin: a fan-out's task runs
          // keep the current plugins and their own threads, and the parent never waits on them.
          const spec: MutableCreateRun = {
            runId,
            kind: input.kind,
            threadId: input.threadId ?? null,
            input: input.input,
            snapshot: initial.persisted,
            pin: { identity: pin.identity, plugins: pin.plugins },
            timeoutMillis,
            project,
            exclusiveKey: input.exclusiveKey,
            dependsOn: yield* kindDependencies(kernel, input.kind),
            handedOver: leave !== undefined,
            hidden: seat.hidden,
          }
          if (input.parentRunId !== undefined) spec.parentRunId = input.parentRunId
          const drivenNext = input.deferDrive === true && leave === undefined
          // Before the row exists, so no pass lists it unmarked.
          if (drivenNext) options.drivers.starting.add(runId)
          const created = yield* journal.createRun(spec).pipe(Effect.onError(() => Effect.sync(() => options.drivers.starting.delete(runId))))
          if (!created) {
            if (drivenNext) options.drivers.starting.delete(runId)
            return Option.none<RunSummary>()
          }
          yield* ownRun(runId)
          yield* seed
          yield* recordStart(runId)
          yield* journal.appendEvent(runId, lifecycleEvent(initial.view))
          // The timer fiber may be asleep until a later deadline: wake it to see this one.
          if (timeoutMillis !== undefined) yield* PubSub.publish(options.timers, undefined)
          // A deferred start journals the row and answers; the caller's fork drives it by starting the same id again
          // (that call finds the row, and `kick` advances it). Recovery drives one left queued by a crash.
          if (input.deferDrive === true && options.notTaken !== undefined) {
            const held = heldFor({ runId, kind: input.kind, ...options.notTaken })
            // This command's own claim clears it again. One that ended first leaves the run to the server's check, which
            // starts it in its project or says that it waits for a person.
            yield* writeHold(runId, { ...held, again: true }, { afterMillis: leaseMillis })
          }
          if (input.deferDrive === true || waitsForSlot || leave !== undefined) return Option.some(summary(yield* load(runId)))

          parkedPins.set(runId, pin)
          // `advance` keeps the pin when the run parks and releases it otherwise; a failed or interrupted start releases it here.
          return Option.some(yield* advance(runId, { rePin: false, steal: true }))
        }).pipe(Effect.onError(() => releasePin(runId))),
      )
      if (Option.isSome(started) && leave !== undefined) {
        yield* pin.release
        if (input.deferDrive !== true) return yield* followElsewhere(runId, leave)
        yield* leave({ runId, force: false })
        return started.value
      }
      if (Option.isSome(started) && waitsForSlot && input.deferDrive !== true) {
        const driven = yield* followHeld(yield* kick(runId))
        yield* notifyParent(driven)
        return driven
      }
      if (Option.isSome(started)) {
        const driven = input.deferDrive === true ? started.value : yield* followHeld(started.value)
        yield* notifyParent(driven)
        return driven
      }
      yield* pin.release
      // Not created: this id already exists (idempotent start), or another run holds the exclusive key and answers.
      const holder =
        input.exclusiveKey === undefined || Option.isSome(yield* journal.loadRun(runId))
          ? Option.none<string>()
          : yield* journal.liveExclusive(input.exclusiveKey)
      // The holder has a starter of its own, perhaps in another process that has yet to drive the row it just wrote. A
      // caller that asked for no drive gives it none: a second claim there would run the holder's body twice.
      if (input.deferDrive === true && Option.isSome(holder)) return summary(yield* load(holder.value))
      // A run started as a child (`parentRunId`) can settle on this very drive, and its parent parks on a `child` wait:
      // this is the one settle path outside `exclusiveAdvance`, so it notifies the parent here, after the child's lock.
      const target = Option.getOrElse(holder, () => runId)
      const leaver = yield* leaverOf(target)
      if (leaver !== undefined) return yield* followElsewhere(target, leaver)
      const driven = kick(target).pipe(Effect.ensuring(Effect.sync(() => options.drivers.starting.delete(target))))
      const settled = yield* followHeld(yield* driven)
      yield* notifyParent(settled)

      return settled
    }).pipe(Effect.withSpan('run start', { attributes: { kind: input.kind } }))

  const fence = (input: { readonly runId: string; readonly epoch: number }) =>
    Effect.andThen(
      load(input.runId),
      Effect.map(journal.fence(input), held => ({ held })),
    )

  const lease = (runId: string) =>
    Effect.map(load(runId), row => ({ runId: row.run_id, state: row.state, epoch: row.epoch, owner: row.owner, leaseUntil: row.lease_until }))

  const get = (runId: string) =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      const activities = yield* journal.activities(runId)

      const detail: RunDetail = {
        ...(yield* withSlotReason(summary(row))),
        input: row.input,
        output: row.output,
        pin: pinOf(row),
        redrives: row.redrives,
        activities: activities.map(entry => ({ name: entry.name, committedAt: entry.committed_at })),
      }

      return detail
    })

  /** One `wake` signal per wait: the first of the deadline and the event wins, a redelivery records nothing. */
  const recordWake = (
    wait: { readonly runId: string; readonly key: string },
    payload: { readonly by: string; readonly reason: 'timer' | 'event' | 'child'; readonly data?: typeof Schema.Json.Type; readonly person?: true },
  ) =>
    journal.recordSignal({
      runId: wait.runId,
      signalId: `wake:${wait.key}`,
      kind: 'wake',
      payload: { key: wait.key, ...payload },
    })

  /** Drives the woken run until it rests or ends, then tells whoever follows runs of where it stopped. */
  const driveWake = (wait: { readonly runId: string; readonly key: string }, recorded: boolean) =>
    Effect.gen(function* () {
      const run = yield* kick(wait.runId)
      yield* announceRested(wait.runId)

      const delivery: SignalDelivery = { runId: wait.runId, key: wait.key, recorded, state: run.state }
      return delivery
    })

  const wakeWait = (
    wait: { readonly runId: string; readonly key: string },
    payload: { readonly by: string; readonly reason: 'timer' | 'event' | 'child'; readonly data?: typeof Schema.Json.Type; readonly person?: true },
  ) => Effect.andThen(recordWake(wait, payload), recorded => driveWake(wait, recorded))

  /**
   * A parked run past its deadline is cancelled: one fire across processes, through the usual cancel signal.
   *
   * The signal is recorded before the deadline is cleared, on purpose: a crash in between leaves the deadline set, so
   * the next tick fires again and the signal id `cancel` makes that idempotent; a crash after the expiry leaves a
   * pending signal that recovery applies (B2 of the crash-window inventory).
   */
  const timeOutParked = (run: { readonly run_id: string; readonly timeout_millis: number | null }) =>
    Effect.gen(function* () {
      yield* journal.recordSignal({
        runId: run.run_id,
        signalId: 'cancel',
        kind: 'cancel',
        payload: { key: null, by: timerParticipant.id, as: 'timeout', reason: timeoutReason(run.timeout_millis) },
      })
      if (!(yield* journal.expireDeadline(run.run_id))) return
      // The deadline is cleared before the loop sleeps again, so it fires once; its drive forks off the loop.
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          yield* kick(run.run_id)
          yield* announceRested(run.run_id)
        }).pipe(
          Effect.catchCause(cause =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning(`run ${run.run_id} timed out but could not be stopped; stop it with \`notre runs cancel ${run.run_id}\``, cause),
          ),
        ),
      )
    }).pipe(
      Effect.withSpan('run timeout', { attributes: { runId: run.run_id } }),
      Effect.catchCause(cause =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(`run ${run.run_id} timed out but could not be stopped; stop it with \`notre runs cancel ${run.run_id}\``, cause),
      ),
    )

  const signal = (input: typeof runsSignal.input.Type) =>
    Effect.gen(function* () {
      const by = yield* caller
      const person = (yield* callerIsPerson) ? { person: true as const } : {}
      const waits = yield* journal.waitingFor({ event: input.event, runId: input.runId })
      const delivered = yield* Effect.forEach(waits, wait =>
        wakeWait(
          { runId: wait.run_id, key: wait.key },
          input.data === undefined ? { by, reason: 'event', ...person } : { by, reason: 'event', data: input.data, ...person },
        ),
      )
      if (delivered.length > 0 || input.runId === undefined) return { delivered }

      return { delivered: yield* latch({ runId: input.runId, event: input.event, by, data: input.data }) }
    }).pipe(Effect.withSpan('runs signal', { attributes: { event: input.event } }))

  /**
   * An event named for one open run that is not parked on it yet (a plan still on an earlier step) is latched, so its
   * next wait for the event takes it instead of the event being lost. The wait may have parked since the first look: the
   * latch is taken back and delivered here then, and whichever side deletes it delivers it once.
   */
  const latch = (input: { readonly runId: string; readonly event: string; readonly by: string; readonly data: typeof Schema.Json.Type | undefined }) =>
    Effect.gen(function* () {
      const row = yield* journal.loadRun(input.runId)
      if (Option.isNone(row) || RunStates.isTerminal(row.value.state)) return []
      const recorded = yield* journal.latchEvent(input)
      const parked = yield* journal.waitingFor({ event: input.event, runId: input.runId })
      const taken = parked.length > 0 ? yield* journal.takeLatchedEvent(input) : Option.none()
      if (Option.isSome(taken))
        return yield* Effect.forEach(parked, wait =>
          wakeWait(
            { runId: wait.run_id, key: wait.key },
            taken.value.data === null ? { by: taken.value.by, reason: 'event' } : { by: taken.value.by, reason: 'event', data: taken.value.data },
          ),
        )
      const delivery: SignalDelivery = { runId: input.runId, key: `latched:${input.event}`, recorded, state: row.value.state }

      return [delivery]
    })

  /**
   * The stall watchdog: claims a running run nothing heard of past its lease (its drive is hung, not gone), ends an
   * in-process drive, and fails the run as stalled so its exclusive slot is free for the next pass.
   */
  const settleStalled = (runId: string, reason: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const claimed = yield* claim({ runId, owner, leaseMillis, respectLease: false })
      if (Option.isNone(claimed)) return
      const epoch = claimed.value
      yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
      const row = yield* load(runId)
      const cursor = makeCursor(row, epoch, kernel)
      // The drive ends after the run failed: it then reads that nobody continues the run, and stops its process.
      yield* Effect.gen(function* () {
        yield* cursor.drain
        if (cursor.view().state === 'running') yield* cursor.transition({ type: 'fail', reason })
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            const drive = options.drivers.forceStops.get(runId)
            return drive === undefined ? Effect.void : Deferred.succeed(drive, undefined)
          }),
        ),
      )
      const settled = yield* load(runId)
      yield* afterSettled(settled, epoch, pinOf(row))
      yield* settlePin(settled)
      yield* notifyParent(summary(settled))
      yield* announceRested(runId)
    }).pipe(Effect.scoped)

  /**
   * The timer fiber: fires every due wait, then sleeps until the next deadline (or `timerPollInterval`, to see waits
   * another process parked). A new wait in this process wakes it at once. Driven by `Clock`, so tests move time with
   * `TestClock`; the poll interval only bounds how late another process's wait can fire here.
   */
  /**
   * Dogfooding F10: a run pinned to plugins that changed fails every timer fire with `PlanDrift`, so every later command
   * printed a warning with a stack. It is reported once per process to health (the inbox hears of it once), with the
   * recovery; without the health plugin, one line without a stack. Once the run reaches a terminal state the row
   * recovers, like every other background-failure check.
   */
  const driftProblem = (runId: string) => `run ${runId} waits on plugins that changed since it started (PlanDrift), so its timer cannot wake it`
  const driftHint = (runId: string) =>
    `resume it on the current plugins with \`notre runs resume ${runId} --re-pin\`, or cancel it with \`notre runs cancel ${runId}\``
  const driftPattern = /^run (.+) waits on plugins that changed since it started \(PlanDrift\), so its timer cannot wake it$/
  const driftRunIdOf = (problem: string) => driftPattern.exec(problem)?.[1]
  const ReportedHealth = Schema.Struct({
    entries: Schema.Array(Schema.Struct({ source: Schema.String, problem: Schema.String, state: Schema.String })),
  })
  const decodeReportedHealth = Schema.decodeUnknownOption(ReportedHealth)
  const reportedDrift = new Set<string>()
  let scannedDrift = false
  const recoverTerminalDrifts = Effect.gen(function* () {
    const candidates = new Set(reportedDrift)
    if (!scannedDrift) {
      const kernel = yield* Kernel
      const operation = yield* Effect.option(kernel.operation('health.list'))
      if (Option.isNone(operation)) scannedDrift = true
      if (Option.isSome(operation)) {
        const listed = yield* kernel.invokeEncoded('health.list', { source: 'runs.timer', limit: 1_000 }).pipe(Effect.option)
        const decoded = Option.flatMap(listed, value => decodeReportedHealth(value))
        if (Option.isSome(decoded)) {
          for (const entry of decoded.value.entries) {
            if (entry.source !== 'runs.timer' || entry.state !== 'failing') continue
            const runId = driftRunIdOf(entry.problem)
            if (runId !== undefined) candidates.add(runId)
          }
          scannedDrift = true
        }
      }
    }
    yield* Effect.forEach(
      candidates,
      runId =>
        Effect.gen(function* () {
          const row = yield* journal.loadRun(runId)
          if (Option.isSome(row) && !RunStates.isTerminal(row.value.state)) {
            reportedDrift.add(runId)
            return
          }
          reportedDrift.delete(runId)
          yield* Housekeeping.reportHealth({
            source: 'runs.timer',
            problem: driftProblem(runId),
            hint: driftHint(runId),
            status: 'recovered',
          })
        }),
      { concurrency: 'unbounded', discard: true },
    )
  }).pipe(Effect.catchCause(cause => Effect.logWarning('runs: recovering stale PlanDrift health rows failed; the next tick retries', cause)))
  const timerFailed = (wait: { readonly run_id: string; readonly key: string }, cause: Cause.Cause<unknown>) => {
    const error = Cause.squash(cause)
    if (!(typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'PlanDrift'))
      return Effect.logWarning(`timer wait ${wait.key} of run ${wait.run_id} failed to wake it; inspect it with runs.get`, cause)
    if (reportedDrift.has(wait.run_id)) return Effect.void
    reportedDrift.add(wait.run_id)
    return Housekeeping.reportHealth({
      source: 'runs.timer',
      problem: driftProblem(wait.run_id),
      hint: driftHint(wait.run_id),
      status: 'failed',
    })
  }

  /** Drives a run its driver left: a live approval wait is asked again, any other goes on from its journal. */
  const driveLeft = (row: RunRow) => (asksLive(row) ? Effect.asVoid(askAgain(row.run_id)) : Effect.asVoid(takeBack(row)))

  /**
   * A run whose driving process ended while this one runs: its lease lapsed after this process booted, or its drive
   * released the lease without settling it, so no boot recovery saw it. A `queued` run whose starter ended before it drove
   * it is one too: left alone it holds its exclusive key, and every later start joins a run nobody drives. A runtime that
   * owns recovery resumes it (the recovery watch's leases first, once their deadline and grace passed); any other leaves
   * it to the live server or the next boot instead of failing it. A run that died while its request was open (a terminal
   * killed before the person answered) asks again the same way.
   */
  const settleLapsed = (now: number) =>
    Effect.gen(function* () {
      if (!options.recoversRuns || options.drivers.handingOver) return
      const since = options.drivers.bootedAt ?? now
      const lapsed = yield* journal.lapsedRuns({ since, at: now, graceMillis: leaseMillis, limit: 100 })
      const leftToRecovery = (runId: string) => {
        const awaiting = options.drivers.awaitingRecovery.get(runId)
        if (awaiting === undefined) return false
        if (now < awaiting.settleAfter) return true
        if (!awaiting.rearmed) {
          options.drivers.awaitingRecovery.set(runId, { settleAfter: now + recoveryGraceMillis, rearmed: true })
          return true
        }
        options.drivers.awaitingRecovery.delete(runId)
        return false
      }
      yield* Effect.forEach(
        lapsed.filter(
          row =>
            !options.drivers.recovering.has(row.run_id) &&
            !leftToRecovery(row.run_id) &&
            !RunSlots.isWaiting({ line: options.drivers.slots, runId: row.run_id }),
        ),
        row =>
          Effect.forkScoped(
            takeBack(row).pipe(
              Effect.catchCause(cause =>
                Effect.logWarning(`run ${row.run_id} lost its driver and could not be resumed; run it again with \`notre runs resume ${row.run_id}\``, cause),
              ),
            ),
          ),
        { concurrency: 8, discard: true },
      )
      const unasked = yield* journal.lapsedAsks({ since, at: now, limit: 100 })
      yield* Effect.forEach(
        unasked,
        runId =>
          Effect.forkScoped(
            askAgain(runId).pipe(
              Effect.catchCause(cause =>
                Effect.logWarning(`run ${runId} lost its driver while it waited for an answer; answer it with \`notre runs approve ${runId}\``, cause),
              ),
            ),
          ),
        { discard: true },
      )
    })

  /**
   * A held run whose settings check failed, made again: drives it exactly like the call that was refused would have. The
   * claim settles who drives it, so a run that moved on meanwhile is left alone.
   */
  const checkHeldAgain = (row: RunRow) =>
    Effect.gen(function* () {
      if (row.state === 'queued') return yield* Effect.andThen(kick(row.run_id), announceRested(row.run_id))
      if (row.state === 'running') return yield* Effect.asVoid(takeBack(row))
      if ((yield* journal.pendingSignals(row.run_id)).length > 0) return yield* Effect.andThen(driveParked(row), announceRested(row.run_id))
      if (RunLifecycle.read(row.snapshot).pendingApproval?.live !== true) {
        yield* journal.releaseHold(row.run_id)
        return yield* tellHoldOver(row.run_id)
      }
      yield* askAgain(row.run_id)
    }).pipe(
      Effect.withSpan('run check settings again', { attributes: { runId: row.run_id } }),
      Effect.catchCause(cause => Effect.logWarning(`run ${row.run_id} could not be driven; run it again with \`notre runs resume ${row.run_id}\``, cause)),
    )

  /**
   * The server's own look at a held run that is due. A turn whose settings turn out to apply here now waits for a slot like
   * any other, so its hold ends first: kept, the turn would go on naming the settings instead of its place in the line.
   */
  const lookAtHeld = (row: RunRow) =>
    Effect.gen(function* () {
      const needsSlot = row.state === 'queued' && options.drivers.slots.limit !== undefined && (yield* turnKinds).includes(row.kind)
      if (needsSlot && (yield* heldBack(row, options.differs)) === undefined) {
        yield* journal.releaseHold(row.run_id)
        yield* tellHoldOver(row.run_id)
      }
    }).pipe(
      Effect.catchCause(cause => Effect.logWarning(`run ${row.run_id} still shows why it was held; its next start clears that`, cause)),
      Effect.andThen(checkHeldAgain(row)),
    )

  /** A project was trusted: the runs that waited for it are checked again at once, here or by the server that looks after them. */
  const projectTrusted = Effect.andThen(journal.checkUntrustedAgain, PubSub.publish(options.timers, undefined)).pipe(
    Effect.catchCause(cause =>
      Effect.logWarning('the turns that waited for this project could not be checked again; run each with `notre runs resume <run>`', cause),
    ),
  )

  /**
   * Drives a held run here, tried again while the server has it for a moment: each time it looks at the run it takes a
   * place for it until it has read the settings, and a process that asks just then is told that the run is gone. A claim
   * ends the hold; a refusal by this process's own settings leaves no next check. The tries last about two leases, so a
   * place kept by a server that died has lapsed.
   */
  const takeTurn = (runId: string) =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      if (row.held_back === null) return true
      yield* checkHeldAgain(row)
      const after = yield* load(runId)

      return after.held_back === null || after.held_again_at === null
    }).pipe(
      Effect.repeat({ schedule: Schedule.max([Schedule.exponential(Duration.millis(leaseMillis / 64)), Schedule.recurs(7)]), until: taken => taken }),
      Effect.flatMap(taken => (taken ? Effect.void : Effect.logWarning(`run ${runId} was not free to take; the server starts it again at its next check`))),
    )

  /**
   * `runs.hostHeld`: asks the trust and the installation's limit itself, because `notre ops run` and a client with the
   * owner's credential reach every operation by its id, past the checks of `claimToDrive`.
   */
  const hostHeld = (input: typeof runsHostHeld.input.Type) =>
    Effect.gen(function* () {
      if (options.hostHeld === undefined || options.hostedRuns === 0 || !(yield* options.trusted(input.project))) return { outcome: 'noHost' as const }

      return yield* options.hostHeld({ ...input, limit: Math.min(input.limit, options.hostedRuns) })
    })

  /**
   * `runs.takeHeld`: a process a server started in the run's own project drives it, exactly as the server would have. Its
   * settings were read by this boot; the trust they rest on is asked again, because a person can withdraw it meanwhile.
   * It answers once nothing is driven here any more: a subagent the turn started runs here too, and one started in the
   * instant between two reads is the server's to find.
   */
  const takeHeld = (runId: string) =>
    Effect.gen(function* () {
      yield* ownRun(runId)
      const row = yield* load(runId)
      const undo = RunStates.isTerminal(row.state)
      if (undo ? row.compensation !== 'pending' && row.compensation !== 'running' : row.held_back === null) return
      if (options.bootedIn === null || !(yield* options.trusted(options.bootedIn)))
        return yield* Effect.logWarning(`run ${runId} stays held: ${options.bootedIn ?? 'this folder'} is not a trusted project`)
      if (!undo) return yield* takeTurn(runId)
      yield* compensateRun(runId, { rePin: false, respectLease: true }).pipe(
        Effect.catchCause(cause =>
          Effect.logWarning(`the steps of run ${runId} could not be undone; undo them with \`notre runs compensate ${runId} --yes\``, cause),
        ),
      )
    }).pipe(
      Effect.andThen(driving().pipe(Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: ({ runIds }) => runIds.length === 0 }))),
      Effect.catchCause(cause => Effect.logWarning(`run ${runId} could not be driven here; run it with \`notre runs resume ${runId}\``, cause)),
      withInvocation({ participant: timerParticipant, scope: {}, correlationId: 'runs:held' }),
      Effect.withSpan('run take held', { attributes: { runId } }),
    )

  const waitId = (wait: { readonly run_id: string; readonly key: string }) => `${wait.run_id} ${wait.key}`

  /** `runs.takeOver`: what the lapse sweep does for a run nobody drives, for the named runs and at once. */
  const takeOver = (input: typeof runsTakeOver.input.Type) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      if (input.runIds.length === 0) {
        const kinds = yield* (yield* Kernel).invoke(runsKinds, {})

        return { taken: [], leased: [], repins: kinds.filter(kind => kind.repinOnDrift === true).map(kind => kind.kind) }
      }
      const taken: Array<string> = []
      const leased: Array<string> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the caller's order is the order the runs take their slots in
      for (const runId of new Set(input.runIds)) {
        const found = yield* journal.loadRun(runId)
        if (Option.isNone(found)) continue
        const row = found.value
        const { state } = RunLifecycle.read(row.snapshot)
        if (state !== 'queued' && state !== 'running' && !asksLive(row)) continue
        if (row.lease_until !== null && row.lease_until > now) {
          if (row.owner !== owner) leased.push(runId)
          continue
        }
        // A recovery pass that found the other server's lease on it waits for that lease to end; it just did.
        options.drivers.awaitingRecovery.delete(runId)
        taken.push(runId)
        if (yield* hiddenThreadGone(row)) {
          yield* cancelHiddenRun(row).pipe(
            Effect.catchTag('RunNotFound', () => Effect.logInfo(`handed-over hidden run ${runId} vanished before it could be stopped`)),
            Effect.catchTag('RunStateConflict', error =>
              Effect.logInfo(`handed-over hidden run ${runId} changed state before it could be stopped: ${error.message}`),
            ),
            Effect.catchTag('StaleEpoch', () => Effect.logInfo(`handed-over hidden run ${runId} was resumed elsewhere before it could be stopped`)),
          )
          continue
        }
        yield* driveLeft(row).pipe(
          Effect.catchCause(cause =>
            Effect.logWarning(`run ${runId} was handed over and could not be resumed; run it again with \`notre runs resume ${runId}\``, cause),
          ),
          Effect.forkIn(options.scope),
        )
      }

      return { taken, leased }
    }).pipe(Effect.catchTag('JournalError', handoverError))

  const timerLoop = Effect.gen(function* () {
    /** Runs whose due wait did not move them, each with when it is tried again. */
    const stuckWaits = new Map<string, number>()
    /** Waits being woken now, by `waitId`, with their run: never fired twice while their run is woken or waits for a slot. */
    const waking = new Map<string, string>()
    /** Bounds the signal writes recorded together; the drive runs after the permit is back, bounded by the due reads (100 a tick) and the turn slots. */
    const permits = yield* Semaphore.make(8)
    const subscription = yield* PubSub.subscribe(options.timers)
    const ceiling = Duration.toMillis(Duration.fromInputUnsafe(timerPollInterval))
    /** Wakes one due wait off the loop, so its run's drive never holds up the other waits and deadlines. */
    const wakeDue = (wait: { readonly run_id: string; readonly key: string }) =>
      Effect.gen(function* () {
        const woken = { runId: wait.run_id, key: wait.key }
        yield* Effect.gen(function* () {
          const recorded = yield* permits.withPermits(1)(recordWake(woken, { by: timerParticipant.id, reason: 'timer' }))
          yield* driveWake(woken, recorded)
        }).pipe(
          Effect.withSpan('run timer fire', { attributes: { runId: wait.run_id, key: wait.key } }),
          Effect.catchCause(cause => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : timerFailed(wait, cause))),
        )
        const now = yield* Clock.currentTimeMillis
        // A wait that fired and is still due and open: its run was not driven here (held for its project's settings), or
        // the write failed. If this check fails too, treat it as open. Marked before the wake ends so waking it does not
        // spin; a wait recorded after this key (a new due date) is left to the next tick.
        const stuck = yield* journal.runWaits(wait.run_id).pipe(
          Effect.map(waits => waits.some(entry => entry.key === wait.key && entry.settled_at === null && entry.due_at !== null && entry.due_at <= now)),
          Effect.catchCause(cause =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.as(
                  Effect.logWarning(`timer wait ${wait.key} of run ${wait.run_id} could not be checked after its wake; trying it again later`, cause),
                  true,
                ),
          ),
        )
        if (stuck) stuckWaits.set(wait.run_id, now + ceiling)
      }).pipe(
        // A wait parked during the wake was published while this run was still out of the loop's reads: tell the loop
        // once the run is readable again.
        Effect.ensuring(
          Effect.gen(function* () {
            waking.delete(waitId(wait))
            yield* PubSub.publish(options.timers, undefined)
          }),
        ),
      )
    // The first tick does not sweep lapsed runs: everything a previous process left is boot recovery's (`runs.recover`),
    // and sweeping it here raced that pass for its lock, leaving the boot report saying nothing was stranded.
    let waited = false
    // The watchdogs count only the time the machine was awake; with both off nothing is sampled.
    const longestQuiet = Math.max(stallAfterMillis ?? 0, hungCallAfterMillis ?? 0)
    const awake = longestQuiet === 0 ? null : yield* AwakeTime.make({ longest: longestQuiet, poll: ceiling })
    const tick = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const waitsOn = () => [...[...stuckWaits].flatMap(([runId, until]) => (until > now ? [runId] : [])), ...waking.values()]
      const among = guest !== undefined && (yield* servers).length > 0 ? [...options.drivers.created] : undefined
      const next = yield* journal.nextDue({ except: waitsOn(), holds: heldRunsToCheck(among), among })
      // One read per tick: the earliest open deadline decides whether anything is due, when to sleep, and nothing else.
      const overdue = Option.match(next, { onNone: () => false, onSome: at => at <= now })
      const due = overdue ? yield* journal.dueWaits({ now, limit: 100, except: waitsOn(), among }) : []
      yield* Effect.forEach(
        due,
        wait => {
          const id = waitId(wait)
          if (waking.has(id)) return Effect.void
          waking.set(id, wait.run_id)
          return Effect.forkScoped(wakeDue(wait))
        },
        { discard: true },
      )
      for (const [runId, until] of stuckWaits) if (until <= now) stuckWaits.delete(runId)
      const holds = overdue ? yield* journal.takeDueHolds({ now, limit: 100, only: heldRunsToCheck(among) }) : []
      yield* Effect.forEach(holds, row => Effect.forkScoped(lookAtHeld(row)), { discard: true })
      const expired = overdue ? yield* journal.dueDeadlines({ now, limit: 100, among }) : []
      yield* Effect.forEach(expired, run => timeOutParked(run), { concurrency: 8, discard: true })
      if (waited && among === undefined) yield* settleLapsed(now)
      if (awake !== null && stallAfterMillis !== null) {
        const stalled = yield* journal.stalledRuns({ before: yield* awake.before(stallAfterMillis), limit: 100, among })
        yield* Effect.forEach(
          stalled,
          ({ run_id: runId }) =>
            settleStalled(runId, stalledReason(runId, stallAfterMillis)).pipe(
              Effect.withSpan('run stall settle', { attributes: { runId } }),
              Effect.catchCause(cause =>
                Effect.logWarning(`run ${runId} looks stalled but could not be settled; stop it with \`notre runs cancel ${runId}\``, cause),
              ),
            ),
          { concurrency: 8, discard: true },
        )
      }
      if (awake !== null && hungCallAfterMillis !== null) {
        const hung = yield* journal.hungCalls({ before: yield* awake.before(hungCallAfterMillis), now, limit: 100, among })
        yield* Effect.forEach(
          hung,
          call =>
            settleStalled(call.run_id, hungCallReason({ runId: call.run_id, key: call.key, label: call.label, millis: hungCallAfterMillis })).pipe(
              Effect.withSpan('run hung call settle', { attributes: { runId: call.run_id, key: call.key } }),
              Effect.catchCause(cause =>
                Effect.logWarning(
                  `run ${call.run_id} has a hung call ${call.key} but could not be settled; stop it with \`notre runs cancel ${call.run_id} --force\``,
                  cause,
                ),
              ),
            ),
          { concurrency: 8, discard: true },
        )
      }
      if (due.length === 100 || expired.length === 100) return Option.none<number>()
      // Firing settles waits, so the earliest open deadline moved: re-read it (or keep the fresh one) and sleep until it.
      const after = overdue ? yield* journal.nextDue({ except: waitsOn(), holds: heldRunsToCheck(among), among }) : next

      return Option.some(Option.match(after, { onNone: () => ceiling, onSome: at => Math.max(0, Math.min(ceiling, at - now)) }))
    })
    // A tick that fails (a refused or locked journal read) is reported once and tried again after the poll interval:
    // ending the loop would leave every timer, deadline and stall sweep of this process dead until a restart.
    let tickFailing = false
    const tickProblem = 'the runs timer could not read the journal, so due timers, deadlines and stall checks wait'
    const tickHint = 'It tries again at every poll interval on its own; if it keeps failing, check the runs database with `notre doctor`.'
    while (true) {
      yield* recoverTerminalDrifts
      const delay = yield* tick.pipe(
        Effect.tap(() => {
          if (!tickFailing) return Effect.void
          tickFailing = false
          return Housekeeping.reportHealth({ source: 'runs.timer', problem: tickProblem, hint: tickHint, status: 'recovered' })
        }),
        Effect.catchCause(cause => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
          const report = tickFailing
            ? Effect.void
            : Housekeeping.reportHealth({ source: 'runs.timer', problem: tickProblem, hint: tickHint, status: 'failed', error: Cause.pretty(cause) })
          tickFailing = true
          return Effect.as(report, Option.some(ceiling))
        }),
      )
      if (Option.isNone(delay)) continue
      yield* Effect.raceFirst(PubSub.take(subscription), Effect.sleep(Duration.millis(delay.value)))
      waited = true
    }
  }).pipe(Effect.scoped, withInvocation({ participant: timerParticipant, scope: {}, correlationId: 'runs:timer' }))

  const recordOf = (runId: string) =>
    Effect.gen(function* () {
      const row = yield* load(runId)

      return RunRecords.build({
        runId: row.run_id,
        kind: row.kind,
        threadId: row.thread_id,
        createdAt: row.created_at,
        input: row.input,
        pin: pinOf(row),
        entries: yield* journal.records(runId),
      })
    })

  const diff = (input: { readonly a: string; readonly b: string }) =>
    Effect.map(Effect.all([recordOf(input.a), recordOf(input.b)]), ([a, b]) => RunRecords.diff(a, b))

  const replay = replayRun({ journal, load })

  /** The source run's committed steps in journal order, each with its journaled result. */
  const journaledSteps = (runId: string) =>
    Effect.gen(function* () {
      const order = journalOrder(yield* journal.runEvents(runId))
      const results = new Map((yield* journal.activities(runId)).map(entry => [entry.name, entry.result]))
      return yield* Effect.forEach(order, name => Effect.map(Effect.orDie(decodeJsonText(results.get(name) ?? 'null')), result => ({ name, result })))
    })

  const fork = (input: typeof runsFork.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const row = yield* load(input.runId)
      const steps = yield* journaledSteps(row.run_id)
      if (input.through > steps.length)
        return yield* conflict(
          row.run_id,
          RunLifecycle.read(row.snapshot).state,
          `run ${row.run_id} has ${steps.length} journaled steps; fork it through at most ${steps.length} (runs.replay lists them in order)`,
        )
      const kept = steps.slice(0, input.through)
      const forked = yield* kernel
        .invoke(runsForkInput, { runId: row.run_id, kind: row.kind, input: row.input, threadId: row.thread_id, kept, journal: steps })
        .pipe(
          Effect.catchTag('ResolutionError', error =>
            error.kind === 'MissingImpl' ? Effect.succeed({ input: row.input, threadId: row.thread_id }) : Effect.fail(error),
          ),
        )
      const runId = WallClock.randomId()
      const seed = Effect.andThen(
        journal.copySteps({ from: row.run_id, to: runId, names: kept.map(step => step.name) }),
        journal.putRecord({ runId, name: 'run:fork', data: { from: row.run_id, through: input.through } }),
      )
      const startInput: StartInput = { kind: row.kind, input: forked.input, runId }
      if (forked.threadId !== null) startInput.threadId = forked.threadId
      const run = yield* startSeeded(startInput, seed, row.project, row.hidden === 1)

      const result: RunForked = { run, from: row.run_id, through: input.through, threadId: forked.threadId }
      return result
    }).pipe(Effect.withSpan('run fork', { attributes: { runId: input.runId, through: input.through } }))

  const dayMillis = 86_400_000

  /** The run and every run under it. */
  const treeOf = (runId: string): Effect.Effect<ReadonlyArray<string>, JournalError> =>
    Effect.map(
      Effect.flatMap(journal.children(runId), children => Effect.forEach(children, child => treeOf(child.run_id))),
      below => [runId, ...below.flat()],
    )

  /** Top-level runs per archive segment: an agent turn's journal runs to megabytes, so a batch stays bounded in memory. */
  const archiveBatch = 50

  /** The run and its child runs, children first, each deleted under its lock. */
  const deleteTree = (runId: string): Effect.Effect<ReadonlyArray<string>, JournalError | StaleEpoch> =>
    Effect.gen(function* () {
      const children = yield* journal.children(runId)
      const removed = (yield* Effect.forEach(children, child => deleteTree(child.run_id))).flat()
      yield* exclusive(runId, journal.deleteRun(runId))

      return [...removed, runId]
    })

  const prune = (input: typeof runsPrune.input.Type) =>
    Effect.gen(function* () {
      const rows =
        input.runIds === undefined
          ? yield* journal.prunable({
              before: (yield* Clock.currentTimeMillis) - (input.olderThanDays ?? 30) * dayMillis,
              keepLatest: input.keepLatest ?? 0,
              limit: 1000,
            })
          : yield* Effect.forEach(input.runIds, load)
      for (const row of rows) {
        const state = RunLifecycle.read(row.snapshot).state
        if (!RunStates.isTerminal(state) || row.compensation === 'pending' || row.compensation === 'running')
          return yield* conflict(
            row.run_id,
            state,
            `run ${row.run_id} is ${state}${row.compensation === null ? '' : ` (saga ${row.compensation})`}; stop it or let its saga finish before pruning it`,
          )
      }
      if (rows.length > 0 && options.requireBackup) {
        const backup = yield* ensureRecentBackup({ maxAgeHours: 24 }).pipe(
          Effect.mapError(refused => new JournalError({ operation: 'prune', message: refused.message, hint: refused.hint })),
        )
        yield* Effect.logInfo(`runs prune: deleting ${rows.length} run(s), backed up in ${backup.archive}${backup.taken ? ' (taken now)' : ''}`)
      }
      const pruned: Array<string> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one archived batch at a time bounds memory and each segment
      for (let index = 0; index < rows.length; index += archiveBatch) {
        const batch = rows.slice(index, index + archiveBatch)
        const ids = (yield* Effect.forEach(batch, row => treeOf(row.run_id))).flat()
        const archived = Option.isSome(options.archive) ? yield* options.archive.value.archive(ids) : null
        if (archived !== null) yield* Effect.logInfo(`runs prune: archived ${ids.length} run(s) to ${archived.file}`)
        const removed = new Set((yield* Effect.forEach(batch, row => deleteTree(row.run_id))).flat())
        pruned.push(...removed)
        if (archived !== null && Option.isSome(options.archive)) yield* options.archive.value.rollup(archived.runs.filter(run => removed.has(run.run_id)))
      }

      return { pruned }
    }).pipe(Effect.withSpan('runs prune'))

  /** Settled runs per pass: each one is read whole and written as its own segment, so a pass stays bounded. */
  const freezeBatch = 1000

  const archiveSteps = (input: typeof runsArchiveSteps.input.Type) =>
    Effect.gen(function* () {
      // An in-memory journal has no directory beside it: its step results stay where they are.
      if (Option.isNone(options.archive)) return { runs: 0, steps: 0, bytes: 0, segmentBytes: 0 }
      const archive = options.archive.value
      const runIds = yield* archive.freezable({
        kind: input.kind ?? 'agent.turn',
        before: (yield* Clock.currentTimeMillis) - (input.olderThanDays ?? 7) * dayMillis,
        limit: freezeBatch,
      })
      if (input.apply !== true) return { runs: runIds.length, ...(yield* archive.measureSteps(runIds)), segmentBytes: 0 }
      if (runIds.length > 0 && options.requireBackup) {
        const backup = yield* ensureRecentBackup({ maxAgeHours: 24 }).pipe(
          Effect.mapError(refused => new JournalError({ operation: 'archiveSteps', message: refused.message, hint: refused.hint })),
        )
        yield* Effect.logInfo(`runs: moving the step results of ${runIds.length} run(s), backed up in ${backup.archive}${backup.taken ? ' (taken now)' : ''}`)
      }
      const frozen = (yield* Effect.forEach(runIds, runId => exclusive(runId, archive.freezeSteps(runId)))).filter(each => each !== null)

      return {
        runs: frozen.length,
        steps: frozen.reduce((sum, each) => sum + each.steps, 0),
        bytes: frozen.reduce((sum, each) => sum + each.bytes, 0),
        segmentBytes: frozen.reduce((sum, each) => sum + each.segmentBytes, 0),
      }
    }).pipe(Effect.withSpan('runs archive steps'))

  /**
   * The one run kind a queue may reconcile by itself, and the service id that owns it: `integrations.batch`, started by
   * the integration queue's pump as `service:integrations`. A run of any other kind, thread or project is refused, so this
   * operation can never adopt work a caller happened to name.
   */
  const ownedRunKind = 'integrations.batch'
  const ownedService = 'service:integrations'

  /**
   * `runs.reconcile`: exactly one stranded run, resumed for the queue that owns it. A live lease is answered, never
   * stolen (recovery's rule), the redrive cap bounds it like a restart, and it re-pins nothing. It settles nothing itself:
   * the owner reads the run's terminal output and settles its own row, so one landing never settles twice.
   */
  const reconcile = (input: typeof runsReconcile.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const row = yield* load(input.runId)
      const refused =
        row.kind === ownedRunKind && invocation.participant.id === ownedService && row.thread_id === input.thread && row.project === input.project
          ? undefined
          : new OperationDenied({
              operationId: runsReconcile.id,
              by: 'queue-owner',
              reason: `run ${input.runId} is not this caller's to reconcile: it reconciles a ${ownedRunKind} run, started by ${ownedService}, on the thread and project it recorded (run ${row.kind} of thread ${row.thread_id ?? 'none'} in ${row.project ?? 'no project'})`,
              hint: `Only the queue that started the run recovers it. Read the run with \`notre runs get ${input.runId}\`, or resume it yourself with \`notre runs resume ${input.runId}\`.`,
            })
      if (refused !== undefined) return yield* refused
      const state = RunLifecycle.read(row.snapshot).state
      if (RunLifecycle.isFinal(state)) return { _tag: 'settled' as const, run: summary(row) }
      const result = yield* resumeStranded(row)

      if (Option.isNone(result)) return { _tag: 'leased' as const, runId: row.run_id, owner: row.owner ?? 'this process', until: row.lease_until ?? 0 }
      const advanced = result.value
      if (advanced._tag === 'Advanced') return { _tag: 'resumed' as const, run: advanced.run }
      if (advanced._tag === 'Capped') return { _tag: 'capped' as const, run: advanced.run }
      if (advanced._tag === 'Held') return yield* refusedHere(row, advanced.held)

      return { _tag: 'leased' as const, runId: row.run_id, owner: advanced.owner, until: advanced.until }
    }).pipe(Effect.withSpan('run reconcile', { attributes: { runId: input.runId } }))

  return {
    senderGuard,
    drive,
    driveAgain,
    hostHeld,
    takeHeld,
    kick,
    projectTrusted,
    withSlotReasons,
    takeLeft,
    forceStop,
    answer,
    boundTo,
    watch,
    recover,
    reconcile,
    driving,
    handover,
    handedOver,
    takeOver,
    start,
    get,
    lease,
    fence,
    load,
    caller,
    stopper,
    signal,
    timerLoop,
    compensateRun,
    skip,
    childrenOf,
    timeline,
    recordOf,
    diff,
    replay,
    fork,
    prune,
    archiveSteps,
  }
}

export interface RunsOptions {
  /** How often `runs.watch` re-reads the journal for events other processes wrote; this process's writes wake it at once. */
  readonly pollInterval?: Duration.Input
  /**
   * How often the timer fiber re-reads the journal for waits another process parked (a wait parked here wakes it at
   * once, and a known deadline is slept until exactly). Longer than `pollInterval` on purpose: a late cross-process
   * timer only delays a wake, while the poll cost is paid on every idle tick.
   */
  readonly timerPollInterval?: Duration.Input
  /**
   * How long a claim stays this process's without a heartbeat (milliseconds, default 15 000). Recovery in another
   * process skips a run whose lease is live and takes it once it lapsed, so after a crash a run waits at most this long.
   */
  readonly lease?: number
  /** How often a driving process extends its lease (milliseconds, default 5000). Keep it well under `lease`. */
  readonly heartbeat?: number
  /**
   * How many restarts may redrive one run (default 3). The count lives in the run's row, so it survives the restart that
   * would otherwise retry forever: past the cap recovery fails the run with the command that starts it again by hand.
   */
  readonly maxRedrives?: number
  /**
   * How many agent turns (runs of a kind `agent.run` starts) run at once in the installation; unset is no cap. A turn
   * over it stays `queued` with its place in the installation's line, and starts when a slot frees: marked threads
   * (`goesFirst`) first, then oldest first.
   */
  readonly maxRunningTurns?: number
  /** Whether a thread is marked to go first in that line. The plugin's entry reads it from the thread's settings; absent, no thread is. */
  readonly goesFirst?: (threadId: string) => Effect.Effect<boolean, never, Kernel>
  /**
   * How many turns a server lets run at once in processes of their own projects, for trusted projects whose settings it
   * does not apply (default 4, 0 is off). Without it such a run waits for a person to start it there.
   */
  readonly hostedRuns?: number
  /**
   * Stall watchdog (milliseconds): a running run with no run update or progress event for this long is failed as
   * stalled, freeing its exclusive slot so the next pass is not blocked. Unset by default: no watchdog runs.
   */
  readonly stallAfterMillis?: number
  /**
   * Hung-call watchdog (milliseconds, default 30 min, 0 is off): a running run whose tool call got no result while it
   * reported nothing else for this long is failed as stalled, with the call in its reason, so its coordinator learns.
   */
  readonly hungCallAfterMillis?: number
  /**
   * Run records (default on): the plugin set when a run starts and what each step records (`StepRecords.record`), read
   * with `runs.record` and `runs.diffRecords` and checked by `runs.replay`. Measured +0.5 ms per step (337 → 836 µs,
   * `node plugins/runs/bench/records.ts 200`, Apple M4, load ≈ 68), against seconds per model call; off stores nothing.
   */
  readonly records?: boolean
  /**
   * Prune settled runs daily (first sweep a minute after boot) through `runs.prune`. Off by default: nothing is deleted
   * unless asked, and no fiber runs.
   */
  readonly retention?: RunsRetention
  /**
   * A prune deletes only behind a verified backup younger than a day (`installation.recentBackup`), reused or taken
   * first, and refuses without one. Default false; an installation turns it on.
   */
  readonly requireBackup?: boolean
  /**
   * Measure the run journal daily and warn in the inbox (through `health.report`, once per `warnEvery`) when it passes
   * a threshold. On by default; `false` turns it off.
   */
  readonly storageWarning?: RunsStorageWarning | false
  /**
   * Store each distinct plugin and tool list once instead of in every run. Default false: a build from before migration
   * `031-run-shared-values` cannot read a run whose list was moved.
   */
  readonly shareLists?: boolean
  /**
   * The jobs a composition supplies beside this plugin's own (`runs.elsewhere` with `probe`): the runtime builds one per
   * paired server and enrolled machine, deferred and carrying their private host group. Absent, a check covers only the
   * threads this installation holds, and never spends a stored bearer.
   */
  readonly probes?: ElsewhereProbes
  /** The one scan's budgets, so a composition or a test can bound it: 4 host groups at once, 2 s per host, 5 s in all by default. */
  readonly elsewhereProbe?: ElsewhereProbeBudgets
  readonly version?: string
}

/** `runs.storeLists`: a short pause, because someone waits for the answer. */
const storeLists = (options: { readonly sql: SqlClient.SqlClient; readonly form: ListForm; readonly input: typeof runsStoreLists.input.Type }) =>
  Effect.gen(function* () {
    const budget = Duration.millis(options.input.budgetMillis ?? 30_000)
    const rewritten = options.input.apply === true ? yield* keepLists(options.form, { pause: '10 millis', budget }) : 0
    const { form, recordsLeft, runsLeft } = yield* listStorage

    return { form, finished: form === options.form && recordsLeft === 0 && runsLeft === 0, rewritten, recordsLeft, runsLeft }
  }).pipe(
    Effect.provideService(SqlClient.SqlClient, options.sql),
    Effect.mapError(
      cause =>
        new JournalError({
          operation: 'storeLists',
          message: cause.message,
          hint: 'Run it again: it goes on from the last step, and runs read the same meanwhile.',
        }),
    ),
  )

/** The durable runs engine. Its setup needs a `SqlClient` (see `@notrecode/storage`) and migrates its own tables. */
export const runsPlugin = (options: RunsOptions = {}) => {
  const parkedPins: ParkedPins = new Map()
  return definePlugin({
    id: 'runs',
    version: options.version ?? '0.2.0',
    operations: [
      runsStart,
      runsResume,
      runsRetry,
      runsPause,
      runsCancel,
      runsApprove,
      runsReject,
      runsDecideMany,
      runsGet,
      runsLease,
      runsFence,
      runsList,
      runsWatch,
      runsKinds,
      runsRecover,
      runsReconcile,
      runsDriving,
      runsHostHeld,
      runsTakeHeld,
      runsHandover,
      runsCountByKind,
      runsPool,
      runsChangedSince,
      runsRested,
      runsHandedOver,
      runsTakeOver,
      runsSignal,
      runsCompensate,
      runsSkip,
      runsChildren,
      runsTimeline,
      runsRecord,
      runsDiffRecords,
      runsReplay,
      runsFork,
      runsForkInput,
      runsPrune,
      runsArchiveSteps,
      runsCompactDatabase,
      runsReclaimSpace,
      runsStoreLists,
      runsStorage,
      runsSimulate,
      runsElsewhere,
      runsStatusLines,
      runsWatchLifecycle,
      runsElsewhereLines,
      runsDrive,
      runsBody,
      runsRelease,
      runsAsked,
    ],
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'runs', migrations })
      const wake = yield* PubSub.sliding<void>(1)
      const tail = makeEventTail()
      const archive = yield* makeRunArchive()
      const signalled = yield* PubSub.sliding<void>(1)
      const stored = yield* makeJournal({
        onEvent: Effect.andThen(tail.moved, Effect.asVoid(PubSub.publish(wake, undefined))),
        onSignal: Effect.asVoid(PubSub.publish(signalled, undefined)),
      })
      // Every reader goes through this: a fork, replay or inspect of a run whose step results moved restores them first.
      const journal = Option.match(archive, { onNone: () => stored, onSome: cold => cold.thawing(stored) })
      const timers = yield* PubSub.sliding<void>(1)
      const database = yield* SqlClient.SqlClient
      const drivers = driversOf(database)
      drivers.bootedAt ??= yield* Clock.currentTimeMillis
      yield* RunSlots.setLimit({ line: drivers.slots, limit: options.maxRunningTurns })
      const lifetime = yield* HostLifetime
      const recoversRuns = lifetime.recoverRuns !== false
      // A host without a bus (a worker) shares its journal with no other process.
      const bus = Option.getOrUndefined(yield* Effect.serviceOption(EventBus))
      const host = yield* Host
      const takes = lifetime.takesRuns === true && recoversRuns && bus !== undefined
      const driving = Option.getOrUndefined(yield* Effect.serviceOption(DrivingSettings))
      const differs = (project: string) => (driving === undefined ? Effect.succeed(undefined) : driving.differs({ project }))
      const seenTakers = Effect.flatMap(Clock.currentTimeMillis, now => journal.takers(now - takerSeenWithinMillis))
      const servers = Effect.gen(function* () {
        const seen = yield* seenTakers
        const live = yield* Effect.filter(seen, taker => host.isAlive(taker.pid))

        return live.map((taker): LiveServer => ({
          differs: project => (driving === undefined ? Effect.succeed(undefined) : driving.differs({ project, applied: taker.settings })),
          pin: taker.pin,
        }))
      })
      const differsAt = (server: { readonly project: string; readonly pid: number }) =>
        Effect.gen(function* () {
          if (driving === undefined) return undefined
          const live = yield* seenTakers
          const said = live.filter(taker => taker.pid === server.pid).map(taker => taker.settings)
          const answers = yield* Effect.forEach(said.length === 0 ? [null] : said, applied => driving.differs({ project: server.project, applied }))

          return answers.includes(undefined) ? undefined : answers[0]
        })
      const toServer = bus === undefined ? undefined : (run: LeftToServer) => bus.publish(leftToServer, run)
      // Asked once: a process that leaves its runs lives for a call or for the turn that started it.
      // What each live server says to a run of this command's project: nothing when it takes it, else why it does not.
      const refusals =
        lifetime.takesRuns === false && toServer !== undefined
          ? yield* Effect.forEach(yield* servers, there =>
              driving === undefined || driving.project === null ? Effect.succeed(undefined) : there.differs(driving.project),
            )
          : []
      const besideServer = refusals.includes(undefined)
      const difference = besideServer ? undefined : refusals[0]
      const project = driving?.project ?? null
      const notTaken = difference === undefined || project === null ? undefined : { project, difference }
      const leave = besideServer ? toServer : undefined
      const guest = lifetime.takesRuns === undefined && toServer !== undefined ? { leave: toServer } : undefined
      /**
       * Why this caller may not start `kind`, or `undefined` when it may. A caller that reached this kernel through a
       * server starts a kind only when its grant covers that kind's declared start operation: `runs.start` (and
       * `runs.fork`, `runs.resume`, `runs.retry`, `runChild`) is not a blank cheque for the kinds that spend the owner's
       * model accounts or machines. A kind that declares none is refused (fail closed). A local caller carries no grant and
       * is unrestricted. An owner-only kind is refused to every caller whose chain is not rooted at the owner, whatever its
       * grant: the owner's own trigger, agent or delegated subagent passes, a grant, a guest or a peer does not.
       */
      const startRefusal = (kind: string) =>
        Effect.gen(function* () {
          const grant = yield* CallerGrant
          const owner = yield* callerRootedAtOwner
          // The person at the keyboard: nothing to check, so the fast path pays no lookup.
          if (grant === undefined && owner) return undefined
          const kernel = yield* Kernel
          const listed = yield* Effect.result(kernel.invoke(runsKinds, {}))

          // Not every gated operation repeats this lookup in its implementation: an unreadable registry is a refusal.
          if (listed._tag === 'Failure')
            return {
              _tag: 'Unreadable',
              source: 'the run kinds',
              cause: listed.failure._tag === 'OperationDenied' ? listed.failure.reason : listed.failure.message,
            } as const
          const entry = listed.success.find(candidate => candidate.kind === kind)
          // An unknown kind is the implementation's to report (`UnknownRunKind`), not a grant refusal.
          if (entry === undefined) return undefined
          if (entry.ownerOnly === true && !owner) return { _tag: 'OwnerOnly' } as const
          if (grant === undefined) return undefined
          // `null` is the explicit "any exposed caller may start this"; a missing declaration is refused, so a new kind
          // never becomes public by forgetting to say what it costs.
          if (entry.startOperation === null) return undefined
          if (entry.startOperation === undefined) return { _tag: 'Undeclared' } as const
          return grant.has(entry.startOperation) ? undefined : ({ _tag: 'Missing', startOperation: entry.startOperation } as const)
        })
      /**
       * The same check for a run already named: `runs.resume` and `runs.retry` re-drive an existing run, so they spend
       * whatever its kind spends. `runs.start` is in `@default`, so without this a plain client token or a paired device
       * could resume a parked agent turn the owner started and spend their model accounts through it.
       */
      const startRefusalOfRun = (runId: string) =>
        Effect.gen(function* () {
          // The person at the keyboard: no lookup at all, so the fast path pays nothing.
          if ((yield* CallerGrant) === undefined && (yield* callerRootedAtOwner)) return undefined
          const loaded = yield* Effect.result(journal.loadRun(runId))
          if (loaded._tag === 'Failure')
            return { kind: undefined, refusal: { _tag: 'Unreadable', source: `run ${runId}`, cause: loaded.failure.message } } as const
          // An unknown run is the implementation's to report (`RunNotFound`), not a denial about the kind.
          if (Option.isNone(loaded.success)) return undefined
          const kind = loaded.success.value.kind
          const refusal = yield* startRefusal(kind)

          return refusal === undefined ? undefined : { kind, refusal }
        })
      /**
       * The thread a `runs.list` filter names: the full id, or the unique prefix of at least 8 characters the runs table
       * prints in its THREAD column, among the threads runs recorded. Anything else filters as typed (and lists nothing).
       */
      const resolveThreadId = (raw: string): Effect.Effect<string, RunStateConflict | JournalError> =>
        Effect.gen(function* () {
          const resolution = yield* resolveIdPrefix({ raw, candidates: prefix => journal.matchingThreadIds(prefix) })
          if (resolution._tag === 'Found') return resolution.id
          if (resolution._tag !== 'Ambiguous') return raw
          return yield* Effect.fail(
            new RunStateConflict({
              runId: resolution.prefix,
              state: 'waitingApproval',
              message: `${resolution.candidates.length} threads start with ${resolution.prefix}: ${resolution.candidates.slice(0, 3).join(', ')}`,
              hint: 'Pass more characters of the thread id you meant.',
            }),
          )
        })
      /**
       * Resolves the id a caller typed: the full id, or the unique prefix of at least 8 characters that `runs list`
       * prints. An id that matches no run keeps the RunNotFound the implementation would have failed with.
       */
      const resolveRunId = (raw: string): Effect.Effect<string, RunNotFound | RunStateConflict | JournalError> =>
        Effect.gen(function* () {
          const direct = yield* journal.loadRun(raw)
          if (Option.isSome(direct)) return direct.value.run_id
          const resolution = yield* resolveIdPrefix({ raw, candidates: prefix => journal.matchingRunIds(prefix) })
          return yield* Match.valueTags(resolution, {
            Found: found => Effect.succeed(found.id),
            TooShort: short =>
              Effect.fail(
                new RunNotFound({
                  runId: short.prefix,
                  message: `run id ${short.prefix} is shorter than ${minIdPrefix} characters`,
                  hint: 'Pass at least the first 8 characters `notre runs list` prints, or the whole run id.',
                }),
              ),
            Ambiguous: ambiguous =>
              Effect.fail(
                new RunStateConflict({
                  runId: ambiguous.prefix,
                  state: 'waitingApproval',
                  message: `${ambiguous.candidates.length} runs start with ${ambiguous.prefix}: ${ambiguous.candidates.slice(0, 3).join(', ')}`,
                  hint: 'Pass more characters of the run id you meant.',
                }),
              ),
            None: none =>
              Effect.fail(
                new RunNotFound({
                  runId: none.prefix,
                  message: `no run ${none.prefix}; \`notre runs list\` shows the runs this installation holds`,
                }),
              ),
          })
        })
      /** `runs approve` without a run id: the one run waiting for approval, when exactly one is. */
      const oneWaitingApproval: Effect.Effect<string, RunNotFound | RunStateConflict | JournalError> = Effect.gen(function* () {
        const waiting = yield* journal.listRuns({ states: ['waitingApproval'], withoutHidden: true, limit: 2 })
        const [first, second] = waiting
        if (first === undefined)
          return yield* Effect.fail(
            new RunNotFound({
              runId: '(none)',
              message: 'no run is waiting for approval',
              hint: '`notre inbox` lists what needs your decision; a run that already passed its approval is no longer waiting.',
            }),
          )
        if (second !== undefined)
          return yield* Effect.fail(
            new RunStateConflict({
              runId: first.run_id,
              state: 'waitingApproval',
              message: `${waiting.length} runs are waiting for approval`,
              hint: `Name one of them: \`notre runs approve ${first.run_id}\` (\`notre inbox\` lists them all).`,
            }),
          )

        return first.run_id
      })
      /** Runs `use` on the full id a caller typed, so the prefix a list prints works everywhere a run id is taken. */
      const withRunId = <A, E, R>(
        raw: string,
        use: (runId: string) => Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | RunNotFound | RunStateConflict | JournalError, R> => Effect.flatMap(resolveRunId(raw), use)
      const engine = makeEngine({
        journal,
        wake,
        tail,
        signalled,
        timers,
        pollInterval: options.pollInterval ?? '1 second',
        timerPollInterval: options.timerPollInterval ?? '30 seconds',
        parkedPins,
        drivers,
        goesFirst: options.goesFirst ?? (() => Effect.succeed(false)),
        leaseMillis: options.lease ?? 15_000,
        heartbeatMillis: options.heartbeat ?? 5_000,
        maxRedrives: options.maxRedrives ?? defaultMaxRedrives,
        stallAfterMillis: options.stallAfterMillis ?? null,
        hungCallAfterMillis: options.hungCallAfterMillis === 0 ? null : (options.hungCallAfterMillis ?? 30 * 60_000),
        records: options.records ?? true,
        recoversRuns,
        leave,
        servers,
        notTaken,
        differs,
        hostedRuns: takes ? (options.hostedRuns ?? 4) : 0,
        hostHeld: lifetime.hostHeld,
        trusted: project => (driving === undefined ? Effect.succeed(false) : driving.trusted(project)),
        bootedIn: driving?.project ?? null,
        guest,
        differsAt,
        startRefusal,
        archive,
        requireBackup: options.requireBackup ?? false,
        scope: yield* Effect.scope,
      })
      const listForm = options.shareLists === true ? 'once' : 'perRun'
      const vacuum = yield* makeDatabaseVacuum()
      const vacuumOperations = yield* makeVacuumOperations({ vacuum, requireBackup: options.requireBackup ?? false })
      // The timer fiber lives as long as this generation; it reaches the kernel once it is live.
      const handle = yield* KernelHandle
      // Its waits, deadlines and lapsed runs are the server's to settle when this command leaves runs to it.
      if (leave === undefined)
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel => Effect.provideService(engine.timerLoop, Kernel, kernel)).pipe(
            Effect.catchCause(cause => Effect.logWarning('the runs timer fiber stopped; durable timers fire again after a restart', cause)),
          ),
        )
      if (takes && bus !== undefined) {
        // Opened before the kernel is ready, so a run left meanwhile is kept. One whose notice this server never saw (it
        // was down, or fell behind) is found by boot recovery or by the lapse sweep.
        const left = yield* bus.subscribe(leftToServer)
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel =>
            Stream.runForEach(left, delivery => (delivery._tag === 'Event' ? Effect.forkScoped(engine.takeLeft(delivery.value)) : Effect.void)).pipe(
              withInvocation({ participant: timerParticipant, scope: {}, correlationId: 'runs:left-to-server' }),
              Effect.provideService(Kernel, kernel),
            ),
          ).pipe(Effect.catchCause(cause => Effect.logWarning('runs left by short commands are now taken by the lapse sweep only', cause))),
        )
        // Said once the notices are read, so no command leaves a run to a server that does not listen yet.
        const taker = `${host.pid}:${WallClock.randomId()}`
        // A generation a parked run keeps open goes on saying which plugins it holds, beside the one that replaced it.
        let pin: PinRef | null = null
        const seen = Effect.gen(function* () {
          const settings = driving === undefined ? null : yield* driving.applied
          yield* journal.seenTaking({ taker, pid: host.pid, at: yield* Clock.currentTimeMillis, settings, pin })
        })
        yield* journal.forgetTakers((yield* Clock.currentTimeMillis) - takerSeenWithinMillis)
        yield* Effect.acquireRelease(seen, () => Effect.ignore(journal.stopTaking(taker)))
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            pin = yield* handle.own
            yield* Effect.ignore(seen)
            yield* Effect.ignore(seen).pipe(Effect.delay(takerSeenEvery), Effect.forever)
          }),
        )
      }
      const housekeeping = [
        ...(options.retention === undefined ? [] : [Housekeeping.retentionLoop(options.retention, handle)]),
        ...(options.storageWarning === false
          ? []
          : [Housekeeping.storageCheckLoop({ warning: options.storageWarning ?? {}, retention: options.retention, handle })]),
      ]
      yield* Effect.forkScoped(Effect.andThen(handle.ready, Housekeeping.listsLoop({ form: listForm, handle })))
      for (const loop of housekeeping) yield* Effect.forkScoped(Effect.flatMap(handle.ready, kernel => Effect.provideService(loop, Kernel, kernel)))

      const kindGranted = (input: typeof runsStart.input.Type) =>
        Effect.map(startRefusal(input.kind), refusal =>
          refusal === undefined ? Verdict.allow : Verdict.deny(startRefusalText(`starting run kind ${input.kind}`, refusal).reason),
        )
      /** `runs.resume`, `runs.retry`, `runs.skip` and `runs.compensate` re-drive the run's kind, so they check the same gate as starting it. */
      const runGranted = (verb: 'resuming' | 'retrying' | 'skipping' | 'compensating', input: { readonly runId: string }) =>
        Effect.map(startRefusalOfRun(input.runId), denial =>
          denial === undefined
            ? Verdict.allow
            : Verdict.deny(
                startRefusalText(denial.kind === undefined ? `${verb} run ${input.runId}` : `${verb} run ${input.runId} of kind ${denial.kind}`, denial.refusal)
                  .reason,
              ),
        )
      return [
        contribute(runsKinds).impl({ name: 'registry', run: () => Effect.succeed([]) }),
        contribute(runsStart).admit({ name: 'granted-kind', guard: kindGranted }),
        contributeEach({
          select: operation => operation.id === turnOperation,
          build: () => ({ phase: 'admit', name: 'sender-settings', guard: engine.senderGuard }),
        }),
        contribute(runsStart).impl({ name: 'journal', run: engine.start }),
        // By id: the runtime owns the operation, and a kernel without one trusts nothing.
        contributeEach({
          only: 'trust.grant',
          select: operation => operation.id === 'trust.grant',
          build: () => ({ phase: 'observe', name: 'held-runs', tap: event => (event._tag === 'Succeeded' ? engine.projectTrusted : Effect.void) }),
        }),
        contribute(runsDrive).impl({ name: 'journal', run: engine.drive }),
        contribute(runsResume).admit({ name: 'granted-kind', guard: input => runGranted('resuming', input) }),
        contribute(runsRetry).admit({ name: 'granted-kind', guard: input => runGranted('retrying', input) }),
        contribute(runsSkip).admit({ name: 'granted-kind', guard: input => runGranted('skipping', input) }),
        contribute(runsCompensate).admit({ name: 'granted-kind', guard: input => runGranted('compensating', input) }),
        contribute(runsResume).impl({
          name: 'journal',
          run: input => withRunId(input.runId, runId => engine.driveAgain(runId, { event: 'resume', rePin: input.rePin ?? false })),
        }),
        contribute(runsRetry).impl({
          name: 'journal',
          run: input => withRunId(input.runId, runId => engine.driveAgain(runId, { event: 'retry', rePin: input.rePin ?? true })),
        }),
        contribute(runsPause).impl({
          name: 'journal',
          run: input =>
            withRunId(input.runId, runId =>
              Effect.gen(function* () {
                const row = yield* engine.load(runId)
                const state = RunLifecycle.read(row.snapshot).state
                if (state === 'paused') return { recorded: false, run: summary(row) }
                if (state !== 'running') return yield* conflict(runId, state, `run ${runId} is ${state}; only a running run can be paused`)
                const recorded = yield* journal.recordSignal({
                  runId,
                  signalId: `pause:${WallClock.randomId()}`,
                  kind: 'pause',
                  payload: { key: null, ...(yield* engine.stopper), reason: 'paused' },
                })

                return { recorded, run: summary(row) }
              }),
            ),
        }),
        contribute(runsCancel).admit({ name: 'person-forces', guard: forceStopGuard('approvals.getMode') }),
        contribute(runsCancel).impl({
          name: 'journal',
          run: input =>
            withRunId(input.runId, runId =>
              Effect.gen(function* () {
                const row = yield* engine.load(runId)
                if (RunLifecycle.isFinal(RunLifecycle.read(row.snapshot).state)) return { recorded: false, run: summary(row) }
                const recorded = yield* journal.recordSignal({
                  runId,
                  signalId: 'cancel',
                  kind: 'cancel',
                  payload: { key: null, ...(yield* engine.stopper), reason: input.reason ?? 'cancelled' },
                })

                return { recorded, run: input.force === true ? yield* engine.forceStop(runId) : yield* engine.kick(runId) }
              }),
            ),
        }),
        contribute(runsApprove).impl({
          name: 'journal',
          run: input =>
            Effect.gen(function* () {
              const raw = input.runId ?? (yield* oneWaitingApproval)
              const runId = yield* resolveRunId(raw)
              yield* engine.boundTo(runId, input.request)
              return yield* engine.answer({ runId, approval: input.approval, kind: 'approve', reason: 'approved', remember: input.remember })
            }),
        }),
        contribute(runsReject).impl({
          name: 'journal',
          run: input =>
            withRunId(input.runId, runId =>
              Effect.gen(function* () {
                yield* engine.boundTo(runId, input.request)
                return yield* engine.answer({
                  runId,
                  kind: 'reject',
                  ...(input.approval === undefined ? {} : { approval: input.approval }),
                  ...(input.reason === undefined ? {} : { reason: input.reason }),
                })
              }),
            ),
        }),
        contribute(runsDecideMany).impl({
          name: 'journal',
          run: input =>
            Effect.gen(function* () {
              const decided = (item: (typeof input.decisions)[number]) =>
                Effect.gen(function* () {
                  const refused = (tag: string, message: string): BatchDecision => ({ _tag: 'Refused', runId: item.runId, tag, message })
                  const runId = yield* Effect.result(resolveRunId(item.runId))
                  if (runId._tag === 'Failure') return refused(runId.failure._tag, runId.failure.message)
                  const bound = yield* Effect.result(engine.boundTo(runId.success, item.request))
                  if (bound._tag === 'Failure') return refused(bound.failure._tag, bound.failure.message)
                  const reason = item.kind === 'approve' ? 'approved' : item.reason
                  const answered = yield* Effect.result(
                    engine.answer({
                      runId: runId.success,
                      kind: item.kind,
                      ...(item.approval === undefined ? {} : { approval: item.approval }),
                      ...(reason === undefined ? {} : { reason }),
                      ...(item.remember === undefined ? {} : { remember: item.remember }),
                    }),
                  )
                  if (answered._tag === 'Failure') return refused(answered.failure._tag, answered.failure.message)

                  return {
                    _tag: 'Answered' as const,
                    runId: runId.success,
                    kind: item.kind,
                    recorded: answered.success.recorded,
                    decision: answered.success.decision,
                    run: answered.success.run,
                  }
                })
              const outcomes = yield* Effect.forEach(input.decisions, decided, { concurrency: 1 })

              return { outcomes }
            }),
        }),
        contribute(runsGet).impl({ name: 'journal', run: input => withRunId(input.runId, engine.get) }),
        contribute(runsLease).impl({ name: 'journal', run: input => withRunId(input.runId, engine.lease) }),
        contribute(runsFence).impl({ name: 'journal', run: input => withRunId(input.runId, runId => engine.fence({ runId, epoch: input.epoch })) }),
        contribute(runsList).impl({
          name: 'journal',
          run: input =>
            Effect.gen(function* () {
              const threadId = input.threadId === undefined ? undefined : yield* resolveThreadId(input.threadId)
              const filter = {
                states: input.states?.flatMap(state => (state === 'parked' ? parkedStates : [state])),
                kind: input.kind,
                kinds: input.kinds,
                threadId,
                threadIds: input.threadIds,
                project: input.project,
                runIds: input.runIds,
                perThread: input.perThread,
              }
              const withoutHidden = threadId === undefined && input.threadIds === undefined && input.runIds === undefined
              const rows = yield* journal.listRunSummaries({ ...filter, withoutHidden, limit: input.limit ?? 100 })

              return yield* engine.withSlotReasons(rows.map(row => summaryOf(row, viewOf(row.snapshot))))
            }),
        }),
        contribute(runsCountByKind).impl({ name: 'journal', run: input => Effect.flatMap(resolveThreadId(input.threadId), journal.countByKind) }),
        contribute(runsChangedSince).impl({
          name: 'journal',
          run: input => Effect.flatMap(resolveThreadId(input.threadId), threadId => journal.changedSince({ ...input, threadId })),
        }),
        contribute(runsWatch).impl({ name: 'journal', run: engine.watch }),
        contribute(runsRecover).impl({ name: 'journal', run: engine.recover }),
        // Private: the queue that owns a stranded landing reconciles exactly that run (queues own their recovery).
        contribute(runsReconcile).impl({ name: 'journal', run: engine.reconcile }),
        contribute(runsDriving).impl({ name: 'journal', run: engine.driving }),
        // `notre serve` starts processes; any other host answers that it starts none.
        contribute(runsHostHeld).impl({ name: 'host', run: engine.hostHeld }),
        contribute(runsTakeHeld).impl({ name: 'journal', run: input => Effect.as(engine.takeHeld(input.runId), {}) }),
        contribute(runsRelease).impl({ name: 'journal', run: () => Effect.succeed({ notes: [] }) }),
        contribute(runsAsked).impl({ name: 'journal', run: () => Effect.succeed({}) }),
        contribute(runsHandover).impl({ name: 'journal', run: engine.handover }),
        contribute(runsRested).impl({ name: 'journal', run: () => Effect.succeed({}) }),
        // The pool's decision is pure: the caller reads the counts, the load and the queue, and starts what it answers.
        contribute(runsPool).impl({ name: 'pool', run: input => Effect.succeed(planPool(input)) }),
        contribute(runsHandedOver).impl({ name: 'journal', run: engine.handedOver }),
        contribute(runsTakeOver).impl({ name: 'journal', run: engine.takeOver }),
        contribute(runsSignal).impl({ name: 'journal', run: engine.signal }),
        contribute(runsCompensate).impl({
          name: 'journal',
          run: input => withRunId(input.runId, runId => engine.compensateRun(runId, { rePin: input.rePin ?? false })),
        }),
        contribute(runsSkip).impl({ name: 'journal', run: input => withRunId(input.runId, runId => engine.skip({ ...input, runId })) }),
        contribute(runsChildren).impl({ name: 'journal', run: input => withRunId(input.runId, engine.childrenOf) }),
        contribute(runsTimeline).impl({ name: 'journal', run: input => withRunId(input.runId, engine.timeline) }),
        contribute(runsRecord).impl({ name: 'journal', run: input => withRunId(input.runId, engine.recordOf) }),
        contribute(runsDiffRecords).impl({ name: 'journal', run: engine.diff }),
        contribute(runsReplay).impl({ name: 'journal', run: input => withRunId(input.runId, runId => engine.replay({ ...input, runId })) }),
        contribute(runsFork).impl({ name: 'journal', run: input => withRunId(input.runId, runId => engine.fork({ ...input, runId })) }),
        contribute(runsPrune).impl({ name: 'journal', run: engine.prune }),
        contribute(runsArchiveSteps).impl({ name: 'journal', run: engine.archiveSteps }),
        contribute(runsCompactDatabase).impl({ name: 'database', run: vacuumOperations.compact }),
        contribute(runsReclaimSpace).impl({ name: 'database', run: vacuumOperations.reclaimSpace }),
        contribute(runsStoreLists).impl({ name: 'database', run: input => storeLists({ sql: database, form: listForm, input }) }),
        contribute(runsStorage).impl({
          name: 'journal',
          run: () => Effect.map(journal.size, size => ({ runs: size.runs, settled: size.settled, heldArtifacts: 0, heldBytes: 0 })),
        }),
        // The seeded simulator (runs.simulate): pure, so it takes nothing from this setup.
        ...simulateRuns,
        // Where else work could be: local reads by operation id, so a plugin this home leaves off costs a lookup, and a
        // check only when the caller asks for one (bounded, and never for a caller that is not the owner).
        contribute(runsElsewhere).impl({
          name: 'elsewhere',
          run: input => elsewhereChecked(input, { probes: options.probes, budgets: options.elsewhereProbe }),
        }),
        // The rows `notre status` prints under Activity and Elsewhere, through `runs.list` and `runs.elsewhere`.
        ...statusLines,
        // Its leftover kind: contributed only when the leftovers plugin is in the generation too.
        ...runLeftovers,
        // Its activity kind: contributed only when the activity plugin is in the generation too.
        ...runActivity,
        // Its panels: the runs list, whose Enter opens a run's stored trace in Settings › Traces; running elsewhere,
        // which draws `runs.elsewhere`; and the other agents still live beside the thread you watch, which draws
        // `runs.list` too. Selected by id rather than through `@notrecode/docklayout/contracts`, which would close the
        // docklayout → mcp → tools-core → inbox → runs workspace cycle; a kernel without the layout plugin simply
        // keeps no entry.
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-runs',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
              Effect.succeed(
                input.slot === undefined
                  ? [...entries, runsPanel, elsewherePanel, rightsPanel, runRowKind, runsStatusItem, runsSettings, poolChip, elsewhereStatusItem, runChip]
                  : input.slot === runChip.slot
                    ? [...entries, runChip]
                    : entries,
              ),
          }),
        }),
      ]
    }),
  })
}
