import { Clock, Duration, Effect, Option, Ref, Schedule, Schema } from 'effect'
import type { RestartPlan, UpdateApplied, UpdateStatus } from './contracts.ts'

/**
 * What the server does once `installation.update` moved the checkout and built it (owner 2026-12-17): restart onto the
 * new build once no run is driving (`idle`, the default), restart right away (`immediately`: `serve.restart` still hands
 * CLI turns over through their keepers and lets every other run finish its step), or leave the restart to a person.
 * `coalesce` (owner 2026-12-19: "restart only when agents aren't working or at most once an hour") restarts at once when no
 * run is driving, and otherwise waits for that or until `updates.coalesceMinutes` (default 60) passed since the oldest land
 * still waiting, so busy hours of lands cost one restart, not one per land. `restartWindow` adds a batch and a minimum
 * uptime in front of every mode.
 */
export const AutoRestart = Schema.Literals(['idle', 'coalesce', 'immediately', 'off'])
export type AutoRestart = typeof AutoRestart.Type

/**
 * What sends the server looking for a build to restart onto (owner 2026-12-17): an `installation.update` someone ran
 * (`update`), or also a land that moved the followed branch (`land`): the server fetches every few minutes and, once the
 * branch moved and the checkout can follow it, updates onto it, then restarts as `autoRestart` says.
 */
export const AutoRestartOn = Schema.Literals(['update', 'land'])
export type AutoRestartOn = typeof AutoRestartOn.Type

/**
 * The installed checkout following `main` follows its lands unless configured otherwise (owner 2026-12-17). Installed means
 * the server runs from the checkout `updates.checkout` names: a dev server in a thread workspace never updates itself,
 * whatever branch it follows; nor does any other branch.
 */
export const autoRestartOnFor = (input: {
  readonly configured: AutoRestartOn | undefined
  readonly branch: string
  readonly installed: boolean
}): AutoRestartOn => input.configured ?? (input.installed && input.branch === 'main' ? 'land' : 'update')

/** A fetched branch the checkout is behind and can follow by itself: local edits or a diverged history leave it to a person. */
const landedOnBranch = (status: UpdateStatus) => status.behind > 0 && status.canApply

/**
 * One look for a land: fetch, and when the followed branch moved and the checkout can follow it, update onto it and hand
 * the result to `restart`. A fetch or an update that fails is logged and the next look tries again.
 */
export const followLand = Effect.fn('installation follow land')(function* <E, R>(input: {
  readonly fetch: Effect.Effect<UpdateStatus, E, R>
  readonly apply: Effect.Effect<UpdateApplied, E, R>
  readonly restart: (applied: UpdateApplied) => Effect.Effect<void, never, R>
  /** Whether the generation that set this up still serves (`stillServes`); a retired one leaves lands to its successor. */
  readonly current?: Effect.Effect<boolean> | undefined
}) {
  if (!(yield* input.current ?? Effect.succeed(true))) return
  yield* Effect.gen(function* () {
    const status = yield* input.fetch
    if (!landedOnBranch(status)) return
    yield* input.restart(yield* input.apply)
  }).pipe(Effect.catchCause(cause => Effect.logWarning('plugin-manager: looking for a land to update onto failed; the next look retries', cause)))
})

/** The fleet landing ledger as `landing.history` answers it: how many verdicts it holds and the newest ones, newest first. */
export const LandingReading = Schema.Struct({ total: Schema.Int, rows: Schema.Array(Schema.Struct({ verdict: Schema.String })) })
export type LandingReading = typeof LandingReading.Type

/**
 * Starts `onLand` as soon as the fleet landing ledger records a new `pushed` verdict (owner 2026-12-17: a push, not the
 * 3-minute fetch, which stays as the fallback). The first reading is the baseline, so verdicts from before the server
 * started never fire; a ledger that cannot be read (integration-queue off) is skipped until it can.
 */
export const watchLands = Effect.fn('installation watch lands')(function* <E, R1, R2>(input: {
  readonly history: Effect.Effect<LandingReading, E, R1>
  readonly onLand: Effect.Effect<void, never, R2>
  readonly every: Duration.Input
}) {
  const seen = yield* Ref.make<number | null>(null)
  const look = Effect.gen(function* () {
    const reading = yield* Effect.option(input.history)
    if (Option.isNone(reading)) return
    const before = yield* Ref.getAndSet(seen, reading.value.total)
    if (before === null) return
    const fresh = reading.value.rows.slice(0, Math.max(0, reading.value.total - before))
    if (fresh.some(row => row.verdict === 'pushed')) yield* input.onLand
  })
  yield* look
  yield* Effect.forever(Effect.andThen(Effect.sleep(input.every), look))
})

/** Paths no server runs: notes, plans, docs, tests, dev-only scene declarations, benchmarks and proofs of concept. */
const inert = (file: string) =>
  file.endsWith('.md') ||
  /^(plans|docs|research|verification|poc)\//.test(file) ||
  /^plugins\/[^/]+\/ui\//.test(file) ||
  /(^|\/)test\//.test(file) ||
  /\.test\.tsx?$/.test(file)

/** Paths a `--hot` server serves in place: built-in plugin sources (its watcher) and the web UI (its watch build). */
const servedInPlace = (file: string) => /^(plugins\/[^/]+\/src\/|apps\/web\/src\/)/.test(file)

/**
 * What a land asks of the server that runs the checkout: `nothing` when it changed no code the server runs, `in-place`
 * when a `--hot` server's watchers serve every change (a plugin or web land), `restart` otherwise: a core package, the
 * CLI, a manifest or the lockfile, any land under a bundle, and a land whose files could not be listed.
 */
const reachOf = Effect.fn('land reach')(function* (input: {
  readonly files: ReadonlyArray<string> | null
  readonly hot: boolean
  /** Whether the hot watchers cover the served (non-inert) files; asked only about those. */
  readonly covers: (served: ReadonlyArray<string>) => Effect.Effect<boolean>
}) {
  if (input.files === null) return 'restart' as const
  const served = input.files.filter(file => !inert(file))
  if (served.length === 0) return 'nothing' as const
  if (!input.hot || !served.every(servedInPlace)) return 'restart' as const

  return (yield* input.covers(served)) ? ('in-place' as const) : ('restart' as const)
})

/** An update that moved the checkout, ran every step and changed code only a new process serves is worth restarting for. */
const restartsAfter = (input: {
  readonly applied: UpdateApplied
  readonly hot: boolean
  readonly covers: (served: ReadonlyArray<string>) => Effect.Effect<boolean>
}): Effect.Effect<boolean> =>
  input.applied.problem !== null || input.applied.from === input.applied.to
    ? Effect.succeed(false)
    : Effect.map(reachOf({ files: input.applied.files, hot: input.hot, covers: input.covers }), reach => reach === 'restart')

/** How long `coalesce` lets runs hold a built update back, counted from the oldest land waiting for the restart. */
const defaultCoalesceMinutes = 60

/**
 * The pacing an installation gets for each knob it leaves unset (megacook 2026-12-19, two seats: Chrome's relaunch, VS
 * Code's pending restart): a 5 minute batch so a train of lands costs one restart, and 30 minutes of uptime so a
 * person browsing sees at most about two restarts an hour.
 */
const pacing = (updates: {
  readonly batchSeconds?: number | undefined
  readonly minimumUptimeMinutes?: number | undefined
  readonly coalesceMinutes?: number | undefined
}) => ({
  batchSeconds: updates.batchSeconds ?? 300,
  minimumUptimeMinutes: updates.minimumUptimeMinutes ?? 30,
  longestWaitMinutes: updates.coalesceMinutes ?? defaultCoalesceMinutes,
})

/**
 * When a restart for pending lands may run (megacook 2026-12-19, three seats: Erlang/OTP release handling, Kubernetes
 * readiness-gated rollouts, VS Code's pending restart): not before `batchSeconds` after the newest land, so a train of
 * lands costs one restart, nor before `minimumUptimeMinutes` after this server started; and at the latest
 * `longestWaitMinutes` after the oldest land waiting, so a train never holds a build back past that. Epoch milliseconds.
 */
const restartWindow = (input: {
  readonly batchSeconds: number
  readonly minimumUptimeMinutes: number
  readonly longestWaitMinutes: number
  readonly startedAt: number
  readonly oldestLandAt: number
  readonly newestLandAt: number
}) => {
  const uptimeEndsAt = input.startedAt + input.minimumUptimeMinutes * 60_000
  const latestAt = Math.max(input.oldestLandAt + input.longestWaitMinutes * 60_000, uptimeEndsAt)
  const earliestAt = Math.min(Math.max(uptimeEndsAt, input.newestLandAt + input.batchSeconds * 1000), latestAt)
  return { earliestAt, latestAt }
}

/** When the server restarts by itself for the pending lands; `null` when it is off or none is scheduled. */
const restartPlanOf = (input: {
  readonly mode: AutoRestart
  readonly updates: {
    readonly batchSeconds?: number | undefined
    readonly minimumUptimeMinutes?: number | undefined
    readonly coalesceMinutes?: number | undefined
  }
  readonly startedAt: number
  readonly pending: { readonly oldestLandAt: number; readonly newestLandAt: number } | null
}): RestartPlan | null => {
  if (input.mode === 'off' || input.pending === null) return null
  if (input.mode === 'idle') return { by: null, whenIdle: true }
  const window = restartWindow({
    ...pacing(input.updates),
    startedAt: input.startedAt,
    oldestLandAt: input.pending.oldestLandAt,
    newestLandAt: input.pending.newestLandAt,
  })
  return { by: input.mode === 'immediately' ? window.earliestAt : window.latestAt, whenIdle: false }
}

/**
 * Waits until `earliestAt` (epoch milliseconds), then, in `idle` mode, until `driving` answers no run, then runs `restart`;
 * in `coalesce` mode, until no run drives or the clock reaches `latestAt`, whichever comes first. `driving` reads the runs this server holds a
 * lease on (`runs.driving`); a failed read counts as busy, so a broken read never cuts a turn.
 */
export const restartWhenIdle = Effect.fn('installation auto-restart')(function* <E, R1, R2>(input: {
  readonly mode: Exclude<AutoRestart, 'off'>
  readonly driving: Effect.Effect<ReadonlyArray<string>, E, R1>
  readonly restart: Effect.Effect<void, never, R2>
  readonly checkEvery: Duration.Input
  readonly earliestAt?: number | undefined
  readonly latestAt?: number | undefined
  /** Whether the generation that set this up still serves; a retired one stops waiting and never restarts. */
  readonly current?: Effect.Effect<boolean> | undefined
}) {
  const current = input.current ?? Effect.succeed(true)
  const untilEarliest = (input.earliestAt ?? 0) - (yield* Clock.currentTimeMillis)
  if (untilEarliest > 0) yield* Effect.sleep(Duration.millis(untilEarliest))
  const latestAt = input.mode === 'coalesce' ? (input.latestAt ?? 0) : Number.POSITIVE_INFINITY
  const quiet = Effect.gen(function* () {
    if (!(yield* current)) return true
    if ((yield* Clock.currentTimeMillis) >= latestAt) return true
    const runs = yield* input.driving.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => ['unreadable']))

    return runs.length === 0
  })
  if (input.mode !== 'immediately') yield* quiet.pipe(Effect.repeat({ schedule: Schedule.spaced(input.checkEvery), until: Boolean }))
  if (!(yield* current)) return
  yield* input.restart
})

/** What a land asks of the server and when a restart for it may run. */
export const LandPolicy = { reachOf, restartsAfter, restartWindow, pacing, restartPlan: restartPlanOf }
