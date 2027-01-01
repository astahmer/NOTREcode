import { Schema } from 'effect'

const GoalsConfig = Schema.Struct({
  /** Rounds a goal gets when `goals.create` names none. Default 20. */
  defaultMaxRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 256 }))).annotate({
    description: 'Rounds a goal gets when `goals.create` names none. Default 20.',
  }),
  /** Consecutive rounds an agent must report the same block before the goal blocks. Default 3. */
  blockedAfterRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))).annotate({
    description: 'Consecutive rounds an agent must report the same block before the goal blocks. Default 3.',
  }),
  /** Consecutive rounds without new messages, evidence or diff that pause a goal as stalled. Default 3. */
  stallRounds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 50 }))).annotate({
    description: 'Consecutive rounds without new messages, evidence or changes that pause a goal as stalled. Default 3.',
  }),
  /** Minutes a goal may take no round before a turn's `goals.brief` calls it `stalled`. Default 120. */
  staleAfterMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 }))).annotate({
    description: "Minutes a goal may take no round before a turn's goals brief calls it stalled. Default 120.",
  }),
  /** Rounds per hour one goal may start. Default 120. */
  roundsPerHour: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({
    description: 'Rounds per hour one goal may start. Default 120.',
  }),
  checkRetries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))).annotate({
    description: "Reruns of a goal's Checks condition whose checks timed out or errored before it counts as failed. Default 1.",
  }),
  retryFailedChecks: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Also rerun checks that failed outright (a known flaky suite). Default false: a red check is a red goal.',
  }),
  /** Wake an active goal whose last round is older than staleAfterMinutes when its thread runs no turn. Default true. */
  staleSweep: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Wake an active goal whose last round is older than staleAfterMinutes when its thread runs no turn. Default true.',
    default: true,
  }),
})
type GoalsConfig = typeof GoalsConfig.Type

/**
 * Long-running goals (`goals.*`). On by default because it costs nothing until a goal exists: no table is read and no
 * trigger runs before `goals.create`. Rounds continue through the triggers supervisor (`notre serve`, the REPL, the web
 * server), so a goal created by a one-shot command continues once one of those runs.
 */
export const goalsBuiltin = {
  id: 'goals',
  description: 'Long-running goals: the agent keeps going, round after round, until done, within a round budget; it stops when it stalls or is blocked.',
  enabledByDefault: true,
  config: GoalsConfig,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads', 'runs', 'triggers'] },
    capabilities: { operations: ['goals.*'] },
  },
  notificationKinds: async () => (await import('./notification.ts')).goalNotificationKinds,
  load: async (config: GoalsConfig) => {
    const { goalsPlugin } = await import('./plugin.ts')
    return [goalsPlugin(config)]
  },
}
