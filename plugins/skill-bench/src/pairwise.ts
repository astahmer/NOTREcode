import { evalsAsk, type Submission } from '@notrecode/evals/contracts'
import { type Effect as EffectType, Effect, Option, Ref, Schema } from 'effect'

/**
 * A blind pairwise judge: one model turn reads the task and two anonymous submissions, labelled only by the order they
 * are shown in, never which skill made them, and picks the better one or a tie. The match asks twice, once in each
 * order, and keeps a pick only when both orders agree: a judge that prefers whatever it reads first cancels out.
 */
const system = [
  'You compare the work of two AI coding agents given the same task.',
  'Read the task, then submission 1 and submission 2: each is the agent’s final reply and the files it changed.',
  'When the task lists what it requires, those requirements are part of what it asked, even where the prompt is silent.',
  'Decide which better does what the task asked: correct, complete, and nothing it did not ask for. Length is not quality.',
  'If neither is clearly better, answer a tie.',
  'Answer with one JSON object and nothing else: {"winner": "1" | "2" | "tie", "reason": "<one or two sentences>"}',
].join('\n')

const Pick = Schema.fromJsonString(Schema.Struct({ winner: Schema.Literals(['1', '2', 'tie']), reason: Schema.String }))

const readPick = (answer: string) => {
  const start = answer.indexOf('{')
  const end = answer.lastIndexOf('}')
  return start === -1 || end < start ? Option.none() : Schema.decodeUnknownOption(Pick)(answer.slice(start, end + 1))
}

/** A submission as the judge reads it: the reply, then each changed file, a removed one marked so. */
const shown = (submission: Submission) =>
  [
    `Final reply:\n${submission.reply === '' ? '(none)' : submission.reply}`,
    ...Object.entries(submission.files).map(([file, text]) => (text === null ? `File ${file}: removed` : `File ${file}:\n${text}`)),
    ...(submission.truncated ? ['(some changed files were left out at the size cap)'] : []),
  ].join('\n\n')

/** A pick's output fits in a line, but a reasoning model spends its thinking from the same cap first. */
const maxOutputTokens = 2_000

type Price = { readonly inputPerMillion: number; readonly outputPerMillion: number }

const guessOf = (content: string, price: Price) =>
  Math.ceil(((content.length / 4 + 300) * price.inputPerMillion + maxOutputTokens * price.outputPerMillion) / 1_000_000)

/** What one comparison is guessed to spend, for the estimate: two kept submissions of about 16 000 characters each. */
export const pairwiseGuessMicros = (price: Price) => guessOf('x'.repeat(36_000), price)

export interface PairwisePick {
  /** `1` or `2` as shown, `tie`, or `null` when the call did not run or answered no pick. */
  readonly winner: '1' | '2' | 'tie' | null
  readonly reason: string
}

/**
 * A judge bound to one model (on a subscription account when one is named) and one budget for a whole match: a call whose
 * guess would pass what is left does not run. Each call is an `evals.ask` turn, the same judge the eval's rubric uses.
 */
/** One `evals.ask` turn: what the match passes in, so the judge is the same one the eval's rubric uses. */
export type Ask = (
  request: typeof evalsAsk.input.Type,
) => EffectType.Effect<{ readonly text: string; readonly costMicros: number }, { readonly message: string }>

export const makePairwise = (input: {
  readonly ask: Ask
  readonly model: string
  readonly account: string | undefined
  readonly budgetMicros: number
  readonly price: Price
}) =>
  Effect.map(Ref.make(0), spent => {
    const label = input.account === undefined ? input.model : `${input.model} on ${input.account}`
    const compare = (request: {
      readonly prompt: string
      /** The task's own rubric, when it has one: the conventions the prompt leaves unsaid, which a skill exists to teach. */
      readonly requires: string | null
      readonly first: Submission
      readonly second: Submission
    }) =>
      Effect.gen(function* () {
        const content = [
          `## The task both agents were given\n${request.prompt}`,
          ...(request.requires === null ? [] : [`## What the task requires\n${request.requires}`]),
          `## Submission 1\n${shown(request.first)}`,
          `## Submission 2\n${shown(request.second)}`,
        ].join('\n\n')
        const before = yield* Ref.get(spent)
        if (before + guessOf(content, input.price) > input.budgetMicros)
          return { winner: null, reason: `not compared: the judge budget of ${input.budgetMicros} µ$ is spent (${before} µ$ so far)` } satisfies PairwisePick
        const judge = input.account === undefined ? { model: input.model } : { model: input.model, account: input.account }
        const answered = yield* input.ask({ judge, system, content }).pipe(Effect.result)
        if (answered._tag === 'Failure') return { winner: null, reason: `the judge ${label} failed: ${answered.failure.message}` } satisfies PairwisePick
        yield* Ref.update(spent, total => total + answered.success.costMicros)

        const answer = answered.success.text
        return Option.match(readPick(answer), {
          onNone: (): PairwisePick => ({ winner: null, reason: `the judge answered no pick: ${answer.slice(0, 200)}` }),
          onSome: (pick): PairwisePick => pick,
        })
      }).pipe(Effect.withSpan('skill-bench pairwise call', { attributes: { judge: label } }))

    return { compare, spent: Ref.get(spent) }
  })

/** What a reader is shown of a judge's answer. */
export class JudgeReason {
  /** The reason with the order the judge was shown ("Submission 1", "submission 2") read back as the sides A and B. */
  static readonly sideNamed = (reason: string, first: 'a' | 'b') =>
    reason.replace(/\bsubmission ([12])\b/gi, (_, place: string) => ((place === '1') === (first === 'a') ? 'A' : 'B'))
}
