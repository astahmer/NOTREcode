import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import {
  ChangedImageShownDiff,
  prCockpitPullRequestsChangedImage,
  PullRequestChangedImageInput,
  PullRequestChangedImageOutput,
} from '../../src/contracts/pull-request-image-contract.ts'

const inputJson = Schema.toCodecJson(PullRequestChangedImageInput)
const outputJson = Schema.toCodecJson(PullRequestChangedImageOutput)
const sha = 'b'.repeat(40)
const target = { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 }

const validInput = {
  pullRequest: target,
  shownDiff: { _tag: 'AllChanges', headSha: sha },
  path: 'assets/my photo #1?v=2 café.png',
  previousPath: null,
  status: 'added',
}

describe('prCockpit.pullRequests.changedImage contract', () => {
  it('takes a path with spaces, #, ?, accents and a full commit, and refuses a bad path or revision before the server runs', () => {
    const decode = Schema.decodeSync(inputJson)
    expect(decode(validInput)).toEqual(validInput)
    for (const path of ['', '/a.png', 'a.png/', 'a//b.png', './a.png', 'a/../b.png']) {
      expect(() => decode({ ...validInput, path }), path).toThrow()
    }
    expect(() => decode({ ...validInput, previousPath: 'old/./a.png', status: 'renamed' })).toThrow()
    expect(() => decode({ ...validInput, shownDiff: { _tag: 'AllChanges', headSha: 'abc' } })).toThrow()
    expect(() => decode({ ...validInput, shownDiff: { _tag: 'OneCommit', sha: 'abc', parentSha: null } })).toThrow()
    expect(Schema.decodeSync(Schema.toCodecJson(ChangedImageShownDiff))({ _tag: 'OneCommit', sha, parentSha: null })).toEqual({
      _tag: 'OneCommit',
      sha,
      parentSha: null,
    })
  })

  it('sends bytes as base64 with their media type and byte size, and each side as image, absent or unavailable', () => {
    const value = {
      _tag: 'Found',
      before: { _tag: 'Unavailable', reason: 'merge-base' },
      after: { _tag: 'Image', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]), byteSize: 3 },
    } as const
    const encoded = Schema.encodeSync(outputJson)(value)
    expect(encoded).toEqual({
      _tag: 'Found',
      before: { _tag: 'Unavailable', reason: 'merge-base' },
      after: { _tag: 'Image', mediaType: 'image/png', bytes: 'AQID', byteSize: 3 },
    })
    expect(Schema.decodeSync(outputJson)(encoded)).toEqual(value)
    expect(prCockpitPullRequestsChangedImage.id).toBe('prCockpit.pullRequests.changedImage')
  })
})
