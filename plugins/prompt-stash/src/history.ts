import { Kernel } from '@notrecode/kernel/kernel-service'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { type Message, messagesList, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { turnTriggerPartKind } from '@notrecode/threads/contracts/turn-triggers'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Effect, Option, Schema } from 'effect'
import { historyPage, maxHistoryPromptLength, type PastPrompt, PromptInputInvalid, type promptsHistory, PromptStorageFailure } from './contracts.ts'
import { HistorySearch } from './search.ts'

/**
 * What a person wrote before, across threads (`prompts.history`): a query over the message store, never a copy of it.
 *
 * It asks `threads.list` and `messages.list` as the caller, so every rule on what they may read decides here too, and it
 * keeps the messages they wrote themselves. The threads come newest update first and nothing in a thread is newer than
 * its update, so a thread is read only once its messages could be next: the first page of a long history reads the few
 * threads used last.
 */

/** Pages of messages one call reads: a query that reads more threads than this is named in the server's log. */
const maxReads = 20
/** Threads one listing asks for, and how many listings a call makes when they hold nothing the caller can read. */
const listed = 20
const maxListings = 10
/** A person's messages one read asks for, and the bytes it stops at. */
const messagesPerRead = 100
const bytesPerRead = 1_000_000
/** The characters a page of prompts stops at: a few prompts can be long. */
const charactersPerPage = 400_000

/** A thread not read to its end: where to go on (`before`, a seq; null from its newest) and when its next message was sent at the latest. */
const Place = Schema.Tuple([Schema.String, Schema.NullOr(Schema.Int), Schema.Int])
type Place = typeof Place.Type

/** Where a walk stands: the threads still to read, and the listing's own cursor with the update it had come down to. */
const Walk = Schema.Struct({
  places: Schema.Array(Place),
  /** Null once every thread is listed. */
  threads: Schema.NullOr(Schema.Struct({ cursor: Schema.NullOr(Schema.String), updatedBy: Schema.Int })),
})
type Walk = typeof Walk.Type

const WalkText = Schema.fromJsonString(Walk)
const decodeWalk = Schema.decodeUnknownEffect(WalkText)
const encodeWalk = Schema.encodeSync(WalkText)

const start: Walk = { places: [], threads: { cursor: null, updatedBy: Number.MAX_SAFE_INTEGER } }

/** Whether `caller` wrote this message themselves: an agent working for them, a peer's namesake or a task's report did not. */
const wroteIt = (caller: Participant, message: Message): boolean =>
  message.author.kind === 'human' &&
  message.author.id === caller.id &&
  (message.author.installation ?? undefined) === caller.installation &&
  message.onBehalfOf === null &&
  !message.parts.some(part => part._tag === 'Extension' && part.kind === turnTriggerPartKind)

const textOf = (message: Message): string =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

const failed = (what: string) => (error: { readonly _tag: string }) =>
  new PromptStorageFailure({ message: `${what} could not be read (${error._tag})`, hint: 'Try again in a moment; nothing was changed.' })

/** A thread the caller may no longer read, or that is gone, holds nothing for them: the walk goes on without it. */
const gone = (error: { readonly _tag: string }): boolean => error._tag === 'ThreadNotFound' || error._tag === 'OperationDenied'

export const readHistory = Effect.fn('prompts history')(function* (input: typeof promptsHistory.input.Type) {
  const kernel = yield* Kernel
  const caller = (yield* CurrentInvocation).participant
  const limit = input.limit ?? historyPage
  const words = HistorySearch.words(input.search ?? '')
  const walk =
    input.cursor === undefined
      ? start
      : yield* decodeWalk(input.cursor).pipe(
          Effect.mapError(
            () =>
              new PromptInputInvalid({
                message: 'That cursor is not one prompts.history gave',
                hint: 'Leave `cursor` out to read from the newest prompt again.',
              }),
          ),
        )

  const places: Array<Place> = [...walk.places]
  const titles = new Map<string, string>()
  /** What a read found and the walk has not reached yet, newest first, by thread. */
  const found = new Map<string, { readonly messages: Array<Message>; readonly next: number | null }>()
  const seen = new Set<string>()
  const prompts: Array<PastPrompt> = []
  let threads = walk.threads
  let reads = 0
  let listings = 0
  let characters = 0

  /** The next threads of the listing join the places. */
  const listMore = Effect.fnUntraced(function* (from: NonNullable<Walk['threads']>) {
    const page = yield* kernel
      .invoke(threadsList, { limit: listed, includeArchived: true, localOnly: true, ...(from.cursor === null ? {} : { cursor: from.cursor }) })
      .pipe(Effect.mapError(failed('Your threads')))
    listings += 1
    for (const thread of page.threads) {
      places.push([thread.id, null, thread.updatedAt])
      titles.set(thread.id, thread.title)
    }
    threads = page.next === null ? null : { cursor: page.next, updatedBy: page.threads.at(-1)?.updatedAt ?? from.updatedBy }
  })

  /** The caller's next messages of a thread, and its title now. */
  const readThread = Effect.fnUntraced(function* ([thread, before]: Place) {
    if (!titles.has(thread)) titles.set(thread, (yield* kernel.invoke(threadsGet, { thread })).title)
    const page = yield* MessagePages.upTo(query => kernel.invoke(messagesList, query), {
      query: { thread, author: 'human', order: 'desc', limit: messagesPerRead, maxBytes: bytesPerRead },
      atMost: messagesPerRead,
      ...(before === null ? {} : { after: before }),
      enough: () => true,
    })

    return { messages: page.messages.filter(message => wroteIt(caller, message)), next: page.next, last: page.messages.at(-1) }
  })

  while (prompts.length < limit && characters < charactersPerPage) {
    let top = 0
    for (let index = 1; index < places.length; index += 1) if ((places[index]?.[2] ?? 0) > (places[top]?.[2] ?? 0)) top = index
    const place = places[top]
    // A thread that is not listed yet may hold the next message: only what is newer than all of them is certain.
    if (threads !== null && (place === undefined || place[2] <= threads.updatedBy)) {
      if (listings === maxListings) break
      yield* listMore(threads)
      continue
    }
    if (place === undefined) break
    const [thread] = place
    const held = found.get(thread)
    const message = held?.messages.shift()
    if (held === undefined || message === undefined) {
      if (held?.next === null) {
        places.splice(top, 1)
        continue
      }
      if (reads === maxReads) break
      reads += 1
      const page = yield* readThread(place).pipe(
        Effect.map(Option.some),
        Effect.catchIf(gone, () => Effect.succeed(Option.none())),
        Effect.mapError(failed('One of your threads')),
      )
      if (Option.isNone(page)) {
        places.splice(top, 1)
        continue
      }
      const { messages, next, last } = page.value
      found.set(thread, { messages, next })
      places[top] = [thread, place[1], messages[0]?.at ?? last?.at ?? place[2]]
      if (messages.length === 0 && next !== null) {
        found.delete(thread)
        places[top] = [thread, next, last?.at ?? place[2]]
      }
      continue
    }
    // Taken: the walk stands after it, so a page that ends here goes on with the message before.
    const after = held.messages[0]
    places[top] = [thread, after === undefined && held.next !== null ? held.next : message.seq, after?.at ?? message.at]
    const text = textOf(message)
    if (text === '' || text.length > maxHistoryPromptLength || seen.has(text) || !HistorySearch.matches({ text, words })) continue
    seen.add(text)
    characters += text.length
    prompts.push({ id: message.id, thread, title: titles.get(thread) ?? '', text, at: message.at })
  }

  // A thread read to its end is done: what is left says where the next page goes on.
  const left = places.filter(([thread]) => {
    const held = found.get(thread)
    return held === undefined || held.next !== null || held.messages.length > 0
  })
  const next = left.length === 0 && threads === null ? null : encodeWalk({ places: left, threads })

  return { prompts, next }
})
