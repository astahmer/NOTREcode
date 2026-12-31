import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * An agent's step-by-step plan per thread, ported from `@dshfiles/agent-plan` 0.1.0 (MIT): `src/plan-progress.ts`
 * (step N of M, per-step timing, plan lineage) and the plan card / pinned step views. DSH drew its native `todo_write`
 * tool; notrecode had no plan tool, so the write is an operation here (`todos.write`, agent tool `todos_write`) and the
 * card reads `todos.get`.
 */

const maxSteps = 50

export const PlanStatus = Schema.Literals(['pending', 'in_progress', 'completed'])
export type PlanStatus = typeof PlanStatus.Type

export const PlanItem = Schema.Struct({
  content: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(500)).annotate({ description: 'What the step does, one line.' }),
  status: PlanStatus,
})
export type PlanItem = typeof PlanItem.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Millis = Schema.NullOr(Count)

const PlanStep = Schema.Struct({
  content: Schema.String,
  status: PlanStatus,
  /** First write that showed the step in progress; for a step that jumped straight to done, the write before that. */
  startedAt: Millis,
  /** First write that showed the step completed. */
  completedAt: Millis,
  /** How long it took, or has been running at read time; null when it never started. */
  elapsedMs: Millis,
})

export const PlanView = Schema.Struct({
  threadId: Schema.String,
  /** Writes recorded for the thread; 0 means it has no plan. */
  writes: Count,
  updatedAt: Millis,
  /** "Step 2 of 5", "5 of 5 done" or "No plan". */
  label: Schema.String,
  total: Count,
  completed: Count,
  /** 1-based position of the in-progress step, else the next pending one; null when all are done or there is no plan. */
  current: Schema.NullOr(Count),
  done: Schema.Boolean,
  steps: Schema.Array(PlanStep),
})
export type PlanView = typeof PlanView.Type

export class NoThread extends Schema.TaggedError<NoThread>()('NoThread', { message: Schema.String, hint: Schema.String }) {}

export class PlanStorageFailure extends Schema.TaggedError<PlanStorageFailure>()('PlanStorageFailure', { message: Schema.String, hint: Schema.String }) {}

const ThreadId = Schema.optionalKey(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
    description: 'Thread whose plan it is; defaults to the calling agent’s thread.',
  }),
)

export const todosWrite = defineOperation({
  id: 'todos.write',
  kind: 'mutation',
  description: `Record the thread's plan: the whole list of steps each time, with exactly one in_progress while working (at most ${String(maxSteps)} steps). People see it as "Step 2 of 5" with how long each step took. It changes nothing but this plan. Runs only when the person asked for the work or the agent is tracking a multi-step task it was given.`,
  input: Schema.Struct({ threadId: ThreadId, todos: Schema.Array(PlanItem).check(Schema.isMaxLength(maxSteps)) }),
  output: PlanView,
  error: Schema.Union([NoThread, PlanStorageFailure]),
})

export const todosGet = defineOperation({
  id: 'todos.get',
  kind: 'query',
  exposure: ['ui'],
  description: "A thread's current plan: step N of M, each step's status and how long it took. Read-only.",
  input: Schema.Struct({ threadId: ThreadId }),
  output: PlanView,
  error: Schema.Union([NoThread, PlanStorageFailure]),
})

export const operations = [todosWrite, todosGet] as const

/** `plugins.builtin.agent-plan.config`, the DSH settings `dshfiles-agent-plan` that still have a target here. */
export const AgentPlanOptions = Schema.Struct({
  /** Report how long each step took. Default on. */
  stepTiming: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Report how long each step took. Default on.' }),
  /** The pinned step in the thread header ("Step 2 of 3 · Fix the bug · 12s"), opening the whole plan. Default on. */
  pinnedStep: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'The pinned step in the thread header ("Step 2 of 3 · Fix the bug · 12s"), opening the whole plan. Default on.',
  }),
  /**
   * The plan's progress at the start of the thread's top bar ("3/7 done"), opening the steps. Default off: the context
   * column's Plan card shows it (owner rounds 38 and 39: the plan step leaves the header).
   */
  progressChip: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'The plan’s progress at the start of the thread’s top bar ("3/7 done"), opening the steps. Default off: the context column’s Plan card shows it.',
  }),
  /** Newest writes a plan's timing can reach back through. Default 200. */
  historyLimit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({
    description: "Newest writes a plan's timing can reach back through. Default 200.",
  }),
})
export type AgentPlanOptions = typeof AgentPlanOptions.Type
