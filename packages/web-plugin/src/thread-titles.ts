import type { TransportClient } from '@notrecode/transport/client'
import { Array, Effect, Schema } from 'effect'

/**
 * The titles a panel names its rows by. A panel draws a few threads out of the installation — the ones its runs drive,
 * its processes belong to, its holders hold — so each reads `threads.get` for the threads it draws and never a whole
 * page of `threads.list` that it would throw away. Every read goes through the page's one client with `maxAge`, so two
 * panels drawing the same thread ask the server once.
 *
 * The threads plugin stays an optional peer: `threads.get` arrives through `invokeById`, and a page without it, or one
 * whose credential may not read it, answers no title. The caller then names the row by its run's kind, its process's
 * name or its thread's short id, which is why a title here is optional and never a failure.
 */

/** How long the panels of one page share a thread title they read: a rename shows after this at worst. */
const threadTitleMaxAge = 30_000

/** What one `threads.get` answers that a row names: the id it was read by and its title, which may still be empty. */
export const ThreadTitle = Schema.Struct({ id: Schema.String, title: Schema.String })
export type ThreadTitle = typeof ThreadTitle.Type

/** The thread ids a list of rows draws, without the rows that drive no thread and without asking twice. */
const drawnThreads = (threadIds: ReadonlyArray<string | null>): ReadonlyArray<string> => [...new Set(threadIds.filter(threadId => threadId !== null))]

/** The title of each thread `threadIds` names that answered one: a thread this reader may not read is simply absent. */
export const readThreadTitles = (client: TransportClient, threadIds: ReadonlyArray<string | null>): Effect.Effect<ReadonlyArray<ThreadTitle>> =>
  Effect.forEach(
    drawnThreads(threadIds),
    thread =>
      client.invokeById('threads.get', { thread }, { readOnly: true, maxAge: threadTitleMaxAge }).pipe(
        Effect.flatMap(value => Schema.decodeUnknownEffect(ThreadTitle)(value)),
        Effect.option,
      ),
    { concurrency: 8 },
  ).pipe(Effect.map(Array.getSomes))

/** The title a row draws beside its own name, `''` when the thread is missing from the read, unnamed or drove no row. */
export const titleOfThread = (titles: ReadonlyArray<ThreadTitle>, threadId: string | null): string =>
  threadId === null ? '' : (titles.find(titled => titled.id === threadId)?.title ?? '')
