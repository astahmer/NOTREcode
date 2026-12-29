import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { prCockpitPullRequestsFileText, PullRequestFileTextInput, PullRequestFileTextOutput } from '../../src/contracts/pull-request-file-text-contract.ts'

const inputJson = Schema.toCodecJson(PullRequestFileTextInput)
const outputJson = Schema.toCodecJson(PullRequestFileTextOutput)
const sha = 'b'.repeat(40)
const target = { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 }

const validInput = {
  pullRequest: target,
  shownDiff: { _tag: 'AllChanges', headSha: sha },
  path: 'src/queue.ts',
}

describe('prCockpit.pullRequests.fileText contract', () => {
  it('takes a repository path and a full commit on either kind of shown diff, and refuses bad paths or revisions', () => {
    const decode = Schema.decodeSync(inputJson)
    expect(decode(validInput)).toEqual(validInput)
    expect(decode({ ...validInput, shownDiff: { _tag: 'OneCommit', sha, parentSha: null } })).toEqual({
      ...validInput,
      shownDiff: { _tag: 'OneCommit', sha, parentSha: null },
    })
    for (const path of ['', '/a.ts', 'a.ts/', 'a//b.ts', './a.ts', 'a/../b.ts']) {
      expect(() => decode({ ...validInput, path }), path).toThrow()
    }
    expect(() => decode({ ...validInput, shownDiff: { _tag: 'AllChanges', headSha: 'abc' } })).toThrow()
    expect(() => decode({ ...validInput, shownDiff: { _tag: 'OneCommit', sha: 'abc', parentSha: null } })).toThrow()
  })

  it('sends text as a string or an unavailable reason and a read failure', () => {
    expect(Schema.encodeSync(outputJson)({ _tag: 'Found', text: 'line one\nline two' })).toEqual({
      _tag: 'Found',
      text: 'line one\nline two',
    })
    expect(Schema.decodeSync(outputJson)({ _tag: 'Unavailable', reason: 'not-text' })).toEqual({
      _tag: 'Unavailable',
      reason: 'not-text',
    })
    expect(Schema.decodeSync(outputJson)({ _tag: 'NotFound', message: 'No file' })).toEqual({
      _tag: 'NotFound',
      message: 'No file',
    })
    expect(prCockpitPullRequestsFileText.id).toBe('prCockpit.pullRequests.fileText')
  })
})
