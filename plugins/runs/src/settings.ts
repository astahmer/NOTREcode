import { Schema } from 'effect'

/** `plugins.builtin.runs.config`: the journal's polling, leases, records, retention and storage warning. */
export const RunsConfig = Schema.Struct({
  pollIntervalMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3_600_000 }))).annotate({
    description: 'How often `runs.watch` re-reads the journal for events another process wrote. Default 1000.',
  }),
  timerPollIntervalMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3_600_000 }))).annotate({
    description: 'How often the timer fiber looks for durable timers another process parked. Default 30000.',
  }),
  leaseMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 3_600_000 }))).annotate({
    description: 'How long a driving process owns a run without a heartbeat; recovery elsewhere waits this long after a crash. Default 15000.',
  }),
  heartbeatMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 3_600_000 }))).annotate({
    description: 'How often a driving process extends its lease. Keep it well under `leaseMillis`. Default 5000.',
  }),
  maxRedrives: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))).annotate({
    description: 'How many restarts may redrive one run before recovery fails it with the command that starts it again by hand. Default 3.',
  }),
  maxRunningTurns: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })))).annotate({
    description:
      "How many agent turns (runs `agent.run` starts, delegated ones included) this machine drives at once. A turn over it stays queued, 'waiting for a run slot', and starts when one frees, oldest first. Unset or null: no cap.",
  }),
  stallWatchdog: Schema.optionalKey(
    Schema.Struct({
      afterMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 60 }))),
    }),
  ).annotate({
    description:
      'Mark a running run with no heartbeat or progress for `afterMinutes` (default 30) as stalled (failed, reason starting with `stalled:`) and free its exclusive slot so the next pass is not blocked. Unset by default: no watchdog runs.',
  }),
  hungCallMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 * 24 * 60 }))).annotate({
    description:
      'Fail a running run as stalled (reason starting with `stalled:` and naming the call) when one of its tool calls got no result and it reported nothing else for this many minutes, so its coordinator learns. Default 30; 0 turns it off.',
  }),
  records: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Run records (`runs.record`, `runs.diffRecords`, the inputs `runs.replay` checks): the plugin set and each step's inputs. Default true: measured +0.5 ms per step (337 → 836 µs, `node plugins/runs/bench/records.ts 200`, Apple M4, load ≈ 68), against seconds per model call. False stores nothing and skips the hashing.",
    default: true,
  }),
  retention: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      keepLatest: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      archiveStepsAfterDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    }),
  ).annotate({
    description:
      'Daily `runs.prune` of settled runs older than `olderThanDays` (default 30), keeping the `keepLatest` newest (default 100). First, the step results of settled `agent.turn` runs older than `archiveStepsAfterDays` (default 7) move to verified zstd segments under `<data>/archive/steps`, restored when a fork, replay or inspect reads them. Each pruned run is first written to a verified zstd segment under `<data>/archive/runs` and counted in `runs_daily`, and a prune deletes only behind a verified backup younger than a day, taking one when none is. On by default; `enabled: false` turns it off.',
  }),
  storageWarning: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.optionalKey(Schema.Boolean),
      maxRuns: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
      maxHeldMegabytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
      checkEveryHours: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 * 30 }))),
      warnEveryDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }))),
    }),
  ).annotate({
    description:
      'Warn in the inbox (health, once per `warnEveryDays`, default 7) when the journal holds more than `maxRuns` runs (default 10 000) or `maxHeldMegabytes` of recorded prompts (default 512), measured every `checkEveryHours` (default 24). On by default; `enabled: false` turns it off.',
  }),
})
export type RunsConfig = typeof RunsConfig.Type

const storageWarningOf = (warning: NonNullable<RunsConfig['storageWarning']>) =>
  warning.enabled === false
    ? (false as const)
    : {
        ...(warning.maxRuns === undefined ? {} : { maxRuns: warning.maxRuns }),
        ...(warning.maxHeldMegabytes === undefined ? {} : { maxHeldBytes: warning.maxHeldMegabytes * 1024 * 1024 }),
        ...(warning.checkEveryHours === undefined ? {} : { checkEvery: `${warning.checkEveryHours} hours` as const }),
        ...(warning.warnEveryDays === undefined ? {} : { warnEvery: `${warning.warnEveryDays} days` as const }),
      }

const retentionOf = (retention: NonNullable<RunsConfig['retention']>) =>
  retention.enabled === false
    ? {}
    : {
        retention: {
          olderThanDays: retention.olderThanDays ?? 30,
          keepLatest: retention.keepLatest ?? 100,
          archiveStepsAfterDays: retention.archiveStepsAfterDays ?? 7,
        },
      }

/** The run engine's options from the stored settings: an unset field leaves the engine's own default in place. */
export const runsOptionsOf = (config: RunsConfig) => ({
  ...(config.pollIntervalMillis === undefined ? {} : { pollInterval: config.pollIntervalMillis }),
  ...(config.timerPollIntervalMillis === undefined ? {} : { timerPollInterval: config.timerPollIntervalMillis }),
  ...(config.leaseMillis === undefined ? {} : { lease: config.leaseMillis }),
  ...(config.heartbeatMillis === undefined ? {} : { heartbeat: config.heartbeatMillis }),
  ...(config.records === undefined ? {} : { records: config.records }),
  ...retentionOf(config.retention ?? {}),
  requireBackup: true,
  ...(config.storageWarning === undefined ? {} : { storageWarning: storageWarningOf(config.storageWarning) }),
  ...(config.maxRedrives === undefined ? {} : { maxRedrives: config.maxRedrives }),
  ...(config.maxRunningTurns == null ? {} : { maxRunningTurns: config.maxRunningTurns }),
  ...(config.stallWatchdog === undefined ? {} : { stallAfterMillis: (config.stallWatchdog.afterMinutes ?? 30) * 60_000 }),
  ...(config.hungCallMinutes === undefined ? {} : { hungCallAfterMillis: config.hungCallMinutes * 60_000 }),
})
