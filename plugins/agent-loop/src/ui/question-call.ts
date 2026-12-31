import { Option, Schema } from 'effect'
import { AskOutcome } from '../question-contracts.ts'

/**
 * A call that asks the person, as its row in the messages holds it: what was asked and what came back. It is all there is
 * for a call whose questions nothing stores any more (an old one, or one read from a CLI's own transcript).
 */

const Choice = Schema.Struct({
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
  recommended: Schema.optionalKey(Schema.Boolean),
  preview: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const Asked = Schema.Struct({ question: Schema.String, options: Schema.optionalKey(Schema.Array(Choice)) })

/** What came back: nothing yet, the answers, the tool's own words, why it was refused, or something no person can read. */
const Came = Schema.Union([
  Schema.TaggedStruct('Nothing', {}),
  Schema.TaggedStruct('Answers', { outcome: AskOutcome }),
  Schema.TaggedStruct('Words', { text: Schema.String }),
  Schema.TaggedStruct('Refused', { why: Schema.String }),
  Schema.TaggedStruct('Unreadable', {}),
])

const Data = Schema.Struct({ asked: Schema.Array(Asked), came: Came })
export type AskCall = typeof Data.Type

const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ questions: Schema.Array(Asked) })))
const decodeOutcome = Schema.decodeUnknownOption(Schema.fromJsonString(AskOutcome))
const decodeText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))
const decodeFailure = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ message: Schema.String })))

/** A text a person can read: data written as text is not one. */
const readable = (text: string) => text.trim() !== '' && !/^\s*[[{]/u.test(text)

const cameOf = (output: string, isError: boolean): typeof Came.Type => {
  const text = Option.filter(decodeText(output), readable)
  if (isError) {
    const why = Option.orElse(text, () => Option.map(decodeFailure(output), failure => failure.message))
    return { _tag: 'Refused', why: Option.getOrElse(why, () => '') }
  }
  if (output === '') return { _tag: 'Nothing' }
  // Some CLIs keep a tool's answer as text: the same answer, written out.
  const outcome = Option.orElse(decodeOutcome(output), () => Option.flatMap(decodeText(output), decodeOutcome))
  if (Option.isSome(outcome)) return { _tag: 'Answers', outcome: outcome.value }
  return Option.isSome(text) ? { _tag: 'Words', text: text.value.trim() } : { _tag: 'Unreadable' }
}

export class QuestionCall {
  static readonly Data = Data
  /** The call the slot hands its card (`timeline.card:<tool>`): its input and output as JSON. */
  static readonly of = (params: Readonly<Record<string, string>>): AskCall => ({
    asked: Option.match(decodeInput(params['input'] ?? ''), { onNone: () => [], onSome: ({ questions }) => questions }),
    came: cameOf(params['output'] ?? '', params['isError'] === 'true'),
  })
}
