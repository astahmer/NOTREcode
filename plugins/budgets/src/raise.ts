import type { ChangeUndo } from '@notrecode/runtime-contracts/approved-changes'
import type { Invocation } from '@notrecode/kernel/invocation'
import type { ProposedChange } from '@notrecode/kernel/errors'
import { Equal } from 'effect'
import type { Budget, BudgetEntry, BudgetStatus } from './contracts.ts'
import { amount } from './amount.ts'
import { BudgetWindows } from './windows.ts'

/** An agent, whether the native loop runs it or a command-line agent calls as an MCP client. */
const byProgram = ({ participant }: Pick<Invocation, 'participant'>) => participant.kind === 'agent' || participant.kind === 'mcp'

const askThem = 'Ask the person to run `notre budgets …` or change it in the Budgets panel.'

/** The amount without rounding: two limits that differ never read the same on a card. */
const exact = (metric: Budget['metric'], value: number) => {
  if (metric === 'costMicros' && value % 10_000 !== 0) return `$${(value / 1_000_000).toFixed(6)}`
  if (metric === 'wallMillis' && value % 1_000 !== 0) return `${value} ms`
  return amount(metric, value)
}

/** Everything of a budget but its limit: a raise changes nothing else. */
const withoutLimit = ({ limit: _limit, ...rest }: Budget) => rest

interface Raise {
  readonly entry: BudgetEntry | undefined
  readonly next: Budget
  readonly resume: boolean | undefined
  /** The highest limit the owner lets an agent ask for, per budget id. */
  readonly ceilings: Readonly<Record<string, number>>
}

/** Why an agent may not even ask for this change, or `undefined` when a person can be asked. */
const refusal = ({ entry, next, resume, ceilings }: Raise): string | undefined => {
  if (entry === undefined) return `only a person can create a budget. ${askThem}`
  const { budget } = entry
  if (!Equal.equals(withoutLimit(budget), withoutLimit(next)) || next.limit <= budget.limit)
    return `an agent can only ask for a higher limit of budget ${budget.id}, with everything else as it is. ${askThem}`
  if (resume === true) return `only a person restarts what budget ${budget.id} stopped. Leave \`resume\` out to ask for the higher limit alone.`
  if ((budget.metric === 'quotaPercent' || budget.metric === 'quotaShare') && next.limit > 100)
    return `budget ${budget.id} counts percent of a subscription, so its limit cannot go above 100.`
  const ceiling = Object.hasOwn(ceilings, budget.id) ? ceilings[budget.id] : undefined
  if (ceiling === undefined)
    return `the owner set no limit up to which agents may ask for budget ${budget.id}. ${askThem} They can allow it with \`notre config set budgets.askUpTo '{"${budget.id}": <limit>}'\`.`
  if (next.limit > ceiling)
    return `agents may ask for at most ${exact(budget.metric, ceiling)} on budget ${budget.id}, and this asks for ${exact(budget.metric, next.limit)}. Ask for less, or ask the person to raise it themselves.`
  return undefined
}

const spentNote = (budget: Budget, statuses: ReadonlyArray<BudgetStatus>) => {
  const words = statuses.map(status => {
    const spent = status.state === 'unknown' ? 'not known' : exact(budget.metric, status.spent)
    return status.subject === null ? spent : `${status.subject}: ${spent}`
  })
  return `Already spent (${BudgetWindows.words(budget)}): ${words.length === 0 ? 'nothing' : words.join(', ')}.`
}

const change = (options: { readonly entry: BudgetEntry; readonly next: Budget; readonly statuses: ReadonlyArray<BudgetStatus> }): ProposedChange => {
  const { budget } = options.entry
  return {
    title: `Raise the limit of budget "${budget.id}"`,
    target: `budgets:${budget.id}`,
    stamp: JSON.stringify([options.entry, options.next]),
    rows: [{ label: 'Limit', now: exact(budget.metric, budget.limit), after: exact(budget.metric, options.next.limit) }],
    notes: [
      spentNote(budget, options.statuses),
      `It covers ${budget.scope === 'installation' ? 'everything that runs here' : `${budget.subject === undefined ? 'each' : 'one'} ${budget.scope}${budget.subject === undefined ? '' : ` (${budget.subject})`}`}.`,
      'What the budget stopped stays stopped until a person starts it again.',
    ],
  }
}

/** Puts the earlier limit back, and starts nothing: from config, the stored copy that shadows it goes. */
const undo = ({ budget, source }: BudgetEntry): ChangeUndo => ({
  steps: [
    source === 'config'
      ? { operationId: 'budgets.remove', input: { id: budget.id, confirm: true, resume: false } }
      : { operationId: 'budgets.set', input: { budget, resume: false } },
  ],
  read: { operationId: 'budgets.get', input: { id: budget.id } },
  only: 'entry',
})

/** An agent asking a person for a higher limit of one budget: what it may ask for, and the change a person reads. */
export class BudgetRaise {
  static readonly byProgram = byProgram
  static readonly refusal = refusal
  static readonly change = change
  static readonly undo = undo
}
