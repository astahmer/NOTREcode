import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import {
  DESCRIPTION_PARSED_CACHE_LIMIT,
  parsedDescriptionCacheSize,
  parsedDescriptionOf,
} from '../../../src/ui/pull-request-detail/description-parsed-cache.ts'

describe('description Markdown cache', () => {
  it('keeps a small fixed number of parsed descriptions and reuses the recent ones', () => {
    expect(DESCRIPTION_PARSED_CACHE_LIMIT).toBeGreaterThan(0)
    expect(DESCRIPTION_PARSED_CACHE_LIMIT).toBeLessThanOrEqual(16)

    const first = parsedDescriptionOf('- [ ] First cached description\n')
    expect(parsedDescriptionOf('- [ ] First cached description\n')).toBe(first)
    for (let index = 0; index < DESCRIPTION_PARSED_CACHE_LIMIT + 4; index += 1) {
      parsedDescriptionOf(`- [ ] Description ${index}\n`)
      expect(parsedDescriptionCacheSize()).toBeLessThanOrEqual(DESCRIPTION_PARSED_CACHE_LIMIT)
    }
    expect(parsedDescriptionOf('- [ ] First cached description\n')).not.toBe(first)
    expect(parsedDescriptionCacheSize()).toBeLessThanOrEqual(DESCRIPTION_PARSED_CACHE_LIMIT)
  })
})
