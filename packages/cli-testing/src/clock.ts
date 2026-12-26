/* oxlint-disable antislop/no-export-bag -- this is the recording Clock's whole surface: a frozen clock, its epoch and step, and the one place a boot counter advances; a class would only put `CliTesting.recordingClock` in front of every `Layer.succeed(Clock.Clock, recordingClock())` call site. */
import { Clock, Duration, Effect } from 'effect'

/**
 * The wall clock a recording boots on (`NOTRECODE_SCREENSHOTS=1`). A recorded transcript is compared line for line, and a
 * budget forecast or a run duration read the wall clock, so two runs of one session differed by how long the machine
 * took. The clock is fixed at noon of 2026-01-01 (a full day's budget window is half spent, so a forecast reads as a
 * rate, not a near-infinite extrapolation) and advanced by one step per boot: boots stay ordered — the inbox sorts by
 * `created_at`, and a tie would be broken by the random id — while everything a single boot writes stays constant.
 */
export const recordingEpoch = Date.UTC(2026, 0, 1, 12, 0, 0, 0)

/** A later boot of the same recording sees the clock this much later, so two boots never share a timestamp. */
export const recordingBootStep = 1_000

const realSleep = (duration: Duration.Duration) =>
  Effect.callback<void>((resume, signal) => {
    const millis = Duration.toMillis(duration)
    // No deadline, no timer: `setTimeout` overflows to 1 ms on an infinite duration, which woke every write waited on
    // "to completion" at once (`jj workspace add` answered "did not finish within" a minute in, in a recorded session).
    if (!Number.isFinite(millis)) return
    // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- this is the real-time sleep of the recording Clock itself
    const timer = setTimeout(() => resume(Effect.void), millis)
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  })

/** A `Clock` whose wall time is frozen at `millis`; monotonic time and sleeps stay real, so timeouts still fire. */
export const fixedClock = (millis: number): Clock.Clock => {
  const now = Effect.succeed(millis)
  const monotonic = () => BigInt(Math.floor(performance.now() * 1_000_000))
  return {
    currentTimeMillisUnsafe: () => millis,
    currentTimeMillis: now,
    currentTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
    currentTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
    monotonicTimeNanosUnsafe: monotonic,
    monotonicTimeNanos: Effect.sync(monotonic),
    sleep: realSleep,
  }
}

let boots = 0

/** The clock for one recorded boot: `recordingEpoch` plus one step for every boot before it. */
export const recordingClock = (): Clock.Clock => {
  const millis = recordingEpoch + boots * recordingBootStep
  boots += 1
  return fixedClock(millis)
}

/** Counts boots in a process whose tests each build a runtime: a recording stays ordered across them. */
export const resetRecordingBoots = (): void => {
  boots = 0
}
