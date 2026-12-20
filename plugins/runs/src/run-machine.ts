import { Effect, Schema, type Types } from 'effect'
import { createActor, setup, type Snapshot } from 'xstate'
import { restoreActor } from 'xstate/persist'
import { ApprovalMode } from './approval.ts'
import { ApprovalRequest, PendingApproval, PendingWait, runMachineId, runMachineVersion, RunState, StoppedBy, WaitReason } from './run-schemas.ts'

const RunContext = Schema.Struct({
  runId: Schema.String,
  pendingApproval: Schema.NullOr(PendingApproval),
  /** Counts approval waits, so a second wait on the same key (after a retry) gets a fresh signal id. */
  approvalRequests: Schema.Number,
  reason: Schema.NullOr(Schema.String),
  /** Optional so a v3 snapshot (written before durable waits existed) still decodes. */
  pendingWait: Schema.optionalKey(Schema.NullOr(PendingWait)),
  /** Who cancelled or paused the run; cleared when it resumes. Optional so an older snapshot still decodes. */
  stoppedBy: Schema.optionalKey(Schema.NullOr(StoppedBy)),
})

const noPayload = Schema.toStandardSchemaV1(Schema.Struct({}))
const withReason = Schema.toStandardSchemaV1(Schema.Struct({ reason: Schema.String }))
const stop = Schema.toStandardSchemaV1(Schema.Struct({ stoppedBy: Schema.NullOr(StoppedBy) }))
const stopWithReason = Schema.toStandardSchemaV1(Schema.Struct({ reason: Schema.String, stoppedBy: Schema.NullOr(StoppedBy) }))
/** `onReject`, `request` and `live` are required here (nullable) so the event payload is complete; the persisted state omits them when absent. */
const approvalRequested = Schema.toStandardSchemaV1(
  Schema.Struct({
    key: Schema.String,
    reason: Schema.String,
    onReject: Schema.NullOr(ApprovalMode),
    request: Schema.NullOr(ApprovalRequest),
    live: Schema.NullOr(Schema.Literal(true)),
  }),
)
/** `reason` is required here (nullable) so the event payload is complete; the persisted wait omits it when absent. */
const waitRequested = Schema.toStandardSchemaV1(Schema.Struct({ ...PendingWait.fields, reason: Schema.NullOr(WaitReason) }))

/** The persisted wait: `onReject` and `request` only when the event names them. */
const pendingOf = (event: {
  readonly key: string
  readonly reason: string
  readonly onReject: ApprovalMode | null
  readonly request: ApprovalRequest | null
  readonly live: true | null
}): PendingApproval => {
  const pending: Types.Mutable<PendingApproval> = { key: event.key, reason: event.reason }
  if (event.onReject !== null) pending.onReject = event.onReject
  if (event.request !== null) pending.request = event.request
  if (event.live === true) pending.live = true
  return pending
}

/**
 * The run lifecycle only. Effect owns activities and their side effects; the machine owns which transitions are
 * legal, so a `cancel` after `completed` or an `approve` while running is rejected and re-applying a signal after a
 * crash is harmless. `failed` is not final: `retry` re-enters `running` and replays the journal.
 */
const runMachine = setup({
  schemas: {
    context: Schema.toStandardSchemaV1(RunContext),
    input: Schema.toStandardSchemaV1(Schema.Struct({ runId: Schema.String })),
    events: {
      start: noPayload,
      approvalRequested,
      approve: noPayload,
      reject: withReason,
      /** A rejection the body asked to handle: the run keeps running and the body reads the journaled decision. */
      rejectSoft: noPayload,
      /** A live wait whose drive is gone: the run runs again, and its new drive asks again on the same key. */
      reask: noPayload,
      /** A timer or event wait: the run parks in `waiting` until `wake`. */
      waitRequested,
      wake: noPayload,
      pause: stop,
      resume: noPayload,
      finish: noPayload,
      fail: withReason,
      retry: noPayload,
      cancel: stopWithReason,
    },
  },
}).createMachine({
  id: runMachineId,
  version: runMachineVersion,
  /** v3 only added the optional `onReject`, v4 the `waiting` state and the optional `pendingWait`: older snapshots resume as-is after rePin. */
  migrate: snapshot => snapshot,
  context: ({ input }) => ({ runId: input.runId, pendingApproval: null, approvalRequests: 0, reason: null, pendingWait: null }),
  initial: 'queued',
  states: {
    queued: {
      on: {
        start: { target: 'running' },
        cancel: ({ context, event }) => ({ target: 'cancelled', context: { ...context, reason: event.reason, stoppedBy: event.stoppedBy } }),
      },
    },
    running: {
      on: {
        approvalRequested: ({ context, event }) => ({
          target: 'waitingApproval',
          context: {
            ...context,
            pendingApproval: pendingOf(event),
            approvalRequests: context.approvalRequests + 1,
          },
        }),
        waitRequested: ({ context, event }) => ({
          target: 'waiting',
          context: {
            ...context,
            pendingWait:
              event.reason === null
                ? { key: event.key, kind: event.kind, until: event.until, event: event.event }
                : { key: event.key, kind: event.kind, until: event.until, event: event.event, reason: event.reason },
          },
        }),
        pause: ({ context, event }) => ({ target: 'paused', context: { ...context, stoppedBy: event.stoppedBy } }),
        finish: { target: 'completed' },
        fail: ({ context, event }) => ({ target: 'failed', context: { ...context, reason: event.reason } }),
        cancel: ({ context, event }) => ({ target: 'cancelled', context: { ...context, reason: event.reason, stoppedBy: event.stoppedBy } }),
      },
    },
    waitingApproval: {
      on: {
        approve: ({ context }) => ({ target: 'running', context: { ...context, pendingApproval: null } }),
        reject: ({ context, event }) => ({ target: 'failed', context: { ...context, pendingApproval: null, reason: event.reason } }),
        rejectSoft: ({ context }) => ({ target: 'running', context: { ...context, pendingApproval: null } }),
        reask: ({ context }) => ({ target: 'running', context: { ...context, pendingApproval: null } }),
        cancel: ({ context, event }) => ({
          target: 'cancelled',
          context: { ...context, pendingApproval: null, reason: event.reason, stoppedBy: event.stoppedBy },
        }),
      },
    },
    waiting: {
      on: {
        wake: ({ context }) => ({ target: 'running', context: { ...context, pendingWait: null } }),
        cancel: ({ context, event }) => ({ target: 'cancelled', context: { ...context, pendingWait: null, reason: event.reason, stoppedBy: event.stoppedBy } }),
      },
    },
    paused: {
      on: {
        resume: ({ context }) => ({ target: 'running', context: { ...context, stoppedBy: null } }),
        cancel: ({ context, event }) => ({ target: 'cancelled', context: { ...context, reason: event.reason, stoppedBy: event.stoppedBy } }),
      },
    },
    failed: {
      on: {
        retry: ({ context }) => ({ target: 'running', context: { ...context, reason: null } }),
        cancel: ({ context, event }) => ({ target: 'cancelled', context: { ...context, reason: event.reason, stoppedBy: event.stoppedBy } }),
      },
    },
    completed: { type: 'final' },
    cancelled: { type: 'final' },
  },
})

export type MachineEvent = Parameters<ReturnType<typeof createActor<typeof runMachine>>['send']>[0]

export interface LifecycleView {
  readonly state: RunState
  readonly pendingApproval: PendingApproval | null
  readonly approvalRequests: number
  readonly reason: string | null
  readonly pendingWait: PendingWait | null
  readonly stoppedBy: StoppedBy | null
}

/** A key a snapshot's status does not use: JSON drops it when it is `undefined`, so decoding fills it back in. */
const unusedKey = Schema.Undefined.pipe(Schema.withDecodingDefaultKey(Effect.succeed(undefined)))

/**
 * A run's persisted actor snapshot, as `restoreActor` resumes from it: the run's own state and context plus the actor
 * fields xstate keeps. A run's actor is either live (`active`) or entered one of its final states (`done`).
 */
const PersistedSnapshot = Schema.Union([
  Schema.StructWithRest(Schema.Struct({ status: Schema.Literal('active'), value: Schema.Json, context: Schema.Json, output: unusedKey, error: unusedKey }), [
    Schema.Record(Schema.String, Schema.Json),
  ]),
  Schema.StructWithRest(Schema.Struct({ status: Schema.Literal('done'), value: Schema.Json, context: Schema.Json, output: unusedKey, error: unusedKey }), [
    Schema.Record(Schema.String, Schema.Json),
  ]),
])
const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(PersistedSnapshot))

const PersistedView = Schema.Struct({ value: RunState, context: RunContext })
const decodeView = Schema.decodeUnknownSync(PersistedView)

/** A stored snapshot read for its lifecycle only: one parse, none of the actor fields `restoreActor` needs. */
export const StoredView = Schema.fromJsonString(PersistedView)
const decodeStoredView = Schema.decodeUnknownSync(StoredView)

export const viewOf = (decoded: typeof PersistedView.Type): LifecycleView => ({
  state: decoded.value,
  pendingApproval: decoded.context.pendingApproval,
  approvalRequests: decoded.context.approvalRequests,
  reason: decoded.context.reason,
  pendingWait: decoded.context.pendingWait ?? null,
  stoppedBy: decoded.context.stoppedBy ?? null,
})

const view = (persisted: Snapshot<unknown>): LifecycleView => viewOf(decodeView(persisted))

interface MachineStep {
  readonly persisted: string
  readonly view: LifecycleView
  /** False when the machine rejected the event in the current state. */
  readonly accepted: boolean
}

const initial = (runId: string): MachineStep => {
  const actor = createActor(runMachine, { input: { runId } }).start()
  const persisted = actor.getPersistedSnapshot()
  actor.stop()
  return { persisted: JSON.stringify(persisted), view: view(persisted), accepted: true }
}

/** Load, apply one event, persist, stop: the actor lives for one transition and its state lives in the journal. */
const apply = (stored: string, event: MachineEvent): MachineStep => {
  const actor = restoreActor(runMachine, decodeSnapshot(stored)).start()
  const before = actor.getSnapshot()
  actor.send(event)
  const after = actor.getSnapshot()
  const persisted = actor.getPersistedSnapshot()
  actor.stop()
  return { persisted: JSON.stringify(persisted), view: view(persisted), accepted: after !== before }
}

/** Persisted run lifecycle: every call restores the actor from JSON and persists it again. */
export const RunLifecycle = {
  initial,
  apply,
  read: (stored: string): LifecycleView => viewOf(decodeStoredView(stored)),
  isFinal: (state: RunState): boolean => state === 'completed' || state === 'cancelled',
}
