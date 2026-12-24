import { Context, Effect, Option, Stream } from 'effect'
import type { messagesList } from './contracts.ts'

type Query = Omit<typeof messagesList.input.Type, 'cursor'>
type Page<M> = { readonly messages: ReadonlyArray<M>; readonly next: number | null }

/** How a caller reaches `messages.list`: `input => kernel.invoke(messagesList, input)`, a connection's or a CLI caller's. */
export type ReadPage<M, E, R> = (input: typeof messagesList.input.Type) => Effect.Effect<Page<M>, E, R>

/** The most messages one `messages.list` page holds. */
const fullPage = 500

/**
 * Set while a reader that named its bound or its reason walks a thread, so the long-read warning speaks only of the
 * loops nobody declared (`long-reads.ts`).
 */
export const DeclaredRead = Context.Reference<boolean>('notrecode/threads/DeclaredRead', { defaultValue: () => false })

/**
 * Every page of a thread, one at a time, oldest first unless `order` says otherwise. The longest threads hold 60,000 to
 * 70,000 messages, which is over 130 pages: `why` says, for the person who finds this read in a trace, what needs them
 * all. A reader that wants the end, a count or one message has a cheaper read (`upTo`, `threads.turns`, a filter).
 */
const each = <M, E, R>(
  read: ReadPage<M, E, R>,
  input: { readonly query: Query; readonly why: string; readonly after?: number | undefined },
): Stream.Stream<Page<M>, E, R> =>
  Stream.paginate(input.after, cursor =>
    read({ limit: fullPage, ...input.query, ...(cursor === undefined ? {} : { cursor }) }).pipe(
      Effect.map(page => [[page], page.next === null ? Option.none<number>() : Option.some(page.next)] as const),
    ),
  ).pipe(Stream.provideService(DeclaredRead, true), Stream.withSpan('messages read whole', { attributes: { thread: input.query.thread, why: input.why } }))

/** Every message of a thread held at once: `each` for a reader that cannot work page by page. */
const whole = <M, E, R>(
  read: ReadPage<M, E, R>,
  input: { readonly query: Query; readonly why: string; readonly after?: number | undefined },
): Effect.Effect<ReadonlyArray<M>, E, R> =>
  each(read, input).pipe(
    Stream.runFold(
      (): Array<M> => [],
      (all, page) => {
        for (const message of page.messages) all.push(message)
        return all
      },
    ),
  )

/**
 * At most `atMost` messages, in the query's order. Stops early at the first message `until` accepts (`found`, the last
 * one answered), or after the page that makes `enough` true of everything read so far. `next` is where a reader goes on,
 * null at the thread's end. The first page holds `query.limit` messages and each later one four times more, so a reader
 * whose answer sits near the end pays for a few messages. A reader with no ceiling (`atMost: Infinity`) is still named by
 * the long-read warning when it walks far.
 */
const upTo = Effect.fn('messages read up to')(function* <M extends { readonly seq: number }, E, R>(
  read: ReadPage<M, E, R>,
  input: {
    readonly query: Query
    readonly atMost: number
    readonly after?: number | undefined
    readonly until?: (message: M) => boolean
    readonly enough?: (messages: ReadonlyArray<M>) => boolean
  },
) {
  const messages: Array<M> = []
  let cursor: number | undefined = input.after
  let size = input.query.limit ?? fullPage
  while (messages.length < input.atMost) {
    const limit = Math.min(size, fullPage, input.atMost - messages.length)
    const query = { ...input.query, limit }
    const page: Page<M> = yield* read(cursor === undefined ? query : { ...query, cursor }).pipe(
      Effect.provideService(DeclaredRead, Number.isFinite(input.atMost)),
    )
    const at = input.until === undefined ? -1 : page.messages.findIndex(input.until)
    const found = page.messages[at]
    if (found !== undefined) {
      for (const message of page.messages.slice(0, at + 1)) messages.push(message)
      return { messages, found: Option.some(found), next: at + 1 < page.messages.length ? found.seq : page.next }
    }
    for (const message of page.messages) messages.push(message)
    if (page.next === null || input.enough?.(messages) === true) return { messages, found: Option.none<M>(), next: page.next }
    cursor = page.next
    size *= 4
  }

  return { messages, found: Option.none<M>(), next: cursor ?? null }
})

/**
 * The one way to read more than one page of a thread. A loop over `messages.list` written by hand is refused by the
 * `thread-reads` tree rule: it reads every message of a thread the day the thread grows.
 */
export const MessagePages = { each, whole, upTo }
