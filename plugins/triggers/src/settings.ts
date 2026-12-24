import { Schema } from 'effect'

const Millis = (maximum: number) => Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum })))

export const ThreadAutomationsPlacement = Schema.Literals(['none', 'banner', 'card', 'both'])
export type ThreadAutomationsPlacement = typeof ThreadAutomationsPlacement.Type

/** `plugins.builtin.triggers.config`. Schema-only, so the built-in entry and the webhook mount read it without the plugin. */
export const TriggersConfig = Schema.Struct({
  /** Trigger hops one outside event may cause (a trigger whose action feeds another trigger) before a fire is refused as a loop. */
  maxDepth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 }))).annotate({
    description: 'Trigger hops one outside event may cause (a trigger whose action feeds another trigger) before a fire is refused as a loop.',
  }),
  /** How often `triggers.run` re-reads triggers another process created or changed. Default 5000. */
  reconcileIntervalMillis: Millis(3_600_000).annotate({
    description: 'How often `triggers.run` re-reads triggers another process created or changed. Default 5000.',
  }),
  /** Pause before a stopped source (an exited script) restarts; doubles on repeated failures. Default 5000. */
  restartDelayMillis: Millis(3_600_000).annotate({
    description: 'Pause before a stopped source (an exited script) restarts; doubles on repeated failures. Default 5000.',
  }),
  /** How far apart a source's saved positions are while it reports nothing to fire; a fire saves its own at once. Default 5000. */
  checkpointIntervalMillis: Millis(3_600_000).annotate({
    description: "How far apart a source's saved positions are while it reports nothing to fire; a fire saves its own at once. Default 5000.",
  }),
  /** How long a one-time wait on a script, pull request or run may see nothing move, or fail to look, before it ends itself and says so. Default a day. */
  quietLimitMillis: Millis(31 * 86_400_000).annotate({
    description:
      'How long a one-time wait on a script, pull request or run may see nothing move, or fail to look, before it ends itself and tells its thread. Default 86400000 (a day).',
  }),
  /** `notre serve` runs the trigger supervisor (`triggers.run`) for as long as it serves. Default true. */
  supervise: Schema.optionalKey(Schema.Boolean).annotate({
    description: '`notre serve` runs the trigger supervisor (`triggers.run`) for as long as it serves. Default true.',
    default: true,
  }),
  /** Where a thread shows its armed automations: the folded line above the composer, a card in the context column, both or neither. Default both. */
  threadAutomations: Schema.optionalKey(ThreadAutomationsPlacement).annotate({
    description:
      'Where a thread shows its armed automations: `banner` (the folded line above the composer), `card` (the context column), `both` or `none`. Default both.',
    default: 'both',
  }),
  /** `POST <path><trigger id>` on the server profile delivers to webhook triggers. Default enabled at `/hooks/`. */
  webhooks: Schema.optionalKey(
    Schema.Struct({ enabled: Schema.Boolean, path: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\/[\w/-]*\/$/))) }),
  ).annotate({ description: '`POST <path><trigger id>` on the server profile delivers to webhook triggers. Default enabled at `/hooks/`.' }),
})
export type TriggersConfig = typeof TriggersConfig.Type
