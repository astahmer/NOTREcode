/**
 * A crash before every single journal write of five run scenarios, then recovery: the end must equal the crash-free run
 * (I1–I6, see `harness.ts`). One sweep per scenario, ~30 schedules each on a scratch database.
 *
 * The exhaustive sweep is the `runs/fault-sweep` periodic check's job (`pnpm run verify:periodic --only runs/fault-sweep`
 * sets `FAULTS_SWEEP=1`): it takes ~40 s and a normal suite keeps the per-window regressions of `recovery.test.ts` and
 * the small seeded run of `crash-schedule.system.test.ts` instead (the 2026-11-26 decision in the plan). Without the
 * variable this file runs only its determinism check.
 *
 * `KNOWN` lists the crash windows that still break an invariant today, one entry per offending write, pasted from the
 * sweep's own output. It is the bug inventory of plan §1 (B1–B4): fixing one removes its entries, and this file then
 * fails until `KNOWN` is updated — which is the proof a fix covers the whole window, not one schedule.
 */
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { baselineOf, checkInvariants, formatFailure, platform, runSchedule, type Outcome, type Schedule, type Step } from './harness.ts'

/** One crash window that breaks an invariant: the k-th write, the SQL it hit, and the invariant ids it breaks. */
interface Known {
  readonly k: number
  readonly write: string
  readonly ids: ReadonlyArray<string>
}

interface Scenario {
  readonly name: string
  readonly steps: ReadonlyArray<Step>
  /** The lifetime the crash lands in: 0 drives the steps, 1 or 2 drive what a restart recovered first. */
  readonly crashLifetime?: number
  /** False when the crash happened after its signal landed, so re-issuing the step would hide the window (B4). */
  readonly retryCrashedStep?: boolean
  /**
   * The first write index the sweep arms, when a crash before it cannot be healed by design: with
   * `retryCrashedStep: false` a crash before the step's own first write interrupts the caller's request before it has an
   * effect, so the caller retries (nothing was recorded to recover). `2` is the write after `cancel-after-restart`'s
   * `INSERT OR IGNORE INTO run_signals`, lifetime 1's first write.
   */
  readonly fromWrite?: number
}

/** Runs the exhaustive sweep? `verify:periodic --only runs/fault-sweep` sets it; a normal suite does not. */
const fullSweep = process.env.FAULTS_SWEEP === '1'

/** An event wake then two timer wakes: the wake path B3 lives in, on both kinds of park. */
const timerWakesSteps: ReadonlyArray<Step> = [
  { _tag: 'start' },
  { _tag: 'signal', data: 1 },
  { _tag: 'jump', millis: 3_600_000 },
  { _tag: 'jump', millis: 3_600_000 },
]

const scenarios: ReadonlyArray<Scenario> = [
  { name: 'cancel-parked', steps: [{ _tag: 'start' }, { _tag: 'cancel' }] },
  { name: 'timer-wakes', steps: timerWakesSteps },
  {
    name: 'run-timeout',
    steps: [
      { _tag: 'start', timeoutMillis: 1_800_000 },
      { _tag: 'jump', millis: 1_800_000 },
    ],
  },
  {
    name: 'duplicate-signals',
    steps: [{ _tag: 'start' }, { _tag: 'signal', data: 1 }, { _tag: 'signal', data: 2 }, { _tag: 'signal', data: 3 }],
  },
  {
    // B4's window: the cancel signal is recorded for a parked run, then the claim that would apply it crashes. The
    // trailing `restart` ends the schedule before `finalize`, so the run's own 1-day event timeout cannot heal it:
    // only the recovery pass that drives a parked run with an unconsumed signal can (nothing else re-issues the step).
    name: 'cancel-after-restart',
    steps: [{ _tag: 'start' }, { _tag: 'restart' }, { _tag: 'cancel' }, { _tag: 'restart' }],
    crashLifetime: 1,
    retryCrashedStep: false,
    fromWrite: 2,
  },
]

/**
 * The crash windows that still break an invariant, pasted from this file's own output: one entry per write of one
 * scenario, the comment naming the bug of plan §1 behind it. Every list is empty since B1–B4 were fixed
 * (`recovery.test.ts` keeps one regression per window); paste an entry back here if a change reopens one.
 *
 * Fixing or reopening a window means updating its list: this file then fails listing every entry that disappeared or
 * appeared, which is the proof a fix covers the whole window and not one lucky schedule.
 */
const KNOWN = {
  'cancel-parked': [],
  'timer-wakes': [],
  'run-timeout': [],
  'duplicate-signals': [],
  'cancel-after-restart': [],
} satisfies Record<string, ReadonlyArray<Known>>

const OUTCOME_SHAPE = (outcome: Outcome) => ({
  state: outcome.state,
  reason: outcome.reason,
  output: outcome.output,
  compensation: outcome.compensation,
  committed: outcome.committed,
  applied: outcome.applied,
  wakeSignals: outcome.wakeSignals,
  unconsumed: outcome.unconsumed,
  unsettledWaits: outcome.unsettledWaits,
  epoch: outcome.epoch,
  errors: outcome.errors,
  violations: outcome.violations,
})

/** The known windows of a scenario; a scenario with no entry has none, which the sweep then proves. */
const known = new Map<string, ReadonlyArray<Known>>(Object.entries(KNOWN))

const knownOf = (name: string): ReadonlyArray<Known> => known.get(name) ?? []

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) => a.length === b.length && a.every((id, index) => id === b[index])

/** Names the scenario and the write position of every window that appeared or disappeared, so a failure is diagnosable. */
const windowMessage = (name: string, found: ReadonlyArray<Known>) => {
  const expected = knownOf(name)
  const unexpected = found.filter(entry => !expected.some(known => known.k === entry.k && known.write === entry.write && sameIds(known.ids, entry.ids)))
  const healed = expected.filter(known => !found.some(entry => known.k === entry.k && known.write === entry.write && sameIds(known.ids, entry.ids)))
  return `${name}: ${unexpected.length} crash windows broke an invariant but are not in KNOWN (${unexpected.map(entry => `write ${entry.k} @ ${entry.write || '?'}`).join(', ') || 'none'}); ${healed.length} known windows no longer break one (${healed.map(entry => `write ${entry.k} @ ${entry.write}`).join(', ') || 'none'})`
}

const swept = (steps: ReadonlyArray<Step>, outcome: Outcome, baseline: Outcome, violations: ReadonlyArray<string>) =>
  formatFailure({ schedule: { steps, crashes: [] }, outcome, violations }) +
  `\ncrash-free baseline: state ${baseline.state} compensation ${baseline.compensation} committed [${baseline.committed}] applied [${baseline.applied}]`

/** One crash point per write, from the first write up to the one that leaves the crashed lifetime without a crash. */
const sweep = (scenario: Scenario) =>
  Effect.gen(function* () {
    const baseline = yield* baselineOf(scenario.steps)
    const found: Array<Known> = []
    let visited = 0
    for (let k = scenario.fromWrite ?? 1; k <= 400; k++) {
      const schedule: Schedule = {
        steps: scenario.steps,
        crashes: [{ lifetime: scenario.crashLifetime ?? 0, at: { write: k } }],
        retryCrashedStep: scenario.retryCrashedStep,
      }
      const outcome = yield* runSchedule(schedule)
      const violations = checkInvariants(outcome, baseline, outcome.ledger, outcome.committedAtStart)
      if (!outcome.crashed) {
        // Past the crashed lifetime's last write: nothing crashed, so this is the crash-free run and must break nothing.
        assert.deepStrictEqual(violations, [], swept(scenario.steps, outcome, baseline, violations))
        return { found, visited }
      }
      visited += 1
      if (violations.length > 0) found.push({ k, write: (outcome.crashedAt ?? '').slice(0, 40), ids: violations.map(violation => violation.slice(0, 2)) })
    }

    return { found, visited }
  })

describe('a crash before any journal write of a run', () => {
  for (const scenario of scenarios) {
    it.effect.skipIf(!fullSweep)(
      `${scenario.name}: the end matches the crash-free run, except for the known windows`,
      () =>
        Effect.gen(function* () {
          const { found, visited } = yield* sweep(scenario)
          // The transformer must have counted the whole crashed lifetime: the 15-write guard of the first four
          // scenarios, less the crash points a scenario excludes by design (`fromWrite`).
          const leastVisited = 15 - ((scenario.fromWrite ?? 1) - 1)
          assert.isAtLeast(visited, leastVisited, `the sweep only reached ${visited} crash points, expected at least ${leastVisited}`)
          assert.deepStrictEqual(found, knownOf(scenario.name), windowMessage(scenario.name, found))
        }).pipe(Effect.provide(platform)),
      180_000, // ~40 schedules, each 2–3 kernels; one B3 schedule spins the timer (I5) for ~a minute of simulated time
    )
  }

  it.effect.skipIf(!fullSweep)(
    'cancel-after-restart: a crash before the cancel was recorded loses the request, not a signal',
    () =>
      Effect.gen(function* () {
        // The one point the sweep excludes, pinned: the caller's `runs.stop` is interrupted before its first write, so
        // no signal exists. The caller retries (no ack came back); no recovery pass can guess a request that never
        // reached the database. B4 is the next point: the signal is there, and the kick that applies it never ran.
        const scenario = scenarios.find(entry => entry.name === 'cancel-after-restart')
        assert.isDefined(scenario)
        const outcome = yield* runSchedule({
          steps: scenario.steps,
          crashes: [{ lifetime: scenario.crashLifetime ?? 0, at: { write: 1 } }],
          retryCrashedStep: scenario.retryCrashedStep,
        })
        assert.strictEqual(outcome.crashedAt?.slice(0, 40), 'INSERT OR IGNORE INTO run_signals (run_i')
        assert.deepStrictEqual(outcome.wakeSignals, [])
        assert.strictEqual(outcome.unconsumed, 0)
        assert.strictEqual(outcome.state, 'waiting')
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.effect(
    'a crash-free schedule is deterministic',
    () =>
      Effect.gen(function* () {
        const first = yield* runSchedule({ steps: timerWakesSteps, crashes: [] })
        const second = yield* runSchedule({ steps: timerWakesSteps, crashes: [] })
        assert.deepStrictEqual(first.writes, second.writes, 'the journal writes of two identical runs must match')
        assert.deepStrictEqual(OUTCOME_SHAPE(first), OUTCOME_SHAPE(second), 'the two runs must end the same')
      }).pipe(Effect.provide(platform)),
    60_000,
  )
})
