import { Deferred, Effect, Fiber, Ref } from 'effect'

/** The commands one key has running: `shared` claims an entry, and clears it before the run's result is published. */
export type Slots<A, E> = Ref.Ref<ReadonlyMap<string, Deferred.Deferred<A, E>>>

/**
 * A command that writes a repository — `jj git fetch`, `git fetch`, a checkout move, a workspace add — rewrites refs
 * through a lock file it renames into place. A process killed between the two leaves `packed-refs.lock` behind, and from
 * then on every write in that repository fails: every workspace's `jj` command and the landing queue (owner 2026-12-22,
 * twice in one night: 8.3 and 12.5 of a 14.5 MB `packed-refs` written, no process holding the lock).
 *
 * So a write runs in a detached fiber of its own: a caller that goes away (a newer landing event, a client that left, a
 * generation whose scope closed) stops waiting, never the command. The deadline stays inside the effect it is given —
 * `captureProcess`'s and `makeJj`'s own timeouts — so a fetch that hangs still ends, and a caller that stays gets the
 * result and its errors.
 *
 * A process that exits takes its fiber with it but sends the child no signal (checked with a detached child, the same
 * `child_process` spawn the runner uses): an orphaned write still reaches its own end, which is why a restart mid-fetch no
 * longer leaves the repository locked. Only a signal to the child itself cuts it, and none is sent here.
 */
export class ToCompletion {
  /** Runs a write to its own end, whoever asked for it and whether they are still there. */
  static readonly run = Effect.fn('repository write to completion')(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
    const running = yield* Effect.forkDetach(effect)
    return yield* Fiber.join(running)
  })

  /** The keys nothing runs for yet. */
  static readonly slots = <A, E>(): Effect.Effect<Slots<A, E>> => Ref.make<ReadonlyMap<string, Deferred.Deferred<A, E>>>(new Map())

  /**
   * One run per key: a caller that arrives while `effect` runs on its own key waits for that run's result (`true` in the
   * second element, joined it) instead of starting a second one, which for a fetch would fight the first for the
   * repository's own lock. Taking the key and starting the run are one uninterruptible step, so a caller cut exactly then
   * cannot leave a claim nobody runs; only the wait is the caller's to cut. The key is freed before the result is
   * published, so a caller arriving after the end starts a fresh run instead of joining a finished one.
   */
  static readonly shared = Effect.fn('repository write shared')(function* <A, E, R>(slots: Slots<A, E>, key: string, effect: Effect.Effect<A, E, R>) {
    return yield* Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        const claimed = yield* Ref.modify(slots, (map): readonly [Claim<A, E>, ReadonlyMap<string, Deferred.Deferred<A, E>>] => {
          const running = map.get(key)
          if (running !== undefined) return [{ done: running, started: false }, map]
          const done = Deferred.makeUnsafe<A, E>()
          const claimed = new Map(map)
          claimed.set(key, done)
          return [{ done, started: true }, claimed]
        })
        if (claimed.started) {
          const work = Effect.gen(function* () {
            const exit = yield* Effect.exit(effect)
            // Free the key first: a caller arriving now must start a fresh run, not join one that already ended.
            yield* Ref.update(slots, map => {
              const after = new Map(map)
              after.delete(key)
              return after
            })
            yield* Deferred.done(claimed.done, exit)
          })
          yield* Effect.forkDetach(work.pipe(Effect.ignore))
        }
        const value = yield* restore(Deferred.await(claimed.done))

        return [value, !claimed.started] as const
      }),
    )
  })
}

/** What one caller found when it asked for a key: the run to wait on, and whether this caller started it. */
interface Claim<A, E> {
  readonly done: Deferred.Deferred<A, E>
  readonly started: boolean
}
