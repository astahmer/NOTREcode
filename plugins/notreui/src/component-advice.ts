import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { DecisionAdvice } from '@notrecode/runtime-contracts/decision-advice'
import { type MessagePart, messagesSend } from '@notrecode/threads/contracts'
import { Effect, Option, type Schema } from 'effect'
import { extendParts } from './extend-parts.ts'

/**
 * Which components suit the answer, asked of the installation's judge (`decide.ask`: a rule, Jev, or a cheap model
 * turn) when a person sends a message. The seam answers yes or no, so the choice is one question per kind of data; a
 * first question, whether a card suits the answer at all, keeps an ordinary message at one call. What passes is one
 * line for the agent alone beside the message, a suggestion it may ignore: the judge never draws, hides or refuses a card. With no
 * judge loaded, a fault, an unreadable answer or a late one, the message goes out as it was.
 */

/** The part kind marking a message that already carries the suggestion (a retried send asks nothing twice). */
export const suggestedPartKind = 'notreui.suggested'

const maxEvidence = 2_000

/** The whole advice, first question included: the person's send waits on it, so it is short. */
const patience = '8 seconds'

export const cardQuestion = 'Does this message ask for something a visual card shows better than prose?'

/** The judge runs before the agent, and a strict one fails a question about an answer it cannot see. */
const requestOnly = 'The evidence is the request alone: no answer exists yet, so judge what is asked for and never fail it for a missing answer.'

const cardCriteria = [
  requestOnly,
  'A pass means it asks for structured data: figures, a trend, a comparison of several items, a list of records, or the stages of a process.',
  'A fail means it asks for an explanation, code, a short answer, a change to make in files, or text the person will copy.',
  'When it is unclear, answer fail.',
].join('\n')

interface Kind {
  readonly question: string
  readonly criteria: string
  /** Canonical catalog names, the first the usual choice. */
  readonly components: ReadonlyArray<string>
}

/** One question per kind of data an answer can hold, each with the components that draw it. */
export const kinds: ReadonlyArray<Kind> = [
  {
    question: 'Does this message ask for a few headline figures?',
    criteria: `${requestOnly} A pass means totals, rates, scores or progress towards a target that a person reads at a glance. Otherwise answer fail.`,
    components: ['Metrics', 'Progress'],
  },
  {
    question: 'Does this message ask how numbers change over time?',
    criteria: `${requestOnly} A pass means the same measure at several dates or moments. Otherwise answer fail.`,
    components: ['LineChart', 'AreaChart'],
  },
  {
    question: 'Does this message ask for one number split across categories, or for the parts of a whole?',
    criteria: `${requestOnly} A pass means one measure split by category, such as sales per region or a budget per team. Otherwise answer fail.`,
    components: ['BarChart', 'DonutChart'],
  },
  {
    question: 'Does this message ask for several items that each have the same few properties?',
    criteria: `${requestOnly} A pass means records or options a person scans or compares side by side. Otherwise answer fail.`,
    components: ['Table', 'Comparison'],
  },
  {
    question: 'Does this message ask for ordered stages or dated events?',
    criteria: `${requestOnly} A pass means the steps of a process, the state of a rollout, or a history of events. Otherwise answer fail.`,
    components: ['Steps', 'Timeline'],
  },
]

const passes = (kernel: KernelShape, question: string, criteria: string, evidence: string) =>
  Effect.map(DecisionAdvice.ask(kernel, { question, criteria, evidence }), answer =>
    Option.exists(DecisionAdvice.verdictOnly(answer), decoded => decoded.verdict === 'pass'),
  )

/** The components the judge picked for the answer to `message`; empty when a card does not suit it. */
const pick = Effect.fn('notreui component advice')(function* (kernel: KernelShape, message: string) {
  const evidence = `Message: ${message}`
  if (!(yield* passes(kernel, cardQuestion, cardCriteria, evidence))) return []
  const picked = yield* Effect.forEach(
    kinds,
    kind => Effect.map(passes(kernel, kind.question, kind.criteria, evidence), pass => (pass ? kind.components : [])),
    { concurrency: 'unbounded' },
  )

  return picked.flat()
})

export const suggestionLine = (components: ReadonlyArray<string>): string =>
  `[NOTREui: a card may suit this answer, with ${components.join(', ')}. A suggestion: use other components, or prose, when they fit better.]`

const messageOf = (parts: ReadonlyArray<MessagePart>): string =>
  parts
    .flatMap(part => (part._tag === 'Text' && part.audience !== 'agent' ? [part.text] : []))
    .join('\n')
    .trim()
    .slice(0, maxEvidence)
    .trim()

export const attachSuggestion = (
  input: typeof messagesSend.input.Type,
): Effect.Effect<typeof messagesSend.input.Type, never, Kernel | typeof CurrentInvocation.Identifier> =>
  Effect.gen(function* () {
    const invocation = yield* CurrentInvocation
    if (invocation.participant.kind !== 'human') return input
    if (input.parts.some(part => part._tag === 'Extension' && part.kind === suggestedPartKind)) return input
    const message = messageOf(input.parts)
    if (message === '') return input
    const kernel = yield* Kernel
    if (Option.isNone(yield* Effect.option(kernel.operation(DecisionAdvice.id)))) return input
    const components = Option.getOrElse(yield* Effect.timeoutOption(pick(kernel, message), patience), (): ReadonlyArray<string> => [])

    if (components.length === 0) return input
    const data: Schema.Json = { components: [...components] }
    return extendParts(input, [
      { _tag: 'Text', audience: 'agent', text: suggestionLine(components) },
      { _tag: 'Extension', kind: suggestedPartKind, data },
    ])
  }).pipe(Effect.catchCause(cause => Effect.as(Effect.logDebug('notreui: the component advice abstained', cause), input)))
