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

/** The judge memo's key: the exact question it answered, so a changed criterion, evidence or model asks again. */
const judgeKey = (input: { readonly criteria: string; readonly evidence: string; readonly model: string | undefined }) =>
  fnv1a([input.criteria, input.evidence, input.model ?? ''].join('\u0000'))

/**
 * What a goal does after a probe, the one rule both loops follow: conditions met complete it before anything else (even
 * on its last round), no rounds left blocks it, anything else pays one more round.
 */
const nextAction = (input: { readonly verdict: ProbeStatus | null; readonly rounds: number; readonly maxRounds: number }) =>
  input.verdict === 'met' ? 'complete' : input.rounds >= input.maxRounds ? 'round-limit' : 'turn'

/**
 * Whether a turn the prompt started is the round's own: a run created at or after the round prompt. A CLI runtime's
 * `agent.run` answers with the turn already running when the thread is busy, and that turn is no round — a lead must never
 * reach its round limit for being busy; the turn end still refreshes the goal.
 */
const roundUsed = (input: { readonly runCreatedAt: number; readonly postedAt: number }) => input.runCreatedAt >= input.postedAt

/** The words that open a free-text done-when list; `Done when`, `DONE WHEN` and `done when` all open one. */
const doneWhenMarker = 'done when'

/**
 * The numbered items an objective lists after "done when", in prose: `(1)`, `(2)`, … consecutive from 1, a gap ending
 * the list, and a marker before "done when" belonging to something else. Empty when the objective lists none.
 */
const doneWhenItems = (objective: string): ReadonlyArray<number> => {
  const lower = objective.toLowerCase()
  const open = lower.indexOf(doneWhenMarker)
  if (open < 0) return []
  const items: Array<number> = []
  let cursor = open + doneWhenMarker.length
  for (;;) {
    const marker = `(${items.length + 1})`
    const at = lower.indexOf(marker, cursor)
    if (at < 0) return items
    items.push(items.length + 1)
    cursor = at + marker.length
  }
}

/** The done-when items an evidence does not address: item `k` counts only when the evidence names it as `(k)`. */
const missingItems = (input: { readonly items: ReadonlyArray<number>; readonly evidence: string }) =>
  input.items.filter(item => !input.evidence.includes(`(${item})`))

/** A goal as the brief prints it: plain data, so the block is rendered and tested with no store and no clock. */
interface BriefGoal {
  readonly threadId: string
  readonly objective: string
  readonly rounds: number
  readonly maxRounds: number
  readonly phase: string
  /** The newest event that marked a round (`created`, `round`, `resumed`, `extended`); null when the store has none. */
  readonly lastRoundAt: number | null
  /** What the last probe of the goal's done-when left in the way; null when it is met or was never probed. */
  readonly residual: string | null
  /** The goal of the thread the turn runs on; a thread it delegated to comes after it. */
  readonly own: boolean
}

/** Goals one block names: the thread's own, then its children's. A longer wall of them is noise in a prompt. */
const briefGoalCount = 6
/** A turn's own objective is quoted whole; a child's is one line of context. */
const ownObjectiveChars = 600
const childObjectiveChars = 200
const briefResidualChars = 300

/**
 * A goal whose last round is `afterMinutes` old stalled: nothing moved it, whatever its phase says. The threshold belongs
 * to the block — exactly at it is stale, a minute before is not — so the same number a person reads is the one enforced.
 */
const stale = (input: { readonly lastRoundAt: number | null; readonly now: number; readonly afterMinutes: number }) =>
  input.lastRoundAt !== null && input.now - input.lastRoundAt >= input.afterMinutes * 60_000

/** How long ago a goal last took a step, in a round's own words: `45m`, `16h`. */
const roundAge = (minutes: number) => (minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`)

/**
 * What a goal's line adds after `round n/max`: its phase when it is not active (a paused goal is news; an active one is
 * the norm), how long since its last round, and the word that says nothing moved it.
 */
const briefFacts = (goal: BriefGoal, input: { readonly now: number; readonly afterMinutes: number }) => {
  const parts: Array<string> = []
  if (goal.phase !== 'active') parts.push(goal.phase)
  if (goal.lastRoundAt !== null) parts.push(`last round ${roundAge(Math.floor((input.now - goal.lastRoundAt) / 60_000))} ago`)
  if (stale({ lastRoundAt: goal.lastRoundAt, now: input.now, afterMinutes: input.afterMinutes })) parts.push('stalled')

  return parts.map(part => `, ${part}`).join('')
}

/** The residual line under a goal whose conditions are not met, indented under a child's line. */
const briefResidual = (goal: BriefGoal) =>
  goal.residual === null || goal.residual.trim() === ''
    ? []
    : [`${goal.own ? '' : '  '}Done-when still failing: ${goal.residual.trim().slice(0, briefResidualChars)}`]

/** An agent's `goals.complete` is refused until its evidence cites every numbered item, so the turn learns the count up front. */
const briefItems = (goal: BriefGoal) => {
  const count = doneWhenItems(goal.objective).length
  return count === 0 ? [] : [`Done-when items: ${count}; cite each as (k) in goals_complete.`]
}

/**
 * The block a turn opens with (`goals.brief`): the thread's own open goal, then the open goals of the threads it
 * delegated to, each with its round, how long it stood still and what still fails. A CLI runtime gets no agent-loop
 * injection, so this is the whole of what a turn on one learns about its goals — null when nothing is open.
 */
const brief = (input: { readonly now: number; readonly afterMinutes: number; readonly goals: ReadonlyArray<BriefGoal> }): string | null => {
  const goals = [...input.goals.filter(goal => goal.own), ...input.goals.filter(goal => !goal.own)].slice(0, briefGoalCount)
  if (goals.length === 0) return null
  const lines = ['<goals>']
  for (const goal of goals.filter(goal => goal.own))
    lines.push(
      `Your goal, round ${goal.rounds}/${goal.maxRounds}${briefFacts(goal, input)}: ${goal.objective.slice(0, ownObjectiveChars)}`,
      ...briefResidual(goal),
      ...briefItems(goal),
    )
  const children = goals.filter(goal => !goal.own)
  if (children.length > 0) {
    lines.push('Goals of threads you delegated to:')
    for (const goal of children)
      lines.push(
        `- thread:${goal.threadId} round ${goal.rounds}/${goal.maxRounds}${briefFacts(goal, input)}: ${goal.objective.slice(0, childObjectiveChars)}`,
        ...briefResidual(goal),
      )
  }
  if (goals.some(goal => stale({ lastRoundAt: goal.lastRoundAt, now: input.now, afterMinutes: input.afterMinutes })))
    lines.push('A stalled goal needs a step this turn, or goals_pause with the reason.')
  lines.push('</goals>')

  return lines.join('\n')
}

/** The goal state machine's pure decisions, in one place: the round prompt, what a round produced, the stall and block rules. */
export class GoalRules {
  static readonly roundUsed = roundUsed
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
  static readonly judgeKey = judgeKey
  static readonly nextAction = nextAction
  static readonly doneWhenItems = doneWhenItems
  static readonly missingItems = missingItems
  static readonly stale = stale
  static readonly brief = brief
}
