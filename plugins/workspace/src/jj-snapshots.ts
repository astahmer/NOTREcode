import { makeSharedReads } from '@notrecode/kernel/shared-reads'
import { Clock, Effect } from 'effect'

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
 * meanwhile, and then reads without the lock. Its span carries `waited.ms`: on a busy server that wait was 6.3 s of one
 * read, in no span at all (2026-12-24).
 */
export const makeJjSnapshots = Effect.fn('jj snapshots make')(function* <E>() {
  const folders = yield* makeSharedReads<void, E>()
  const read = <A, R>(request: SnapshotRead<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.gen(function* () {
      const asked = yield* Clock.currentTimeMillis
      // The recording waited for runs in the trace of whoever asked first, so this read says itself how long it waited.
      const waited = Effect.flatMap(Clock.currentTimeMillis, now => Effect.annotateCurrentSpan('waited.ms', now - asked))

      return yield* folders.read({
        key: request.cwd,
        alone: request.recording,
        shared: request.snapshot,
        answer: () => Effect.andThen(waited, request.recorded),
      })
    }).pipe(Effect.withSpan('jj recorded read', { attributes: { cwd: request.cwd } }))

  return { read }
})
