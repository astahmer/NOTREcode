import { ContentHash } from '@notrecode/kernel/hash'
import type { Message } from '@notrecode/threads/contracts'

/**
 * The decisions of the goal state machine that need no I/O, so they are tested on their own: the round prompt, the stall
 * rule (ported from `@dshfiles/goal-stall-guard` `src/stall.ts`, MIT) and the blocked rule (DSH's
 * `blockedAfterConsecutiveRounds`, `@deepseek-ai/dsh-tool-goal`, MIT).
 */

/** The message kind a round prompt carries, so a UI or a stall check can tell a round from a person's message. */
const roundPartKind = 'goals.round'

/** What the last probe of a goal's conditions left in the way, carried into the next round's prompt. */
interface RoundResidual {
  readonly status: 'unmet' | 'unknown'
  readonly residual: string
}

const roundPrompt = (input: {
  readonly objective: string
  readonly round: number
  readonly maxRounds: number
  readonly blockedAfterRounds: number
  readonly residual?: RoundResidual | undefined
}): string =>
  [
    '<goal_round>',
    `Goal: ${input.objective}`,
    `Round: ${input.round}/${input.maxRounds}`,
    'Keep working toward the goal from where the thread stands.',
    ...(input.residual === undefined
      ? []
      : [
          'This goal completes on its own once its done-when conditions pass: they are checked before every round, and goals_complete is refused while one fails.',
          `${input.residual.status === 'unmet' ? 'Still failing' : 'Could not be checked'}: ${input.residual.residual.slice(0, 2_000)}`,
        ]),
    'If goals_complete is not among your tools, load the goal tools first with tools_search { "query": "select:goals.complete,goals.block,goals.extend,goals.get" }.',
    'When every requirement is met and verified, call goals_complete with concrete evidence.',
    `Call goals_block only when the same blocking condition persisted for ${input.blockedAfterRounds} consecutive rounds; difficulty or remaining work is not a block.`,
    'Call goals_extend only on the last round, when real work remains.',
    '</goal_round>',
  ].join('\n')

/**
 * What a round produced, as one comparable string: its text and its tool calls in order. Two rounds that said and did
 * exactly the same thing are one round repeated, and an empty round has no signal at all.
 */
const roundOutput = (messages: ReadonlyArray<Message>) => {
  const signals: Array<string> = []
  for (const message of messages)
    for (const part of message.parts) {
      if (part._tag === 'Text' && part.text.trim() !== '') signals.push(`text:${part.text.trim()}`)
      if (part._tag === 'ToolCall') signals.push(`tool:${part.tool}:${JSON.stringify(part.input)}`)
    }
  return { fingerprint: fnv1a(signals.join('\n')), signals: signals.length }
}

const fnv1a = (text: string): string => `${text.length}:${ContentHash.of(text).toString(16)}`

/**
 * A round is idle when it produced nothing, or exactly what the previous round produced. `stalled` once `threshold`
 * idle rounds ran back to back. One idle round is ordinary provider noise; the default threshold is 3.
 */
const accountRound = (input: {
  readonly previousFingerprint: string | null
  readonly idleRounds: number
  readonly output: { readonly fingerprint: string; readonly signals: number }
  readonly threshold: number
  /** The agent claimed the goal done this round and its conditions refused it: a claim is not progress. */
  readonly claimRefused?: boolean
}) => {
  const idle = input.output.signals === 0 || input.output.fingerprint === input.previousFingerprint || input.claimRefused === true
  const idleRounds = idle ? input.idleRounds + 1 : 0
  return { idle, idleRounds, stalled: idle && idleRounds >= input.threshold }
}

/** How a stalled goal may ask for a second opinion before pausing: `off`, or `decide` to ask `decide.ask` once per stall. */
const stallAdviceModes = ['off', 'decide'] as const
type StallAdvice = (typeof stallAdviceModes)[number]

/**
 * Whether this round asks a judge whether the goal really stalled. Only the round that first reaches the threshold asks,
 * so a goal is deferred at most once per stall episode (a resume resets the idle count), and the round after it stalls
 * even when the judge keeps saying progress: the advice moves a stall by one round, it never lifts it. The hard cap is
 * untouched — the continuation still blocks a goal whose rounds ran out.
 */
const stallAdviceDue = (input: { readonly advice: StallAdvice; readonly idleRounds: number; readonly threshold: number }) =>
  input.advice === 'decide' && input.idleRounds === input.threshold

/**
 * An agent's block report counts once per round and only in consecutive rounds: a report in round 4 after one in
 * round 2 starts again at 1. The goal blocks once `needed` consecutive rounds reported.
 */
const reportBlock = (input: { readonly round: number; readonly lastReportRound: number | null; readonly reports: number; readonly needed: number }) => {
  const reports = input.lastReportRound === input.round ? input.reports : input.lastReportRound === input.round - 1 ? input.reports + 1 : 1
  return { reports, blocked: reports >= input.needed }
}

/**
 * An agent completes its own active goal, or one that stopped only because its rounds ran out (goal-stall-guard's
 * `complete_blocked_goal`). A goal a person paused or blocked, or one paused by a stall, a budget or an interrupt, waits
 * for a person: the agent's evidence does not excuse the decision that stopped it.
 */
const agentMayComplete = (goal: { readonly phase: string; readonly reason: { readonly code: string } | null }) =>
  goal.phase === 'active' || (goal.phase === 'blocked' && goal.reason?.code === 'round-limit')

/** Why a goal stalled; a run of failed rounds (an empty provider answer retried into a failure) names the last failure. */
const stallMessage = (input: { readonly idleRounds: number; readonly failure: string | null }) =>
  input.failure === null
    ? `${input.idleRounds} rounds in a row produced no new messages, evidence or diff`
    : `${input.idleRounds} rounds in a row produced nothing new; the last one failed: ${input.failure.slice(0, 300)}. Check the model route (notre models list) before resuming`

type ProbeStatus = 'met' | 'unmet' | 'unknown'

const combinedStatus = (statuses: ReadonlyArray<ProbeStatus>): ProbeStatus => {
  if (statuses.length === 0) return 'unknown'
  if (statuses.includes('unmet')) return 'unmet'
  if (statuses.includes('unknown')) return 'unknown'

  return 'met'
}

/**
 * One verdict from the conditions' outcomes, all required: any `unmet` is unmet (a confirmed failure is never hidden by
 * another condition that could not run), else any `unknown` is unknown, else met. An empty list is unknown: nothing proved it.
 */
const combineProbe = (outcomes: ReadonlyArray<{ readonly status: ProbeStatus; readonly residual: string }>) => {
  const status = combinedStatus(outcomes.map(outcome => outcome.status))
  const relevant = status === 'met' ? outcomes : outcomes.filter(outcome => outcome.status !== 'met')
  return { status, residual: relevant.map(outcome => outcome.residual).join('\n') }
}

/** Check statuses a rerun may clear: the run itself broke, not the code it checked. `failed` only when the goal opts in. */
const transientStatuses: ReadonlyArray<string> = ['timed-out', 'error']

/**
 * Which required checks of a receipt a retry reruns. None when a required check failed for real and failures are not
 * retried: a rerun would only spend the time and say the same.
 */
const checksToRetry = (input: {
  readonly results: ReadonlyArray<{ readonly checkId: string; readonly status: string; readonly required: boolean }>
  readonly retryFailed: boolean
}): ReadonlyArray<string> => {
  const red = input.results.filter(result => result.required && result.status !== 'passed')
  const retryable = (status: string) => transientStatuses.includes(status) || (input.retryFailed && status === 'failed')
  return red.every(result => retryable(result.status)) ? red.map(result => result.checkId) : []
}

/** The judge memo's key: the exact question it answered, so a changed criterion, evidence or model asks again. */
const judgeKey = (input: { readonly criteria: string; readonly evidence: string; readonly model: string | undefined }) =>
  fnv1a([input.criteria, input.evidence, input.model ?? ''].join('\u0000'))

/**
 * What a goal does after a probe, the one rule both loops follow: conditions met complete it before anything else (even
 * on its last round), no rounds left blocks it, anything else pays one more round.
 */
const nextAction = (input: { readonly verdict: ProbeStatus | null; readonly rounds: number; readonly maxRounds: number }) =>
  input.verdict === 'met' ? 'complete' : input.rounds >= input.maxRounds ? 'round-limit' : 'turn'

/** The goal state machine's pure decisions, in one place: the round prompt, what a round produced, the stall and block rules. */
export class GoalRules {
  static readonly agentMayComplete = agentMayComplete
  static readonly stallMessage = stallMessage
  static readonly roundPartKind = roundPartKind
  static readonly roundPrompt = roundPrompt
  static readonly roundOutput = roundOutput
  static readonly accountRound = accountRound
  static readonly stallAdviceModes = stallAdviceModes
  static readonly stallAdviceDue = stallAdviceDue
  static readonly reportBlock = reportBlock
  static readonly combineProbe = combineProbe
  static readonly checksToRetry = checksToRetry
  static readonly judgeKey = judgeKey
  static readonly nextAction = nextAction
}
