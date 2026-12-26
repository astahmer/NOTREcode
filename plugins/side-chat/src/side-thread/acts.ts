import { sideChatLinkKind, threadsSideOpen } from '../contracts.ts'
import { threadsArchive, threadsGet, threadsList, threadsUnarchive } from '@notrecode/threads/contracts'
import { toasts } from '@notrecode/web-plugin/toast'
import { Effect } from 'effect'
import { describeError } from '@notrecode/web-plugin/errors'
import type { SideThread, SideThreads } from '@notrecode/web-plugin/side-thread'

/**
 * What opening and discarding a side chat ask the server for (`page.thread.side.open`, `.discard`). The page loads
 * it with the first one, so the two plugins' Schemas stay out of its entry.
 */

type Client = Parameters<SideThreads['open']>[0]['client']

/** A line for the person: a failure names the way to try again. */
const told = (message: string) => Effect.sync(() => toasts.show({ message }))

/** One side chat of a thread by its id; a discarded one is restored, since nothing opens on an archived thread. */
const named = Effect.fn('side chat find')(function* (client: Client, main: string, threadId: string) {
  const page = yield* client.invoke(threadsList, { parent: main, linkKind: sideChatLinkKind, includeArchived: true, limit: 200 })
  const found = page.threads.find(thread => thread.id === threadId)
  if (found === undefined) {
    yield* told('This side chat is gone. Start a new one from the thread’s menu.')
    return null
  }
  if (found.archivedAt !== null) yield* client.invoke(threadsUnarchive, { thread: threadId })
  const chat: SideThread = { main, threadId, after: found.forkedFrom?.seq ?? 0, at: found.createdAt, leftOut: false, title: found.title }

  return chat
})

/** The thread's latest side chat, or a new one from its last completed step. */
const latest = Effect.fn('side chat open')(function* (client: Client, main: string, fresh: boolean) {
  const { sideChat, leftOut } = yield* client.invoke(threadsSideOpen, { thread: main, new: fresh })
  const chat: SideThread = {
    main,
    threadId: sideChat.threadId,
    after: sideChat.parentSeq,
    at: sideChat.createdAt,
    leftOut,
    title: sideChat.title,
  }

  return chat
})

/** The side chat to show beside `main`, or null when there is none to show and the person was told why. */
const open: SideThreads['open'] = options =>
  Effect.gen(function* () {
    if (options.side === '') return yield* latest(options.client, options.main, options.fresh)

    return yield* named(options.client, options.main, options.side)
  }).pipe(Effect.catch(error => Effect.as(told(`Could not open the side chat: ${describeError(error)}. Try again.`), null)))

/** Archives a side chat with an Undo that opens it again; answers whether it went. */
const discard: SideThreads['discard'] = options =>
  options.client.invoke(threadsArchive, { thread: options.side }).pipe(
    Effect.tap(() =>
      Effect.sync(() =>
        toasts.show({
          message: 'Discarded the side chat',
          action: { label: 'Undo', command: 'thread.side.open', input: { threadId: options.main, side: options.side } },
        }),
      ),
    ),
    Effect.as(true),
    Effect.catch(error => Effect.as(told(`Could not discard the side chat: ${describeError(error)}. Try again.`), false)),
  )

/** What it is called now; `''` when that could not be read, which changes nothing on screen. */
const titleOf: SideThreads['titleOf'] = options =>
  options.client.invoke(threadsGet, { thread: options.threadId }).pipe(
    Effect.map(thread => thread.title),
    Effect.orElseSucceed(() => ''),
  )

/** What the page asks a side chat's plugin to do. */
export const sideChatActs = { open, discard, titleOf }
