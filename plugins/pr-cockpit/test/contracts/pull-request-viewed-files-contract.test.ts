import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import {
  prCockpitPullRequestsViewedFiles,
  PullRequestViewedFilesInput,
  PullRequestViewedFilesOutput,
} from '../../src/contracts/pull-request-viewed-files-contract.ts'

const inputJson = Schema.toCodecJson(PullRequestViewedFilesInput)
const outputJson = Schema.toCodecJson(PullRequestViewedFilesOutput)
const target = { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 }
const head = 'b'.repeat(40)

describe('prCockpit.pullRequests.viewedFiles contract', () => {
  it('takes an optional after cursor or null beside afterWrite', () => {
    const decode = Schema.decodeSync(inputJson)
    expect(decode({ ...target, afterWrite: 0 })).toEqual({ ...target, afterWrite: 0 })
    expect(decode({ ...target, afterWrite: 2, after: null })).toEqual({ ...target, afterWrite: 2, after: null })
    expect(decode({ ...target, afterWrite: 2, after: 'cursor-3' })).toEqual({ ...target, afterWrite: 2, after: 'cursor-3' })
    expect(() => decode({ ...target })).toThrow()
  })

  it('carries states, truncated and an optional nextCursor', () => {
    const decode = Schema.decodeSync(outputJson)
    const page = decode({
      _tag: 'Found',
      viewedFiles: { headSha: head, states: { 'src/a.ts': 'viewed' }, truncated: true, nextCursor: 'cursor-4' },
      fetchedAt: '2026-12-26T10:00:00.000Z',
    })
    expect(page).toMatchObject({ _tag: 'Found', viewedFiles: { headSha: head, truncated: true, nextCursor: 'cursor-4' } })
    const last = decode({
      _tag: 'Found',
      viewedFiles: { headSha: head, states: {}, truncated: false },
      fetchedAt: '2026-12-26T10:00:00.000Z',
    })
    expect(last).toMatchObject({ _tag: 'Found', viewedFiles: { truncated: false } })
    expect(prCockpitPullRequestsViewedFiles.id).toBe('prCockpit.pullRequests.viewedFiles')
  })
})
