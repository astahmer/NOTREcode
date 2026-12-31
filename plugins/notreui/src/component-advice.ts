import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { DecisionAdvice } from '@notrecode/runtime-contracts/decision-advice'
import { Effect, Option } from 'effect'

/**
 * A second opinion on which components draw some data, asked of the installation's judge (`decide.ask`: a rule, Jev, or
 * a cheap model turn) only when an agent calls `notreui.suggest`: no message a person sends is ever read here. The agent
 * describes its data in a sentence, and that sentence is all the judge sees. The seam answers yes or no, so the choice
 * is one question per kind of data. A suggestion only: with the setting off, no judge, a fault or a late answer, the
 * answer names no component and says why, and the agent picks from the catalog by itself.
 */

/** The whole advice: an agent's turn waits on it, so it is short. */
const patience = '8 seconds'

interface Kind {
  readonly question: string
  readonly criteria: string
  /** Canonical catalog names, the first the usual choice. */
  readonly components: ReadonlyArray<string>
}

/** The judge sees a description, and a strict one would fail it for the figures it does not hold. */
const describedOnly = 'The evidence describes the data and does not hold it: judge what is described and never fail it for missing values.'

/** One question per kind of data a card can hold, each with the components that draw it. */
export const kinds: ReadonlyArray<Kind> = [
  {
    question: 'Is this data a few headline figures?',
    criteria: `${describedOnly} A pass means totals, rates, scores or progress towards a target that a person reads at a glance. Otherwise answer fail.`,
    components: ['Metrics', 'Progress'],
  },
  {
    question: 'Does this data show how numbers change over time?',
    criteria: `${describedOnly} A pass means the same measure at several dates or moments. Otherwise answer fail.`,
    components: ['LineChart', 'AreaChart'],
  },
  {
    question: 'Is this data one number split across categories, or the parts of a whole?',
    criteria: `${describedOnly} A pass means one measure split by category, such as sales per region or a budget per team. Otherwise answer fail.`,
    components: ['BarChart', 'DonutChart'],
  },
  {
    question: 'Is this data several items that each have the same few properties?',
    criteria: `${describedOnly} A pass means records or options a person scans or compares side by side. Otherwise answer fail.`,
    components: ['Table', 'Comparison'],
  },
  {
    question: 'Is this data ordered stages or dated events?',
    criteria: `${describedOnly} A pass means the steps of a process, the state of a rollout, or a history of events. Otherwise answer fail.`,
    components: ['Steps', 'Timeline'],
  },
]

const nothing = (note: string) => ({ components: [], note })

export const adviceOff = nothing(
  'Component advice is off, so the judge was not asked: pick from the catalog yourself. A person enables it with `notre config set notreui.componentAdvice decide`.',
)

const unanswered = nothing('No judge answered: pick from the catalog yourself. It needs `decide.jev` on or a model account `decide.ask` can call.')

/** Whether the judge passes one kind; `None` when it abstains or its answer cannot be read. */
const judged = (kernel: KernelShape, kind: Kind, data: string) =>
  Effect.map(
    DecisionAdvice.ask(kernel, { caller: 'notreui/components', question: kind.question, criteria: kind.criteria, evidence: `Data: ${data}` }),
    answer => Option.map(DecisionAdvice.verdictOnly(answer), decoded => decoded.verdict === 'pass'),
  )

export const suggestComponents = Effect.fn('notreui suggest components')(function* (input: { readonly data: string }) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(DecisionAdvice.id)))) return unanswered
  const answers = yield* Effect.forEach(kinds, kind => judged(kernel, kind, input.data), { concurrency: 'unbounded' }).pipe(
    Effect.timeoutOption(patience),
    Effect.catchCause(cause => Effect.as(Effect.logDebug('notreui: the component advice abstained', cause), Option.none())),
  )
  if (Option.isNone(answers) || answers.value.every(Option.isNone)) return unanswered
  const components = kinds.flatMap((kind, at) => (Option.getOrElse(answers.value[at] ?? Option.none(), () => false) ? kind.components : []))

  if (components.length === 0) return nothing('The judge matched no kind of component: prose may suit this better, or pick from the catalog yourself.')
  return { components, note: 'A suggestion: use other components, or prose, when they fit better.' }
})
