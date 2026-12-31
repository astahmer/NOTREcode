import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import {
  DEFAULT_SNOOZE_PRESETS,
  MAX_SNOOZE_PRESETS,
  resolveSnoozePresets,
  SnoozePreset,
  SnoozePresetSettings,
  snoozePresetId,
} from '../src/snooze.ts'

const hour = 3_600_000
const day = 24 * hour

/** Local wall-clock time as epoch ms, so the preset math reads the same in any test host's zone. */
const local = (year: number, month: number, date: number, hours = 0, minutes = 0) => new Date(year, month - 1, date, hours, minutes, 0, 0).getTime()

describe('snooze presets', () => {
  it('resolves durations and calendar days into menu words and wake times', () => {
    // Monday 13 July 2026 at 10:00 local time.
    const now = local(2026, 7, 13, 10, 0)
    const resolved = resolveSnoozePresets(
      [
        { kind: 'after', minutes: 60 },
        { kind: 'after', minutes: 180 },
        { kind: 'at', day: 'today', time: '18:00' },
        { kind: 'at', day: 'tomorrow', time: '09:00' },
        { kind: 'at', day: 'monday', time: '09:00' },
      ],
      now,
    )
    assert.deepStrictEqual(
      resolved.map(entry => [entry.id, entry.label, entry.whenLabel]),
      [
        ['after:60', 'In 1 hour', ''],
        ['after:180', 'In 3 hours', ''],
        ['at:today:18:00', 'Later today', '18:00'],
        ['at:tomorrow:09:00', 'Tomorrow', '09:00'],
        ['at:monday:09:00', 'Next week', 'Mon 09:00'],
      ],
    )
    assert.deepStrictEqual(
      resolved.map(entry => entry.snoozedUntil),
      [now + hour, now + 3 * hour, local(2026, 7, 13, 18, 0), local(2026, 7, 14, 9, 0), local(2026, 7, 20, 9, 0)],
    )
  })

  it('leaves out a today option once its time has passed, keeps tomorrow, and names a weekday by its gap', () => {
    const now = local(2026, 7, 13, 19, 0) // Monday evening
    assert.deepStrictEqual(
      resolveSnoozePresets(
        [
          { kind: 'at', day: 'today', time: '18:00' },
          { kind: 'at', day: 'tomorrow', time: '09:00' },
          { kind: 'at', day: 'wednesday', time: '09:00' },
          { kind: 'at', day: 'sunday', time: '09:00' },
        ],
        now,
      ).map(entry => [entry.label, entry.whenLabel, entry.snoozedUntil]),
      [
        ['Tomorrow', '09:00', local(2026, 7, 14, 9, 0)],
        ['Wednesday', 'Wed 09:00', local(2026, 7, 15, 9, 0)],
        ['Sunday', 'Sun 09:00', local(2026, 7, 19, 9, 0)],
      ],
    )
    // Monday named on a Sunday is tomorrow, not next week.
    assert.strictEqual(resolveSnoozePresets([{ kind: 'at', day: 'monday', time: '09:00' }], local(2026, 7, 12, 10, 0))[0]?.label, 'Tomorrow')
  })

  it('defaults to today’s two options and rejects out-of-range or malformed presets', () => {
    assert.deepStrictEqual(
      DEFAULT_SNOOZE_PRESETS,
      [
        { kind: 'after', minutes: 60 },
        { kind: 'at', day: 'tomorrow', time: '09:00' },
      ],
    )
    assert.deepStrictEqual(
      resolveSnoozePresets(DEFAULT_SNOOZE_PRESETS, local(2026, 7, 13, 10, 0)).map(entry => entry.id),
      ['after:60', 'at:tomorrow:09:00'],
    )
    assert.deepStrictEqual(Schema.decodeUnknownSync(SnoozePresetSettings)([{ kind: 'after', minutes: 15 }]), [{ kind: 'after', minutes: 15 }])
    assert.throws(() => Schema.decodeUnknownSync(SnoozePreset)({ kind: 'after', minutes: 0 }))
    assert.throws(() => Schema.decodeUnknownSync(SnoozePreset)({ kind: 'at', day: 'tomorrow', time: '9:00' }))
    assert.throws(() => Schema.decodeUnknownSync(SnoozePreset)({ kind: 'at', day: 'someday', time: '09:00' }))
    assert.throws(() => Schema.decodeUnknownSync(SnoozePresetSettings)(Array.from({ length: MAX_SNOOZE_PRESETS + 1 }, () => ({ kind: 'after', minutes: 10 }))))
    assert.strictEqual(snoozePresetId({ kind: 'at', day: 'monday', time: '09:00' }), 'at:monday:09:00')
  })

  it('is pure: the same instant and presets always resolve the same way', () => {
    const now = local(2026, 7, 13, 10, 0)
    const first = resolveSnoozePresets(DEFAULT_SNOOZE_PRESETS, now)
    const second = resolveSnoozePresets(DEFAULT_SNOOZE_PRESETS, now)
    assert.deepStrictEqual(first, second)
    assert.isBelow(now - day, first[0]?.snoozedUntil ?? 0)
  })
})
