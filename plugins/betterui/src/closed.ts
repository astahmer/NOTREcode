import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Block, parseBlocks } from '@notrecode/runtime-contracts/markdown'
import { type Message, messagesList, messagesWatch } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'
import { CardKey } from './card-key.ts'
import { BetterUiNotFound, type ClosedCards, replyPartKind } from './contracts.ts'
import { parseProgram } from './lang/parse.ts'

/**
 * Which cards of a thread are closed (upstream `rune-betterui`'s `retired`, set on `Composer.Submitted`): a card is
 * closed once the person wrote a message after the last message that carries it. A message the person sent by pressing
 * a card carries a `betterui.reply` part and closes nothing, so a card's reply leaves the cards around it open.
 *
 * Decided from the thread's messages, so it holds across reloads and pages with nothing stored: the history is read
 * once per subscription (`messages.list`, the text view, which keeps a message's text whole), then followed with
 * `messages.watch` from where it ended. Every card of a thread view shares that one subscription (the page's client
 * shares identical subscriptions), and each card only looks for its own key in the list.
 */

const pageSize = 500
const commentOpener = /<!--betterui/iu

/** The programs of the closed `<!--betterui` comments the text draws, lists' items included. */
const programsOf = (blocks: ReadonlyArray<Block>): ReadonlyArray<string> =>
  blocks.flatMap(block => {
    if (block._tag === 'Comment') return block.name === 'betterui' && block.open !== true ? [block.text] : []
    if (block._tag === 'List') return block.items.flatMap(item => [...programsOf(item.blocks ?? []), ...programsOf(item.nested)])
    return []
  })

const isReply = (message: Message): boolean => message.parts.some(part => part._tag === 'Extension' && part.kind === replyPartKind)

const notReadable = (threadId: string) => (error: { readonly _tag: string }) =>
  new BetterUiNotFound({
    message: `the messages of thread ${threadId} could not be read (${error._tag}), so its cards cannot tell whether they are closed`,
    hint: 'check the thread id with `notre threads get <id>`; the cards stay usable meanwhile',
  })

/** The fold over a thread's messages: where each card last appears, and the last message the person wrote. */
class Fold {
  private readonly cards = new Map<string, number>()
  private prompt = 0

  /** Records the cards the message carries. */
  readonly cardsOf = (message: Message): Effect.Effect<void> =>
    Effect.forEach(
      message.parts.flatMap(part => (part._tag === 'Text' && commentOpener.test(part.text) ? programsOf(parseBlocks(part.text)) : [])),
      program =>
        Effect.map(CardKey.of(program, parseProgram(program).cardId), key => {
          this.cards.set(key, Math.max(this.cards.get(key) ?? 0, message.seq))
        }),
      { discard: true },
    )

  /** Records a message the person wrote (not a card's reply). */
  readonly wrote = (seq: number): void => {
    this.prompt = Math.max(this.prompt, seq)
  }

  readonly closed = (): ReadonlyArray<string> =>
    [...this.cards].flatMap(([key, seq]) => (seq < this.prompt ? [key] : [])).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

const sameList = (a: ClosedCards, b: ClosedCards) => a.closed.length === b.closed.length && a.closed.every((key, at) => key === b.closed[at])

export const watchClosed = (input: { readonly threadId: string }): Stream.Stream<ClosedCards, BetterUiNotFound, Kernel> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const fail = notReadable(input.threadId)
      /** Every message of a `messages.list` read, oldest first, page by page. */
      const each = (filter: { readonly extension?: string }, visit: (message: Message) => Effect.Effect<void>) =>
        Effect.gen(function* () {
          let cursor: number | null = null
          do {
            const page: typeof messagesList.output.Type = yield* kernel
              .invoke(messagesList, { thread: input.threadId, view: 'text' as const, limit: pageSize, ...filter, ...(cursor === null ? {} : { cursor }) })
              .pipe(Effect.mapError(fail))
            yield* Effect.forEach(page.messages, visit, { discard: true })
            cursor = page.next
          } while (cursor !== null)
        })

      const fold = new Fold()
      const written: Array<number> = []
      let last = 0
      yield* each({}, message =>
        Effect.suspend(() => {
          last = Math.max(last, message.seq)
          if (message.author.kind === 'human') written.push(message.seq)
          return fold.cardsOf(message)
        }),
      )
      // The text view leaves extension parts out, so the card replies are read apart, after the history: a reply posted
      // in between is in this read, never only in the history.
      const replies = new Set<number>()
      yield* each({ extension: replyPartKind }, message => Effect.sync(() => replies.add(message.seq)))
      for (const seq of written) if (!replies.has(seq)) fold.wrote(seq)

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
