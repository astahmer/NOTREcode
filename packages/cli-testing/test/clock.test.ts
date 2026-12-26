import { assert, describe, it } from '@effect/vitest'
import { Clock, Duration, Effect, Option } from 'effect'
import { fixedClock, recordingBootStep, recordingClock, recordingEpoch, resetRecordingBoots } from '../src/clock.ts'

describe('the recording clock', () => {
  it('freezes wall time and still lets a sleep finish', () =>
    Effect.gen(function* () {
      const clock = fixedClock(recordingEpoch)
      const started = yield* clock.currentTimeMillis
      yield* clock.sleep(Duration.millis(5))
      const after = yield* clock.currentTimeMillis
      assert.strictEqual(started, recordingEpoch)
      assert.strictEqual(after, recordingEpoch)
    }))

  it('moves monotonic time, so a timeout schedules on real elapsed time', () =>
    Effect.gen(function* () {
      const clock = fixedClock(recordingEpoch)
      const first = yield* clock.monotonicTimeNanos
      const second = yield* clock.monotonicTimeNanos
      assert.isTrue(second >= first)
    }))

  it.live('never ends an infinite sleep, which a real timer would fire at once', () =>
    Effect.gen(function* () {
      // A write is waited on for `Duration.infinity` (`ToCompletion.within`): on this clock that sleep was a 1 ms
      // `setTimeout`, so `jj workspace add` answered "did not finish within 600000 ms" before it had started.
      // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the infinite sleep is the seam under test, not a wait on the machine
      const woke = yield* Effect.timeoutOption(Effect.sleep(Duration.infinity), Duration.millis(50))
      assert.isTrue(Option.isNone(woke), 'the infinite sleep is still asleep after 50 ms')
    }).pipe(Effect.provideService(Clock.Clock, fixedClock(recordingEpoch))),
  )

  it('starts each boot one step after the previous one, so two boots never share a timestamp', () => {
    resetRecordingBoots()
    const first = recordingClock()
    const second = recordingClock()
    assert.strictEqual(first.currentTimeMillisUnsafe(), recordingEpoch)
    assert.strictEqual(second.currentTimeMillisUnsafe(), recordingEpoch + recordingBootStep)
    resetRecordingBoots()
  })
})
