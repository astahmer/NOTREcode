import { assert, describe, it } from '@effect/vitest'
import type { QuotaWindow } from '../src/contracts.ts'
import { QuotaSummary } from '../src/quota-summary.ts'

const now = Date.UTC(2100, 0, 1)
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

const window = (id: string, usedPercent: number, resetsAt: number | null, kind: QuotaWindow['kind'] = 'weekly'): QuotaWindow => ({
  id,
  label: id,
  kind,
  usedPercent,
  resetsAt,
  windowMinutes: null,
})

describe("the status bar's quota summary (DSH's UsageOverviewModel)", () => {
  it('binds the window with the least left, the sooner reset breaking a tie', () => {
    const session = window('session', 37, now + 2 * hour, 'session')
    const weekly = window('weekly', 9, now + 6 * day)
    assert.strictEqual(QuotaSummary.bindingWindow([weekly, session], now)?.id, 'session')
    const sooner = window('sooner', 37, now + hour, 'session')
    assert.strictEqual(QuotaSummary.bindingWindow([session, sooner], now)?.id, 'sooner')
  })

  it('binds the spent window that resets last: the account stays blocked until then', () => {
    const spentSoon = window('five-hour', 100, now + hour, 'session')
    const spentLate = window('monthly', 100, now + 9 * day, 'monthly')
    const fresh = window('weekly', 0, now + 2 * day)
    assert.strictEqual(QuotaSummary.bindingWindow([spentSoon, fresh, spentLate], now)?.id, 'monthly')
  })

  // Owner 2026-12-22: Mistral bills two lanes on one account, and the bar drew the spent one (`0%`) while the Vibe lane
  // had 70% left. A spent lane binds only once every lane the reading names is spent.
  it('binds the lane that still works while another one is spent', () => {
    const api = { ...window('api-credit', 100, now + 11 * day, 'monthly'), gates: ['mistral/*'] }
    const vibe = { ...window('vibe-studio', 29.6, now + 11 * day, 'other'), gates: ['vibe'] }
    assert.strictEqual(QuotaSummary.bindingWindow([vibe, api], now)?.id, 'vibe-studio')
    // The same reading spent everywhere binds the spent lane, latest reset first.
    const bothSpent = QuotaSummary.bindingWindow([{ ...vibe, usedPercent: 100, resetsAt: now + 12 * day }, api], now)
    assert.strictEqual(bothSpent?.id, 'vibe-studio')
  })

  it("never binds a model's own allowance while a plan window exists, and falls back to it alone", () => {
    const opus = window('opus', 100, now + day, 'model')
    const weekly = window('weekly', 40, now + day)
    assert.strictEqual(QuotaSummary.bindingWindow([opus, weekly], now)?.id, 'weekly')
    assert.strictEqual(QuotaSummary.bindingWindow([opus], now)?.id, 'opus')
    assert.strictEqual(QuotaSummary.bindingWindow([], now), undefined)
  })

  it('says the reset in compact units', () => {
    assert.strictEqual(QuotaSummary.formatResetShort(null, now), null)
    assert.strictEqual(QuotaSummary.formatResetShort(now, now), 'now')
    assert.strictEqual(QuotaSummary.formatResetShort(now + 30_000, now), '1m')
    assert.strictEqual(QuotaSummary.formatResetShort(now + 9 * minute, now), '9m')
    assert.strictEqual(QuotaSummary.formatResetShort(now + hour + 11 * minute, now), '1h 11m')
    assert.strictEqual(QuotaSummary.formatResetShort(now + 4 * day + 12 * hour + 5 * minute, now), '4d 12h')
  })

  it('draws a segment: what is left, low at 15% or less, limit once spent, off and unread without numbers', () => {
    const fresh = { enabled: true, exhausted: false, signedOut: false }
    const healthy = QuotaSummary.segment({ ...fresh, windows: [window('weekly', 28, now + 6 * day + 9 * hour)] }, now)
    assert.deepInclude(healthy, { words: '72%', reset: '6d 9h', tone: 'ok', fill: 72, metered: true })
    assert.deepInclude(QuotaSummary.segment({ ...fresh, windows: [window('weekly', 85.4, now + hour)] }, now), { words: '15%', tone: 'low' })
    assert.deepInclude(QuotaSummary.segment({ ...fresh, windows: [window('weekly', 100, now + day + 15 * hour)] }, now), {
      words: 'limit',
      reset: '1d 15h',
      tone: 'critical',
    })
    // A runtime refusal marks the account exhausted before any window reads spent.
    assert.deepInclude(QuotaSummary.segment({ ...fresh, exhausted: true, windows: [window('weekly', 50, now + hour)] }, now), {
      words: 'limit',
      tone: 'critical',
    })
    assert.deepInclude(QuotaSummary.segment({ ...fresh, enabled: false, windows: [window('weekly', 10, now + hour)] }, now), {
      words: 'off',
      reset: null,
      tone: 'ok',
      fill: 0,
      metered: false,
    })
    // No reading: unknown is not absent, so `?` and no meter (an empty bar read as a spent account; QA 2026-12-12 #6).
    assert.deepInclude(QuotaSummary.segment({ ...fresh, windows: [] }, now), { words: '?', reset: null, metered: false })
    assert.deepInclude(QuotaSummary.segment({ ...fresh, signedOut: true, windows: [] }, now), { words: 'sign in', metered: false })
    // A reset already due is dropped: the next reading replaces it.
    assert.deepInclude(QuotaSummary.segment({ ...fresh, windows: [window('weekly', 10, now - minute)] }, now), { reset: null })
  })

  // Owner 2026-12-20: the bar read "M1 limit · 11d 7h" for an account whose API credit was gone and whose Vibe &
  // Studio allowance still had 179.51 EUR. `limit` claims the whole account, so a partly spent reading says the percent.
  // Owner 2026-12-22: that percent was the spent lane's `0%`, which reads as limited too. The chip shows the lane that
  // still works, and the card names the spent one (`API credit limited`).
  it('says limit only once every lane a reading names is spent, and the lane that still works otherwise', () => {
    const fresh = { enabled: true, exhausted: false, signedOut: false }
    const api = { ...window('api-credit', 100, now + 11 * day, 'monthly'), label: 'API credit', gates: ['mistral/*'] }
    const vibe = { ...window('vibe-studio', 29.6, now + 11 * day, 'other'), label: 'Vibe & Studio allowance', gates: ['vibe'] }
    const segment = QuotaSummary.segment({ ...fresh, windows: [api, vibe] }, now)
    // The Vibe & Studio allowance: 70.4% of it is left, 11 days before it resets. Not `0%`, and not `limit`.
    assert.deepInclude(segment, { words: '70%', tone: 'ok', reset: '11d 0h', fill: 70.4 })
    assert.strictEqual(segment.window?.id, 'vibe-studio')
    // The spent lane still reads spent where it is named on its own: the card's line for it.
    assert.match(QuotaSummary.windowLine(api, now), /^API credit: limit reached/u)
    // Both lanes spent: the account itself is out, and the bar says so.
    assert.deepInclude(QuotaSummary.segment({ ...fresh, windows: [api, { ...vibe, usedPercent: 100 }] }, now), { words: 'limit', tone: 'critical' })
    // A single-lane account (Claude, Codex) is unchanged: its one spent window is the account.
    const weekly = window('weekly', 100, now + 2 * day)
    assert.deepInclude(QuotaSummary.segment({ ...fresh, windows: [weekly] }, now), { words: 'limit', tone: 'critical', fill: 0 })
    assert.deepInclude(
      QuotaSummary.segment({ ...fresh, windows: [window('weekly', 100, now + day, 'session'), window('monthly', 20, now + 9 * day, 'monthly')] }, now),
      {
        words: 'limit',
        tone: 'critical',
      },
    )
  })

  it('never reads a window whose reset passed as spent: its period is over until the next reading (r35, 6-day-old Codex)', () => {
    const fresh = { enabled: true, exhausted: false, signedOut: false }
    const overSession = window('session', 100, now - 149 * hour, 'session')
    const overWeekly = window('weekly', 47, now - hour)
    assert.isFalse(QuotaSummary.isSpent(overSession, now))
    assert.isTrue(QuotaSummary.isOver(overSession, now))
    assert.strictEqual(QuotaSummary.bindingWindow([overSession, overWeekly], now), undefined)
    assert.deepInclude(QuotaSummary.segment({ ...fresh, windows: [overSession, overWeekly] }, now), {
      words: '',
      tone: 'ok',
      reset: null,
      fill: 0,
      metered: false,
    })
    // A window still running keeps binding while the spent one is over.
    const running = window('weekly', 60, now + day)
    assert.deepInclude(QuotaSummary.segment({ ...fresh, windows: [overSession, running] }, now), { words: '40%', tone: 'ok', metered: true })
    assert.match(QuotaSummary.windowLine(overSession, now), /^session: reset \S+ \d{2}:\d{2}$/u)
  })

  it('folds the chips a one-line bar has no room for, keeping room for the "+N" chip that names them', () => {
    const chips = [{ width: 60 }, { width: 60 }, { width: 60 }]
    // Every chip fits: no "+N" chip takes room.
    assert.strictEqual(QuotaSummary.chipsThatFit({ chips, room: 400, gap: 4, overflow: 34 }), 3)
    // Two fit beside the chip that names the third.
    assert.strictEqual(QuotaSummary.chipsThatFit({ chips, room: 180, gap: 4, overflow: 34 }), 2)
    // One chip and the "+2" that names the other two fit; a bar too narrow for even that folds them all.
    assert.strictEqual(QuotaSummary.chipsThatFit({ chips, room: 100, gap: 4, overflow: 34 }), 1)
    assert.strictEqual(QuotaSummary.chipsThatFit({ chips, room: 90, gap: 4, overflow: 34 }), 0)
    // Twenty accounts: the bar keeps the first eight, the rest fold into "+12".
    assert.strictEqual(QuotaSummary.chipsThatFit({ chips: Array.from({ length: 20 }, () => ({ width: 60 })), room: 600, gap: 4, overflow: 34 }), 8)
    // A fraction of a pixel is not overflow.
    assert.strictEqual(QuotaSummary.chipsThatFit({ chips: [{ width: 60 }, { width: 60 }], room: 123.6, gap: 4, overflow: 34 }), 2)
    assert.strictEqual(QuotaSummary.chipsThatFit({ chips: [{ width: 60 }, { width: 60 }], room: 123, gap: 4, overflow: 34 }), 1)
  })

  it('calls a quota known only when the bar can say something: a percentage, limit, off or sign in, never an empty word', () => {
    const fresh = { enabled: true, exhausted: false, signedOut: false }
    assert.isTrue(QuotaSummary.hasKnownQuota({ ...fresh, windows: [window('weekly', 28, now + 6 * day)] }, now))
    assert.isTrue(QuotaSummary.hasKnownQuota({ ...fresh, exhausted: true, windows: [window('weekly', 0, now + day)] }, now))
    // An account a person turned off says so, and one that needs action says "sign in".
    assert.isTrue(QuotaSummary.hasKnownQuota({ ...fresh, enabled: false, windows: [] }, now))
    assert.isTrue(QuotaSummary.hasKnownQuota({ ...fresh, signedOut: true, windows: [] }, now))
    // Nothing read yet, and a reading whose windows all reset since: both read nothing.
    assert.isFalse(QuotaSummary.hasKnownQuota({ ...fresh, windows: [] }, now))
    assert.isFalse(QuotaSummary.hasKnownQuota({ ...fresh, windows: [window('weekly', 47, now - hour)] }, now))
  })

  it('lists one window as the hover card says it', () => {
    assert.match(
      QuotaSummary.windowLine(window('Weekly limit', 9, now + 6 * day + 7 * hour), now),
      /^Weekly limit: 91% left · resets in 6d 7h · \S+ \d{2}:\d{2}$/u,
    )
    assert.strictEqual(QuotaSummary.windowLine(window('Monthly limit', 100, null, 'monthly'), now), 'Monthly limit: limit reached')
    assert.match(QuotaSummary.windowLine(window('Session', 20, now), now), /^Session: reset \S+ \d{2}:\d{2}$/u)
  })
})
