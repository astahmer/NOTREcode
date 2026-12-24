import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Block, parseBlocks } from '@notrecode/runtime-contracts/markdown'
import { type Message, messagesList, messagesWatch } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Effect, Option, Stream } from 'effect'
import { CardKey } from './card-key.ts'
import { NotreUiNotFound, type ClosedCards, replyPartKind } from './contracts.ts'
import { parseProgram } from './lang/parse.ts'

/**
 * Which cards of a thread are closed (upstream `rune-betterui`'s `retired`, set on `Composer.Submitted`): a card is
 * closed once the person wrote a message after the last message that carries it. A message the person sent by pressing
 * a card carries a `notreui.reply` part and closes nothing, so a card's reply leaves the cards around it open.
 *
 * Decided from the thread's messages, so it holds across reloads and pages with nothing stored: each subscription reads
 * the messages that carry a card and the last one the person wrote (`messages.list`), then follows `messages.watch`. Every card of a thread view shares that one subscription (the page's client
 * shares identical subscriptions), and each card only looks for its own key in the list.
 */

const pageSize = 500
const writtenPageSize = 5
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

/** The seq of the last message the person wrote (card replies left out), 0 when there is none. */
const lastWritten = Effect.fn('notreui last written')(function* (kernel: KernelShape, threadId: string) {
  const { found } = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
    query: { thread: threadId, author: 'human', order: 'desc', limit: writtenPageSize },
    atMost: Number.POSITIVE_INFINITY,
    until: message => !isReply(message),
  })

  return Option.match(found, { onNone: () => 0, onSome: message => message.seq })
})

/**
 * The thread's history folded, without reading the thread whole: only the messages that hold a card leave the store, and
 * a thread with no card reads nothing more. `last` is read first, so a message posted during the fold is followed too.
 */
const foldHistory = Effect.fn('notreui history fold')(
  function* (kernel: KernelShape, threadId: string) {
    const fold = new Fold()
    const newest = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 1 })
    let carriers = 0
    yield* MessagePages.each(page => kernel.invoke(messagesList, page), {
      query: { thread: threadId, comment: 'notreui', view: 'text', limit: pageSize },
      why: 'every message that holds a card says whether the card is open',
    }).pipe(
      Stream.runForEach(page => {
        carriers += page.messages.length
        return Effect.forEach(page.messages, fold.cardsOf, { discard: true })
      }),
    )
    if (carriers > 0) fold.wrote(yield* lastWritten(kernel, threadId))

    return { fold, last: newest.messages[0]?.seq ?? 0 }
  },
  (effect, _, threadId) => Effect.mapError(effect, notReadable(threadId)),
)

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
