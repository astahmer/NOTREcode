import { type Participant, Participants } from '@notrecode/kernel/invocation'
import { DagLayers } from '@notrecode/task-graph'
import { Match } from 'effect'
import {
  approvalReasons,
  PlanIdInvalid,
  type PlanDefinition,
  type PlanPhase,
  PlansRefused,
  type PlanStepLine,
  type PlanStepView,
  PlanKeys,
  type Step,
} from './contracts.ts'

/**
 * The plan decisions that need no I/O, tested on their own: why a gate is refused, what a todo list promotes to, how a
 * journal projects onto steps, whether a round produced anything new, and who may approve a step. The engine itself
 * (rounds, conditions, parking) is `step-runner.ts` and `conditions.ts`.
 */

/** What a refusal names so the planner can fix the plan it drafted. */
const approvalReasonHint = `Name why a person decides, with \`reason\` from ${approvalReasons.join(', ')}: ask a person only for a destructive, production, money, secrets or permission action, or when a person asked to review the work.`

/**
 * A plan step that waits for a person must say why, from the fixed list: a gate without a reason is an agent asking for a
 * rubber stamp, which is exactly what the rule against rare-but-meaningless gates forbids. Returns the refusal for the
 * first offending step, else null.
 */
const approvalRefusalOf = (plan: PlanDefinition): PlansRefused | null => {
  for (const step of plan.steps) {
    if (step.condition._tag !== 'Approval') continue
    if (step.condition.reason === undefined)
      return new PlansRefused({
        message: `step ${step.key} waits for a person without saying why`,
        hint: approvalReasonHint,
      })
  }
  return null
}

/** Two steps sharing a key: it is the journal key their rounds, receipt and approval are stored under. */
const duplicateKeyRefusalOf = (plan: PlanDefinition): PlansRefused | null => {
  const seen = new Set<string>()
  for (const step of plan.steps) {
    if (seen.has(step.key))
      return new PlansRefused({
        message: `two steps share the key ${step.key}`,
        hint: 'Give every step its own `key`: it is the journal key its rounds, receipt and approval are stored under.',
      })
    seen.add(step.key)
  }
  return null
}

/** A step that neither does work nor waits for anything: nothing could ever prove it done. */
const emptyStepRefusalOf = (plan: PlanDefinition): PlansRefused | null => {
  for (const step of plan.steps) {
    if (step.do === undefined && step.run === undefined && step.condition._tag !== 'Approval' && step.condition._tag !== 'Event')
      return new PlansRefused({
        message: `step ${step.key} does nothing and waits for nothing`,
        hint: 'A step needs `do` (an instruction), `run` (declarative work), an `Approval` or an `Event` condition to have something to check.',
      })
  }
  return null
}

/**
 * A step may probe only a `Checks` or `Guard` condition: a judge needs the evidence its round produces, and a person or an
 * event is a wait, not a guard. Anything else is refused before the plan spends a round, naming the reason.
 */
const probeRefusalOf = (plan: PlanDefinition): PlansRefused | null => {
  for (const step of plan.steps) {
    if (step.probe !== 'first' || step.condition._tag === 'Checks' || step.condition._tag === 'Guard') continue
    return new PlansRefused({
      message: `step ${step.key} asks for a probe of its ${step.condition._tag} condition`,
      hint: 'Only a `Checks` or `Guard` step can be probed (`probe: "first"`): a judge reads what its round produces, and a person or an event is a wait. Drop `probe` or use a `Checks` or `Guard` condition.',
    })
  }
  return null
}

/**
 * A step that waits for a step this plan does not hold, a self-loop and a longer cycle: the graph a layer computation can
 * never make progress on. `DagLayers` holds the rules; each plugin words the refusal its own users read.
 */
const graphRefusalOf = (plan: PlanDefinition): PlansRefused | null => {
  const nodes = plan.steps.map(step => ({ id: step.key, dependsOn: step.needs }))
  const refusal = DagLayers.shapeRefusalOf(nodes) ?? DagLayers.cycleRefusalOf(nodes)
  if (refusal === undefined) return null
  return Match.valueTags(refusal, {
    DuplicateId: duplicate =>
      new PlansRefused({
        message: `two steps share the key ${duplicate.id}`,
        hint: 'Give every step its own `key`: it is the journal key its rounds, receipt and approval are stored under.',
      }),
    UnknownDependency: unknown =>
      new PlansRefused({
        message: `step ${unknown.id} needs ${unknown.dependency}, which is not a step of this plan`,
        hint: `Name one of the plan's step keys in \`needs\`, or drop ${unknown.dependency} from ${unknown.id}.`,
      }),
    Cycle: cycle =>
      new PlansRefused({
        message: `the steps form a cycle: ${cycle.path.join(' → ')}`,
        hint: 'Remove one `needs`, so every step can start once the steps it waits for proved themselves.',
      }),
  })
}

/**
 * The steps as the layers the engine runs: a step starts only once every step of an earlier layer is done, which is
 * exactly a step's `needs` for a plan whose graph is valid. None of the steps is dropped: a run started outside
 * `plans.start` (no validation) still runs every step rather than silently losing one of a cycle.
 */
const layersOf = (plan: PlanDefinition): ReadonlyArray<ReadonlyArray<Step>> => {
  const layers = DagLayers.layersOf(plan.steps.map(step => ({ id: step.key, dependsOn: step.needs, step }))).map(layer => layer.map(entry => entry.step))
  return layers.reduce((count, layer) => count + layer.length, 0) === plan.steps.length ? layers : [plan.steps]
}

/** Every refusal a drafted plan passes before anything spends, in the order a planner can fix them. */
const refusalOf = (plan: PlanDefinition): PlansRefused | null =>
  approvalRefusalOf(plan) ?? duplicateKeyRefusalOf(plan) ?? emptyStepRefusalOf(plan) ?? graphRefusalOf(plan) ?? probeRefusalOf(plan)

/** A step key from a todo's content: the first words, lower-cased, with everything else folded to dashes. */
const stepKeyOf = (content: string, index: number): string => {
  const slug = content
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
    .slice(0, 48)
    .replace(/-+$/u, '')
  return `${slug === '' ? 'todo' : slug}-${index + 1}`
}

/**
 * `stepsFrom: 'todos'`: each item still open becomes one step, its own instruction, judged against its own text. A
 * completed item is left out (its work is done), and a plan of no open item is refused by the caller.
 */
const stepsFromTodos = (input: {
  readonly title: string
  readonly steps: ReadonlyArray<{ readonly content: string; readonly status: string }>
}): PlanDefinition | undefined => {
  const open = input.steps.filter(step => step.status !== 'completed')
  const [first, ...rest] = open
  if (first === undefined) return undefined
  const stepOf = (step: { readonly content: string }, index: number): Step => ({
    key: stepKeyOf(step.content, index),
    title: step.content.slice(0, 200),
    do: step.content,
    condition: { _tag: 'Judge', criteria: `The work this step describes is done and verified: ${step.content}` },
  })
  return { title: input.title, steps: [stepOf(first, 0), ...rest.map((step, index) => stepOf(step, index + 1))] }
}

/** How far one step got, read off the journal and the run: nothing is invented for a step the journal does not hold. */
const stepStateOf = (input: {
  readonly rounds: number
  /** The step journaled anything: the work of a round that never ended, say. */
  readonly begun: boolean
  /** The step journaled that its condition held. */
  readonly passed: boolean
  /** The step's newest journaled activity is a person's refusal. */
  readonly rejected: boolean
  /** The step parked on `plan.extend` after its newest round and nothing has resumed it yet. */
  readonly parked: boolean
  /** The step holds the newest activity of the whole run: the graph's current edge. */
  readonly newest: boolean
  readonly runState: string
}): PlanStepView['state'] => {
  if (input.passed) return 'done'
  const stopped = input.runState === 'failed' || input.runState === 'cancelled'
  if (input.rounds === 0 && !input.rejected) return input.begun && stopped ? 'failed' : 'pending'
  // A refusal is the last word on the step until a repair round follows it.
  if (input.rejected) return 'rejected'
  const settled = input.runState === 'completed' || stopped
  // A parked step is waiting whichever layer of the graph it is in, even while a sibling runs beside it.
  if (input.parked && !settled) return 'waiting'
  if (input.runState === 'completed') return 'done'
  if (!input.newest) return 'done'
  if (stopped) return 'failed'
  if (input.runState === 'waiting' || input.runState === 'waitingApproval' || input.runState === 'paused') return 'waiting'
  return 'running'
}

/** Where a plan is, from its run: one word for the CLI, the TUI and the palette, never a second state machine. */
const phaseOf = (input: { readonly state: string; readonly hasPlan: boolean }): PlanPhase => {
  if (!input.hasPlan) return 'none'
  switch (input.state) {
    case 'completed':
      return 'complete'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'waiting':
    case 'waitingApproval':
    case 'paused':
      return 'waiting'
    case 'queued':
      return 'pending'
    default:
      return 'running'
  }
}

/**
 * The stall fingerprint's account: a round whose evidence repeats the previous one produced nothing new. After
 * `threshold` such rounds in a row the step stalls — more rounds would only re-read what already failed.
 */
const accountRound = (input: { readonly previous: string | null; readonly current: string; readonly idle: number; readonly threshold: number }) => {
  const idle = input.previous !== null && input.previous === input.current ? input.idle + 1 : 0
  return { idle, stalled: idle >= input.threshold }
}

/**
 * The journal projected onto the plan's steps. A step whose round is journaled is `done` once the run got past it; a
 * step parked on `plan.extend` reads `waiting` in whatever layer it sits, so a graph where a sibling keeps running still
 * names the step that holds it; the newest step of the journal reads `running`, `waiting` or `rejected` from the run, and
 * `failed` when the run failed or was cancelled on it. The journal's activity list carries no order worth trusting, so
 * every marker names its round and the projection compares those numbers.
 */
const stepViews = (input: {
  readonly definition: PlanDefinition
  readonly activities: ReadonlyArray<{ readonly name: string }>
  readonly state: string
  readonly runId: string
  /** Tokens per turn run id (`usage.report` grouped by run), or null when nothing meters usage. */
  readonly turnTokens: ReadonlyMap<string, number> | null
}): ReadonlyArray<PlanStepView> => {
  const namesOf = (step: Step) => {
    const name = PlanKeys.stepActivityOf(step.key)
    return input.activities.flatMap(activity => (activity.name.startsWith(`${name}:`) ? [activity.name.slice(name.length + 1)] : []))
  }
  const markers = (names: ReadonlyArray<string>, kind: 'round' | 'rejected' | 'parked' | 'held') =>
    names.flatMap(name => {
      const match = new RegExp(`^${kind}-(\\d+)$`, 'u').exec(name)
      return match?.[1] === undefined ? [] : [Number(match[1])]
    })
  const indexesOf = (step: Step) => {
    const name = PlanKeys.stepActivityOf(step.key)
    return input.activities.flatMap((activity, index) => (activity.name.startsWith(`${name}:`) ? [index] : []))
  }
  const tokens = input.turnTokens
  const newestIndex = Math.max(-1, ...input.definition.steps.flatMap(step => indexesOf(step)))
  return input.definition.steps.map(step => {
    const names = namesOf(step)
    const rounds = markers(names, 'round')
    const refusals = markers(names, 'rejected')
    const parks = markers(names, 'parked')
    const latestRound = Math.max(0, ...rounds)
    const latestRefusal = Math.max(-1, ...refusals)
    const latestPark = Math.max(-1, ...parks)
    return {
      key: step.key,
      title: step.title ?? null,
      condition: step.condition,
      state: stepStateOf({
        passed: names.includes('passed'),
        rounds: rounds.length,
        begun: names.length > 0,
        rejected: latestRefusal >= latestRound && latestRefusal >= 0,
        parked: latestPark >= latestRound && latestPark >= 0,
        newest: Math.max(-1, ...indexesOf(step)) === newestIndex,
        runState: input.state,
      }),
      rounds: rounds.length,
      receiptId: receiptOf(names),
      rollback: step.rollback ?? null,
      decidedBy: decidedByOf({ held: markers(names, 'held').length > 0, rounds: rounds.length }),
      roundTokens:
        tokens === null
          ? null
          : rounds.reduce((sum, round) => sum + (tokens.get(PlanKeys.roundTurnOf({ runId: input.runId, stepKey: step.key, round })) ?? 0), 0),
    }
  })
}

const decidedByOf = (input: { readonly held: boolean; readonly rounds: number }): PlanStepView['decidedBy'] => {
  if (input.held) return 'probe'
  if (input.rounds > 0) return 'rounds'

  return null
}

/** The newest checks receipt a step's journal names (`receipt-<round>-<id>`), or null. */
const receiptOf = (names: ReadonlyArray<string>): string | null => {
  let newest: { readonly round: number; readonly id: string } | null = null
  for (const name of names) {
    const match = /^receipt-(\d+)-(.+)$/u.exec(name)
    const round = match?.[1] === undefined ? undefined : Number(match[1])
    const id = match?.[2]
    if (round === undefined || id === undefined) continue
    if (newest === null || round >= newest.round) newest = { round, id }
  }
  return newest?.id ?? null
}

/** The same steps, flat: what the CLI and the palette print and what a script reads. */
const stepLines = (views: ReadonlyArray<PlanStepView>): ReadonlyArray<PlanStepLine> =>
  views.map(view => ({ key: view.key, state: view.state, condition: view.condition._tag.toLowerCase(), rounds: view.rounds }))

/** Who may answer the gate a step waits on: the plan's owner, plus the participants the step names. */
const approversOf = (input: { readonly owner: string; readonly step: Step }): ReadonlyArray<string> => {
  const named = input.step.condition._tag === 'Approval' ? (input.step.condition.by ?? []) : []
  return [...new Set([input.owner, ...named])]
}

/**
 * The approval rule, in one place: a person decides, one of the step's approvers, and never whoever did the step's work.
 * An agent, bot or service is not a person even when it acts on a person's behalf: the point of a gate is a human
 * answer, and the plan's own work must not sign it off.
 */
const mayApprove = (input: {
  readonly participant: Participant
  readonly owner: string
  readonly approvers: ReadonlyArray<string>
  /** Participants whose work this step did (the agent rounds, the run's actor): never approvers. */
  readonly workers: ReadonlyArray<string>
}): PlansRefused | null => {
  const id = input.participant.id
  if (!Participants.actsAsPerson(input.participant))
    return new PlansRefused({
      message: `only a person may decide a plan approval (${id} is ${input.participant.kind})`,
      hint: 'Tell a person what the step needs decided and let them approve it (`notre plans approve`).',
    })
  if (input.workers.includes(id))
    return new PlansRefused({
      message: `${id} did this step’s work and cannot approve it`,
      hint: 'Ask another approver: the plan’s owner, or a participant the step names in `by`.',
    })
  if (!input.approvers.includes(id))
    return new PlansRefused({
      message: `${id} is not an approver of this step`,
      hint: `Approvers are the plan’s owner (${input.owner}) and the participants the step names in \`by\`. Ask one of them.`,
    })
  return null
}

/** A prefix that names no plan: too short to look up, or ambiguous. Shared by every command that takes a plan id. */
const planIdInvalid = (input: {
  readonly id: string
  readonly reason: 'too-short' | 'ambiguous'
  readonly matches: ReadonlyArray<string>
  readonly minPrefix: number
}): PlanIdInvalid =>
  input.reason === 'too-short'
    ? new PlanIdInvalid({
        id: input.id,
        reason: 'too-short',
        matches: [],
        message: `plan id ${input.id} is too short to name one plan`,
        hint: `Pass at least the first ${input.minPrefix} characters \`notre plans list\` prints, or the full id.`,
      })
    : new PlanIdInvalid({
        id: input.id,
        reason: 'ambiguous',
        matches: [...input.matches],
        message: `plan id ${input.id} matches ${input.matches.length} plans`,
        hint: `Pass a longer prefix or the full id: ${input.matches.join(', ')}.`,
      })

/** The plan rules a caller or a test reaches: the gate's reason, the draft's refusals, the projection and the approvers. */
export class PlanRules {
  static readonly approvalReasonHint = approvalReasonHint
  static readonly approvalRefusalOf = approvalRefusalOf
  static readonly duplicateKeyRefusalOf = duplicateKeyRefusalOf
  static readonly emptyStepRefusalOf = emptyStepRefusalOf
  static readonly graphRefusalOf = graphRefusalOf
  static readonly layersOf = layersOf
  static readonly probeRefusalOf = probeRefusalOf
  static readonly refusalOf = refusalOf
  static readonly stepsFromTodos = stepsFromTodos
  static readonly stepStateOf = stepStateOf
  static readonly phaseOf = phaseOf
  static readonly accountRound = accountRound
  static readonly stepViews = stepViews
  static readonly stepLines = stepLines
  static readonly receiptOf = receiptOf
  static readonly approversOf = approversOf
  static readonly mayApprove = mayApprove
  static readonly planIdInvalid = planIdInvalid
}
