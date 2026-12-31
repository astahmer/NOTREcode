import { contributeEach } from '@notrecode/kernel/contribution'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { Effect, Exit, Option, Result, Schema } from 'effect'
import { HostLifetime } from './services.ts'

/**
 * What a plugin keeps per thread goes with its thread, however the deletion ends. A `threads.delete` of several threads
 * can fail after it deleted some, and a server can stop before the purge answers: neither says which threads are gone. So
 * the threads are noted before the purge starts, and each note is settled by what became of its thread, at the latest at
 * the next start.
 */

export interface ThreadPurgeNotes<E extends { readonly message: string }> {
  /** Notes the threads a deletion is about to start on. */
  readonly purging: (threads: ReadonlyArray<string>) => Effect.Effect<void, E>
  /** Forgets those notes: the threads stayed. */
  readonly settled: (threads: ReadonlyArray<string>) => Effect.Effect<void, E>
  /** Removes what is kept for threads that are gone, and their notes. */
  readonly remove: (threads: ReadonlyArray<string>) => Effect.Effect<void, E>
  /** The threads whose deletion never said how it ended. */
  readonly unsettled: Effect.Effect<ReadonlyArray<string>, E>
}

/** What is read of `threads.delete`, whose contract lives above this plugin. */
const decodeAsked = Schema.decodeUnknownOption(Schema.Struct({ threads: Schema.Array(Schema.String) }))
const decodePurged = Schema.decodeUnknownOption(Schema.Struct({ purged: Schema.Array(Schema.String) }))
/** Whether `threads.get`, called by id, failed because the thread does not exist. */
export const isThreadNotFound = Schema.is(
  Schema.Struct({ _tag: Schema.Literal('OperationFailed'), error: Schema.Struct({ _tag: Schema.Literal('ThreadNotFound') }) }),
)

export const followThreadPurge = <E extends { readonly message: string }>(options: {
  readonly plugin: string
  readonly kept: string
  /** The operation that deletes threads and the one that reads a thread, by id: their contract lives above this package. */
  readonly operations: { readonly purge: string; readonly read: string }
  readonly notes: ThreadPurgeNotes<E>
}) => {
  const cleaner: Participant = { id: `${options.plugin}:kept-purge`, kind: 'service' }

  /** Whether a thread still exists; `unknown` when nobody could say, and then its note stays. */
  const fateOf = (thread: string) =>
    Effect.gen(function* () {
      const answer = yield* Effect.result((yield* Kernel).invokeEncoded(options.operations.read, { thread }))
      if (Result.isSuccess(answer)) return 'there' as const

      return isThreadNotFound(answer.failure) ? ('gone' as const) : ('unknown' as const)
    }).pipe(withInvocation({ participant: cleaner, scope: {}, correlationId: `${options.plugin}:kept-purge` }))

  /** Removes what is kept for the threads that are gone, and forgets the note of those that stayed. */
  const settle = (input: { readonly threads: ReadonlyArray<string>; readonly gone: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      // What the purge named needs no look, so a read that fails below does not keep it.
      yield* options.notes.remove(input.gone)
      const open = input.threads.filter(thread => !input.gone.includes(thread))
      const fates = yield* Effect.forEach(open, thread => Effect.map(fateOf(thread), fate => ({ thread, fate })), { concurrency: 4 })
      yield* options.notes.remove(fates.filter(each => each.fate === 'gone').map(each => each.thread))
      yield* options.notes.settled(fates.filter(each => each.fate === 'there').map(each => each.thread))
    }).pipe(
      Effect.catch(error =>
        Effect.logWarning(`${options.plugin}: could not remove the ${options.kept} of deleted threads (${error.message}); the next server start removes it`),
      ),
    )

  /** Runs a `threads.delete` between its notes and their settling, which also happens when it fails or is interrupted. */
  const follow = Effect.fn('thread-purge follow')(function* <A, E, R>(threads: ReadonlyArray<string>, purge: Effect.Effect<A, E, R>) {
    // A note that cannot be written must not keep the person from deleting: the settling below still runs.
    yield* options.notes
      .purging(threads)
      .pipe(Effect.catch(error => Effect.logWarning(`${options.plugin}: a deletion that stops half way may leave ${options.kept} stored (${error.message})`)))

    return yield* purge.pipe(
      Effect.onExit(exit => {
        const purged = Exit.isSuccess(exit) ? decodePurged(exit.value) : Option.none()

        return settle({ threads, gone: Option.match(purged, { onNone: () => [], onSome: output => output.purged }) })
      }),
    )
  })

  /** The `around` on `threads.delete`. */
  const contribution = contributeEach({
    select: operation => operation.id === options.operations.purge,
    build: () => ({
      phase: 'around',
      name: `${options.plugin}-kept-purge`,
      // SAFETY: `threads.delete` is a mutation, so the kernel hands its around an effect; `Next` covers both kinds.
      wrap: next => input =>
        follow(Option.match(decodeAsked(input), { onNone: () => [], onSome: asked => asked.threads }), next(input) as Effect.Effect<unknown, unknown, Kernel>),
    }),
  })

  /** Run in the plugin's setup: settles in a scoped fiber what a stopped server left. */
  const resume = Effect.gen(function* () {
    // A server's work, not a one-shot command's: the deletions a stopped process never settled.
    const lifetime = yield* HostLifetime
    const unsettled = lifetime.submitOnly !== true && lifetime.recoverRuns !== false ? yield* options.notes.unsettled : []
    const handle = yield* KernelHandle
    if (unsettled.length > 0)
      yield* Effect.forkScoped(Effect.flatMap(handle.ready, kernel => Effect.provideService(settle({ threads: unsettled, gone: [] }), Kernel, kernel)))
  })

  return { contribution, resume }
}
