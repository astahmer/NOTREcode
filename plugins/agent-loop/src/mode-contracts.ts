import { defineOperation } from '@notrecode/kernel/operation'
import { ModelId } from '@notrecode/models/contracts'
import { Schema } from 'effect'
import { AgentLoopFailure, AgentMode, AgentModelMissing, AgentNotFound, NothingToRun, ThreadErrors, TurnRouteLost, TurnRouteMissing } from './contracts.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const agentMode = defineOperation({
  id: 'agent.mode',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Switches a thread between `build` (every tool) and `plan` (only reads: queries only, the agent answers with a plan). Writes the thread's `agent-loop.mode` setting; the next turn applies it. `toggle` switches to the other mode. Without `mode` it reports the current one. Runs only when the person asked.",
  input: Schema.Struct({ threadId: Schema.String, mode: Schema.optionalKey(Schema.Union([AgentMode, Schema.Literal('toggle')])) }),
  output: Schema.Struct({ threadId: Schema.String, mode: AgentMode, previous: AgentMode }),
  error: Schema.Union([AgentLoopFailure, ...ThreadErrors]),
})

export class PlanNotFound extends Schema.TaggedError<PlanNotFound>()('PlanNotFound', { thread: Schema.String, hint: Schema.String }) {}

export class TurnActive extends Schema.TaggedError<TurnActive>()('TurnActive', { thread: Schema.String, runId: Schema.String, hint: Schema.String }) {}

export const agentPlanApprove = defineOperation({
  id: 'agent.plan.approve',
  kind: 'mutation',
  exposure: ['ui'],
  approval: true,
  personOnly: 'approve the plan themselves in the thread',
  description:
    "Approves the agent's latest plan on a thread: switches the thread back to `build`, posts the plan as the person's instruction and (unless `run: false`) starts a turn that implements it. Runs only when the person asked.",
  input: Schema.Struct({
    threadId: Schema.String,
    /** Default true: start the turn that implements the plan. */
    run: Schema.optionalKey(Schema.Boolean),
    agent: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(ModelId),
  }),
  output: Schema.Struct({
    threadId: Schema.String,
    mode: AgentMode,
    /** Seq of the agent message that held the plan. */
    planSeq: Count,
    /** Seq of the instruction message posted with the plan. */
    messageSeq: Count,
    runId: Schema.NullOr(Schema.String),
  }),
  error: Schema.Union([
    PlanNotFound,
    TurnActive,
    AgentNotFound,
    AgentModelMissing,
    TurnRouteMissing,
    TurnRouteLost,
    NothingToRun,
    AgentLoopFailure,
    ...ThreadErrors,
  ]),
})

/** The mode operations a CLI may call, in one list: what `notre ops list` shows for this module. */
export const operations = [agentMode, agentPlanApprove] as const
