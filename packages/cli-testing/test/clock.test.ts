import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect } from 'effect'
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

  it('starts each boot one step after the previous one, so two boots never share a timestamp', () => {
    resetRecordingBoots()
    const first = recordingClock()
    const second = recordingClock()
    assert.strictEqual(first.currentTimeMillisUnsafe(), recordingEpoch)
    assert.strictEqual(second.currentTimeMillisUnsafe(), recordingEpoch + recordingBootStep)
    resetRecordingBoots()
  })
})
