import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Stream } from 'effect'
import { type MessagesEvent, messagesWatch } from '../contracts.ts'

/** The shortest time between two reads a thread's new messages ask for. */
const refreshWindow = '2 seconds'

/**
 * A thread's newest message, then each new one: the one `messages.watch` the header chips, the subagent rows and the
 * cards follow to know the thread changed. The feed is a snapshot then its changes, so it asks the transport client to
 * replay what a late reader missed: a page holds one server stream per thread however many readers follow it.
 * The timeline's own watch already brings each message, so this one asks its `outline`: who wrote it and the kinds of its
 * extension parts, no body.
 */
export const latestMessages = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(messagesWatch, { thread: threadId, tail: 1, view: 'outline' }, { replay: true }))))

/**
 * When a reader of the thread should read again: once per window in which an event `changes` its read. A running agent
 * writes several messages a second, and a reader mounted late gets every event the page saw since the watch opened:
 * each window asks for one read at its end, so the last change is never lost.
 */
export const threadChanged = (options: { readonly thread: string; readonly changes: (event: MessagesEvent) => boolean }) =>
  latestMessages(options.thread).pipe(Stream.filter(options.changes), Stream.groupedWithin(Number.POSITIVE_INFINITY, refreshWindow), Stream.as(undefined))
