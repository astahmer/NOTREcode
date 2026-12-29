import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Schema } from 'effect'
import { makePullRequestCheck, makePullRequestDetail } from '../support/pull-request-fixtures.ts'
import { makePullRequestChecks } from '../../src/domain/pull-request-checks.ts'
import { PullRequestChecksOutput, prCockpitPullRequestsChecks } from '../../src/contracts/pull-request-checks-contract.ts'
import { PullRequestDetailOutput, prCockpitPullRequestsDetail } from '../../src/contracts/pull-request-detail-contract.ts'
import { PullRequestInvalidateInput, RefetchSignal } from '../../src/contracts/pull-request-refresh-contracts.ts'
import type { PullRequestChecksOutput as PullRequestChecksOutputType } from '../../src/contracts/pull-request-checks-contract.ts'
import type { PullRequestDetailOutput as PullRequestDetailOutputType } from '../../src/contracts/pull-request-detail-contract.ts'

// The kernel encodes every operation's input and output with `Schema.toCodecJson` (`Codecs.json` in packages/kernel).
const roundTrip = <A>(schema: Schema.Codec<A, unknown>, value: A) => {
  const json = Schema.toCodecJson(schema)
  const text = JSON.stringify(Schema.encodeSync(json)(value))
  const wire: unknown = JSON.parse(text)
  return { wire, back: Schema.decodeUnknownSync(json)(wire) }
}

describe('prCockpit.pullRequests.detail and .checks contracts', () => {
  it('takes a pull request as host, owner/name and number, and refuses anything else before the server runs', () => {
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(prCockpitPullRequestsDetail.input))
    expect(decode({ host: 'github.com', repository: 'octo-org/octo-repo', number: 7 })).toEqual({
      host: 'github.com',
      repository: 'octo-org/octo-repo',
      number: 7,
    })
    expect(() => decode({ host: 'github.com', repository: 'octo-repo', number: 7 })).toThrow()
    expect(() => decode({ host: 'GitHub.com', repository: 'octo-org/octo-repo', number: 7 })).toThrow()
    expect(prCockpitPullRequestsChecks.input).toBe(prCockpitPullRequestsDetail.input)
  })

  it('sends a detail as plain JSON, dates as ISO strings, and reads it back unchanged', () => {
    const found: PullRequestDetailOutputType = {
      _tag: 'Found',
      detail: makePullRequestDetail({
        number: 7,
        state: 'merged',
        mergedAt: '2026-12-12T10:00:00Z',
        reviewers: [{ login: 'ada', kind: 'person', state: 'approved', commitSha: null }],
      }),
      forgeName: 'GitHub',
      capabilities: { actions: ['merge'], mergeMethods: ['squash'] },
      fetchedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z'),
    }

    const { wire, back } = roundTrip(PullRequestDetailOutput, found)

    expect(wire).toMatchObject({
      _tag: 'Found',
      detail: { number: 7, mergedAt: '2026-12-12T10:00:00.000Z', closedAt: null },
      fetchedAt: '2026-12-13T11:00:00.000Z',
    })
    expect(back).toEqual(found)
  })

  it('sends checks and every failure outcome as plain JSON and reads them back unchanged', () => {
    const found: PullRequestChecksOutputType = {
      _tag: 'Found',
      checks: makePullRequestChecks('abc', [makePullRequestCheck({ completedAt: null })]),
      fetchedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z'),
    }
    const notFound: PullRequestChecksOutputType = { _tag: 'NotFound', message: 'GitHub shows no pull request github.com/octo-org/octo-repo#7' }

    expect(roundTrip(PullRequestChecksOutput, found).back).toEqual(found)
    expect(roundTrip(PullRequestChecksOutput, notFound).back).toEqual(notFound)
  })

  it('refreshes everything with an empty input, or one pull request, and signals which', () => {
    const decodeInput = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestInvalidateInput))
    expect(decodeInput({})).toEqual({})
    expect(decodeInput({ pullRequest: { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 } })).toMatchObject({ pullRequest: { number: 7 } })

    const decodeSignal = Schema.decodeUnknownSync(Schema.toCodecJson(RefetchSignal))
    expect(decodeSignal({ reason: 'invalidated', at: '2026-12-13T11:00:00.000Z' })).not.toHaveProperty('pullRequest')
    expect(
      decodeSignal({ reason: 'pull-request-changed', at: '2026-12-13T11:00:00.000Z', pullRequest: { host: 'github.com', repository: 'a/b', number: 1 } }),
    ).toMatchObject({
      reason: 'pull-request-changed',
    })
  })
})
