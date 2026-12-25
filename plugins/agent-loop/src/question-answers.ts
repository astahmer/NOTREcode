import type { MessagePart } from '@notrecode/threads/contracts'
import { Option, Schema } from 'effect'
import type { Question } from './question-contracts.ts'

/**
 * The answers a person gave together, as the message their asking thread gets: one `Extension` part the page draws, and
 * the text an agent reads, which names each question's id, its choice and the person's own words.
 */
const partKind = 'agent-loop.answers'

const GivenAnswer = Schema.Struct({
  questionId: Schema.String,
  question: Schema.String,
  header: Schema.optionalKey(Schema.String),
  /** Neither a choice nor words: the person skipped it. */
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  /** `late`: the question had expired; `recommended`: nobody answered in time, so its recommended option applies. */
  how: Schema.Literals(['answered', 'late', 'recommended']),
})
export type GivenAnswer = typeof GivenAnswer.Type

const Data = Schema.Struct({ answers: Schema.NonEmptyArray(GivenAnswer) })

const of = (question: Question): GivenAnswer => ({
  questionId: question.id,
  question: question.question,
  ...(question.header === undefined || question.header === '' ? {} : { header: question.header }),
  selected: question.answer?.selected ?? [],
  custom: question.answer?.custom ?? null,
  how: question.answer?.via === 'recommended' ? 'recommended' : question.detached === true ? 'answered' : 'late',
})

const said = (answer: GivenAnswer) => [...answer.selected, ...(answer.custom === null ? [] : [`“${answer.custom}”`])].join(', ') || 'skipped it'

const line = (answer: GivenAnswer) => {
  const named = `Question ${answer.questionId} (“${answer.question.split('\n')[0] ?? ''}”)`
  if (answer.how === 'recommended') return `[answer] ${named} timed out without an answer, so its recommended option applies: ${said(answer)}.`
  if (answer.how === 'late') return `[late answer] ${named} expired before the user answered: ${said(answer)}.`
  return `[answer] ${named}: ${said(answer)}.`
}

/** One answer reads as its line; several say how many they are, then one line each. */
const text = (answers: ReadonlyArray<GivenAnswer>) => {
  const lines = answers.map(line)
  return lines.length === 1 ? (lines[0] ?? '') : [`${String(lines.length)} answers, sent together:`, ...lines].join('\n\n')
}

/** Starts every answer message stored before answers had a part of their own (`SlotItem.fromText`). */
const oldText = String.raw`^\[(?:late )?answer\] Question \S+ \(“`

const oldLine =
  /^\[(?<late>late )?answer\] Question (?<id>\S+) \(“(?<question>[\s\S]*?)”\)(?<how>: | expired before the user answered: | timed out without an answer, so its recommended option applies: )(?<said>[\s\S]*)\.$/u

/** The answer an old message's text says; none for a text it cannot read. Several choices stay the one phrase they were. */
const fromText = (message: string): Option.Option<GivenAnswer> => {
  const found = oldLine.exec(message.trim())?.groups
  if (found === undefined) return Option.none()
  const words = /^(?:(?<choice>[^“]*), )?“(?<custom>[\s\S]*)”$/u.exec(found['said'] ?? '')?.groups
  const choice = words === undefined ? found['said'] : words['choice']
  return Option.some({
    questionId: found['id'] ?? '',
    question: found['question'] ?? '',
    selected: choice === undefined || choice === '' || choice === 'skipped it' ? [] : [choice],
    custom: words?.['custom'] ?? null,
    how: found['how']?.includes('recommended') === true ? 'recommended' : found['late'] === undefined ? 'answered' : 'late',
  })
}

const severalStart = /^\d+ answers, sent together:\s+/u
const nextLine = /\n\n(?=\[(?:late )?answer\] Question )/u

/** Every answer a message's text says, one or several sent together; none when any part of it is no answer. */
const allFromText = (message: string): Option.Option<ReadonlyArray<GivenAnswer>> =>
  Option.all(message.trim().replace(severalStart, '').split(nextLine).map(fromText))

/** The most a question's asking sentence may take before its short name stands for it. */
const shortQuestionMax = 90

/** What a question asks, in one line: its last sentence that ends in "?", else its first; its short name when that is long. */
const shortQuestion = (answer: Pick<GivenAnswer, 'question' | 'header'>): string => {
  const sentences = answer.question
    .replaceAll(/\*\*|__|`/gu, '')
    .split(/(?<=[.?!])\s+|\n+/u)
    .map(sentence =>
      sentence
        .replace(/^(?:#{1,6}|[-*])\s+/u, '')
        .replaceAll(/\s+/gu, ' ')
        .trim(),
    )
    .filter(sentence => sentence !== '')
  const asking = sentences.findLast(sentence => sentence.endsWith('?')) ?? sentences[0] ?? answer.question
  return asking.length > shortQuestionMax && answer.header !== undefined ? answer.header : asking
}

const decode = Schema.decodeUnknownOption(Data)

/** The answers a message holds, from its part or, before answers had one, from its text; none for any other message. */
const inMessage = (parts: ReadonlyArray<MessagePart>): Option.Option<ReadonlyArray<GivenAnswer>> => {
  for (const part of parts) {
    if (part._tag !== 'Extension' || part.kind !== partKind) continue
    const data = decode(part.data)
    if (Option.isSome(data)) return Option.some(data.value.answers)
  }
  const [only] = parts
  return parts.length === 1 && only?._tag === 'Text' ? Option.map(fromText(only.text), answer => [answer]) : Option.none()
}

/** A terminal's lines for such a message, the question and what was said, with no id; undefined for any other message. */
const linesFor = (parts: ReadonlyArray<MessagePart>): string | undefined =>
  Option.getOrUndefined(Option.map(inMessage(parts), answers => answers.map(answer => `${shortQuestion(answer)} → ${said(answer)}`).join('\n')))

export class QuestionAnswers {
  static readonly partKind = partKind
  static readonly Data = Data
  static readonly decode = decode
  static readonly of = of
  static readonly text = text
  static readonly Given = GivenAnswer
  static readonly oldText = oldText
  static readonly fromText = fromText
  static readonly allFromText = allFromText
  static readonly shortQuestion = shortQuestion
  static readonly linesFor = linesFor
}
