import { assert, describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import type { QuietHours } from '../src/contracts.ts'
import { QuietHoursWindow } from '../src/quiet-hours.ts'
import { SettingsText } from '../src/settings-text.ts'

/** A local wall-clock moment in one zone, as epoch milliseconds: the tests never read the process clock. */
const at = (year: number, month: number, day: number, hour: number, minute: number): number => Date.UTC(year, month - 1, day, hour, minute)

const paris = (window: Omit<QuietHours, 'zone'>): QuietHours => ({ zone: 'Europe/Paris', ...window })

describe('quiet hours', () => {
  it.effect('runs an overnight window past midnight, on the weekday it opened', () =>
    Effect.sync(() => {
      const window = paris({ days: ['wednesday'], start: '22:00', end: '07:00' })
      // Wednesday 2026-01-07 23:30 in Paris (CET, +01:00).
      assert.deepStrictEqual(
        QuietHoursWindow.moment({ quiet: window, at: at(2026, 1, 7, 22, 30) }),
        Option.some({ quiet: true, weekday: 'wednesday', minute: 23 * 60 + 30 }),
      )
      // Thursday 03:00 still belongs to Wednesday's window.
      assert.deepStrictEqual(
        QuietHoursWindow.moment({ quiet: window, at: at(2026, 1, 8, 2, 0) }),
        Option.some({ quiet: true, weekday: 'wednesday', minute: 180 }),
      )
      // Thursday 08:00: closed.
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 1, 8, 7, 0) }), false)
      // Tuesday 03:00 belongs to Monday's window, which is not selected.
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 1, 6, 2, 0) }), false)
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 1, 6, 22, 30) }), false)
    }),
  )

  it.effect('holds a same-day window only inside it, on the weekdays it names', () =>
    Effect.sync(() => {
      const window = paris({ days: ['sunday'], start: '09:00', end: '17:00' })
      // Sunday 2026-01-04 10:00 and 18:00 in Paris.
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 1, 4, 9, 0) }), true)
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 1, 4, 17, 0) }), false)
      // Monday 10:00: the same hours, a weekday the window does not name.
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 1, 5, 9, 0) }), false)
      // An empty day list is never quiet, and so is a window that starts where it ends.
      assert.strictEqual(QuietHoursWindow.active({ quiet: paris({ days: [], start: '00:00', end: '23:59' }), at: at(2026, 1, 4, 9, 0) }), false)
      assert.strictEqual(QuietHoursWindow.active({ quiet: paris({ days: ['sunday'], start: '22:00', end: '22:00' }), at: at(2026, 1, 4, 22, 0) }), false)
    }),
  )

  it.effect('never holds an event in the hour that a spring-forward DST change deletes', () =>
    Effect.sync(() => {
      // Europe/Paris 2026-03-29: 02:00 CET becomes 03:00 CEST, so 02:00–03:00 never happens that day.
      const window = paris({ days: ['sunday'], start: '02:00', end: '03:00' })
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 3, 29, 0, 30) }), false) // 01:30 CET
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 3, 29, 1, 30) }), false) // 03:30 CEST
      assert.deepStrictEqual(
        QuietHoursWindow.moment({ quiet: window, at: at(2026, 3, 29, 1, 30) }),
        Option.some({ quiet: false, weekday: 'sunday', minute: 210 }),
      )
    }),
  )

  it.effect('holds both passes of the hour a fall-back DST change repeats', () =>
    Effect.sync(() => {
      // Europe/Paris 2026-10-25: 03:00 CEST falls back to 02:00 CET, so 02:00–03:00 happens twice.
      const window = paris({ days: ['sunday'], start: '02:00', end: '03:00' })
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 10, 25, 0, 30) }), true) // 02:30 CEST
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 10, 25, 1, 30) }), true) // 02:30 CET
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 10, 25, 2, 30) }), false) // 03:30 CET
      assert.deepStrictEqual(
        QuietHoursWindow.moment({ quiet: window, at: at(2026, 10, 25, 1, 30) }),
        Option.some({ quiet: true, weekday: 'sunday', minute: 150 }),
      )
    }),
  )

  it.effect('answers not-quiet for a zone this process cannot read, instead of guessing', () =>
    Effect.sync(() => {
      const window = { zone: 'Nowhere/Unknown', days: ['sunday'], start: '00:00', end: '23:59' } satisfies QuietHours
      assert.deepStrictEqual(QuietHoursWindow.moment({ quiet: window, at: at(2026, 1, 4, 9, 0) }), Option.none())
      assert.strictEqual(QuietHoursWindow.active({ quiet: window, at: at(2026, 1, 4, 9, 0) }), false)
    }),
  )
})

describe('the Send test notice (M51)', () => {
  it('names what went, what the router held back and why, and the mail the relay refused', () => {
    assert.strictEqual(
      SettingsText.sentNotice({
        kind: 'runs.failed',
        title: 'Test notification: A run failed',
        channels: ['in-app'],
        held: [
          { channel: 'desktop', reason: 'quiet-hours' },
          { channel: 'email', reason: 'default' },
        ],
      }),
      'Test notification: A run failed went to In the inbox. Held back: Desktop (quiet hours), Email (off until you turn it on).',
    )
    assert.strictEqual(
      SettingsText.sentNotice({
        kind: 'runs.failed',
        title: 'Test notification: A run failed',
        channels: ['in-app'],
        held: [],
        mail: { to: 'ann@example.test', state: 'failed', reason: '550 mailbox unavailable' },
      }),
      'Test notification: A run failed went to In the inbox. The mail to ann@example.test failed: 550 mailbox unavailable.',
    )
    assert.strictEqual(
      SettingsText.sentNotice({
        kind: '*',
        title: 'Test notification: every kind',
        channels: ['in-app', 'email'],
        mail: { to: 'ann@example.test', state: 'sent', reason: null },
      }),
      'Test notification: every kind went to In the inbox, Email (ann@example.test).',
    )
  })
})
