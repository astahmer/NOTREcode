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
   * a whole turn, more than one judge call per completed child the rule cannot name. `stopped` reads no answer: it
   * resumes once a child that broke off on a tool call when nothing can wake it.
   */
  handbackAdvice: Schema.optionalKey(Schema.Literals(HandbackAdvice.modes)).annotate({
    description:
      'What delegation does with a child answer a fixed rule reads as a hand-back: `decide` puts an unclear answer to the `decide.ask` seam and resumes the child once; `stopped` asks no model and resumes once only a child whose turn ended on a tool call, with no answer and nothing to wake it; or `off`. On by default (`decide`): it spends one judge call per completed child the rule cannot name, plus the resumed turn; `off` saves those tokens.',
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
  /** What a CLI child goes on with once its CLI has no account with room. Empty by default: it waits, and its coordinator is told. */
  goesOnWith: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^[^/\s]+\/\S+$/u))).check(Schema.isMaxLength(10))).annotate({
    description:
      'What a subagent of an agent CLI goes on with when no account of its CLI has room left: `<program>/<model>` in order, such as `claude-code/claude-opus-5-6`. The first with room inside its plan takes the thread over in a new session, and the thread that delegated it is told. An account or model a person picked stays, and a reset less than 15 minutes away is waited for. Empty by default: the subagent waits for the reset, and the message says the command that moves it.',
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
