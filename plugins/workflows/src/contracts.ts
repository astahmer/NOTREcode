import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** A step id: what `dependsOn` and `{{steps.<id>.answer}}` name. Letters, digits, `_` and `-`, so the placeholder parses. */
const StepId = Schema.NonEmptyString.check(Schema.isMaxLength(64)).check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, { message: 'a step id: letters, digits, "_" and "-", starting with a letter or digit' }),
)

export const WorkflowStep = Schema.Struct({
  id: StepId.annotate({ description: 'Unique step id; dependsOn and {{steps.<id>.answer}} name it.' }),
  prompt: Schema.NonEmptyString.annotate({
    description: 'What the step’s subagent should do. It may embed {{steps.<id>.answer}} for each step it dependsOn.',
  }),
  agent: Schema.optionalKey(Schema.String).annotate({ description: 'Agent id (agents.list). Default: the delegating agent.' }),
  dependsOn: Schema.optionalKey(Schema.Array(StepId)).annotate({
    description: 'The steps that must finish before this one starts; their answers become {{steps.<id>.answer}}.',
  }),
})
export type WorkflowStep = typeof WorkflowStep.Type

/** `done`: the subagent completed; `failed`: its run ended any other way; `skipped`: a step it depends on did not finish. */
export const WorkflowStepState = Schema.Literals(['done', 'failed', 'skipped'])
type WorkflowStepState = typeof WorkflowStepState.Type

export const WorkflowStepResult = Schema.Struct({
  id: Schema.String,
  state: WorkflowStepState,
  /** The thread the step's subagent ran in; null for a step that never started. */
  thread: Schema.NullOr(Schema.String),
  /** The subagent's last answer, when it completed; null otherwise. */
  answer: Schema.NullOr(Schema.String),
  /** Why the step failed or was skipped, with where to look; null when it completed. */
  reason: Schema.NullOr(Schema.String),
})
export type WorkflowStepResult = typeof WorkflowStepResult.Type

export const WorkflowRunInput = Schema.Struct({
  steps: Schema.NonEmptyArray(WorkflowStep)
    .check(Schema.isMaxLength(16))
    .annotate({ description: 'The steps of the workflow, in plan order: a step runs when every step it dependsOn finished.' }),
  concurrency: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })).annotate({
      description: 'How many steps of one layer may run at once. Default: the workflows concurrency setting (4).',
    }),
  ),
})
export type WorkflowRunInput = typeof WorkflowRunInput.Type

export const WorkflowRunOutput = Schema.Struct({ steps: Schema.Array(WorkflowStepResult) })
type WorkflowRunOutput = typeof WorkflowRunOutput.Type

/** The steps do not describe a runnable workflow: a repeated id, a dependency that is not a step, a cycle, or a prompt
 * that reads an answer it does not wait for. `message` names the offending step and `hint` the edit that fixes it. */
export class WorkflowInvalid extends Schema.TaggedError<WorkflowInvalid>()('WorkflowInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const workflowsRun = defineOperation({
  id: 'workflows.run',
  kind: 'mutation',
  description:
    'Runs a fan-out/pipeline workflow: each step becomes a subagent turn (agent.delegate) whose prompt may embed a finished dependency’s answer as {{steps.<id>.answer}}; a step starts once every step it dependsOn finished, a failed step skips its dependents, and one layer runs at most `concurrency` steps at once (default 4, the workflows concurrency setting; max 8). Returns every step’s state, thread and answer. Spends model tokens: runs only when the person asked.',
  input: WorkflowRunInput,
  output: WorkflowRunOutput,
  error: WorkflowInvalid,
})

export const operations = [workflowsRun]

/** What `plugins.builtin.workflows.config` holds. */
export const WorkflowsConfig = Schema.Struct({
  stepWindowMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 86_400_000 }))).annotate({
    description: 'How long one step’s subagent may run before the workflow reads its state as it stands. Default 1800000.',
  }),
  concurrency: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))).annotate({
    description: 'How many steps of one layer run at once when a workflows.run call names none. Default 4; spend is limited by the budgets plugin.',
  }),
})
export type WorkflowsConfig = typeof WorkflowsConfig.Type
