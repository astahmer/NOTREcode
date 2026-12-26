import { Schema } from 'effect'
import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import type { Message } from '@notrecode/threads/contracts'
import { sideChatAskExtension, threadsSideAsk, threadsSideOpen } from '../contracts.ts'

/** `threads.side.open` answers the side chat and its transcript: the screen's rows are that transcript. */
const Opened = threadsSideOpen.output

/** `threads.side.ask` answers with the turn it started; the result view names the side thread and the run. */
const Asked = threadsSideAsk.output

const Promoted = Schema.Struct({ threadId: Schema.String, note: Schema.Struct({ id: Schema.String, seq: Schema.Int }) })

const RowKey = Schema.Struct({
  parentThreadId: Schema.String,
  messageId: Schema.NullOr(Schema.String),
  /** Whether `p` may copy this row's message into the thread: only an answer, never the summary or the question. */
  answer: Schema.Boolean,
})

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join(' ')

/**
 * Whether `p` may copy a message into the thread: an answer with words in it. A question is never one, whoever sent it,
 * and a tool call has nothing to copy; `threads.side.promote` refuses both at the server, so the row records it here and
 * the key refuses them too.
 */
const isAnswer = (message: Message) =>
  message.author.kind === 'agent' &&
  message.parts.every(part => part._tag !== 'Extension' || part.kind !== sideChatAskExtension) &&
  textOf(message).trim() !== ''

/** What `p` says on a row that is not an answer: it asks for one rather than sending an id that row never had. */
const promoteRefusal = 'Select a side-chat answer: p copies a reply with words in it, not the summary, the question or a person’s message'

/** One row per message, oldest first, under a first row that says what this side chat is about. */
const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const opened = ScreenSpecs.decode(Opened, output)
  const summary: ScreenRow = {
    key: opened.sideChat.threadId,
    label: `◧ ${opened.sideChat.title}`,
    detail: opened.sideChat.parentSeq === 0 ? 'shares no message yet' : `shares messages 1–${opened.sideChat.parentSeq}`,
    section: 'side chat',
    data: { parentThreadId: opened.sideChat.parentThreadId, messageId: null, answer: false },
  }
  return [
    summary,
    ...opened.messages.map(message => ({
      key: message.id,
      label: `[${message.seq}] ${message.author.id}: ${textOf(message).split('\n').at(-1) ?? ''}`,
      detail: `${message.parts.length} part(s)`,
      section: 'side chat',
      data: { parentThreadId: opened.sideChat.parentThreadId, messageId: message.id, answer: isAnswer(message) },
    })),
  ]
}

const askedText = (output: Schema.Json) => {
  const asked = ScreenSpecs.decode(Asked, output)
  return `asked in ${asked.sideChat.threadId} · run ${asked.runId} (${asked.state})`
}

const promotedText = (output: Schema.Json) => {
  const promoted = ScreenSpecs.decode(Promoted, output)
  return `promoted into ${promoted.threadId} · note seq ${promoted.note.seq}`
}

/** What `p` sends for the row under it, and the words it refuses any other row with. */
const promoteInput = (row: ScreenRow): Schema.Json => {
  const key = keyOf(row)
  if (!key.answer || key.messageId === null) throw new Error(promoteRefusal)
  return { thread: key.parentThreadId, messageIds: [key.messageId] }
}

/** A side chat about the open thread: a opens a question, p copies a chosen answer into the thread. */
/** The screen module the manifest's `tui` row loads; its id, title and slash must match that row. */
const sideChatScreen: ScreenSpec = {
  id: 'side-chat',
  title: 'Side chat',
  slash: 'side',
  load: { operation: 'threads.side.open', input: context => ({ thread: context.thread ?? '' }) },
  rows,
  actions: [
    {
      key: 'a',
      label: 'Ask in the side chat',
      operation: 'threads.side.ask',
      input: row => ({ thread: keyOf(row).parentThreadId, text: '' }),
      confirm: false,
      after: 'form',
      format: askedText,
    },
    {
      key: 'p',
      label: 'Promote the answer into the thread',
      operation: 'threads.side.promote',
      input: promoteInput,
      confirm: true,
      after: 'result',
      format: promotedText,
    },
  ],
}

export default sideChatScreen
