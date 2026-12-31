import { Codecs } from '@notrecode/kernel/codecs'
import { contribute, type EachContribution } from '@notrecode/kernel/contribution'
import { type InvokeError, OperationDenied, WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { type OperationDef, type UnaryKind } from '@notrecode/kernel/operation'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import {
  fsApplyPatch,
  fsEdit,
  fsGlob,
  fsGrep,
  fsMentions,
  fsRead,
  fsWrite,
  shellKill,
  shellOutput,
  shellRun,
  workspaceRoot,
} from '@notrecode/tools-core/contracts'
import { Context, Effect, Option, Schema } from 'effect'
import type { Coordinator, LeaseExpired, WorkerUnavailable } from './coordinator.ts'
import type { Snapshot, SnapshotFailed } from './snapshot.ts'
import { type WorkspaceOperationResult, type WorkspaceRefusal, WorkspaceTransfer } from './workspace-transport.ts'

/**
 * Where one workspace executes: the worker holding its staged root, and the epoch that root was activated at. The
 * thread, the workspace id and every stored record stay where they were; only execution moved, so the epoch is what a
 * frame is checked against, and a frame from an older one changes nothing.
 */
interface WorkspacePlacement {
  readonly workspaceId: string
  readonly workerId: string
  /** Every frame for this workspace carries it; a worker refuses a frame from any other epoch. */
  readonly epoch: number
  /** The thread whose calls this placement answers. */
  readonly thread?: string | undefined
}

/** What the routing contributions read: no placement means the local fast path, unchanged and unpaid for. */
export interface WorkspacePlacementsShape {
  readonly forScope: (scope: { readonly thread?: string | undefined }) => Option.Option<WorkspacePlacement>
  /** One allowlisted operation against the placement's active root, on the worker that holds it. */
  readonly run: (call: {
    readonly placement: WorkspacePlacement
    readonly operation: string
    readonly input: unknown
  }) => Effect.Effect<WorkspaceOperationResult, InvokeError>
}

const noPlacements: WorkspacePlacementsShape = {
  forScope: () => Option.none(),
  run: () =>
    Effect.fail(
      new OperationDenied({
        operationId: 'workspace.root',
        reason: 'no workspace is placed on a worker',
        by: 'fleet workspace placement',
        hint: 'Nothing to route: run the operation locally.',
      }),
    ),
}

/**
 * The placements a home holds. Its default holds none, so a kernel that never places a workspace runs every tool
 * locally; a home that moves one provides this service (`makeWorkspacePlacements`).
 */
export class WorkspacePlacements extends Context.Reference<WorkspacePlacementsShape>('notrecode/fleet/WorkspacePlacements', {
  defaultValue: () => noPlacements,
}) {}

/** What a placed workspace may still ask its home for; everything else it must run through the placement. */
const placedWorkspaceOperations: ReadonlyArray<string> = [
  'fs.read',
  'fs.write',
  'fs.edit',
  'fs.glob',
  'fs.grep',
  'fs.mentions',
  'fs.list',
  'fs.readText',
  'shell.run',
  'workspace.root',
]

/**
 * What a placed workspace's refusal tells the caller: the worker holding the workspace, what it still answers, and the
 * one step a person can take. `fleet.drain` is not that step: it stops placing work on a worker, waits for what it holds
 * and disconnects it, and it takes `{ workerId, timeoutMs }`, so it moves no placement and carries no `--to`. The
 * placement comes back when this home releases it, which is the owner's call, so the hint names the worker and the
 * command that lists the workers rather than a flag that does not exist.
 */
const placementRefusalHint = (placement: { readonly workerId: string }) =>
  `Run it on ${placement.workerId} itself, or ask this installation's owner to release the placement and run it here: the workspace stays held by ${placement.workerId} until then (\`notre fleet workers\` lists the workers). A placed workspace only answers ${placedWorkspaceOperations.join(', ')}.`

/** A worker-side failure, as the kernel error a caller can act on: a refusal, or a worker that is not there. */
const asDenied = (operation: string, error: WorkspaceRefusal | WorkerUnavailable | LeaseExpired) =>
  new OperationDenied({
    operationId: operation,
    reason: error._tag === 'WorkspaceRefusal' ? `${error.reason}: ${error.message}` : `${error.workerId}: ${error.message}`,
    by: 'fleet workspace placement',
    hint: error.hint,
  })

const decodeWire = Schema.decodeUnknownOption(Codecs.json(WireError))

/**
 * The operation failed on the worker. Its own error crosses encoded with its error Schema, so it fails here exactly as
 * it would have failed locally; a kernel error crosses as itself.
 */
const failedOperation = Effect.fn('failed operation')(function* <I, O, E>(
  operation: OperationDef<I, O, E, UnaryKind>,
  error: unknown,
): Effect.fn.Return<O, E | InvokeError> {
  const wire = Option.getOrUndefined(decodeWire(error))
  if (wire !== undefined && wire._tag !== 'OperationFailed') return yield* Effect.fail(wire)
  if (wire === undefined || operation.error === undefined)
    return yield* new OperationDenied({
      operationId: operation.id,
      reason: 'the worker could not run it, and it reported no typed error',
      by: 'fleet workspace placement',
      hint: `Read the worker log on that machine, then retry; ${operation.id} runs on the worker that holds the workspace.`,
    })
  return yield* Schema.decodeUnknownEffect(Codecs.json(operation.error))(wire.error).pipe(
    Effect.orDie,
    Effect.flatMap(failure => Effect.fail(failure)),
  )
})

const decodeOutput = <O>(schema: Schema.Codec<O, unknown>, output: unknown) =>
  Schema.decodeUnknownEffect(Codecs.json(schema))(output).pipe(
    Effect.mapError(
      error =>
        new OperationDenied({
          operationId: 'workspace operation',
          reason: `the worker answered output its own Schema rejects: ${error.message}`,
          by: 'fleet workspace placement',
          hint: 'Update the worker (notre upgrade) so both sides run the same operation versions, then retry.',
        }),
    ),
  )

/** Routes one allowlisted operation to the worker holding the calling thread's workspace. */
const routed = <I, O, E>(placements: WorkspacePlacementsShape, operation: OperationDef<I, O, E, UnaryKind>): EachContribution =>
  whenLoaded(
    contribute(operation).around({
      name: 'worker-placement',
      wrap: next => input =>
        Effect.gen(function* () {
          const placed = placements.forScope((yield* CurrentInvocation).scope)
          if (Option.isNone(placed)) return yield* next(input)
          const result = yield* placements.run({ placement: placed.value, operation: operation.id, input })
          if (result._tag === 'Output') return yield* decodeOutput(operation.output, result.output)
          return yield* failedOperation(operation, result.error)
        }),
    }),
  )

/**
 * Refuses a path-dependent operation a placement does not carry. It must not fall through to the home's copy of the
 * workspace: that copy is the stale source root the moment execution moved, so a write there would land on a workspace
 * nobody is working in and the answer would claim success.
 */
const refused = <I, O, E>(placements: WorkspacePlacementsShape, operation: OperationDef<I, O, E, UnaryKind>): EachContribution =>
  whenLoaded(
    contribute(operation).around({
      name: 'worker-placement-refusal',
      wrap: next => input =>
        Effect.gen(function* () {
          const placed = placements.forScope((yield* CurrentInvocation).scope)
          if (Option.isNone(placed)) return yield* next(input)
          return yield* new OperationDenied({
            operationId: operation.id,
            reason: `this workspace executes on worker ${placed.value.workerId} at epoch ${placed.value.epoch}, and ${operation.id} is not routed there`,
            by: 'fleet workspace placement',
            hint: placementRefusalHint(placed.value),
          })
        }),
    }),
  )

/**
 * The routing contributions a fleet plugin registers: the allowlist forwards, the rest refuse while placed. The
 * placements are read at setup, like every other service a plugin needs, so the dispatch path pays one option test.
 */
export const workspaceMounts = (placements: WorkspacePlacementsShape): ReadonlyArray<EachContribution> => [
  routed(placements, workspaceRoot),
  routed(placements, fsRead),
  routed(placements, fsWrite),
  routed(placements, fsEdit),
  routed(placements, fsGlob),
  routed(placements, fsGrep),
  routed(placements, fsMentions),
  routed(placements, shellRun),
  // Path-dependent operations a placement does not carry: refused, never run against the home's stale copy.
  refused(placements, fsApplyPatch),
  refused(placements, shellOutput),
  refused(placements, shellKill),
]

export interface WorkspacePlacementRegistry extends WorkspacePlacementsShape {
  /** Every workspace this home has placed, for status and for proving which epoch owns one. */
  readonly placements: Effect.Effect<ReadonlyArray<WorkspacePlacement>>
  /**
   * Stages a workspace on a worker, activates it under a fresh epoch, and registers it for its thread: from then on the
   * thread's file and shell tools run there. A workspace already placed on another worker is released there first.
   */
  readonly place: (input: {
    readonly workspaceId: string
    readonly workerId: string
    readonly epoch: number
    readonly snapshot: Snapshot
    readonly thread?: string | undefined
  }) => Effect.Effect<
    { readonly placement: WorkspacePlacement; readonly root: string; readonly files: number; readonly bytes: number; readonly resumedFrom: number },
    WorkspaceRefusal | WorkerUnavailable | LeaseExpired | SnapshotFailed
  >
  /** Drops a placement: the worker closes the epoch's kernel and deletes its root, and calls run locally again. */
  readonly release: (workspaceId: string) => Effect.Effect<void>
}

/**
 * The home's placements: one record per placed workspace, and the routing that turns a thread's tool call into one
 * frame for the worker holding its root. A worker is authenticated by the coordinator's session, and each frame
 * carries the assignment and epoch, so a result from an epoch nobody holds any more is refused rather than applied.
 */
export const makeWorkspacePlacements = (options: {
  readonly coordinator: Coordinator
  /** Refuse a workspace this home will not stage onto a worker; unset carries no cap. */
  readonly maxStagedBytes?: number | undefined
}): Effect.Effect<WorkspacePlacementRegistry> =>
  Effect.sync(() => {
    const byWorkspace = new Map<string, WorkspacePlacement>()
    const byThread = new Map<string, WorkspacePlacement>()

    const placementFor = (workspaceId: string) => byWorkspace.get(workspaceId)

    const registry: WorkspacePlacementRegistry = {
      forScope: scope => {
        if (scope.thread === undefined) return Option.none()
        return Option.fromUndefinedOr(byThread.get(scope.thread))
      },
      run: call =>
        Effect.gen(function* () {
          const held = placementFor(call.placement.workspaceId)
          if (held === undefined || held.workerId !== call.placement.workerId || held.epoch !== call.placement.epoch)
            return yield* new OperationDenied({
              operationId: call.operation,
              reason: `${call.placement.workspaceId} is not placed on ${call.placement.workerId} at epoch ${call.placement.epoch}`,
              by: 'fleet workspace placement',
              hint: 'Ask for the current placement again: a move, a release or a newer epoch replaced this one, and nothing was run.',
            })
          if (!WorkspaceTransfer.isOperation(call.operation))
            return yield* new OperationDenied({
              operationId: call.operation,
              reason: `${call.operation} is not routed to a worker`,
              by: 'fleet workspace placement',
              hint: `A placed workspace answers ${placedWorkspaceOperations.join(', ')}.`,
            })
          if (WorkspaceTransfer.isBackgroundShell(call.operation, call.input))
            return yield* new OperationDenied({
              operationId: call.operation,
              reason: 'a background job would leave a process behind on the worker after the placement ends',
              by: 'fleet workspace placement',
              hint: 'Run it in the foreground: a placed workspace runs foreground commands only, because its job ids would die with the placement.',
            })
          const result = yield* options.coordinator
            .runWorkspaceOperation({
              workerId: held.workerId,
              workspaceId: held.workspaceId,
              epoch: held.epoch,
              operation: call.operation,
              input: call.input,
            })
            .pipe(Effect.mapError(error => asDenied(call.operation, error)))

          return result
        }),
      placements: Effect.sync(() => [...byWorkspace.values()]),
      place: input =>
        Effect.gen(function* () {
          const oversize = WorkspaceTransfer.refuseOversize({
            workspaceId: input.workspaceId,
            manifest: input.snapshot.manifest,
            limits: options.maxStagedBytes === undefined ? WorkspaceTransfer.defaultLimits : { maxStagedBytes: options.maxStagedBytes },
          })
          // Before the first chunk: a transfer that runs out of budget halfway leaves the source already parked.
          if (oversize !== undefined) return yield* oversize
          const previous = byWorkspace.get(input.workspaceId)
          const staged = yield* options.coordinator.stageWorkspace({
            workerId: input.workerId,
            workspaceId: input.workspaceId,
            epoch: input.epoch,
            snapshot: input.snapshot,
          })
          const activated = yield* options.coordinator.activateWorkspace({
            workerId: input.workerId,
            workspaceId: input.workspaceId,
            epoch: input.epoch,
          })
          const placement: WorkspacePlacement = {
            workspaceId: input.workspaceId,
            workerId: input.workerId,
            epoch: input.epoch,
            ...(input.thread === undefined ? {} : { thread: input.thread }),
          }
          byWorkspace.set(input.workspaceId, placement)
          if (placement.thread !== undefined) byThread.set(placement.thread, placement)
          if (previous !== undefined && previous.workerId !== placement.workerId)
            yield* options.coordinator.releaseWorkspace(previous.workerId, input.workspaceId)

          return {
            placement,
            root: activated.root,
            files: staged.files,
            bytes: staged.bytes,
            resumedFrom: staged.resumedFrom,
          }
        }),
      release: workspaceId =>
        Effect.gen(function* () {
          const held = byWorkspace.get(workspaceId)
          if (held === undefined) return
          byWorkspace.delete(workspaceId)
          if (held.thread !== undefined) byThread.delete(held.thread)
          yield* options.coordinator.releaseWorkspace(held.workerId, workspaceId)
        }),
    }
    return registry
  })
