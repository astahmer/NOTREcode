import { Schema } from 'effect'

const Millis = (maximum: number) => Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum })))

export const ThreadAutomationsPlacement = Schema.Literals(['none', 'banner', 'card', 'both'])
export type ThreadAutomationsPlacement = typeof ThreadAutomationsPlacement.Type

export const PullRequestEvents = Schema.Literals(['auto', 'off'])
export type PullRequestEvents = typeof PullRequestEvents.Type

/** A pull request is looked at every minute unless event listening is switched on. */
export const defaultPullRequestEvents: PullRequestEvents = 'off'

/** `plugins.builtin.triggers.config`. Schema-only, so the built-in entry and the webhook mount read it without the plugin. */
export const TriggersConfig = Schema.Struct({
  /** Trigger hops one outside event may cause (a trigger whose action feeds another trigger) before a run is refused as a loop. */
  maxDepth: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 }))).annotate({
    description: 'Trigger hops one outside event may cause (a trigger whose action feeds another trigger) before a run is refused as a loop.',
  }),
  /** How often `triggers.run` re-reads triggers another process created or changed. Default 5000. */
  reconcileIntervalMillis: Millis(3_600_000).annotate({
    description: 'How often `triggers.run` re-reads triggers another process created or changed. Default 5000.',
  }),
  /** Pause before a stopped source (an exited script) restarts; doubles on repeated failures. Default 5000. */
  restartDelayMillis: Millis(3_600_000).annotate({
    description: 'Pause before a stopped source (an exited script) restarts; doubles on repeated failures. Default 5000.',
  }),
  /** How far apart a source's saved positions are while it reports nothing to run; a run saves its own at once. Default 5000. */
  checkpointIntervalMillis: Millis(3_600_000).annotate({
    description: "How far apart a source's saved positions are while it reports nothing to run; a run saves its own at once. Default 5000.",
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
  /** Where a thread shows its armed triggers: the folded line above the composer, a card in the context column, both or neither. Default both. */
  threadAutomations: Schema.optionalKey(ThreadAutomationsPlacement).annotate({
    description:
      'Where a thread shows its armed triggers: `banner` (the folded line above the composer), `card` (the context column), `both` or `none`. Default both.',
    default: 'both',
  }),
  /** How a `github.pr` trigger learns of changes: only polling (`off`), or also event listening where possible (`auto`). Default off. */
  pullRequestEvents: Schema.optionalKey(PullRequestEvents).annotate({
    description:
      'How a github.pr trigger learns of changes: off looks on the interval (every minute unless `every` is set); auto also hears GitHub’s events through `gh event listen` where gh 2.105.0 or later and the account allow it, and keeps looking besides (every minute while a wait includes comments and gh does not hear the comment event, otherwise every 5 minutes). Default off.',
    default: defaultPullRequestEvents,
  }),
  /** `POST <path><trigger id>` on the server profile delivers to webhook triggers. Default enabled at `/hooks/`. */
  webhooks: Schema.optionalKey(
    Schema.Struct({ enabled: Schema.Boolean, path: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\/[\w/-]*\/$/))) }),
  ).annotate({ description: '`POST <path><trigger id>` on the server profile delivers to webhook triggers. Default enabled at `/hooks/`.' }),
})
export type TriggersConfig = typeof TriggersConfig.Type
