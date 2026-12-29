import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import { ForgeHost } from '../../src/domain/forge-repository.ts'
import { allowsBackgroundRead, ForgeRateLimit } from '../../src/domain/forge-rate-limit.ts'

const rateLimit = (remaining: number) =>
  ForgeRateLimit.make({ host: ForgeHost.make('github.com'), resource: 'graphql', limit: 5000, remaining, resetAt: DateTime.makeUnsafe('2026-12-13T12:00:00Z') })

const beforeReset = DateTime.makeUnsafe('2026-12-13T11:30:00Z')

describe('allowsBackgroundRead', () => {
  it('allows background reads while at least 10% of the budget remains', () => {
    expect(allowsBackgroundRead(rateLimit(500), beforeReset)).toBe(true)
    expect(allowsBackgroundRead(rateLimit(4000), beforeReset)).toBe(true)
  })

  it('stops background reads once under 10% remains, until the budget resets', () => {
    expect(allowsBackgroundRead(rateLimit(499), beforeReset)).toBe(false)
    expect(allowsBackgroundRead(rateLimit(0), DateTime.makeUnsafe('2026-12-13T12:00:00Z'))).toBe(true)
  })
})
