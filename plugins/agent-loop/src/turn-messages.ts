import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsList } from '@notrecode/runs/contracts'
import { LastTurn } from './last-turn.ts'
import type { Participant } from '@notrecode/kernel/invocation'
import type { Message, ParticipantRef } from '@notrecode/threads/follow-contracts'
import { Context, Effect, Equal, Option } from 'effect'
import { contextInjectionRecipient } from './context-injection-delta.ts'
import { turnRunKind } from './contracts.ts'
import { Conversation } from './history.ts'
import { answersAs, joinsTurn } from './own-turn.ts'

/** Who a running turn reads its thread for. */
export interface TurnReader {
  readonly user: Participant
  /** The thread's newest message as the turn, or the one it follows, was claimed: what stood there is history for anyone. */
  readonly readsAfter: number
  readonly selfId: string
}

/** The reader of the turn that asks for a compaction: its summary leaves out what the turn may not read. */
export const CompactingFor = Context.Reference<TurnReader | undefined>('notrecode/agent-loop/CompactingFor', { defaultValue: () => undefined })

/** Set while a turn starts for messages the turn before it left unread: where that one's own reading began. */
export const FollowsTurn = Context.Reference<{ readonly readsAfter: number } | undefined>('notrecode/agent-loop/FollowsTurn', {
  defaultValue: () => undefined,
})

const participantOf = ({ id, kind, installation }: ParticipantRef, onBehalfOf: Participant | undefined): Participant => ({
  id,
  kind,
  ...(installation === null ? {} : { installation }),
  ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
})

/** The messages of `among` that no step after `after` has read. */
const unanswered = (messages: ReadonlyArray<Message>, input: { readonly after: number; readonly among: ReadonlyArray<Message> }) => {
  const steps = messages.flatMap(message => {
    const step = message.seq > input.after ? Conversation.stepOf(message) : undefined

    return step === undefined ? [] : [step]
  })

  return input.among.filter(({ seq }) => !steps.some(step => step.promptThrough >= seq && step.unread?.includes(seq) !== true))
}

/** Which of a thread's messages a turn reads, and which wait for a turn of their writer's own. */
export class TurnMessages {
  /** One journal claim per thread across native and external turns, even on different servers. */
  static readonly turnKeyOf = (threadId: string) => `${turnRunKind}:${threadId}`

  /** A server upgraded mid-turn may still have a runtime holding its provider-specific journal key. */
  static readonly activeRuntime = Effect.fn('active runtime turn')(function* (threadId: string) {
    const kernel = yield* Kernel
    const kinds = (yield* LastTurn.kinds).filter(kind => kind.startsWith('agent.external.'))
    if (kinds.length === 0) return undefined
    const runs = yield* kernel.invoke(runsList, { threadId, kinds, states: ['queued', 'running'], limit: 1000 })

    return runs.find(run => !run.runId.startsWith('wake-'))
  })

  /** Whoever wrote a message, with everyone they acted for. */
  static readonly writerOf = (message: Pick<Message, 'author' | 'onBehalfOf' | 'chain'>): Participant =>
    participantOf(
      message.author,
      (message.chain ?? (message.onBehalfOf === null ? [] : [message.onBehalfOf])).reduceRight<Participant | undefined>(
        (above, hop) => participantOf(hop, above),
        undefined,
      ),
    )

  /** One entry per writer of these messages, in the order they first wrote. */
  static readonly writersOf = (messages: ReadonlyArray<Message>): ReadonlyMap<string, Participant> =>
    new Map(messages.map(message => [JSON.stringify(TurnMessages.writerOf(message)), TurnMessages.writerOf(message)]))

  /** Whether `participant` wrote one of these messages. */
  static readonly wrote = (messages: ReadonlyArray<Message>, participant: Participant) =>
    [...TurnMessages.writersOf(messages).values()].some(writer => Equal.equals(writer, participant))

  /** Whom a turn that answers these messages may run for, in the order their writers first wrote. */
  static readonly startersOf = Effect.fn('turn messages starters of')(function* (messages: ReadonlyArray<Message>, threadId: string) {
    const starters = yield* Effect.forEach(TurnMessages.writersOf(messages).values(), writer => answersAs({ threadId, writer }))

    return [...new Map(starters.map(starter => [JSON.stringify(starter), starter])).values()]
  })

  /** Whether someone else wrote a message for the agent `selfId`: not its own, and not what the loop itself put there. */
  static readonly isInput = (message: Message, selfId: string) =>
    contextInjectionRecipient(message) === undefined &&
    (message.author.kind !== 'agent' || (message.author.id !== selfId && Conversation.stepOf(message) === undefined))

  /** The messages of `candidates` whose writers may not join the turn `reader` reads for. */
  static readonly closedTo = Effect.fn('turn messages closed to')(function* (
    candidates: ReadonlyArray<Message>,
    input: { readonly threadId: string; readonly reader: TurnReader },
  ) {
    const { threadId, reader } = input
    const later = candidates.filter(message => message.seq > reader.readsAfter && TurnMessages.isInput(message, reader.selfId))
    const closed = new Set(
      (yield* Effect.filter([...TurnMessages.writersOf(later)], ([, writer]) =>
        Effect.map(joinsTurn({ threadId, writer, user: reader.user }), joins => !joins),
      )).map(([key]) => key),
    )

    return closed.size === 0 ? [] : later.filter(message => closed.has(JSON.stringify(TurnMessages.writerOf(message))))
  })

  /**
   * Who a turn that reads all of these messages runs for: `caller` when given and every writer may join it, else the first
   * writer whom all the others may join (`startersOf`: whom each writer's turn starts as), or none when nobody's rights hold
   * them all. Without a `caller` (a recovery pass that acts for nobody) only the second rule applies.
   */
  static readonly starterOf = Effect.fn('turn messages starter of')(function* (
    messages: ReadonlyArray<Message>,
    input: { readonly threadId: string; readonly caller?: Participant | undefined; readonly selfId: string },
  ) {
    const { threadId, caller, selfId } = input
    const admitsAll = (user: Participant) =>
      Effect.map(TurnMessages.closedTo(messages, { threadId, reader: { user, readsAfter: 0, selfId } }), closed => closed.length === 0)
    if (caller !== undefined && (yield* admitsAll(caller))) return Option.some(caller)

    const starters = yield* TurnMessages.startersOf(
      messages.filter(message => TurnMessages.isInput(message, selfId)),
      threadId,
    )

    return yield* Effect.findFirst(starters, admitsAll)
  })

  /** The seqs a turn leaves out of its prompt: closed to it, and not answered by a turn that did read them. */
  static readonly leftUnread = Effect.fn('turn messages left unread')(function* (
    messages: ReadonlyArray<Message>,
    input: { readonly threadId: string; readonly reader: TurnReader },
  ) {
    const among = yield* TurnMessages.closedTo(messages, input)
    if (among.length === 0) return []

    return unanswered(messages, { after: input.reader.readsAfter, among }).map(message => message.seq)
  })

  /** Whether a message after `after` still waits for an answer. */
  static readonly waits = (messages: ReadonlyArray<Message>, input: { readonly after: number; readonly selfId: string }) =>
    unanswered(messages, {
      after: input.after,
      among: messages.filter(message => message.seq > input.after && TurnMessages.isInput(message, input.selfId)),
    }).length > 0
}
