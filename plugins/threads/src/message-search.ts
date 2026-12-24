import type { Thread, ThreadSearchHit, ThreadSearchMessage } from './contracts.ts'
import { Clock, Duration, Effect } from 'effect'
import { ThreadSearch } from './search.ts'
import type { FoundMessage, ThreadsStore } from './store.ts'

/** Messages one search of a thread answers with: what the 40-question trial of 2026-12-24 gave its agents. */
const defaultLimit = 12

/** Characters of a hit before and after the word it was found by. */
const around = { before: 120, after: 200 }

/** A query with more words than this is a sentence: its words of three letters or fewer match half of every thread. */
const sentenceWords = 8

/** What one search may read of a thread while its server has no index: newest messages first, a page at a time. */
export const walkBounds = { page: 200, characters: 2_000_000, time: Duration.seconds(1) }

const toolOutput = 'tool calls and their output'

interface Found {
  readonly messages: ReadonlyArray<FoundMessage>
  readonly matches: number
  /** The oldest message a walk reached when it stopped before the thread's start. */
  readonly stoppedAt?: number | undefined
}

/** The words worth asking for: in a sentence the short ones go, unless they carry a digit (`D4`) or nothing else is left. */
const telling = (words: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (words.length <= sentenceWords) return words
  const long = words.filter(word => word.length > 3 || /\d/u.test(word))
  return long.length === 0 ? words : long
}

/** One line around the word fewest of the found messages hold: the word that tells this message from the others. */
const snippetOf = (input: { readonly text: string; readonly words: ReadonlyArray<string>; readonly heldBy: ReadonlyMap<string, number> }): string => {
  const text = input.text.replace(/\s+/gu, ' ').trim()
  const lower = text.toLowerCase()
  const rarest = input.words
    .filter(word => lower.includes(word))
    .reduce<string | undefined>((best, word) => (best === undefined || (input.heldBy.get(word) ?? 0) < (input.heldBy.get(best) ?? 0) ? word : best), undefined)
  const at = rarest === undefined ? 0 : lower.indexOf(rarest)
  const start = Math.max(0, at - around.before)
  const end = Math.min(text.length, at + (rarest?.length ?? 0) + around.after)
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

const holders = (texts: ReadonlyArray<string>, words: ReadonlyArray<string>): ReadonlyMap<string, number> => {
  const lowered = texts.map(text => text.toLowerCase())
  return new Map(words.map(word => [word, lowered.filter(text => text.includes(word)).length]))
}

/**
 * Without an index (being built, or no room for it) the newest messages are read a page at a time, other work running
 * between two pages, until the thread's start or a bound. A match weighs its words by how few of the read messages hold
 * them, as the index does.
 */
const walk = Effect.fn('threads search walk')(function* (input: {
  readonly store: ThreadsStore
  readonly thread: string
  readonly words: ReadonlyArray<string>
  readonly limit: number
}) {
  const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(walkBounds.time)
  const matched: Array<{ readonly id: string; readonly held: ReadonlyArray<string> }> = []
  const heldBy = new Map<string, number>()
  let read = 0
  let characters = 0
  let before: number | undefined
  let stopped: string | undefined
  while (true) {
    const page = yield* input.store.searchEntries({ thread: input.thread, before, limit: walkBounds.page })
    for (const entry of page) {
      const text = entry.text.toLowerCase()
      const held = input.words.filter(word => text.includes(word))
      for (const word of held) heldBy.set(word, (heldBy.get(word) ?? 0) + 1)
      if (held.length > 0) matched.push({ id: entry.id, held })
      characters += text.length
    }
    read += page.length
    const last = page.at(-1)
    if (last === undefined || page.length < walkBounds.page) break
    before = last.entry
    if (characters >= walkBounds.characters || (yield* Clock.currentTimeMillis) >= until) {
      stopped = last.id
      break
    }
    yield* Effect.yieldNow
  }
  const weight = (held: ReadonlyArray<string>) => held.reduce((sum, word) => sum + Math.log(1 + read / (heldBy.get(word) ?? 1)), 0)
  const best = matched
    .map(({ id, held }) => ({ id, score: weight(held) }))
    .toSorted((left, right) => right.score - left.score)
    .slice(0, input.limit)
    .map(({ id }) => id)
  const messages = new Map((yield* input.store.foundMessages([...best, ...(stopped === undefined ? [] : [stopped])])).map(message => [message.id, message]))
  const found: Found = {
    messages: best.flatMap(id => messages.get(id) ?? []),
    matches: matched.length,
    stoppedAt: stopped === undefined ? undefined : messages.get(stopped)?.seq,
  }

  return found
})

/** `threads.search` inside one thread: its messages that match, best first, each with the id `messages.list` opens it by. */
export class MessageSearch {
  static readonly run = Effect.fn('threads search one thread')(function* (input: {
    readonly store: ThreadsStore
    readonly indexed: boolean
    readonly thread: Thread
    readonly query: string
    readonly limit: number | undefined
  }) {
    const { store, thread } = input
    const limit = input.limit ?? defaultLimit
    const words = telling(ThreadSearch.queryTerms(input.query))
    const match = ThreadSearch.ftsMatchExpression(words)
    if (match === undefined) return { hits: [], notSearched: [toolOutput] }
    const found: Found = input.indexed
      ? yield* store.searchMessages({ thread: thread.id, match, limit })
      : yield* walk({ store, thread: thread.id, words, limit })
    const heldBy = holders(
      found.messages.map(message => message.text),
      words,
    )
    const messages = found.messages.map(({ id, seq, at, author, text }): ThreadSearchMessage => ({
      id,
      seq,
      at,
      author,
      snippet: snippetOf({ text, words, heldBy }),
    }))
    const [best] = messages
    const hits: ReadonlyArray<ThreadSearchHit> = best === undefined ? [] : [{ thread, snippet: best.snippet, matches: found.matches, messages }]

    return { hits, notSearched: [toolOutput, ...(found.stoppedAt === undefined ? [] : [`messages before seq ${String(found.stoppedAt)}`])] }
  })
}
