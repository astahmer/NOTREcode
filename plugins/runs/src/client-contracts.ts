import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { rePin, RunError, RunSummary } from './follow-contracts.ts'

export {
  ApprovalChanged,
  HeldRun,
  JournalError,
  PendingApproval,
  PendingWait,
  RunDetail,
  RunError,
  RunEvent,
  RunEventBody,
  RunNotFound,
  RunState,
  RunStateConflict,
  RunStates,
  RunSummary,
  RunWaits,
  SignalDelivery,
  StaleEpoch,
  StoppedBy,
  UnknownRunKind,
  WaitReason,
  runsApprove,
  runsGet,
  runsList,
  runsReject,
  runsRetry,
  runsSignal,
  runsWatch,
} from './follow-contracts.ts'

/**
 * What a client offers of runs: following one (`follow-contracts.ts`, handed on here), and starting, pausing, resuming
 * and cancelling one. The engine's own operations (leases, recovery, compensation, timelines) stay in `contracts.ts`,
 * which hands these on, so `@notrecode/sdk/client` does not download them.
 */

const Signalled = Schema.Struct({ recorded: Schema.Boolean, run: RunSummary })

export const runsStart = defineOperation({
  id: 'runs.start',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Starts a durable run of a registered kind (runs.kinds), driven until it completes, fails or parks; fork the call and follow it with runs.watch. Idempotent on `runId`. Runs only when the person asked.',
  input: Schema.Struct({
    kind: Schema.String,
    input: Schema.Json,
    threadId: Schema.optionalKey(Schema.String),
    runId: Schema.optionalKey(Schema.String),
    /**
     * Journal this run as a child of the named run (a fan-out coordinator): `runs.children` lists it, cancelling the
     * parent cancels it, and `threadId` may name a thread of its own. The parent does not wait on it, so a caller that
     * fans out N runs starts them all and reads them through `runs.children`.
     */
    parentRunId: Schema.optionalKey(Schema.String).annotate({
      description: 'Journals this run as a child of the named run: `runs.children` lists it and stopping the parent stops it.',
    }),
    exclusiveKey: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
        description:
          'At most one driven run per key (one sync pass per binding): a start while one is in line or running answers that run; a parked or settled one frees the key.',
      }),
    ),
    timeoutMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 * 24 * 3_600_000 }))).annotate({
      description: 'Stops the run once this long passed since it started (default: its kind’s timeout); its saga follows the kind’s compensateOn.',
    }),
    /**
     * Journal the run row and answer before the first drive, so a caller that starts it from its own fiber forks only the
     * work: a fan-out then reads its children through `runs.children` in the same breath as the start (G12). Internal:
     * `agent.run` is the one caller, and the forked `follow` drives the run by calling `runs.start` again on the same id.
     * Nothing else may leave a run `queued` with no driver; `runs.recover` drives one a crash stranded.
     */
    deferDrive: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Answers after journaling the run instead of driving it.',
    }),
  }),
  output: RunSummary,
  error: RunError,
})

export const runsResume = defineOperation({
  id: 'runs.resume',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Resumes a run from its journal on its pinned plugins, after a crash, a restart or a pause. When only plugins it never called are gone, it continues on the current ones. On PlanDrift, reinstall the `removed` versions or pass `rePin: true` to use the current plugins. Runs only when the person asked.',
  input: Schema.Struct({ runId: Schema.String, rePin }),
  output: RunSummary,
  error: RunError,
})

export const runsPause = defineOperation({
  id: 'runs.pause',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Pauses a running run at its next activity boundary; runs.resume continues it. Runs only when the person asked.',
  input: Schema.Struct({ runId: Schema.String }),
  output: Signalled,
  error: RunError,
})

export const runsStop = defineOperation({
  id: 'runs.stop',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Stops a run. A parked run is stopped at once; a running one at its next activity boundary, and a body that watches `stopRequested` (an agent turn's model call or command) is cut at once. `force` stops a run whose drive never reaches a boundary now; it is a person's to use, and an agent's only in full access. Idempotent. Runs only when the person asked.",
  input: Schema.Struct({
    runId: Schema.String,
    reason: Schema.optionalKey(Schema.String),
    force: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'Cancel a hung run now, without waiting for its next activity boundary. For an agent turn it also ends the background commands its thread started, and names them there (agent.backgroundCommands lists them first). A person’s to use: an agent may only in full access, a guest never.',
      }),
    ),
  }),
  output: Signalled,
  error: RunError,
})

/** The terminal states that start a run's compensation on their own; `runs.compensate` works in any of them regardless. */
const CompensateOn = Schema.Array(Schema.Literals(['failed', 'cancelled']))

export const RunKindInfo = Schema.Struct({
  kind: Schema.String,
  description: Schema.String,
  /** Absent means the default, `['failed', 'cancelled']`. */
  compensateOn: Schema.optionalKey(CompensateOn),
  /** The kind's default run timeout; `runs.start { timeoutMillis }` overrides it. */
  timeoutMillis: Schema.optionalKey(Schema.Number),
  /**
   * The operation a caller must be granted to start this kind: what starting it spends (model calls, a machine, a
   * workspace). A caller whose grant does not include it cannot start the kind, resume it, retry it or start it as a
   * child, even when granted `runs.start` itself. `null` declares the kind safe for any exposed caller. Absent is
   * undeclared, and a caller that reached this installation through a server is refused: fail closed, so a new kind has
   * to say what it costs.
   */
  startOperation: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** `true`: only the installation owner starts, resumes, retries or spawns this kind; no grant covers it. */
  ownerOnly: Schema.optionalKey(Schema.Boolean),
  /** `true`: recovery continues a stranded run of this kind on the current plugins even when a plugin it pinned is gone. */
  repinOnDrift: Schema.optionalKey(Schema.Boolean),
})

export const runsKinds = defineOperation({
  id: 'runs.kinds',
  kind: 'query',
  exposure: ['default'],
  description: 'The run kinds plugins registered, which runs.start accepts.',
  input: Schema.Struct({}),
  output: Schema.Array(RunKindInfo),
})
