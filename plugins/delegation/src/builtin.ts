import { Schema } from 'effect'
import { HandbackAdvice } from './handback-advice.ts'

const DelegationConfig = Schema.Struct({
  /** How deep delegation may nest: a coordinator's children are depth 1, their children depth 2. Default 2. */
  maxDepth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))).annotate({
    description: "How deep delegation may nest: a coordinator's children are depth 1, their children depth 2. Default 2.",
  }),
  /** Children one thread may have unreported at once. Default 8. */
  maxChildren: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }))).annotate({
    description: 'Children one thread may have unreported at once. Default 8.',
  }),
  /** Refuse `agent.delegate` while the host 1-minute load average is at or above this. Unset (default) is off. */
  loadBelow: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      'Refuse `agent.delegate` while the host 1-minute load average is at or above this number, so a lead dispatching by hand obeys the same load gate as `delegation.fill`. Unset by default (off); an unreadable load never refuses.',
  }),
  /** Tasks one agent.delegate call may start. Default 8; spend is limited by the budgets plugin. */
  maxTasksPerCall: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }))).annotate({
    description: 'Tasks one agent.delegate call may start, each its own subagent. Default 8; spend is limited by the budgets plugin.',
  }),
  /** How the children of one `agent.delegate` call are spaced. On by default; a batch of one never waits. */
  stagger: Schema.optionalKey(
    Schema.Struct({
      /** Space the children on the previous child's first model response. Default true. */
      enabled: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          'Start each child of a batch once the previous one got its first model response, so its cached prefix is read warm. Default true; false starts them all at once.',
      }),
      /** The longest a sibling waits for that response, in milliseconds. Default 3000. */
      maxWaitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 600_000 }))).annotate({
        description: "The longest a sibling waits for the previous child's first model response before it starts anyway. Default 3000; 0 is off.",
      }),
    }),
  ).annotate({ description: 'How the children of one agent.delegate call are spaced: each starts once the previous one answered. On by default.' }),
  /**
   * What delegation does with a child answer a fixed rule reads as a hand-back: `decide` puts an unclear answer to the
   * `decide.ask` seam and resumes the child once. On by default: a child that hands its task back costs a coordinator
   * a whole turn, more than one judge call per completed child the rule cannot name.
   */
  handbackAdvice: Schema.optionalKey(Schema.Literals(HandbackAdvice.modes)).annotate({
    description:
      'What delegation does with a child answer a fixed rule reads as a hand-back: `decide` puts an unclear answer to the `decide.ask` seam and resumes the child once, or `off`. On by default (`decide`): it spends one judge call per completed child the rule cannot name, plus the resumed turn; `off` saves those tokens.',
  }),
  /** Whether every settled child reaches its coordinator as a `child-settled` context entry. Off by default. */
  injectSettled: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Describe every child that settled to its coordinator as a `child-settled` entry on `agent.context.inject`, so its next step reads that the child finished. Off by default: it adds prompt tokens at the moment the coordinator wakes, and `delegation.report` already carries the same results.',
  }),
  /** After how many idle minutes a child nothing will wake is reported to its coordinator as stalled. Default 30; 0 is off. */
  stalledMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1440 }))).annotate({
    description:
      'After how many minutes a child with no live run and nothing due to wake it is reported to its coordinator as stalled, and the coordinator woken. Default 30; 0 turns it off.',
  }),
})
type DelegationConfig = typeof DelegationConfig.Type

/** Read in each call, so a change restarts no open stream (`BuiltinPlugin.liveSettings`). */
const liveSettings = ['maxChildren'] as const

/** Coordinator and subagents (`agent.delegate`). On by default: nothing runs until an agent delegates. */
export const delegationBuiltin = {
  id: 'delegation',
  description: 'Coordinator and subagents: agent.delegate starts child threads and turns; a run trigger wakes the coordinator with their results.',
  enabledByDefault: true,
  config: DelegationConfig,
  liveSettings,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads', 'runs', 'triggers'] },
    capabilities: { operations: ['agent.delegate', 'agent.children', 'delegation.report'] },
  },
  load: async (config: Omit<DelegationConfig, (typeof liveSettings)[number]>) => {
    const { delegationPlugin } = await import('./plugin.ts')
    return [delegationPlugin(config)]
  },
}
