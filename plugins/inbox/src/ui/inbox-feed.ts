import { KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Stream } from 'effect'
import { type InboxEvent, inboxWatch } from '../contracts.ts'

/**
 * The reader's unread inbox, live: the one `inbox.watch` the bell, the Notifications panel and every thread row's badge
 * follow. The feed is a snapshot then its changes, each folded in order, so it asks the transport client to replay what
 * a late row missed: a page holds one server stream however many rows it draws; a different input per island would open
 * one each.
 */
export const unreadInbox = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(inboxWatch, {}, { replay: true }))))

/**
 * The unread inbox's changes, one per burst: a snapshot or a run of rows settles for the window the Notifications badge
 * (`queryAnswers`) waits too, so the bell's count and the badge's read in step and share one `inbox.counts` call.
 */
export const settledInbox = unreadInbox.pipe(Stream.debounce(Duration.millis(150)))

/** One thread's part of the unread inbox: its rows of a snapshot, and its rows' changes. */
export const threadInbox = (threadId: string) =>
  unreadInbox.pipe(
    Stream.map((event): InboxEvent =>
      event._tag === 'Snapshot' ? { _tag: 'Snapshot', items: event.items.filter(item => item.thread === threadId), cursor: event.cursor } : event,
    ),
    // A removal names no thread: a badge that does not hold the id ignores it.
    Stream.filter(event => event._tag !== 'Upserted' || event.item.thread === threadId),
  )
