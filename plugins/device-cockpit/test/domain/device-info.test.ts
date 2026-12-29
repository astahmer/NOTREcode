import { describe, expect, it } from '@effect/vitest'
import { newestDeviceEventLog } from '../../src/domain/device-info.ts'

describe('device event log', () => {
  it('keeps only the newest 100 entries', () => {
    const entries = Array.from({ length: 101 }, (_, index) => ({ at: index, summary: `event ${index}` }))
    const kept = newestDeviceEventLog(entries)
    expect(kept.entries).toHaveLength(100)
    expect(kept.entries[0]?.at).toBe(1)
    expect(kept.entries.at(-1)?.at).toBe(100)
  })
})
