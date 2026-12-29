import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { prCockpitPullRequestsFileDiff, PullRequestFileDiffInput, PullRequestFileDiffOutput } from '../../src/contracts/pull-request-file-diff-contract.ts'

const inputJson = Schema.toCodecJson(PullRequestFileDiffInput)
const outputJson = Schema.toCodecJson(PullRequestFileDiffOutput)
const sha = 'b'.repeat(40)
const target = { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 }
const validInput = {
  pullRequest: target,
  shownDiff: { _tag: 'AllChanges', headSha: sha },
  path: 'src/big.ts',
  previousPath: null,
  status: 'modified',
  additions: 20,
  deletions: 3,
}

describe('prCockpit.pullRequests.fileDiff contract', () => {
  it('takes file metadata and either shown diff, and refuses bad paths or counts', () => {
    const decode = Schema.decodeSync(inputJson)
    expect(decode(validInput)).toEqual(validInput)
    expect(decode({ ...validInput, shownDiff: { _tag: 'OneCommit', sha, parentSha: null }, previousPath: 'src/old.ts', status: 'renamed' })).toEqual({
      ...validInput,
      shownDiff: { _tag: 'OneCommit', sha, parentSha: null },
      previousPath: 'src/old.ts',
      status: 'renamed',
    })
    for (const path of ['', '/a.ts', 'a//b.ts', 'a/../b.ts']) {
      expect(() => decode({ ...validInput, path }), path).toThrow()
    }
    expect(() => decode({ ...validInput, additions: -1 })).toThrow()
    expect(() => decode({ ...validInput, shownDiff: { _tag: 'AllChanges', headSha: 'abc' } })).toThrow()
  })

  it('sends a patch string, an unavailable reason or a read failure', () => {
    expect(Schema.decodeSync(outputJson)({ _tag: 'Found', patch: '@@ -1 +1 @@\n-a\n+b' })).toEqual({
      _tag: 'Found',
      patch: '@@ -1 +1 @@\n-a\n+b',
    })
    expect(Schema.decodeSync(outputJson)({ _tag: 'Unavailable', reason: 'no-diff' })).toEqual({ _tag: 'Unavailable', reason: 'no-diff' })
    expect(Schema.decodeSync(outputJson)({ _tag: 'NotFound', message: 'No file' })).toEqual({ _tag: 'NotFound', message: 'No file' })
    expect(prCockpitPullRequestsFileDiff.id).toBe('prCockpit.pullRequests.fileDiff')
  })
})
