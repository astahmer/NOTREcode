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
      "How many agent turns (runs `agent.run` starts, delegated ones included) run at once in this installation, whichever of its servers drives them. A turn over it stays queued, says so in its thread ('Waiting to start: 5 ahead, 20 of 20 slots taken'), and starts when one frees: threads marked `runs.goesFirst` first, then oldest first; a message a person sent starts at once and still counts. Lowering it stops no running turn. Unset or null: no cap.",
  }),
  minRunningTurns: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))).annotate({
    description:
      'Working and queued turns count toward this minimum. Parked turns do not. Below the minimum, `delegation.fill` starts ready backlog items a person asked for, up to this many and never past `runs.maxRunningTurns`. 0 (the default) turns it off: nothing starts on its own. A start it makes is an ordinary turn, cancelled with `runs.cancel`. `runs.pool` is the decision it follows, and its answer names why nothing started.',
  }),
  pool: Schema.optionalKey(
    Schema.Struct({
      agent: Schema.optionalKey(Schema.NonEmptyString).annotate({
        description:
          'The agent an automatic start runs as. Unset: the agent a new thread gets by default, read when the start runs, and a start that finds none says to set this. Its account and model are routing’s own choice, never written here.',
      }),
      lowDiskBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
        description:
          'Free space on the installation home’s volume under which the automatic pool starts nothing. Default 5000000000 (5 GB). A disk nobody could read is no gate: the load gate still holds.',
      }),
      every: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400 }))).annotate({
        description:
          'Seconds between the automatic pool’s safety decisions, beside the ones an event brings (a turn settled, an item readied). 0 turns the timer and the listener off: nothing starts on its own. Default 300.',
      }),
      retryAfterMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1440 }))).annotate({
        description: 'Minutes to wait after a failed start. After a shared fault the pool retries one task before resuming. Default 10.',
      }),
      maxFailures: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))).annotate({
        description:
          'Failed starts after which the pool leaves one item alone until a person starts it by hand. Default 2. A fault that hits everything (an unreachable board, a full disk) charges no item: it pauses the pool instead.',
      }),
      paused: Schema.optionalKey(Schema.Boolean).annotate({
        description: 'A person’s pause: while true the pool starts nothing on its own, and its answer says it is the pause. Default false.',
      }),
    }),
  ).annotate({
    description: 'The guards of the automatic pool (`runs.minRunningTurns`): the disk floor, a person’s pause, and how a failed start is remembered per item.',
  }),
  goesFirst: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "This thread's turns go first in the line for a run slot (`runs.maxRunningTurns`), for a thread that others wait on, like a landing lead or a coordinator. It stops no running turn. Set per thread only (`--thread <id>`), and it counts within a second for a turn already in line. Default false.",
  }),
  hostedRuns: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }))).annotate({
    description:
      'How many turns `notre serve` runs at once in processes of their own projects: a trusted project with settings of its own (approvals, sandbox, plugins) that the server does not apply gets a process that does. Default 4; 0 turns it off, and such a turn then waits for a person to start it there.',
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
  shareLists: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Store each distinct plugin and tool list of runs once instead of in every run, which on a busy installation saves several hundred megabytes. On: new runs use it and the server converts the existing ones in short steps, from a minute after it starts, or 16 minutes after the update that brought this setting. Off: it writes every list back the same way. Runs answer the same throughout. A version of NOTREcode from before this setting cannot read a converted run, so turn it off and wait until `notre runs store-lists` answers `finished: true` before going back to one. Default false.',
    default: false,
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
  ...(config.shareLists === undefined ? {} : { shareLists: config.shareLists }),
  ...(config.maxRedrives === undefined ? {} : { maxRedrives: config.maxRedrives }),
  ...(config.maxRunningTurns == null ? {} : { maxRunningTurns: config.maxRunningTurns }),
  ...(config.hostedRuns === undefined ? {} : { hostedRuns: config.hostedRuns }),
  ...(config.stallWatchdog === undefined ? {} : { stallAfterMillis: (config.stallWatchdog.afterMinutes ?? 30) * 60_000 }),
  ...(config.hungCallMinutes === undefined ? {} : { hungCallAfterMillis: config.hungCallMinutes * 60_000 }),
})
