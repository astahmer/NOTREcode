import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Schema } from 'effect'
import { makePullRequestActivity } from '../support/pull-request-fixtures.ts'
import { prCockpitPullRequestsActivity, PullRequestActivityInput, PullRequestActivityOutput } from '../../src/contracts/pull-request-activity-contract.ts'

const decodeInput = Schema.decodeUnknownSync(Schema.toCodecJson(PullRequestActivityInput))

describe('prCockpit.pullRequests.activity contract', () => {
  it('takes a pull request target without depth, or a depth from 1 to 20', () => {
    const target = { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 }

    expect(decodeInput(target)).toEqual(target)
    expect(decodeInput({ ...target, depth: 1 })).toEqual({ ...target, depth: 1 })
    expect(decodeInput({ ...target, depth: 20 })).toEqual({ ...target, depth: 20 })
    expect(() => decodeInput({ ...target, depth: 0 })).toThrow()
    expect(() => decodeInput({ ...target, depth: 21 })).toThrow()
    expect(() => decodeInput({ ...target, depth: 1.5 })).toThrow()
    expect(() => decodeInput({ ...target, depth: '2' })).toThrow()
    expect(prCockpitPullRequestsActivity.input).toBe(PullRequestActivityInput)
  })

  it('round-trips the activity with its totals and truncation flags as plain JSON', () => {
    const found: PullRequestActivityOutput = {
      _tag: 'Found',
      activity: makePullRequestActivity({
        truncated: true,
        commentsTruncated: true,
        threadsTruncated: true,
        reviewsTruncated: true,
        commentsTotalCount: 412,
        reviewsTotalCount: 31,
        threadsTotalCount: 250,
      }),
      fetchedAt: DateTime.makeUnsafe('2026-12-13T11:00:00Z'),
    }
    const codec = Schema.toCodecJson(PullRequestActivityOutput)
    const wire: unknown = structuredClone(Schema.encodeSync(codec)(found))

    expect(wire).toMatchObject({
      _tag: 'Found',
      activity: {
        truncated: true,
        commentsTruncated: true,
        threadsTruncated: true,
        reviewsTruncated: true,
        commentsTotalCount: 412,
        reviewsTotalCount: 31,
        threadsTotalCount: 250,
      },
      fetchedAt: '2026-12-13T11:00:00.000Z',
    })
    expect(Schema.decodeUnknownSync(codec)(wire)).toEqual(found)
  })
})
