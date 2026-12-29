import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { rollupChecksState } from '../../src/domain/checks-rollup.ts'

describe('rollupChecksState', () => {
  it('is failing when any check failed or was cancelled, whatever else ran', () => {
    expect(rollupChecksState(['success', 'pending', 'failure'])).toBe('failing')
    expect(rollupChecksState(['success', 'action-required', 'cancelled'])).toBe('failing')
  })

  it('is pending when nothing failed and a check is still running or waits for an action', () => {
    expect(rollupChecksState(['success', 'pending'])).toBe('pending')
    expect(rollupChecksState(['neutral', 'action-required'])).toBe('pending')
  })

  it('is passing when nothing failed or waits and at least one check succeeded', () => {
    expect(rollupChecksState(['success', 'skipped', 'neutral'])).toBe('passing')
  })

  it('is none when no check ran, or only skipped and neutral ones', () => {
    expect(rollupChecksState([])).toBe('none')
    expect(rollupChecksState(['skipped', 'neutral'])).toBe('none')
  })
})
