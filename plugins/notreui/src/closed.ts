import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Block, parseBlocks } from '@notrecode/runtime-contracts/markdown'
import { type Message, messagesList, messagesWatch } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'
import { CardKey } from './card-key.ts'
import { NotreUiNotFound, type ClosedCards, replyPartKind } from './contracts.ts'
import { parseProgram } from './lang/parse.ts'

/**
 * Which cards of a thread are closed (upstream `rune-betterui`'s `retired`, set on `Composer.Submitted`): a card is
 * closed once the person wrote a message after the last message that carries it. A message the person sent by pressing
 * a card carries a `notreui.reply` part and closes nothing, so a card's reply leaves the cards around it open.
 *
 * Decided from the thread's messages, so it holds across reloads and pages with nothing stored: the history is read
 * once per subscription (`messages.list`, the text view, which keeps a message's text whole), then followed with
 * `messages.watch` from where it ended. Every card of a thread view shares that one subscription (the page's client
 * shares identical subscriptions), and each card only looks for its own key in the list.
 */

const pageSize = 500
const commentOpener = /<!--notreui/iu

/** The programs of the closed `<!--notreui` comments the text draws, lists' items included. */
const programsOf = (blocks: ReadonlyArray<Block>): ReadonlyArray<string> =>
  blocks.flatMap(block => {
    if (block._tag === 'Comment') return block.name === 'notreui' && block.open !== true ? [block.text] : []
    if (block._tag === 'List') return block.items.flatMap(item => [...programsOf(item.blocks ?? []), ...programsOf(item.nested)])
    return []
  })

const isReply = (message: Message): boolean => message.parts.some(part => part._tag === 'Extension' && part.kind === replyPartKind)

const notReadable = (threadId: string) => (error: { readonly _tag: string }) =>
  new NotreUiNotFound({
    message: `the messages of thread ${threadId} could not be read (${error._tag}), so its cards cannot tell whether they are closed`,
    hint: 'check the thread id with `notre threads get <id>`; the cards stay usable meanwhile',
  })

/** The fold over a thread's messages: where each card last appears, and the last message the person wrote. */
class Fold {
  private readonly cards = new Map<string, number>()
  private readonly programs = new Map<string, string>()
  private prompt = 0

  /** Records the cards the message carries. */
  readonly cardsOf = (message: Message): Effect.Effect<void> =>
    Effect.forEach(
      message.parts.flatMap(part => (part._tag === 'Text' && commentOpener.test(part.text) ? programsOf(parseBlocks(part.text)) : [])),
      program =>
        Effect.map(CardKey.of(program, parseProgram(program).cardId), key => {
          this.cards.set(key, Math.max(this.cards.get(key) ?? 0, message.seq))
          this.programs.set(key, program)
        }),
      { discard: true },
    )

  /** Records a message the person wrote (not a card's reply). */
  readonly wrote = (seq: number): void => {
    this.prompt = Math.max(this.prompt, seq)
  }

  readonly closed = (): ReadonlyArray<string> =>
    [...this.cards].flatMap(([key, seq]) => (seq < this.prompt ? [key] : [])).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  /** The cards the person has not written after yet, with their programs: what their next own message closes. */
  readonly open = (): ReadonlyArray<{ readonly key: string; readonly program: string }> =>
    [...this.cards].flatMap(([key, seq]) => (seq > this.prompt ? [{ key, program: this.programs.get(key) ?? '' }] : []))
}

/** Every message of a `messages.list` read of the thread, oldest first, page by page. */
const readAll = Effect.fn('notreui history read')(function* (
  kernel: KernelShape,
  threadId: string,
  filter: { readonly extension?: string },
  visit: (message: Message) => Effect.Effect<void>,
) {
  let cursor: number | null = null
  do {
    const page: typeof messagesList.output.Type = yield* kernel
      .invoke(messagesList, { thread: threadId, view: 'text' as const, limit: pageSize, ...filter, ...(cursor === null ? {} : { cursor }) })
      .pipe(Effect.mapError(notReadable(threadId)))
    yield* Effect.forEach(page.messages, visit, { discard: true })
    cursor = page.next
  } while (cursor !== null)
})

/** The thread's history folded: every card, and the messages the person wrote (card replies left out). */
const foldHistory = Effect.fn('notreui history fold')(function* (kernel: KernelShape, threadId: string) {
  const fold = new Fold()
  const written: Array<number> = []
  let last = 0
  yield* readAll(kernel, threadId, {}, message =>
    Effect.suspend(() => {
      last = Math.max(last, message.seq)
      if (message.author.kind === 'human') written.push(message.seq)
      return fold.cardsOf(message)
    }),
  )
  // The text view leaves extension parts out, so the card replies are read apart, after the history: a reply posted
  // in between is in this read, never only in the history.
  const replies = new Set<number>()
  yield* readAll(kernel, threadId, { extension: replyPartKind }, message => Effect.sync(() => replies.add(message.seq)))
  for (const seq of written) if (!replies.has(seq)) fold.wrote(seq)

  return { fold, last }
})

/** The thread's cards the person's next own message would close, with their programs. */
export const openCards = Effect.fn('notreui open cards')(function* (threadId: string) {
  const { fold } = yield* foldHistory(yield* Kernel, threadId)

  return fold.open()
})

const sameList = (a: ClosedCards, b: ClosedCards) => a.closed.length === b.closed.length && a.closed.every((key, at) => key === b.closed[at])

export const watchClosed = (input: { readonly threadId: string }): Stream.Stream<ClosedCards, NotreUiNotFound, Kernel> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const fail = notReadable(input.threadId)
      const { fold, last } = yield* foldHistory(kernel, input.threadId)

      const current = (): ClosedCards => ({ threadId: input.threadId, closed: fold.closed() })
      const apply = (message: Message) =>
        Effect.map(fold.cardsOf(message), () => {
          if (message.author.kind === 'human' && !isReply(message)) fold.wrote(message.seq)
        })

      return Stream.concat(
        Stream.succeed(current()),
        kernel.stream(messagesWatch, { thread: input.threadId, cursor: last }).pipe(
          Stream.mapError(fail),
          Stream.mapEffect(event =>
            Effect.map(Effect.forEach(event._tag === 'Snapshot' ? event.messages : [event.message], apply, { discard: true }), current),
          ),
        ),
      ).pipe(Stream.changesWith(sameList))
    }),
  )
