import type { MessagePart } from '@notrecode/threads/contracts'
import { Option, Schema } from 'effect'
import type { Question } from './question-contracts.ts'

/**
 * The questions of a subagent, as the message the agent holding them gets: one `Extension` part a screen draws, and the
 * text that agent reads, which names each question's id and the two tools that settle it.
 */
const partKind = 'agent-loop.subagent-question'

const Asked = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  options: Schema.Array(
    Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String), recommended: Schema.optionalKey(Schema.Boolean) }),
  ),
})
export type Asked = typeof Asked.Type

const Data = Schema.Struct({
  /** The thread that asks; null when the question names none. */
  threadId: Schema.NullOr(Schema.String),
  threadTitle: Schema.optionalKey(Schema.String),
  /** Set once an agent below passed the questions up, with the reason it gave. */
  passedUp: Schema.optionalKey(Schema.Struct({ reason: Schema.NullOr(Schema.String) })),
  questions: Schema.NonEmptyArray(Asked),
})
type SubagentQuestion = typeof Data.Type

/** The questions one thread asked together; the first says who asks. */
const of = ([first, ...rest]: readonly [Question, ...ReadonlyArray<Question>]): SubagentQuestion => {
  const asked = ({ id, question, options }: Question): Asked => ({
    id,
    question,
    // A choice's preview is a whole page: the card draws none, so the message carries none.
    options: options.map(({ label, description, recommended }) => ({
      label,
      ...(description === undefined ? {} : { description }),
      ...(recommended === undefined ? {} : { recommended }),
    })),
  })
  return {
    threadId: first.threadId,
    ...(first.threadTitle === undefined ? {} : { threadTitle: first.threadTitle }),
    ...(first.escalation === undefined ? {} : { passedUp: { reason: first.escalation.reason } }),
    questions: [asked(first), ...rest.map(asked)],
  }
}

/** What the agent reads. `seconds`: how long it holds the questions before they go one level up. */
const text = (data: SubagentQuestion, seconds: number): string => {
  const thread = `thread ${data.threadId ?? '?'}`
  const from = data.threadTitle === undefined ? thread : `“${data.threadTitle}” (${thread})`
  return [
    data.passedUp === undefined
      ? `[subagent question] Your subagent in ${from} asks:`
      : `[subagent question] A subagent below yours, in ${from}, asks (passed up${data.passedUp.reason === null ? '' : `: ${data.passedUp.reason}`}):`,
    ...data.questions.flatMap(question => [
      `- ${question.id}: ${question.question}`,
      ...question.options.map(
        option =>
          `    - ${option.label}${option.recommended === true ? ' (recommended)' : ''}${option.description === undefined ? '' : `: ${option.description}`}`,
      ),
    ]),
    `Answer each one you can from what you know with questions.answerSubagent (id, selected or custom), or pass them one level up with questions.escalate (id, reason): to the agent that delegated your thread, or to the person when none did. Without either, they go up in ${String(seconds)} s.`,
  ].join('\n')
}

/** Starts every such message stored before the questions had a part of their own (`SlotItem.fromText`). */
const oldText = String.raw`^\[subagent question\] (?:Your subagent in|A subagent below yours, in) `

const oldHead =
  /^\[subagent question\] (?:Your subagent in|A subagent below yours, in) (?:“(?<title>[\s\S]*?)” \(thread (?<titled>\S+)\)|thread (?<bare>\S+?)),? asks(?: \(passed up(?:: (?<reason>[\s\S]*?))?\))?:\n(?=- )/u

const oldOption = /^(?<label>.*?)(?<recommended> \(recommended\))?(?:: (?<description>[\s\S]*))?$/u

/** One question of an old text: its id and words, then its choices, each possibly over several lines. */
const oldQuestion = (block: string): ReadonlyArray<Asked> => {
  const [asked = '', ...choices] = block.split(/\n {4}- /u)
  const found = /^- (?<id>\S+): (?<question>[\s\S]*)$/u.exec(asked)?.groups
  if (found === undefined) return []
  return [
    {
      id: found['id'] ?? '',
      question: found['question'] ?? '',
      options: choices.map(choice => {
        const option = oldOption.exec(choice)?.groups
        return {
          label: option?.['label'] ?? choice,
          ...(option?.['description'] === undefined ? {} : { description: option['description'] }),
          ...(option?.['recommended'] === undefined ? {} : { recommended: true }),
        }
      }),
    },
  ]
}

/** The questions an old message's text says; none for a text it cannot read. */
const fromText = (message: string): Option.Option<SubagentQuestion> => {
  const head = oldHead.exec(message)
  const end = message.lastIndexOf('\nAnswer each one you can from what you know')
  if (head?.groups === undefined || end < 0) return Option.none()
  const { title, titled, bare, reason } = head.groups
  const threadId = titled ?? bare ?? '?'
  // A question id is a random id: a list in the question's own words does not start another question.
  const [first, ...rest] = message
    .slice(head[0].length, end)
    .split(/\n(?=- [0-9a-f]{8}-[0-9a-f-]{27}: )/u)
    .flatMap(oldQuestion)
  if (first === undefined) return Option.none()
  return Option.some({
    threadId: threadId === '?' ? null : threadId,
    ...(title === undefined ? {} : { threadTitle: title }),
    ...(head[0].includes(' asks (passed up') ? { passedUp: { reason: reason ?? null } } : {}),
    questions: [first, ...rest],
  })
}

const decode = Schema.decodeUnknownOption(Data)

/** The questions a message holds, from its part or, before they had one, from its text; none for any other message. */
const inMessage = (parts: ReadonlyArray<MessagePart>): Option.Option<SubagentQuestion> => {
  for (const part of parts) {
    if (part._tag !== 'Extension' || part.kind !== partKind) continue
    const data = decode(part.data)
    if (Option.isSome(data)) return data
  }
  const [only] = parts
  return parts.length === 1 && only?._tag === 'Text' ? fromText(only.text) : Option.none()
}

/** Who asks, in words: the thread's title, else that it is a subagent. */
const asker = (data: SubagentQuestion): string => data.threadTitle ?? 'A subagent'

/** A terminal's lines for such a message: who asks, each question and its choices, with no id; undefined for any other message. */
const linesFor = (parts: ReadonlyArray<MessagePart>): string | undefined =>
  Option.getOrUndefined(
    Option.map(inMessage(parts), data => {
      const reason = data.passedUp?.reason ?? null
      return [
        `${asker(data)} asks${data.passedUp === undefined ? '' : ` (passed up${reason === null ? '' : `: ${reason}`})`}:`,
        ...data.questions.flatMap(question => [
          question.question,
          ...question.options.map(option => `- ${option.label}${option.recommended === true ? ' (recommended)' : ''}`),
        ]),
      ].join('\n')
    }),
  )

export class SubagentQuestions {
  static readonly partKind = partKind
  static readonly Data = Data
  static readonly of = of
  static readonly text = text
  static readonly oldText = oldText
  static readonly fromText = fromText
  static readonly inMessage = inMessage
  static readonly asker = asker
  static readonly linesFor = linesFor
}
