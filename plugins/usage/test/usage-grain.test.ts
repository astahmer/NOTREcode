import { assert, describe, it } from '@effect/vitest'
import { defaultFilters, type UsageFilters, UsageUrl } from '../src/ui/usage-model.ts'

const grain = (over: Partial<UsageFilters>) => UsageUrl.grainOf({ ...defaultFilters, ...over })

describe('the grain a Usage chart draws', () => {
  it.each([
    ['today', { range: 'today' }, 'hour'],
    ['a week', { range: '7d' }, 'day'],
    ['a span of minutes', { range: 'custom', last: '90m' }, 'hour'],
    ['a span of 48 hours', { range: 'custom', last: '48h' }, 'hour'],
    ['a span of 49 hours', { range: 'custom', last: '49h' }, 'day'],
    ['a span of two days', { range: 'custom', last: '2d' }, 'hour'],
    ['a span of three days', { range: 'custom', last: '3d' }, 'day'],
    ['a chosen grain, whatever the range', { range: 'today', grain: 'week' }, 'week'],
  ] as const)('is right for %s', (_, filters, expected) => {
    assert.strictEqual(grain(filters), expected)
  })
})
