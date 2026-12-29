import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { describeRelativeAge } from '../../../src/ui/components/relative-time.ts'

const now = Date.UTC(2026, 11, 13, 12, 0, 0)
const minutes = (count: number) => now - count * 60_000

describe('describeRelativeAge', () => {
  it('says how long ago, short for the row and in words for a screen reader', () => {
    expect(describeRelativeAge(now - 20_000, now)).toEqual({ short: 'now', spoken: 'just now' })
    expect(describeRelativeAge(minutes(1), now)).toEqual({ short: '1m', spoken: '1 minute ago' })
    expect(describeRelativeAge(minutes(45), now)).toEqual({ short: '45m', spoken: '45 minutes ago' })
    expect(describeRelativeAge(minutes(60), now)).toEqual({ short: '1h', spoken: '1 hour ago' })
    expect(describeRelativeAge(minutes(60 * 23), now)).toEqual({ short: '23h', spoken: '23 hours ago' })
    expect(describeRelativeAge(minutes(60 * 24 * 2), now)).toEqual({ short: '2d', spoken: '2 days ago' })
  })

  it('names the day past a week, with the year once it is not the current one', () => {
    expect(describeRelativeAge(Date.UTC(2026, 10, 2, 12, 0, 0), now)).toEqual({ short: 'Nov 2', spoken: 'on Nov 2' })
    expect(describeRelativeAge(Date.UTC(2025, 2, 14, 12, 0, 0), now)).toEqual({ short: 'Mar 14, 2025', spoken: 'on Mar 14, 2025' })
  })

  it('reads a time ahead of the reference, a clock that runs fast, as now', () => {
    expect(describeRelativeAge(now + 90_000, now)).toEqual({ short: 'now', spoken: 'just now' })
  })
})
