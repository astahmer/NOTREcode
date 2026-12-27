import { sessionMarkerKind, sessionSpentKind, unreadNoticeKind } from '@notrecode/agent-runtime-contracts/ids'
import { cutOffPartKind, type Message } from '@notrecode/threads/contracts'
import { Option, Schema } from 'effect'

/** Where a side chat's fork ends. */
export interface Cut {
  /** The last message of the thread's last completed step; 0 while nothing was answered. */
  readonly seq: number
  /** Whether the thread already holds something newer: a step that still runs, or a message that waits for its answer. */
  readonly leftOut: boolean
}

const decodeStep = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.optionalKey(Schema.String), promptThrough: Schema.Number }))

const kindsOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Extension' ? [part.kind] : []))

/** Parts that only record a CLI session or who stopped a turn: neither an answer nor something to answer. */
const recordKinds = new Set([sessionMarkerKind, sessionSpentKind, cutOffPartKind, 'agent.interrupt'])
const isNotice = (message: Message) =>
  kindsOf(message).includes(unreadNoticeKind) ||
  (message.parts.length > 0 && message.parts.every(part => part._tag === 'Extension' && recordKinds.has(part.kind)))

const stepOf = (message: Message) => {
  const part = message.parts.find(each => each._tag === 'Extension' && each.kind === 'agent.step')
  return part?._tag === 'Extension' ? Option.getOrUndefined(decodeStep(part.data)) : undefined
}

/** Something the agent answers: words, a picture or a quote it did not write itself, and that no running turn was handed. */
const asks = (message: Message) => {
  const kinds = kindsOf(message)
  return !kinds.includes('agent.steered') && (kinds.includes('quote') || message.parts.some(part => part._tag === 'Text' || part._tag === 'AttachmentRef'))
}

/**
 * Where a fork of the thread may end so that its agent goes on with the same history, which is what keeps the provider's
 * cache: after a completed step, never between a tool call and its result, and never past a message nobody answered yet.
 * `messages` are the thread's newest, oldest first; `whole` when they reach its first one. Undefined when the answer
 * needs older messages than these.
 */
export const cutOf = (messages: ReadonlyArray<Message>, whole: boolean): Cut | undefined => {
  // Another agent's words are input, also without the mark a mail carries; only a thread with stamped steps can tell.
  const stamped = new Set(messages.flatMap(message => (stepOf(message) === undefined ? [] : [message.author.id])))
  const isOwn = (message: Message) =>
    message.author.kind === 'agent' && !kindsOf(message).includes('agent-mail') && (stamped.size === 0 || stamped.has(message.author.id))

  /** Calls without a result yet, by the turn they belong to: a turn that ended without one never gets it. */
  const open = new Map<string, string>()
  const known = new Set<string>()
  let asked = 0
  let read = 0
  let seq = 0
  let newest = 0
  let missing = false
  for (const message of messages) {
    if (isNotice(message)) continue
    const step = stepOf(message)
    const turn = step?.runId ?? `after ${asked}`
    for (const part of message.parts) {
      if (part._tag === 'ToolResult') {
        if (!known.has(part.callId)) missing = true
        open.delete(part.callId)
      }
      if (part._tag === 'ToolCall') {
        known.add(part.callId)
        open.set(part.callId, turn)
      }
    }
    if (!isOwn(message)) {
      if (!asks(message)) continue
      asked = message.seq
      newest = message.seq
      continue
    }
    newest = message.seq
    for (const [call, owner] of open) if (owner !== turn) open.delete(call)
    // A compaction marker answers nothing, and the fork needs it: without it the agent would read what was summed up.
    if (!kindsOf(message).includes('agent.compaction')) read = Math.max(read, step === undefined ? message.seq : Math.min(message.seq, step.promptThrough))
    if (open.size === 0 && asked <= read) seq = message.seq
  }
  // A message in these that the cut's step had read stands for every older one.
  const settled = seq > 0 && !missing && messages.some(message => message.seq < seq && !isOwn(message) && !isNotice(message) && asks(message))

  return whole || settled ? { seq, leftOut: newest > seq } : undefined
}
