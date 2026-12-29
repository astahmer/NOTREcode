import { Context, Effect, Layer, PubSub, Stream } from 'effect'
import type { ThreadPullRequestBadgesEvent } from '../../contracts/thread-pull-requests-contracts.ts'
import { threadPullRequestBadgeOf } from '../../domain/current-pull-request.ts'
import type { ThreadId, ThreadPullRequestLink } from '../../domain/thread-pull-request-link.ts'
import type { ThreadDirectoryShape } from '../threads/thread-directory.ts'
import { ThreadPullRequestLinkStore } from './thread-pull-request-link-store.ts'
import type { ThreadLinkStorageFailed } from './thread-pull-request-link-store.ts'

export interface ThreadPullRequestBadgesShape {
  readonly announceChanged: (threadIds: ReadonlyArray<ThreadId>) => Effect.Effect<void>
  readonly feed: Stream.Stream<ThreadPullRequestBadgesEvent, ThreadLinkStorageFailed>
}

export class ThreadPullRequestBadges extends Context.Service<ThreadPullRequestBadges, ThreadPullRequestBadgesShape>()(
  'pr-cockpit/server/thread-links/ThreadPullRequestBadges',
) {}

const badgesOf = (links: ReadonlyArray<ThreadPullRequestLink>) => {
  const byThread = Map.groupBy(links, link => link.threadId)
  return [...byThread].flatMap(([threadId, threadLinks]) => {
    const badge = threadPullRequestBadgeOf(threadLinks)
    return badge === null ? [] : [{ threadId, badge }]
  })
}

const makeThreadPullRequestBadges: Effect.Effect<ThreadPullRequestBadgesShape, never, ThreadPullRequestLinkStore> = Effect.gen(function* () {
  const store = yield* ThreadPullRequestLinkStore
  const announcements = yield* PubSub.unbounded<ThreadId>()

  const changeOf = (threadId: ThreadId) =>
    Effect.map(store.listThreadLinks(threadId), (links): ThreadPullRequestBadgesEvent => ({
      _tag: 'Changed',
      threadId,
      badge: threadPullRequestBadgeOf(links),
    }))

  const feed = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(announcements)
      const snapshot: ThreadPullRequestBadgesEvent = { _tag: 'Snapshot', badges: badgesOf(yield* store.listAllLinks) }

      return Stream.concat(Stream.succeed(snapshot), Stream.fromSubscription(subscription).pipe(Stream.mapEffect(changeOf)))
    }),
  )

  return ThreadPullRequestBadges.of({
    announceChanged: threadIds => Effect.asVoid(PubSub.publishAll(announcements, new Set(threadIds))),
    feed,
  })
})

export const layerThreadPullRequestBadges = Layer.effect(ThreadPullRequestBadges, makeThreadPullRequestBadges)

/** The shared sweep knows every link. Check each row as the subscriber, including changes after the snapshot. */
export const readableBadges = <E>(feed: Stream.Stream<ThreadPullRequestBadgesEvent, E>, directory: ThreadDirectoryShape) => {
  const readable = (id: ThreadId) => Effect.isSuccess(directory.getThread(id))
  return feed.pipe(
    Stream.mapEffect(event =>
      Effect.gen(function* () {
        if (event._tag === 'Changed') return (yield* readable(event.threadId)) ? event : null
        const badges = yield* Effect.filter(event.badges, row => readable(row.threadId), { concurrency: 4 })

        return { ...event, badges }
      }),
    ),
    Stream.filter(event => event !== null),
  )
}
