import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Option, Queue, Schedule, Stream } from 'effect'
import { delegationSubagentsWatch, delegationThreadSubagents } from '../contracts.ts'

/**
 * The page's one source of a thread's subagents (`delegation.threadSubagents`), shared by every view of them: the thread
 * row's running lines in the thread list, the subagents banner above the composer and the Subagents card (owner
 * 2026-12-20: "can't we just re-use the same data from all these places?"). Each thread's last answer is kept for the
 * page's life, so a view that mounts again draws it at once; every answer any view reads reaches the others
 * (`changes`), so they never disagree; a read that fails keeps the last answer instead of drawing none.
 */

export type ThreadSubagentsAnswer = typeof delegationThreadSubagents.output.Type

/** The threads whose last answer this page keeps: the ones a person switches between. */
const keptThreads = 32

const kept = new Map<string, ThreadSubagentsAnswer>()
const listeners = new Map<string, Set<(answer: ThreadSubagentsAnswer) => void>>()

const publish = (threadId: string, answer: ThreadSubagentsAnswer) => {
  kept.delete(threadId)
  kept.set(threadId, answer)
  const oldest = kept.keys().next()
  if (kept.size > keptThreads && oldest.done !== true) kept.delete(oldest.value)
  for (const listener of listeners.get(threadId) ?? []) listener(answer)
}

/** The most threads one subscription follows (the operation's own bound). */
const followedLimit = 100

/** One page's followed threads and the wake of its one subscription, per client: a test's scene has its own. */
interface Following {
  readonly followers: Map<string, number>
  readonly wake: () => void
}

const following = new WeakMap<KernelClient['Service'], Following>()

/**
 * The page's one `delegation.subagentsWatch` over every followed thread. It starts again on the followed set only once
 * a burst of mounts and unmounts settles, so a list that re-arranges (its rows unmount and mount again) keeps it; a
 * dropped subscription starts again after a pause.
 */
const drive = (client: KernelClient['Service'], followers: ReadonlyMap<string, number>, queue: Queue.Dequeue<void>) =>
  Stream.fromQueue(queue).pipe(
    Stream.debounce('300 millis'),
    Stream.map(() => [...followers.keys()].toSorted().slice(0, followedLimit)),
    Stream.changesWith((a, b) => a.join('\u0000') === b.join('\u0000')),
    Stream.switchMap(threads =>
      threads.length === 0
        ? Stream.empty
        : client.stream(delegationSubagentsWatch, { threads }).pipe(
            Stream.retry(Schedule.spaced('5 seconds')),
            Stream.catchCause(() => Stream.empty),
          ),
    ),
    Stream.runForEach(event => Effect.sync(() => publish(event.threadId, event.answer))),
  )

const followingOf = Effect.fn('subagents following')(function* (client: KernelClient['Service']) {
  const known = following.get(Connection.of(client))
  if (known !== undefined) return known
  const queue = yield* Queue.sliding<void>(1)
  const created: Following = { followers: new Map(), wake: () => Queue.offerUnsafe(queue, undefined) }
  following.set(Connection.of(client), created)
  yield* Effect.forkDetach(drive(client, created.followers, queue))

  return created
})

export class ThreadSubagentsSource {
  /**
   * The thread's answers for as long as the view follows it, from the page's one subscription: the kept answer first
   * when there is one, then each change. No read, watch or poll of its own.
   */
  static readonly follow = (threadId: string): Stream.Stream<ThreadSubagentsAnswer, never, KernelClient> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const client = yield* KernelClient
        const page = yield* followingOf(client)
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            page.followers.set(threadId, (page.followers.get(threadId) ?? 0) + 1)
            page.wake()
          }),
          () =>
            Effect.sync(() => {
              const count = (page.followers.get(threadId) ?? 1) - 1
              if (count === 0) page.followers.delete(threadId)
              else page.followers.set(threadId, count)
              page.wake()
            }),
        )

        return Stream.concat(Stream.fromIterable(Option.toArray(ThreadSubagentsSource.kept(threadId))), ThreadSubagentsSource.changes(threadId))
      }),
    )

  /** The thread's last answer this page read, if any. */
  static readonly kept = (threadId: string): Option.Option<ThreadSubagentsAnswer> => Option.fromNullishOr(kept.get(threadId))

  /** Reads the thread's subagents and hands the answer to every view; a failed read answers the kept one when there is one. */
  static readonly read = (threadId: string) =>
    KernelClient.use(client => client.invoke(delegationThreadSubagents, { threadId })).pipe(
      Effect.tap(answer => Effect.sync(() => publish(threadId, answer))),
      Effect.catch(error =>
        Option.match(ThreadSubagentsSource.kept(threadId), {
          onNone: () => Effect.fail(error),
          onSome: Effect.succeed,
        }),
      ),
    )

  /** Every answer any view reads for the thread from now on. */
  static readonly changes = (threadId: string): Stream.Stream<ThreadSubagentsAnswer> =>
    Stream.callback<ThreadSubagentsAnswer>(queue =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (answer: ThreadSubagentsAnswer) => Queue.offerUnsafe(queue, answer)
          const known = listeners.get(threadId) ?? new Set()
          known.add(listener)
          listeners.set(threadId, known)
          return listener
        }),
        listener =>
          Effect.sync(() => {
            const known = listeners.get(threadId)
            known?.delete(listener)
            if (known?.size === 0) listeners.delete(threadId)
          }),
      ).pipe(Effect.andThen(Effect.never)),
    )

  /** Hands an answer to every view as a read would: what a test or another reader of the same operation already holds. */
  static readonly publish = (threadId: string, answer: ThreadSubagentsAnswer) => Effect.sync(() => publish(threadId, answer))
}
