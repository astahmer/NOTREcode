import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import {
  prCockpitPullRequestsCommitFiles,
  PullRequestCommitFilesInput,
  PullRequestCommitFilesOutput,
} from '../../src/contracts/pull-request-commits-contract.ts'

const inputJson = Schema.toCodecJson(PullRequestCommitFilesInput)
const outputJson = Schema.toCodecJson(PullRequestCommitFilesOutput)
const target = { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 }
const sha = 'b'.repeat(40)

describe('prCockpit.pullRequests.commitFiles contract', () => {
  it('takes a later page of commit files within 1 to 30 without another head', () => {
    const decode = Schema.decodeSync(inputJson)
    expect(decode({ pullRequest: target, sha })).toEqual({ pullRequest: target, sha })
    expect(decode({ pullRequest: target, sha, page: 4 })).toEqual({ pullRequest: target, sha, page: 4 })
    expect(() => decode({ pullRequest: target, sha: 'abc' })).toThrow()
    expect(() => decode({ pullRequest: target, sha, page: 0 })).toThrow()
    expect(() => decode({ pullRequest: target, sha, page: 31 })).toThrow()
  })

  it('carries commit files with whether more remain, and commit not found', () => {
    const decode = Schema.decodeSync(outputJson)
    const found = decode({
      _tag: 'Found',
      commitFiles: { sha, parentSha: null, isMerge: false, files: [], truncated: true },
      fetchedAt: '2026-12-26T10:00:00.000Z',
    })
    expect(found).toMatchObject({ _tag: 'Found', commitFiles: { sha, files: [], truncated: true } })
    expect(decode({ _tag: 'CommitNotFound', message: 'no commit' })).toEqual({ _tag: 'CommitNotFound', message: 'no commit' })
    expect(prCockpitPullRequestsCommitFiles.id).toBe('prCockpit.pullRequests.commitFiles')
  })
})
