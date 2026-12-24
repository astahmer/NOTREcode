import { Record, Schema } from 'effect'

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
   * How many removals were applied. A revision orders a removal and a read only when both carry a cursor, and a removal
   * for access taken away has none, nor has a search: a read says instead how many removals the list had when it asked.
   */
  removals: Schema.Number,
  /**
   * Per thread removed and not sent again since: which removal took it, and what orders a page against it. `dated`: the
   * server's own archive or purge, by its revision. `undated`: access taken away (which an archive after it does not give
   * back) or a purge confirmed on this page, by `asked` alone. `here`: an archive confirmed on this page whose event is
   * still on its way, by `asked`, except for a row the page already holds as archived.
   */
  left: Schema.Record(Schema.String, Schema.Struct({ removal: Schema.Number, by: Schema.Literals(['dated', 'undated', 'here']) })),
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

/** What ordering needs of a row; the lists hand over their whole threads and get them back. */
interface FeedRow {
  readonly id: string
  readonly archivedAt: number | null
}

/** The feed after the server sent this thread: this person reads it again, so no earlier removal holds it back. */
const restored = (feed: ThreadFeedState, thread: string): ThreadFeedState =>
  feed.left[thread] === undefined ? feed : { ...feed, left: Record.remove(feed.left, thread) }

/** The feed after one more removal, which took this thread. */
const departed = (feed: ThreadFeedState, thread: string, by: 'dated' | 'undated' | 'here'): ThreadFeedState => {
  const removals = feed.removals + 1

  return { ...feed, removals, left: { ...feed.left, [thread]: { removal: removals, by: feed.left[thread]?.by === 'undated' ? 'undated' : by } } }
}

/** The feed once the server took an archive of these threads pressed on this page, before its own event says so. */
const archivedHere = (feed: ThreadFeedState, threads: ReadonlyArray<string>): ThreadFeedState =>
  threads.reduce((current, thread) => (current.left[thread] === undefined ? departed(current, thread, 'here') : current), feed)

/** The feed once the server purged this thread on this page: no read asked for before holds it, as archived neither. */
const purgedHere = (feed: ThreadFeedState, thread: string): ThreadFeedState => departed(feed, thread, 'undated')

interface FeedChange {
  readonly thread: string
  readonly cursor?: string | undefined
  readonly removed: boolean
}

/** The feed after a change of its own generation. */
const applied = (feed: ThreadFeedState, change: FeedChange, revision: number): ThreadFeedState => {
  const seen = { ...feed, seen: { ...feed.seen, [change.thread]: { revision, removed: change.removed } } }

  return change.removed ? departed(seen, change.thread, 'dated') : restored(seen, change.thread)
}

const isNewest = (feed: ThreadFeedState, thread: string, revision: number) => revision > (feed.seen[thread]?.revision ?? -1)

/**
 * A change to apply, or `undefined` for one the list already holds: a duplicate, a change older than the newest one for
 * that thread, or one the last relist already read. A change without a cursor (access taken away) always applies.
 */
const acceptChange = (feed: ThreadFeedState, change: FeedChange) => {
  const at = parse(change.cursor)
  if (at === undefined) return change.removed ? departed(feed, change.thread, 'undated') : restored(feed, change.thread)
  const current = inGeneration(feed, at.generation)

  return at.revision > current.floor && isNewest(current, change.thread, at.revision) ? applied(current, change, at.revision) : undefined
}

/**
 * The feed after a change the last relist already read but nobody applied, or `undefined` for any other change. The
 * relist's rows hold it; rows read apart from the relist (a subagent page, Running, the search hits) may not.
 */
const overtakenChange = (feed: ThreadFeedState, change: FeedChange) => {
  const at = parse(change.cursor)
  if (at === undefined || at.generation !== feed.generation || at.revision > feed.floor) return undefined

  return isNewest(feed, change.thread, at.revision) ? applied(feed, change, at.revision) : undefined
}

/**
 * The rows of a read without the threads removed after it was asked for (`asked`: the feed's `removals` then). The read
 * may have been answered before the removal, so it cannot bring them back; a read asked for after it can.
 */
const withoutRemoved = <Row extends FeedRow>(feed: ThreadFeedState, threads: ReadonlyArray<Row>, asked = 0): ReadonlyArray<Row> =>
  threads.filter(thread => (feed.left[thread.id]?.removal ?? 0) <= asked)

/** Whether the server removed this thread and has not sent it again since. */
const hasLeft = (feed: ThreadFeedState, thread: string) => feed.left[thread] !== undefined

/**
 * The rows of a page read at `since`, as the feed has them: a thread removed after the page was read stays out, so a page
 * that answers after an archive never draws the archived row again, and one changed after it keeps the row it changed to.
 * The page's cursor orders it against an archive better than `asked` does: a page asked for before the archive and read
 * after it holds the archived row when the list shows archived threads.
 */
const pageRows = <Row extends FeedRow>(
  feed: ThreadFeedState,
  page: { readonly threads: ReadonlyArray<Row>; readonly since?: string | undefined; readonly asked?: number | undefined },
  shown: ReadonlyArray<Row>,
) => {
  const at = parse(page.since)
  if (at === undefined) return { feed, threads: withoutRemoved(feed, page.threads, page.asked) }
  const read = page.threads.filter(thread => {
    const left = feed.left[thread.id]
    if (left === undefined || left.by === 'dated' || left.removal <= (page.asked ?? 0)) return true

    return left.by === 'here' && thread.archivedAt !== null
  })
  if (at.generation !== feed.generation) return { feed: inGeneration(feed, at.generation), threads: read }
  const newer = (thread: Row) => (feed.seen[thread.id]?.revision ?? -1) > at.revision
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

/** The shown rows a page read at `since` came too early for: sent after it was read, and not in it. */
const missedByPage = <Row extends FeedRow>(
  feed: ThreadFeedState,
  page: { readonly threads: ReadonlyArray<Row>; readonly since?: string | undefined },
  shown: ReadonlyArray<Row>,
): ReadonlyArray<Row> => {
  const at = parse(page.since)
  if (at === undefined || at.generation !== feed.generation) return []
  const listed = new Set(page.threads.map(thread => thread.id))

  return shown.filter(thread => {
    const newest = feed.seen[thread.id]
    return newest !== undefined && !newest.removed && newest.revision > at.revision && !listed.has(thread.id)
  })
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
  static readonly empty: ThreadFeedState = { generation: '', floor: 0, seen: {}, removals: 0, left: {} }
  static readonly accept = acceptChange
  static readonly overtaken = overtakenChange
  static readonly archivedHere = archivedHere
  static readonly purgedHere = purgedHere
  static readonly page = pageRows
  static readonly missedByPage = missedByPage
  static readonly withoutRemoved = withoutRemoved
  static readonly relisted = relisted
  static readonly holds = holds
  static readonly hasLeft = hasLeft
}
