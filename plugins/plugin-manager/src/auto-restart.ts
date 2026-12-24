import { TextKit } from '@notrecode/runtime-contracts/text'
import { Cause, Clock, Duration, Effect, Option, Ref, Schedule, Schema, Stream, SubscriptionRef } from 'effect'
import type { KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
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
 * One look for a land: fetch, and when the followed branch moved and the checkout can follow it, update onto it; the update
 * asks for its own restart. A fetch or an update that fails is logged and the next look tries again.
 */
export const followLand = Effect.fn('installation follow land')(function* <E, R>(input: {
  readonly fetch: Effect.Effect<UpdateStatus, E, R>
  readonly apply: Effect.Effect<UpdateApplied, E, R>
  /** Whether the generation that set this up still serves (`stillServes`); a retired one leaves lands to its successor. */
  readonly current?: Effect.Effect<boolean> | undefined
  /** Hears after each look what holds the update back, `null` when nothing does (`UpdateHold.watch`). */
  readonly held?: ((hold: Hold | null) => Effect.Effect<void, never, R>) | undefined
}) {
  if (!(yield* input.current ?? Effect.succeed(true))) return
  const held = input.held ?? (() => Effect.void)
  yield* Effect.gen(function* () {
    const status = yield* input.fetch
    if (!landedOnBranch(status)) return yield* held(holdOf(status))
    yield* input.apply
    yield* held(null)
  }).pipe(
    Effect.catchCause(cause =>
      Effect.logWarning('plugin-manager: looking for a land to update onto failed; the next look retries', cause).pipe(
        Effect.andThen(Cause.hasInterruptsOnly(cause) ? Effect.void : held(failedLook(cause))),
      ),
    ),
  )
})

/** What keeps the installed checkout from following its branch, in plain words, and the one thing to do about it. */
interface Hold {
  readonly reason: string
  readonly action: string
}

const holdOf = (status: UpdateStatus): Hold | null => {
  if (status.behind === 0 || status.canApply) return null
  const waiting = `${TextKit.plural({ count: status.behind, one: 'change' })} ${status.behind === 1 ? 'waits' : 'wait'}`
  if (status.ahead > 0)
    return {
      reason: `${waiting}. The installed checkout has ${TextKit.plural({ count: status.ahead, one: 'revision' })} of its own.`,
      action: 'Open Update in the status bar: it lists the commands that bring the checkout back onto its branch.',
    }
  const [first = 'a file', ...rest] = status.changed
  return {
    reason: `${waiting}. Someone edited ${first}${rest.length === 0 ? '' : ` and ${rest.length} more`} in the installed checkout.`,
    action: 'Run `notre installation keep-local-changes`: it sets the edits aside without losing any, and the update goes on by itself.',
  }
}

const failedLook = (cause: Cause.Cause<unknown>): Hold => {
  const error = Cause.squash(cause)
  return {
    reason: `The last look failed: ${error instanceof Error ? error.message : String(error)}`,
    action: 'Run `notre installation fetch-updates`: it looks again now and says what to do about what is in the way.',
  }
}

/** Since when the update is held (epoch ms), `null` when nothing holds it, `undefined` before this process's first look. */
type HeldSince = number | null | undefined

/**
 * Reports an update held for `after` (owner 2026-12-23: 147 changes waited six hours, and only the Update panel said so),
 * and its end. A hold shorter than that is a person at work in the checkout or a network that blinked. The first look of
 * a process that finds nothing in the way reports the end too: the restart that ended the hold forgot it.
 */
const watchHold =
  <R>(input: {
    readonly since: Ref.Ref<HeldSince>
    readonly after: Duration.Input
    readonly report: (event: { readonly hold: Hold; readonly status: 'failed' } | { readonly status: 'recovered' }) => Effect.Effect<void, never, R>
  }) =>
  (hold: Hold | null): Effect.Effect<void, never, R> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const before = yield* Ref.getAndUpdate(input.since, (since): HeldSince => (hold === null ? null : (since ?? now)))
      if (hold === null) return yield* before === null ? Effect.void : input.report({ status: 'recovered' })
      if (now - (before ?? now) >= Duration.toMillis(input.after)) yield* input.report({ hold, status: 'failed' })
    })

/** What holds an update back, and the notice once it lasts. */
export const UpdateHold = { of: holdOf, watch: watchHold }
export type { HeldSince, Hold }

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
  readonly handle: Pick<KernelHandleShape, 'retired'>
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
  yield* look.pipe(repeatWhileCurrent(input.handle, input.every))
})

/**
 * The tooling `apps/cli/build.ts` imports, itself or through `composition/imports.ts`: a change there can change the bundle.
 * A build that imports another tooling folder names it here.
 */
const buildTooling = /^tooling\/(build-externals\.ts$|composition\/|tree-rules\/)/

/**
 * Paths no server runs: notes, plans, docs, tests, dev-only scene declarations, benchmarks, recordings, proofs of concept,
 * and the repository's own tools and check settings, which start as processes of their own and read the checkout afresh.
 */
const inert = (file: string) =>
  file.endsWith('.md') ||
  /^(plans|docs|research|verification|poc|\.github)\//.test(file) ||
  /^(knip\.jsonc|vitest\.config\.ts)$/.test(file) ||
  /^plugins\/[^/]+\/(ui\/|features\.json$)/.test(file) ||
  /^apps\/[^/]+\/(bench|artifacts)\//.test(file) ||
  /(^|\/)test\//.test(file) ||
  /\.test\.tsx?$/.test(file) ||
  (file.startsWith('tooling/') && !buildTooling.test(file))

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
  readonly applied: Pick<UpdateApplied, 'from' | 'to' | 'files' | 'problem'>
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

/** The lands a server has built and not restarted for yet; `started` once a restart for them runs. */
export interface PendingLands {
  readonly oldestLandAt: number
  readonly newestLandAt: number
  readonly started: boolean
}

/** Adds a land to the ones waiting: the oldest keeps its time, and a restart already started does not cover the new one. */
const landWaits = (pending: SubscriptionRef.SubscriptionRef<PendingLands | null>) =>
  Effect.flatMap(Clock.currentTimeMillis, now =>
    SubscriptionRef.update(pending, current => ({ oldestLandAt: current?.oldestLandAt ?? now, newestLandAt: now, started: false })),
  )

/**
 * Restarts for the waiting lands, whichever generation built them. An update runs in the generation that was called, and a
 * web build or a plugin reload can retire that one before the update answers (2026-12-23: every kernel edit under
 * `--hot` also rebuilds the web app): its own wait would end without a restart and nobody else would know a land waits. So the
 * lands belong to the process and every generation follows them; `wait` ends early in a retired one. A newer land
 * replaces the wait, and `claim` lets one generation start the restart.
 */
const followPending = Effect.fn('installation follow pending restart')(function* <R>(input: {
  readonly pending: SubscriptionRef.SubscriptionRef<PendingLands | null>
  readonly wait: (options: { readonly lands: PendingLands; readonly claim: Effect.Effect<boolean> }) => Effect.Effect<void, never, R>
}) {
  const claim = SubscriptionRef.modify(input.pending, current =>
    current === null || current.started ? [false, current] : [true, { ...current, started: true }],
  )
  yield* SubscriptionRef.changes(input.pending).pipe(
    Stream.filter(lands => lands !== null),
    Stream.filter(lands => !lands.started),
    Stream.switchMap(lands => Stream.fromEffect(input.wait({ lands, claim }))),
    Stream.runDrain,
  )
})

/** The lands waiting for a restart, kept by the process across generations. */
export const PendingRestart = { landWaits, follow: followPending }

/** What a land asks of the server and when a restart for it may run. */
export const LandPolicy = { inert, reachOf, restartsAfter, restartWindow, pacing, restartPlan: restartPlanOf }
