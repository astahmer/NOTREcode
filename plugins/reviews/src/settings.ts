import { Schema } from 'effect'
import { ReviewMode } from './contracts.ts'

/** Config of the reviews plugin (`plugins.builtin.reviews.config`). Every gate is off unless a rule turns it on. */
export const ReviewsSettings = Schema.Struct({
  /** Mode for runs no rule below names. Default `off`. A thread's own `mode` (`config.set reviews.mode … --thread`) wins over every rule. */
  mode: Schema.optionalKey(ReviewMode).annotate({
    description: "Mode for runs no rule below names. Default `off`. A thread's own `mode` (`config.set reviews.mode … --thread`) wins over every rule.",
  }),
  /** Per agent id (`agents.list`). */
  agents: Schema.optionalKey(Schema.Record(Schema.String, ReviewMode)).annotate({ description: 'Per agent id (`agents.list`).' }),
  /** Per project directory (a thread's `project`). */
  projects: Schema.optionalKey(Schema.Record(Schema.String, ReviewMode)).annotate({ description: "Per project folder (a thread's `project`)." }),
  /** Per trigger id, or `*` for every trigger-started run. */
  triggers: Schema.optionalKey(Schema.Record(Schema.String, ReviewMode)).annotate({ description: 'Per trigger id, or `*` for every trigger-started run.' }),
  /** Runs another agent started (subagents from `agent.delegate`). */
  delegated: Schema.optionalKey(ReviewMode).annotate({ description: 'Runs another agent started (subagents from `agent.delegate`).' }),
  /** The agent that reviews in the `agent` modes; it needs `reviews.submit` (and `fs.read`) in its tools. Default `reviewer`. */
  reviewer: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'The agent that reviews in the `agent` modes; it needs `reviews.submit` (and `fs.read`) in its tools. Default `reviewer`.',
  }),
  /** Accepting queues the thread workspace for landing (`landing.enqueue`) unless the call says otherwise. Default false. */
  integrateOnAccept: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Accepting queues the thread workspace for landing (`landing.enqueue`) unless the call says otherwise. Default false.',
  }),
  /** The Review panel marks a file viewed once its end scrolls past the top, as reading it through. Default false. */
  markViewedOnScroll: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'The Review panel marks a file viewed once its end scrolls past the top, as reading it through. Default false.',
  }),
  /** The Review panel draws each file folded to its head until it is opened. Default false. */
  filesStartCollapsed: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'The Review panel draws each file folded to its head until you open it; opening one shows its lines. Default false.',
  }),
  /** The Review panel's top: GitHub's file count and progress, or t3code's Diff tab over a `Changes vs main` row. Default progress. */
  toolbar: Schema.optionalKey(Schema.Literals(['progress', 'source'])).annotate({
    description:
      'The top of the Review panel: `progress` shows the file count, how many you viewed and the totals; `source` shows a Diff tab over a row naming what the changes are compared against (`Changes vs main`) and the totals. Default progress.',
  }),
  /** Largest patch a review keeps, in bytes. Default 60000. */
  maxPatchBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 5_000_000 }))).annotate({
    description: 'Largest patch a review keeps, in bytes. Default 60000.',
  }),
})
export type ReviewsSettings = typeof ReviewsSettings.Type

/** Rule order: the thread's own setting, then trigger, delegation, agent, project, default. The first rule that names the run wins. */
export const resolveMode = (
  settings: ReviewsSettings,
  run: {
    readonly threadMode: ReviewMode | undefined
    readonly agent: string
    readonly startedBy: { readonly id: string; readonly kind: string }
    readonly project: string | null
  },
): ReviewMode => {
  if (run.threadMode !== undefined) return run.threadMode
  if (run.startedBy.id.startsWith('trigger:')) {
    const byTrigger = settings.triggers?.[run.startedBy.id.slice('trigger:'.length)] ?? settings.triggers?.['*']
    if (byTrigger !== undefined) return byTrigger
  }
  if (run.startedBy.kind === 'agent' && settings.delegated !== undefined) return settings.delegated
  const byAgent = settings.agents?.[run.agent]
  if (byAgent !== undefined) return byAgent
  const byProject = run.project === null ? undefined : settings.projects?.[run.project]
  if (byProject !== undefined) return byProject
  return settings.mode ?? 'off'
}
