import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { verdictFreshnessOf } from '../../src/domain/verdict-freshness.ts'

const head = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const older = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'

describe('verdictFreshnessOf', () => {
  it('calls a verdict current only on the head commit itself', () => {
    for (const state of ['approved', 'changes-requested'] as const) {
      expect(verdictFreshnessOf({ state, commitSha: head }, head)).toBe('current')
      expect(verdictFreshnessOf({ state, commitSha: older }, head)).toBe('before-latest-commits')
      expect(verdictFreshnessOf({ state, commitSha: null }, head)).toBe('before-latest-commits')
    }
  })

  it('claims nothing while the head is unknown', () => {
    expect(verdictFreshnessOf({ state: 'approved', commitSha: head }, null)).toBe('unknown-head')
    expect(verdictFreshnessOf({ state: 'approved', commitSha: null }, null)).toBe('unknown-head')
    expect(verdictFreshnessOf({ state: 'approved', commitSha: '' }, '')).toBe('unknown-head')
  })

  it('says nothing of what is no verdict', () => {
    for (const state of ['commented', 'dismissed', 'pending-request'] as const) {
      expect(verdictFreshnessOf({ state, commitSha: older }, head)).toBeNull()
    }
  })
})
