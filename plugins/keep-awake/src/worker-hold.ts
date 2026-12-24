import { Context, Effect, Layer } from 'effect'
import { type KeepAwakeShape, type KeepAwakeWork, makeKeepAwake } from './counter.ts'
import { type InhibitorCommands, SleepInhibitor, type SleepInhibitorShape, systemInhibitorLayer } from './inhibitor.ts'

/** The frames a coordinator sends that mean this worker is doing work, in `keepAwake.status`'s words. */
const workingFrames: ReadonlyMap<string, { readonly label: string; readonly operation: string }> = new Map([
  ['RunShard', { label: 'a test shard running on this worker', operation: 'tests.run' }],
  ['RunCommand', { label: 'a command running on this worker', operation: 'fleet.exec' }],
  ['RunKept', { label: 'a command running on this worker', operation: 'fleet.exec' }],
  ['RunStream', { label: 'a remote turn running on this worker', operation: 'runs.drive' }],
])

/**
 * The work one coordinator frame is, in `keepAwake.status`'s words, or `null` for a frame that only moves snapshots
 * around: a `Prepare`, a `Blobs`, a `Release` and the enrollment frames hold nothing. Every frame of one worker shares
 * one key, so two shards at once join the one assertion instead of asking the platform twice.
 */
const workOf = (workerId: string, frame: string): KeepAwakeWork | null => {
  const work = workingFrames.get(frame)
  return work === undefined ? null : { key: `fleet-worker:${workerId}`, label: work.label, operation: work.operation, subject: workerId }
}

/**
 * The work of reaping what an old epoch left on this worker: stopping processes, deleting roots and clearing the handles
 * a move reserved. It is not a coordinator frame, so it names its own work instead of going through `workOf`; it shares
 * the worker's key, because one machine holds one assertion however much work it does.
 */
const reapWork = (workerId: string): KeepAwakeWork => ({
  key: `fleet-worker:${workerId}`,
  label: 'reaping what an old epoch left on this worker',
  operation: 'fleet.moveCleanup',
  subject: workerId,
})

/**
 * Runs `effect` with one keep-awake reference held: the machine stays awake for exactly as long as the work does,
 * whether it answers, fails or is interrupted, and a frame that is not work runs untouched.
 */
const hold =
  (keepAwake: KeepAwakeShape, work: KeepAwakeWork | null) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    work === null
      ? effect
      : Effect.acquireUseRelease(
          keepAwake.retain(work),
          () => effect,
          () => keepAwake.release(work.key),
        )

/** How a worker holds: which inhibitor, and what one hold asks the platform for. */
interface WorkerHoldOptions {
  /** The inhibitor this worker holds through; a test substitutes its own, and the default holds this machine's tool. */
  readonly inhibitor?: SleepInhibitorShape | undefined
  /** False holds nothing and still reports who would hold it. Default true: a shard keeps its machine awake. */
  readonly enabled?: boolean | undefined
  readonly keepDisplayAwake?: boolean | undefined
  readonly systemSleepOnAc?: boolean | undefined
  /** The programs to run instead of the ones on PATH, by platform. */
  readonly commands?: InhibitorCommands | undefined
}

/**
 * The keep-awake counter a worker daemon holds through. `notre worker join` boots no plugins, so it has no kernel to
 * observe `fleet.run` or `tests.run` through and no `keepAwake.status` to report to: this is the same reference-counted
 * counter those operations use, built around this machine's own inhibitor, and its scope is the daemon's, so the
 * assertion goes when the daemon stops with a shard still running. It needs `Host` and `ChildProcessSpawner` for the
 * platform's tool, and a `Scope` to hold it in.
 */
const make = Effect.fn('keep-awake make')(function* (options: WorkerHoldOptions = {}) {
  const inhibitor = options.inhibitor ?? Context.get(yield* Layer.build(systemInhibitorLayer({ commands: options.commands })), SleepInhibitor)
  return yield* makeKeepAwake({
    inhibitor,
    enabled: options.enabled ?? true,
    keepDisplayAwake: options.keepDisplayAwake ?? false,
    systemSleepOnAc: options.systemSleepOnAc ?? false,
  })
})

/**
 * The worker daemon's own keep-awake seam: a worker holds one assertion for this machine while a shard, a command or a
 * remote turn runs here, and while it reaps what an old epoch left; it gives the assertion back when that work ends,
 * when it fails and when the daemon stops. Nothing holds between pieces of work: a worker waiting for a frame asks the
 * platform for nothing.
 */
export const WorkerHold = { workOf, hold, make, reapWork }
