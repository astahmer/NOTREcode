import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Option, Stream } from 'effect'
import { prCockpitThreadsPullRequestBadges } from '../../contracts/thread-pull-requests-contracts.ts'
import type { ThreadPullRequestBadgesEvent } from '../../contracts/thread-pull-requests-contracts.ts'
import type { ThreadPullRequestBadge } from '../../domain/current-pull-request.ts'

/**
 * The page's connection shares one server stream among subscribers with the same operation and input; with `replay`, a
 * late subscriber gets what that stream already sent.
 */
const threadPullRequestBadgesFeed = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient

    return client.stream(prCockpitThreadsPullRequestBadges, {}, { replay: true })
  }),
)

const threadBadgeIn = (event: ThreadPullRequestBadgesEvent, threadId: string): Option.Option<ThreadPullRequestBadge | null> => {
  if (event._tag === 'Snapshot') {
    return Option.some(event.badges.find(entry => entry.threadId === threadId)?.badge ?? null)
  }
  return event.threadId === threadId ? Option.some(event.badge) : Option.none()
}

export const threadBadgeUpdates = (threadId: string) =>
  threadPullRequestBadgesFeed.pipe(
    Stream.map(event => threadBadgeIn(event, threadId)),
    Stream.filter(Option.isSome),
    Stream.map(found => found.value),
  )
