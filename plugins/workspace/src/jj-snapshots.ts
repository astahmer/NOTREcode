import { makeSharedReads } from '@notrecode/kernel/shared-reads'
import { type Duration, Effect, Option } from 'effect'

/** How one read is run: by itself, or after a recording it shares with other reads of the folder. */
export interface SnapshotRead<A, E, R> {
  readonly cwd: string
  /** The command as it is: it records the working copy, then answers. */
  readonly recording: Effect.Effect<A, E, R>
  /** The recording alone. */
  readonly snapshot: Effect.Effect<void, E, R>
  /** The same command over what was last recorded: it takes no lock. */
  readonly recorded: Effect.Effect<A, E, R>
}

/**
 * A `jj` read that must see fresh edits records the working copy first, under a lock every workspace of the repository
 * shares. Each such command runs to its own end (`ToCompletion`), so readers that ask faster than the lock is handed out
 * pile up: 14 `jj status` for one folder were found waiting at once, and every other `jj` on the machine behind them
 * (2026-12-23).
 *
 * So one folder has at most one recording running and one waiting (`makeSharedReads`). A read that finds the folder idle
 * runs as it is. A read that arrives while a recording runs waits for the next one, with everybody else who arrived
 * meanwhile, and then reads without the lock.
 */
export const makeJjSnapshots = Effect.fn('jj snapshots make')(function* <E>() {
  const folders = yield* makeSharedReads<void, E>()
  const read = <A, R>(request: SnapshotRead<A, E, R>): Effect.Effect<A, E, R> =>
    folders.read({ key: request.cwd, alone: request.recording, shared: request.snapshot, answer: () => request.recorded, waitSpan: 'jj folder wait' })

  return { read }
})

/**
 * A fresh read, or what was last recorded once the fresh one takes longer than `within`: `late` says which. For a figure
 * that may be an edit old but not missing. It covers a read that records and one that waits behind a recording alike.
 * Only the caller stops waiting: the recording itself goes on (`makeSharedReads`). A read that fails in time fails.
 */
export const freshOrRecorded = Effect.fn('jj fresh or recorded')(function* <A, E, R>(input: {
  readonly within: Duration.Input
  readonly fresh: Effect.Effect<A, E, R>
  readonly recorded: Effect.Effect<A, E, R>
}) {
  const fresh = yield* Effect.timeoutOption(input.fresh, input.within)
  if (Option.isSome(fresh)) return { answer: fresh.value, late: false }

  return { answer: yield* input.recorded, late: true }
})
