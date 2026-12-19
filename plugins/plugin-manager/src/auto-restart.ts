import { Clock, Duration, Effect, Option, Ref, Schedule, Schema } from 'effect'
import type { UpdateApplied, UpdateStatus } from './contracts.ts'

/**
 * What the server does once `installation.update` moved the checkout and built it (owner 2026-12-17): restart onto the
 * new build once no run is driving (`idle`, the default), restart right away (`immediately`: `serve.restart` still hands
 * CLI turns over through their keepers and lets every other run finish its step), or leave the restart to a person.
 * `coalesce` (owner 2026-12-19: "restart only when agents aren't working or at most once an hour") restarts at once when no
 * run is driving, and otherwise waits for that or until `updates.coalesceMinutes` (default 60) passed since this server
 * started, so busy hours of lands cost one restart, not one per land.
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

/** An update that moved the checkout and ran every step is worth restarting for; a failed build is not. */
export const restartsAfter = (applied: UpdateApplied) => applied.problem === null && applied.from !== applied.to

/** How long `coalesce` lets runs hold a built update back, counted from the server's start: its last restart. */
export const defaultCoalesceMinutes = 60

/**
 * Waits, in `idle` mode, until `driving` answers no run, then runs `restart`; in `coalesce` mode, until no run drives or
 * the clock reaches `latestAt` (epoch milliseconds), whichever comes first. `driving` reads the runs this server holds a
 * lease on (`runs.driving`); a failed read counts as busy, so a broken read never cuts a turn.
 */
export const restartWhenIdle = Effect.fn('installation auto-restart')(function* <E, R1, R2>(input: {
  readonly mode: Exclude<AutoRestart, 'off'>
  readonly driving: Effect.Effect<ReadonlyArray<string>, E, R1>
  readonly restart: Effect.Effect<void, never, R2>
  readonly checkEvery: Duration.Input
  readonly latestAt?: number | undefined
  /** Whether the generation that set this up still serves; a retired one stops waiting and never restarts. */
  readonly current?: Effect.Effect<boolean> | undefined
}) {
  const current = input.current ?? Effect.succeed(true)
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
