import type { Message } from '@notrecode/threads/contracts'
import { Schema } from 'effect'
import type { CatchUpStatus, Recap } from './contracts.ts'

/** One agent turn as `turns.summary` reports it: only the fields the recap reads. */
export const TurnRow = Schema.Struct({
  runId: Schema.String,
  state: Schema.String,
  startedAt: Schema.Number,
  counts: Schema.Struct({ edited: Schema.Array(Schema.String) }),
})
export type TurnRow = typeof TurnRow.Type

const StepStamp = Schema.Struct({ runId: Schema.String })
const decodeStamp = Schema.decodeUnknownOption(StepStamp)

const answerCut = 200

const statusOf = (state: string): CatchUpStatus => {
  switch (state) {
    case 'completed':
      return 'done'
    case 'failed':
    case 'cancelled':
      return 'failed'
    case 'waitingApproval':
    case 'waiting':
    case 'paused':
      return 'needs-you'
    case 'queued':
    case 'running':
      return 'running'
    default:
      return 'unknown'
  }
}

const runOf = (message: Message) =>
  message.parts.flatMap(part => {
    if (part._tag !== 'Extension' || part.kind !== 'agent.step') return []
    const stamp = decodeStamp(part.data)
    return stamp._tag === 'Some' ? [stamp.value.runId] : []
  })

/** A fence, a rule or a table's divider: lines that say nothing in a one-line quote. */
const markupOnly = /^(?:```|~~~|[-*_](?:\s*[-*_]){2,}\s*$|\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$)/u

/**
 * A Markdown line as the text a person reads in one row (owner 2026-12-29: the row printed `[label](artifact:…)`): a
 * link or picture as its label, a bare `<url>` as the url, no emphasis or code marks, no heading, quote or list marker.
 */
const plainLine = (line: string): string =>
  line
    .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/u, '')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/gu, '$1')
    .replace(/<((?:https?|mailto):[^\s<>]+)>/gu, '$1')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/gu, '$2')
    .replace(/(?<![\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])/gu, '$1')
    .replace(/(?<![\w_])_(?=\S)(.+?)(?<=\S)_(?![\w_])/gu, '$1')
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/gu, '$1')
    .replace(/`+([^`\n]*?)`+/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim()

/** The first line that reads as text, plain, cut to `answerCut` with an ellipsis where it was cut. */
const firstLine = (text: string) => {
  const line =
    text
      .split('\n')
      .filter(line => !markupOnly.test(line.trim()))
      .map(plainLine)
      .find(line => line !== '') ?? ''
  return line.length > answerCut ? `${line.slice(0, answerCut - 1).trimEnd()}…` : line
}

/** An agent turn's answer: a message its steps stamped. A trigger's report (the subagents' results) is not one. */
const answerOf = (message: Message) =>
  runOf(message).length === 0 ? '' : firstLine(message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n'))

/** What the messages read so far say, so a later read adds only those that came since. */
export interface Counted {
  /** The newest message counted, or the reader's place while none is. */
  readonly readTo: number
  /** Messages read, the reader's own included. */
  readonly read: number
  readonly messages: number
  readonly runs: ReadonlySet<string>
  readonly toolCalls: number
  readonly lastAnswer: string
  readonly since: number | null
}

const nothingCounted = (after: number): Counted => ({
  readTo: after,
  read: 0,
  messages: 0,
  runs: new Set(),
  toolCalls: 0,
  lastAnswer: '',
  since: null,
})

/** `counted` with `messages` (oldest first) added: those it already holds and those `me` wrote change no count. */
const countMessages = (counted: Counted, input: { readonly me: string; readonly messages: ReadonlyArray<Message> }): Counted => {
  const added = input.messages.filter(message => message.seq > counted.readTo)
  const others = added.filter(message => message.author.id !== input.me)
  return {
    readTo: added.at(-1)?.seq ?? counted.readTo,
    read: counted.read + added.length,
    messages: counted.messages + others.length,
    runs: new Set([...counted.runs, ...others.flatMap(runOf)]),
    toolCalls: counted.toolCalls + others.reduce((sum, message) => sum + message.parts.filter(part => part._tag === 'ToolCall').length, 0),
    lastAnswer:
      others
        .toReversed()
        .map(answerOf)
        .find(line => line !== '') ?? counted.lastAnswer,
    since: counted.since ?? others[0]?.at ?? null,
  }
}

/**
 * The recap of a thread after one reader's place: the messages after `after` that someone other than the reader posted,
 * the agent turns that posted them (by their step stamps), their tool calls, and, from `turns`, how the newest one ended
 * and the files they edited. Pure, so the same messages always read the same.
 */
const recapOf = (input: {
  readonly threadId: string
  readonly after: number
  readonly counted: Counted
  readonly turns: ReadonlyArray<TurnRow>
  /** Whether `counted` holds every message after the place; false when only the first pages and the newest were read. */
  readonly complete: boolean
}): Recap => {
  const turns = input.turns.filter(turn => input.counted.runs.has(turn.runId)).toSorted((left, right) => right.startedAt - left.startedAt)
  return {
    threadId: input.threadId,
    after: input.after,
    messages: input.counted.messages,
    turns: input.counted.runs.size,
    toolCalls: input.counted.toolCalls,
    changedFiles: [...new Set(turns.flatMap(turn => turn.counts.edited))].toSorted(),
    status: turns[0] === undefined ? 'unknown' : statusOf(turns[0].state),
    runId: turns[0]?.runId ?? null,
    subagentsRunning: 0,
    lastAnswer: input.counted.lastAnswer,
    since: input.counted.since,
    complete: input.complete,
  }
}

export class RecapCount {
  static readonly none = nothingCounted
  static readonly add = countMessages
  static readonly recap = recapOf
}
