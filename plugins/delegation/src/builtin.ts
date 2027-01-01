import { Schema } from 'effect'
import { HandbackAdvice } from './handback-advice.ts'

const DelegationConfig = Schema.Struct({
  /** Draw the turn footer's subagent list and the results notice among the messages. Off: Status and the Subagents card keep every child. */
  inMessages: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Draw a turn’s subagent list under it and the subagent results block among the messages. Off: neither shows among the messages, and Status and the Subagents context card still list every subagent, failed ones included. Stored messages do not change. Default true.',
    default: true,
  }),
  /** How deep delegation may nest: a coordinator's children are depth 1, their children depth 2. Default 2. */
  maxDepth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 }))).annotate({
    description: "How deep delegation may nest: a coordinator's subagents are depth 1, their subagents depth 2. Default 2.",
  }),
  /** Children one thread may have working or queued at once. Default 8. */
  maxChildren: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }))).annotate({
    description:
      'Subagents one thread may have working or in line at once, its subagents started in the same call included. Default 8. A subagent that waits for a person, a timer or a landing takes no place, and neither does one that ended with its result still unread.',
  }),
  /** Children of one thread that ended and whose result it never collected. Default 32. */
  maxUncollected: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))).annotate({
    description:
      'How many results of ended subagents one thread may leave uncollected at once. Default 32. Their report posts them in the thread once their batch ends, and a subagent whose turn still works is no uncollected result: this bounds a pile of results, not the concurrency (maxChildren does that).',
  }),
  /** Refuse `agent.delegate` while the host 1-minute load average is at or above this. Unset (default) is off. */
  loadBelow: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      'Stop automatic backlog starts and `agent.delegate` when the machine’s one-minute load reaches this number. Unset by default, so automatic starts have no load limit. If load is unknown, automatic starts wait and `agent.delegate` can proceed.',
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
          'Start each subagent of a batch once the previous one got its first model response, so its cached prefix is read warm. Default true; false starts them all at once.',
      }),
      /** The longest a sibling waits for that response, in milliseconds. Default 3000. */
      maxWaitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 600_000 }))).annotate({
        description: "The longest a sibling waits for the previous subagent's first model response before it starts anyway. Default 3000; 0 is off.",
      }),
    }),
  ).annotate({ description: 'How the subagents of one agent.delegate call are spaced: each starts once the previous one answered. On by default.' }),
  /**
   * When delegation starts a finished child again. `stopped` by default (owner, 2026-12-26): `decide` had restarted 99
   * children in six days, and 2 of the 92 checked needed it.
   */
  handbackAdvice: Schema.optionalKey(Schema.Literals(HandbackAdvice.modes)).annotate({
    description:
      'When a finished subagent is started again, once. On by default (`stopped`): only when its turn ended on a tool call, with no answer and nothing to wake it; it asks no model and spends only the tokens of the resumed turn. `decide` reads the last answer and restarts a subagent that seems to hand its task back, for one judge call per finished subagent the fixed rule cannot name, plus the resumed turn. `off` never restarts one.',
  }),
  /** Whether every settled child reaches its coordinator as a `child-settled` context entry. Off by default. */
  injectSettled: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Describe every finished subagent to its coordinator as a `child-settled` entry on `agent.context.inject`, so its next step reads that the subagent finished. Off by default: it adds prompt tokens at the moment the coordinator wakes, and `delegation.report` already carries the same results.',
  }),
  /** After how many idle minutes a child nothing will wake is reported to its coordinator as stalled. Default 30; 0 is off. */
  stalledMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1440 }))).annotate({
    description:
      'After how many minutes a subagent with no live run and nothing due to wake it is reported to its coordinator as stalled, and the coordinator woken. Default 30; 0 turns it off.',
  }),
  /** Suggested follow-up tasks a person starts from a card. On by default: posting a card starts nothing and spends nothing. */
  suggestedTasks: Schema.optionalKey(
    Schema.Struct({
      /** Offer `delegation.suggestTasks` to agents and every channel. Default true. */
      enabled: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          'Offer delegation.suggestTasks to agents and every channel: it posts one card of follow-up tasks and starts nothing. Default true; off hides the tool.',
        default: true,
      }),
    }),
  ).annotate({
    description: 'Suggested follow-up tasks a person starts from a card. On by default: posting a card starts nothing and spends nothing.',
  }),
  /** What a CLI child goes on with once its CLI has no account with room. Empty by default: it waits, and its coordinator is told. */
  goesOnWith: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^[^/\s]+\/\S+$/u))).check(Schema.isMaxLength(10))).annotate({
    description:
      'What a subagent of an agent CLI moves to when no account of its CLI has room: `<program>/<model>` in order, such as `claude-code/claude-opus-5-6`. The first with room in its plan takes the thread over in a new session, and the thread that delegated it is told. An account or model a person picked stays, and a reset less than 15 minutes away is waited for. Empty by default: the subagent waits for the reset, and its message names the command that moves it.',
  }),
})
type DelegationConfig = typeof DelegationConfig.Type

/** Read in each call, so a change restarts no open stream (`BuiltinPlugin.liveSettings`). */
const liveSettings = ['maxChildren', 'maxUncollected'] as const

/** Coordinator and subagents (`agent.delegate`). On by default: nothing runs until an agent delegates. */
export const delegationBuiltin = {
  id: 'delegation',
  description: 'Subagents: an agent starts subagent threads, and their results wake it.',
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
