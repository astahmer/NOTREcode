import { Record, Schema } from 'effect'
import type { Thread } from '../contracts.ts'

/**
 * Where the list stands in the server's `threads.watch` history: the generation its cursors belong to, the revision the
 * last relist was read at, and the newest change applied to each thread. Revisions only order changes of one generation,
 * so a cursor of another generation starts the record over.
 */
export const ThreadFeedState = Schema.Struct({
  generation: Schema.String,
  /** The revision the last full relist was read at: every change at or below it is already in its rows. */
  floor: Schema.Number,
  /** Per thread, the revision of the newest change applied and whether it removed the row. */
  seen: Schema.Record(Schema.String, Schema.Struct({ revision: Schema.Number, removed: Schema.Boolean })),
  /**
   * How many removals came without a cursor. The access to a thread was taken away, the thread itself did not change, so
   * no revision orders that removal and a page: a read says instead how many the list had when it asked.
   */
  withdrawals: Schema.Number,
  /** Per thread taken away like that and not sent again since, which of those removals took it. */
  withdrawn: Schema.Record(Schema.String, Schema.Number),
})
export type ThreadFeedState = typeof ThreadFeedState.Type

const parse = (cursor: string | undefined) => {
  if (cursor === undefined) return undefined
  const split = cursor.lastIndexOf(':')
  const revision = Number(cursor.slice(split + 1))
  if (split < 0 || !Number.isInteger(revision)) return undefined

  return { generation: cursor.slice(0, split), revision }
}

const inGeneration = (feed: ThreadFeedState, generation: string): ThreadFeedState =>
  feed.generation === generation ? feed : { ...feed, generation, floor: 0, seen: {} }

/** The feed after the server sent this thread: this person reads it again, so no earlier removal holds it back. */
const restored = (feed: ThreadFeedState, thread: string): ThreadFeedState =>
  feed.withdrawn[thread] === undefined ? feed : { ...feed, withdrawn: Record.remove(feed.withdrawn, thread) }

/**
 * A change to apply, or `undefined` for one the list already holds: a duplicate, a change older than the newest one for
 * that thread, or one the last relist already read. A change without a cursor (access taken away) always applies.
 */
const acceptChange = (feed: ThreadFeedState, change: { readonly thread: string; readonly cursor?: string | undefined; readonly removed: boolean }) => {
  const at = parse(change.cursor)
  if (at === undefined) {
    if (!change.removed) return restored(feed, change.thread)
    const withdrawals = feed.withdrawals + 1

    return { ...feed, withdrawals, withdrawn: { ...feed.withdrawn, [change.thread]: withdrawals } }
  }
  const current = inGeneration(feed, at.generation)
  const newest = current.seen[change.thread]
  if (at.revision <= current.floor || (newest !== undefined && at.revision <= newest.revision)) return undefined

  const applied = { ...current, seen: { ...current.seen, [change.thread]: { revision: at.revision, removed: change.removed } } }

  return change.removed ? applied : restored(applied, change.thread)
}

/**
 * The rows of a read without the threads taken away after it was asked for (`asked`: the feed's `withdrawals` then). The
 * read may have been answered while this person could still see them, so it cannot bring them back; a read asked for
 * after the removal can.
 */
const withoutWithdrawn = (feed: ThreadFeedState, threads: ReadonlyArray<Thread>, asked = 0): ReadonlyArray<Thread> =>
  threads.filter(thread => (feed.withdrawn[thread.id] ?? 0) <= asked)

/**
 * The rows of a page read at `since`, as the feed has them: a thread removed after the page was read stays out, so a page
 * that answers after an archive never draws the archived row again, and one changed after it keeps the row it changed to.
 */
const pageRows = (
  feed: ThreadFeedState,
  page: { readonly threads: ReadonlyArray<Thread>; readonly since?: string | undefined; readonly asked?: number | undefined },
  shown: ReadonlyArray<Thread>,
) => {
  const at = parse(page.since)
  const read = withoutWithdrawn(feed, page.threads, page.asked)
  if (at === undefined) return { feed, threads: read }
  if (at.generation !== feed.generation) return { feed: inGeneration(feed, at.generation), threads: read }
  const newer = (thread: Thread) => (feed.seen[thread.id]?.revision ?? -1) > at.revision
  const rows = new Map(shown.map(thread => [thread.id, thread]))

  return {
    feed,
    threads: read.flatMap(thread => {
      if (!newer(thread)) return [thread]
      if (feed.seen[thread.id]?.removed === true) return []

      return [rows.get(thread.id) ?? thread]
    }),
  }
}

/** A relist read at `since` holds every change up to it: older ones arriving after it are dropped. */
const relisted = (feed: ThreadFeedState, since: string | undefined): ThreadFeedState => {
  const at = parse(since)
  if (at === undefined) return feed
  const current = inGeneration(feed, at.generation)

  return { ...current, floor: Math.max(current.floor, at.revision) }
}

/** Whether the last relist was read at this cursor or after it. A cursor of another generation, or none, is not held. */
const holds = (feed: ThreadFeedState, cursor: string | undefined): boolean => {
  const at = parse(cursor)

  return at !== undefined && at.generation === feed.generation && at.revision <= feed.floor
}

/** The list's place in the `threads.watch` history and the rules that keep its rows to the newest change. */
export class ThreadFeed {
  static readonly empty: ThreadFeedState = { generation: '', floor: 0, seen: {}, withdrawals: 0, withdrawn: {} }
  static readonly accept = acceptChange
  static readonly page = pageRows
  static readonly withoutWithdrawn = withoutWithdrawn
  static readonly relisted = relisted
  static readonly holds = holds
}
