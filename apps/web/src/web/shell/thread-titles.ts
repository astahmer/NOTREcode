import { ThreadFeed, type ThreadFeedState } from '@notrecode/runtime-contracts/thread-feed'
import { type ThreadsEvent, threadsTitles, threadsWatch } from '@notrecode/threads/contracts'
import { type PendingGuess, type ThreadGuessEvent, ThreadGuesses } from '@notrecode/web-plugin/thread-guesses'
import type { TransportClient } from '@notrecode/transport/client'
import { Array, Effect, Stream } from 'effect'
import { KernelClient } from '../kernel-client.ts'
import { ShellMessage } from './shell-model.ts'

interface Listed {
  readonly id: string
  readonly title: string
  readonly updatedAt: number
}

/**
 * The newest page only: the phone landing draws eight, and a tab whose thread is older names it from its own read until
 * that thread's next upsert (owner 2026-12-19: two hundred threads were a 65 kB snapshot on every load). A tab's project
 * comes from `readThreadProjects` for the same reason.
 */
const kept = 25

/** `threads.list`'s order: the newest activity first, then the id. */
const newestFirst = (left: Listed, right: Listed) => right.updatedAt - left.updatedAt || (right.id > left.id ? 1 : right.id < left.id ? -1 : 0)

interface Titles {
  readonly listed: ReadonlyArray<Listed>
  readonly feed: ThreadFeedState
  /** The renames and archives pressed on this page whose write is in flight, drawn over `listed`. */
  readonly guesses: ReadonlyArray<PendingGuess>
  /** What the shell was last told. */
  readonly shown: ReadonlyArray<Listed>
}

/** The titles after `event`, or `undefined` for a change a resumed watch replays that the titles already hold. */
const applied = (titles: Titles, event: ThreadsEvent): Titles | undefined => {
  if (event._tag === 'Gone' || event._tag === 'Bookmark') return titles
  if (event._tag === 'Snapshot')
    return {
      ...titles,
      listed: event.threads.map(thread => ({ id: thread.id, title: thread.title, updatedAt: thread.updatedAt })),
      feed: ThreadFeed.relisted(titles.feed, event.cursor),
    }
  const removed = event._tag === 'Removed'
  const threadId = removed ? event.thread : event.thread.id
  const feed = ThreadFeed.accept(titles.feed, { thread: threadId, cursor: event.cursor, removed })
  if (feed === undefined) return undefined
  const others = titles.listed.filter(each => each.id !== threadId)
  if (removed) return { ...titles, listed: others, feed }

  return { ...titles, listed: [...others, { id: threadId, title: event.thread.title, updatedAt: event.thread.updatedAt }], feed }
}

/** Whether this renamed thread is older than the page: it has no row here, and not because the server removed it. */
const isUnlisted = (titles: Titles, threadId: string) => !titles.listed.some(each => each.id === threadId) && !ThreadFeed.hasLeft(titles.feed, threadId)

/**
 * The titles after one step of a rename or an archive pressed on this page. A renamed thread older than the page has no row
 * here: the server moves it to the top, so it takes its place there at once.
 */
const guessed = (titles: Titles, event: ThreadGuessEvent): Titles => {
  const guess = event.guess
  const guesses = ThreadGuesses.pendingAfter(titles.guesses, event)
  if (event.step !== 'held') return { ...titles, guesses }
  const unlisted = guess._tag === 'Renamed' && isUnlisted(titles, guess.threadId)
  // A row newer than the archive was restored since. Otherwise the thread has left, before the server's removal says so:
  // a rename still in flight must not read as one of a thread older than the page.
  const archived = guess._tag === 'Archived' && !titles.listed.some(each => each.id === guess.threadId && each.updatedAt >= event.at)
  return {
    ...titles,
    guesses,
    feed: archived ? ThreadFeed.archivedHere(titles.feed, [guess.threadId]) : titles.feed,
    listed: unlisted
      ? [...titles.listed, { id: guess.threadId, title: guess.title, updatedAt: event.at }]
      : ThreadGuesses.settled(titles.listed, { id: event.id, guess, at: event.at }),
  }
}

/** The rows the shell shows: the newest page, with every change in flight drawn over it. */
const drawn = (titles: Titles): ReadonlyArray<Listed> => {
  const unlisted = titles.guesses.flatMap(({ guess }) =>
    guess._tag === 'Renamed' && isUnlisted(titles, guess.threadId) ? [{ id: guess.threadId, title: guess.title, updatedAt: Number.MAX_SAFE_INTEGER }] : [],
  )
  return [...ThreadGuesses.drawn(titles.listed, titles.guesses), ...unlisted].toSorted(newestFirst).slice(0, kept)
}

const sameTitles = (left: ReadonlyArray<Listed>, right: ReadonlyArray<Listed>) =>
  left.length === right.length && left.every((each, index) => each.id === right[index]?.id && each.title === right[index]?.title)

type TitleChange = { readonly _tag: 'Fed'; readonly event: ThreadsEvent } | { readonly _tag: 'Guessed'; readonly event: ThreadGuessEvent }

/** How many threads one `threads.titles` call reads (its own cap): the open tabs' threads are read in pages of it. */
const titlesPage = 100

/**
 * The project of each thread `threadIds` names, by thread id, from one bounded `threads.titles` read per page of them:
 * a tab's prefix (`web.tabProject`) and its switcher preview name it. The read is the tabs' own, whatever page of the
 * thread list their threads are on — this watch names the newest 25 and holds no project at all, so a tab on an older
 * thread would lose its project exactly when its neighbour keeps one. A thread this page may not read is left out, so
 * its tab names none. Its contract is named rather than its id, as the questions panel reads it: this module is fetched
 * beside the connection (`ShellRead`'s late load), so the contract comes with it, not with the page.
 */
export const readThreadProjects = (client: TransportClient, threadIds: ReadonlyArray<string>): Effect.Effect<Readonly<Record<string, string | null>>> =>
  Effect.forEach(
    Array.chunksOf([...new Set(threadIds.filter(threadId => threadId !== ''))], titlesPage),
    threads =>
      client.invoke(threadsTitles, { threads }).pipe(
        Effect.map(page => page.threads),
        Effect.orElseSucceed((): ReadonlyArray<{ readonly id: string; readonly project: string | null }> => []),
      ),
    { concurrency: 3 },
  ).pipe(Effect.map(pages => Object.fromEntries(pages.flatMap(page => page.map(thread => [thread.id, thread.project] as const)))))

/**
 * The titles the shell still needs (the phone drawer, a tab's title, the palette's hints) and the threads that leave the
 * list (their tabs close), from one `threads.watch`: its snapshot, then each upsert or removal applied in place. The
 * shell read `threads.list {limit: 200}` (63 kB) again on every event of a second watch, several times a second while a
 * turn ran; now an event that changes no title or order sends nothing. A rename or an archive pressed on this page shows
 * at once (`ThreadGuesses`); a tab closes only when the server's own removal arrives, so a refused archive closes none.
 * The projects a tab's prefix names come from their own read (`readThreadProjects`), never from this page's cap.
 */
export const threadListChanges: Stream.Stream<ShellMessage, never, KernelClient> = Stream.unwrap(
  KernelClient.use(client => Effect.succeed(client.stream(threadsWatch, { limit: kept }))),
).pipe(
  Stream.map((event): TitleChange => ({ _tag: 'Fed', event })),
  Stream.merge(ThreadGuesses.changes.pipe(Stream.map((event): TitleChange => ({ _tag: 'Guessed', event }))), { haltStrategy: 'left' }),
  Stream.mapAccum(
    (): Titles => ({ listed: [], feed: ThreadFeed.empty, guesses: [], shown: [] }),
    (titles, change) => {
      const changed = change._tag === 'Fed' ? applied(titles, change.event) : guessed(titles, change.event)
      if (changed === undefined) return [titles, []]
      const shown = drawn(changed)
      const next = { ...changed, listed: changed.listed.toSorted(newestFirst), shown }
      const fed = change._tag === 'Fed' ? change.event : undefined
      const left = fed?._tag === 'Removed' ? [ShellMessage.ThreadLeftList({ threadId: fed.thread })] : []
      if (fed?._tag !== 'Snapshot' && sameTitles(titles.shown, shown)) return [next, left]
      ThreadGuesses.recent.publish(shown)
      return [next, [ShellMessage.ReceivedThreadTitles({ threads: shown.map(each => ({ threadId: each.id, title: each.title })) }), ...left]]
    },
  ),
  Stream.catch(() => Stream.empty),
)
