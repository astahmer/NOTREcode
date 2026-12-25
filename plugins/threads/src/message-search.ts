import type { Thread, ThreadSearchHit, ThreadSearchMessage } from './contracts.ts'
import { Clock, Duration, Effect } from 'effect'
import { FoundText } from './found-text.ts'
import { type SearchWord, ThreadSearch } from './search.ts'
import type { FoundMessage, ThreadsStore } from './store.ts'
import { ToolOutputSearch } from './tool-output-search.ts'

/** Messages one search of a thread answers with: what the 40-question trial of 2026-12-24 gave its agents. */
const defaultLimit = 12

/** A query with more words than this is a sentence: its words of three letters or fewer match half of every thread. */
const sentenceWords = 8

/** What one search may read of a thread while its server has no index: newest messages first, a page at a time. */
const walkBounds = { page: 200, characters: 2_000_000, time: Duration.seconds(1) }

const toolOutput = 'tool calls and their output'

/** Said when a message already holds every word: reading the tool output costs up to two seconds, so it is asked for. */
const toolOutputUnread = `${toolOutput}, because a message holds every word (\`toolOutput: true\` reads them too)`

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

const indexed = Effect.fn('threads search index')(function* (input: {
  readonly store: ThreadsStore
  readonly thread: string
  readonly words: ReadonlyArray<SearchWord>
  readonly limit: number
}) {
  const { ids, matches } = yield* input.store.searchMessages(input)
  const messages = new Map((yield* input.store.foundMessages(ids)).map(message => [message.id, message]))
  const found: Found = { messages: ids.flatMap(id => messages.get(id) ?? []), matches }

  return found
})

/**
 * `threads.search` inside one thread: its messages that match, best first, each with the id `messages.list` opens it by.
 * When no message holds every word, or the caller asks, its tool calls and their output are read too.
 */
export class MessageSearch {
  static readonly run = Effect.fn('threads search one thread')(function* (input: {
    readonly store: ThreadsStore
    readonly indexed: boolean
    readonly thread: Thread
    readonly query: string
    readonly limit: number | undefined
    readonly toolOutput: boolean
    readonly toolOutputBytes: number | undefined
  }) {
    const { store, thread } = input
    const limit = input.limit ?? defaultLimit
    const words = telling(ThreadSearch.queryTerms(input.query))
    if (words.length === 0) return { hits: [], notSearched: [toolOutput] }
    const asked = ThreadSearch.words(words)
    const found: Found = input.indexed
      ? yield* indexed({ store, thread: thread.id, words: asked, limit })
      : yield* walk({ store, thread: thread.id, words, limit })
    const heldBy = FoundText.holders(
      found.messages.map(message => message.text),
      words,
    )
    const messages = found.messages.map(({ id, seq, at, author, text }): ThreadSearchMessage => ({
      id,
      seq,
      at,
      author,
      snippet: FoundText.snippet({ text, words, heldBy }),
    }))
    const answered = found.messages.some(message => {
      const text = message.text.toLowerCase()
      return words.every(word => text.includes(word))
    })
    const tools =
      answered && !input.toolOutput ? undefined : yield* ToolOutputSearch.run({ store, thread: thread.id, words, limit, bytes: input.toolOutputBytes })
    const outputs = tools?.outputs ?? []
    const first = messages[0] ?? outputs[0]
    const hits: ReadonlyArray<ThreadSearchHit> =
      first === undefined
        ? []
        : [
            {
              thread,
              snippet: first.snippet,
              matches: messages.length > 0 ? found.matches : (tools?.matches ?? 0),
              messages,
              ...(outputs.length === 0 ? {} : { outputs }),
            },
          ]

    return {
      hits,
      notSearched: [
        ...(tools === undefined ? [toolOutputUnread] : []),
        ...(tools?.stoppedAt === undefined ? [] : [`${toolOutput} before seq ${String(tools.stoppedAt)}`]),
        ...(input.indexed ? ThreadSearch.leftOut(asked) : []),
        ...(found.stoppedAt === undefined ? [] : [`messages before seq ${String(found.stoppedAt)}`]),
      ],
    }
  })
}
