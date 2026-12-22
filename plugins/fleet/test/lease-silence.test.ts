import { assert, describe, it } from '@effect/vitest'
import { leaseSilence } from '../src/lease-silence.ts'

const leaseTtlMs = 10_000
const heartbeatMs = 1_000
const everyMs = 2_000

/** Checks a worker last heard at 0, each check `gaps` after the one before, and answers when its lease ran out. */
const expiresAt = (gaps: ReadonlyArray<number>, options: { readonly from?: number; readonly heard?: (now: number) => number } = {}) => {
  const heard = options.heard ?? (() => 0)
  let now = options.from ?? 0
  const silence = leaseSilence({ leaseTtlMs, heartbeatMs, everyMs, now, heardAt: heard(now) })
  for (const gap of gaps) {
    now += gap
    if (silence.read({ now, heardAt: heard(now) }) > leaseTtlMs) return now
  }
  return undefined
}
const each = (gap: number, times: number) => Array.from({ length: times }, () => gap)

describe('the silence a lease counts', () => {
  it('expires a dead worker one check after its lease', () => {
    assert.strictEqual(expiresAt(each(everyMs, 20)), leaseTtlMs + everyMs)
  })

  it('expires a dead worker on a machine whose every other check comes late', () => {
    const stalling = Array.from({ length: 40 }, (_, index) => (index % 2 === 0 ? everyMs : everyMs * 2.5))
    // Six checks of 2 s awake; the 3 s each of the three late ones came late are forgiven.
    assert.strictEqual(expiresAt(stalling), 6 * everyMs + 3 * 3_000)
  })

  it('keeps a worker over a pause of any length, and only over the pause', () => {
    const night = 8 * 3_600_000
    assert.isUndefined(expiresAt([everyMs, night, everyMs, everyMs]))
    assert.strictEqual(expiresAt([everyMs, night, ...each(everyMs, 20)]), night + 5 * everyMs)
  })

  it('gives a worker last heard before the watch began two heartbeats, not another lease', () => {
    assert.strictEqual(expiresAt(each(500, 20), { from: 60_000 }), 60_000 + 2 * heartbeatMs + 500)
  })

  it('never expires a worker that is heard', () => {
    assert.isUndefined(expiresAt(each(everyMs, 100), { heard: now => now - (now % heartbeatMs) }))
  })
})
