import { Clock, Deferred, Effect, Exit, Option } from 'effect'
import { PullRequestRefused } from './pull-request-contracts.ts'

/** How long a caller waits for git or jj before the last known answer stands in; a read of a large repository took 0.2 s. */
const answersWithin = '1 second'

/** Repositories whose last answer is kept, the least recently answered one forgotten first. */
const keptAnswers = 200

/** An answer a read gave, and when it gave it (epoch milliseconds). */
export interface KeptAnswer<A> {
  readonly value: A
  readonly at: number
}

/**
 * One read of a repository that starts git or jj, so that a program that never answers holds no page back. A caller waits
 * a second for the fresh answer; after it the last known one stands in with the time it was read, and a repository nobody
 * has read yet answers `null`: not known yet. The read goes on behind either and its answer is kept for the next caller.
 * One read runs at a time for each folder, shared by the callers that come meanwhile. A failure is told and never kept.
 */
export const makeKeptRead = <A, E>(read: (root: string) => Effect.Effect<A, E>) => {
  const known = new Map<string, KeptAnswer<A>>()
  const running = new Map<string, Deferred.Deferred<KeptAnswer<A>, E>>()

  const keep = (root: string, answer: KeptAnswer<A>) => {
    known.delete(root)
    known.set(root, answer)
    if (known.size <= keptAnswers) return
    const oldest = known.keys().next().value
    if (oldest !== undefined) known.delete(oldest)
  }

  const start = Effect.fnUntraced(function* (root: string) {
    const answer = Deferred.makeUnsafe<KeptAnswer<A>, E>()
    running.set(root, answer)
    // Detached: the read outlives the caller that started it, never the time limits of its own programs.
    yield* Effect.forkDetach(
      read(root).pipe(
        Effect.flatMap(value => Effect.map(Clock.currentTimeMillis, at => ({ value, at }))),
        Effect.onExit(exit => {
          running.delete(root)
          if (Exit.isSuccess(exit)) keep(root, exit.value)

          return Deferred.done(answer, exit)
        }),
        Effect.exit,
      ),
    )

    return answer
  })

  return Effect.fnUntraced(function* (root: string) {
    const answer = running.get(root) ?? (yield* start(root))
    const fresh = yield* Deferred.await(answer).pipe(Effect.timeoutOption(answersWithin))
    if (Option.isSome(fresh)) return fresh.value

    return known.get(root) ?? null
  })
}

/** `makeKeptRead` for a read with no use for its age: a repository nobody has read yet is refused as not known yet. */
export const makeKnownAnswer = <A>(read: (root: string) => Effect.Effect<A, PullRequestRefused>) => {
  const kept = makeKeptRead(read)

  return Effect.fnUntraced(function* (root: string) {
    const last = yield* kept(root)
    if (last !== null) return last.value

    return yield* Effect.fail(
      new PullRequestRefused({
        message: `${root} is still being read: git or jj has not answered yet.`,
        hint: 'Retry in a moment: the read goes on behind this answer.',
      }),
    )
  })
}
