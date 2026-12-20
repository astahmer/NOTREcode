import { type ThreadsEvent, threadsWatch } from '@notrecode/threads/contracts'
import { ThreadFeed, type ThreadFeedState } from '@notrecode/threads/thread-feed'
import { Effect, Stream } from 'effect'
import { KernelClient } from '../kernel-client.ts'
import { ShellMessage } from './shell-model.ts'

interface Listed {
  readonly threadId: string
  readonly title: string
  readonly updatedAt: number
}

/**
 * The newest page only: the phone landing draws eight, and a tab whose thread is older names it from its own read until
 * that thread's next upsert (owner 2026-12-19: two hundred threads were a 65 kB snapshot on every load).
 */
const kept = 25

/** `threads.list`'s order: the newest activity first, then the id. */
const newestFirst = (left: Listed, right: Listed) =>
  right.updatedAt - left.updatedAt || (right.threadId > left.threadId ? 1 : right.threadId < left.threadId ? -1 : 0)

interface Titles {
  readonly listed: ReadonlyArray<Listed>
  readonly feed: ThreadFeedState
}

/** The titles after `event`, or `undefined` for a change a resumed watch replays that the titles already hold. */
const applied = (titles: Titles, event: ThreadsEvent): Titles | undefined => {
  if (event._tag === 'Gone' || event._tag === 'Bookmark') return titles
  if (event._tag === 'Snapshot')
    return {
      listed: event.threads.map(thread => ({ threadId: thread.id, title: thread.title, updatedAt: thread.updatedAt })),
      feed: ThreadFeed.relisted(titles.feed, event.cursor),
    }
  const removed = event._tag === 'Removed'
  const threadId = removed ? event.thread : event.thread.id
  const feed = ThreadFeed.accept(titles.feed, { thread: threadId, cursor: event.cursor, removed })
  if (feed === undefined) return undefined
  const others = titles.listed.filter(each => each.threadId !== threadId)
  if (removed) return { listed: others, feed }

  return { listed: [...others, { threadId, title: event.thread.title, updatedAt: event.thread.updatedAt }], feed }
}

const sameTitles = (left: ReadonlyArray<Listed>, right: ReadonlyArray<Listed>) =>
  left.length === right.length && left.every((each, index) => each.threadId === right[index]?.threadId && each.title === right[index]?.title)

/**
 * The titles the shell still needs (the phone drawer, a tab's title, the palette's hints) and the threads that leave the
 * list (their tabs close), from one `threads.watch`: its snapshot, then each upsert or removal applied in place. The
 * shell read `threads.list {limit: 200}` (63 kB) again on every event of a second watch, several times a second while a
 * turn ran; now an event that changes no title or order sends nothing.
 */
export const threadListChanges: Stream.Stream<ShellMessage, never, KernelClient> = Stream.unwrap(
  KernelClient.use(client => Effect.succeed(client.stream(threadsWatch, { limit: kept }))),
).pipe(
  Stream.mapAccum(
    (): Titles => ({ listed: [], feed: ThreadFeed.empty }),
    (titles, event) => {
      const changed = applied(titles, event)
      if (changed === undefined) return [titles, []]
      const next = { ...changed, listed: changed.listed.toSorted(newestFirst) }
      const shown = next.listed.slice(0, kept)
      const left = event._tag === 'Removed' ? [ShellMessage.ThreadLeftList({ threadId: event.thread })] : []
      if (event._tag !== 'Snapshot' && sameTitles(titles.listed.slice(0, kept), shown)) return [next, left]
      return [next, [ShellMessage.ReceivedThreadTitles({ threads: shown.map(each => ({ threadId: each.threadId, title: each.title })) }), ...left]]
    },
  ),
  Stream.catch(() => Stream.empty),
)
