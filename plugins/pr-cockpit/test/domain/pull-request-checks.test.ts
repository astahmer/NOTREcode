import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestCheck } from '../support/pull-request-fixtures.ts'
import { countChecksByStanding, makePullRequestChecks, sortChecksFailingFirst } from '../../src/domain/pull-request-checks.ts'

const names = (checks: ReadonlyArray<{ readonly name: string }>) => checks.map(check => check.name)

describe('makePullRequestChecks', () => {
  it('rolls the checks up with the domain rule, so the rollup always agrees with the list', () => {
    const checks = [makePullRequestCheck({ name: 'test', status: 'success' }), makePullRequestCheck({ name: 'lint', status: 'pending' })]

    expect(makePullRequestChecks('abc123', checks)).toEqual({ headSha: 'abc123', checks, rollup: 'pending' })
    expect(makePullRequestChecks('abc123', []).rollup).toBe('none')
  })
})

describe('sortChecksFailingFirst', () => {
  it('puts failed and cancelled checks first, then those waiting, then the rest, required ones first within each', () => {
    const sorted = sortChecksFailingFirst([
      makePullRequestCheck({ name: 'docs', status: 'skipped' }),
      makePullRequestCheck({ name: 'build', status: 'success' }),
      makePullRequestCheck({ name: 'deploy', status: 'action-required' }),
      makePullRequestCheck({ name: 'e2e', status: 'cancelled' }),
      makePullRequestCheck({ name: 'lint', status: 'pending' }),
      makePullRequestCheck({ name: 'unit', status: 'failure' }),
      makePullRequestCheck({ name: 'types', status: 'failure', isRequired: true }),
      makePullRequestCheck({ name: 'labels', status: 'neutral' }),
    ])

    expect(names(sorted)).toEqual(['types', 'unit', 'e2e', 'deploy', 'lint', 'build', 'labels', 'docs'])
  })

  it('orders checks of one standing by workflow then name, so the order never depends on the forge’s', () => {
    const sorted = sortChecksFailingFirst([
      makePullRequestCheck({ name: 'test', workflow: 'Check' }),
      makePullRequestCheck({ name: 'build', workflow: 'Check' }),
      makePullRequestCheck({ name: 'publish', workflow: 'Bundle' }),
    ])

    expect(names(sorted)).toEqual(['publish', 'build', 'test'])
  })
})

describe('countChecksByStanding', () => {
  it('counts failing, waiting, passing and skipped checks, neutral ones with the skipped', () => {
    const counts = countChecksByStanding([
      makePullRequestCheck({ status: 'failure' }),
      makePullRequestCheck({ status: 'cancelled' }),
      makePullRequestCheck({ status: 'pending' }),
      makePullRequestCheck({ status: 'action-required' }),
      makePullRequestCheck({ status: 'success' }),
      makePullRequestCheck({ status: 'neutral' }),
      makePullRequestCheck({ status: 'skipped' }),
    ])

    expect(counts).toEqual({ failing: 2, waiting: 2, passing: 1, skipped: 2 })
  })
})
