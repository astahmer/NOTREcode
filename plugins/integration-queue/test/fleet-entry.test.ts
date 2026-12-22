import { assert, describe, it } from '@effect/vitest'
import { LandingQueueFiles } from '../src/landing-fleet.ts'

const ledger = [
  '1\t2026-12-08 21:40:00\tl-gamma\tqueued\tby=land-line',
  '2\t2026-12-08 21:44:10\tl-gamma\trunning\tbatch of 1 on mac-1 (lane 1) mode=selected',
  '3\t2026-12-08 21:47:22\tl-gamma\tpushed\t(git batch of 1) 8f3a2c1 gate 3m12s (tests 181 s)',
  '4\t2026-12-08 22:02:00\tl-epsilon\tqueued\tby=lead',
  '5\t2026-12-08 22:03:00\tl-gamma\tqueued\tby=lead',
]
  // Each line ends in its newline, as the ledger writes it: a last line without one is still being appended and is not read.
  .map(line => `${line}\n`)
  .join('')

describe('landing.entry', () => {
  it('answers a queued number with the verdict its attempt settled on', () => {
    const entry = LandingQueueFiles.entryOf({ ledger, n: 1 })
    assert.strictEqual(entry?.bookmark, 'l-gamma')
    assert.strictEqual(entry?.status, 'pushed')
    assert.strictEqual(entry?.by, 'land-line')
    assert.strictEqual(entry?.verdict?.sha, '8f3a2c1')
    assert.strictEqual(entry?.verdict?.gateText, '3m12s')
  })

  it('keeps a later attempt of the same bookmark apart from the earlier verdict', () => {
    const entry = LandingQueueFiles.entryOf({ ledger, n: 5 })
    assert.strictEqual(entry?.status, 'queued')
    assert.strictEqual(entry?.by, 'lead')
    assert.isNull(entry?.verdict)
  })

  it('answers null for a number the ledger never wrote', () => {
    assert.isNull(LandingQueueFiles.entryOf({ ledger, n: 1702 }))
  })
})
