import { defineOperation } from '@notrecode/kernel/operation'
import { Message, ThreadNotFound, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

/** The `threads.link` kind a side chat records on its parent, so `threads.tree` shows it under that thread. */
export const sideChatLinkKind = 'side-chat'

/** The part kind a promoted answer carries beside its text, so a client can tell a note from a message a person typed. */
export const sideChatNoteExtension = 'side-chat.note'

/** The title of a side chat nobody asked anything yet; its first question names it. */
export const untitledSideChat = 'Side chat'

/** The part kind a question sent with `threads.side.ask` carries, whoever sent it: a question is never promoted. */
export const sideChatAskExtension = 'side-chat.ask'

export class SideChatRefused extends Schema.TaggedError<SideChatRefused>()('SideChatRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class SideChatFailure extends Schema.TaggedError<SideChatFailure>()('SideChatFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The side conversation about one thread: a fork of it that only reads, and whether this call made it. */
export const SideChat = Schema.Struct({
  threadId: Schema.String.annotate({ description: 'The side chat’s own thread, where its messages and turns live.' }),
  parentThreadId: Schema.String.annotate({ description: 'The thread the side chat is about; it shares that thread’s messages up to `parentSeq`.' }),
  title: Schema.String,
  created: Schema.Boolean.annotate({ description: 'True when this call created the side chat, false when it reused one.' }),
  parentSeq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: 'The last message the side chat shares with that thread: the end of its last completed step, 0 when nothing was answered yet.',
  }),
  createdAt: Schema.Number.annotate({ description: 'When the side chat was made, in epoch milliseconds: it knows that thread up to then.' }),
})
export type SideChat = typeof SideChat.Type

const ParentThread = Schema.String.annotate({ description: 'The thread the side chat is about, as `notre threads list` prints it.' })

const Question = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4_000)).annotate({
  description: 'The question for the side chat, up to 4 000 characters; it never posts into the parent thread.',
})

/** The three side-chat operations, in the order the panel and the CLI show them. */
export const threadsSideOpen = defineOperation({
  id: 'threads.side.open',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Open the latest side chat about a thread, or make one: a fork of the thread at its last completed step, with its model, effort and mode, that only reads and never posts into it. `new` always makes one. A side chat has none of its own. Runs only when the user asked.',
  input: Schema.Struct({
    thread: ParentThread,
    new: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Make a new side chat from the thread as it is now, also when it has one. Default false.',
    }),
  }),
  output: Schema.Struct({
    sideChat: SideChat,
    messages: Schema.Array(Message).annotate({
      description: 'The side chat’s own questions and answers, without the messages it shares with the thread; from its newest 200.',
    }),
    leftOut: Schema.Boolean.annotate({
      description:
        'True when this call made the side chat while the thread had something newer than its last completed step: a step still running, or a message waiting for its answer.',
    }),
  }),
  error: Schema.Union([SideChatRefused, SideChatFailure, ThreadNotFound, ThreadsStorageFailure]),
})

export const threadsSideAsk = defineOperation({
  id: 'threads.side.ask',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Ask a question in a thread’s side chat: the latest one, or a new one when it has none. Its agent knows the thread up to where the side chat was made, and answers there. It never posts into the parent. Spends model tokens: runs only when the user asked.',
  input: Schema.Struct({
    thread: ParentThread,
    text: Question,
    wait: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Wait for the side thread’s answer before returning.' })),
  }),
  output: Schema.Struct({
    sideChat: SideChat,
    /** The side thread’s message holding the question. */
    messageId: Schema.String,
    runId: Schema.String,
    /** `agent.run`’s run state when the call returns: the new turn starts `queued`. */
    state: Schema.String,
  }),
  error: Schema.Union([SideChatRefused, SideChatFailure, ThreadNotFound, ThreadsStorageFailure]),
})

export const threadsSidePromote = defineOperation({
  id: 'threads.side.promote',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Copy one or more answers from a thread’s side chat into that thread as one user-visible note, attributed to the caller, in the order given. Only answers of the thread’s own side chat can be promoted; one refused id promotes nothing. Runs only when the user asked.',
  input: Schema.Struct({
    thread: ParentThread,
    messageIds: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(20)).annotate({
      description: 'The side-chat answers to copy into the parent thread, in the order the note lists them (1 to 20).',
    }),
  }),
  output: Schema.Struct({ threadId: Schema.String, sideChat: SideChat, note: Message }),
  error: Schema.Union([SideChatRefused, SideChatFailure, ThreadNotFound, ThreadsStorageFailure]),
})

export const operations = [threadsSideOpen, threadsSideAsk, threadsSidePromote] as const
