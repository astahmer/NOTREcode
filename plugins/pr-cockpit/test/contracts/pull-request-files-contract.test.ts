import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Schema } from 'effect'
import { prCockpitPullRequestsFiles, PullRequestFilesInput, PullRequestFilesOutput } from '../../src/contracts/pull-request-files-contract.ts'

const inputJson = Schema.toCodecJson(PullRequestFilesInput)
const outputJson = Schema.toCodecJson(PullRequestFilesOutput)
const target = { host: 'github.com', repository: 'octo-org/octo-repo', number: 7 }
const head = 'b'.repeat(40)

describe('prCockpit.pullRequests.files contract', () => {
  it('takes a later page only with its expected head, within 1 to 30', () => {
    const decode = Schema.decodeSync(inputJson)
    expect(decode(target)).toEqual(target)
    expect(decode({ ...target, page: 4, expectedHeadSha: head })).toEqual({ ...target, page: 4, expectedHeadSha: head })
    expect(() => decode({ ...target, page: 4 })).toThrow()
    expect(() => decode({ ...target, page: 0, expectedHeadSha: head })).toThrow()
    expect(() => decode({ ...target, page: 31, expectedHeadSha: head })).toThrow()
    expect(() => decode({ ...target, page: 30, expectedHeadSha: '' })).toThrow()
  })

  it('carries a found page or HeadMoved, and its read failures', () => {
    const encode = Schema.encodeSync(outputJson)
    expect(
      encode({
        _tag: 'Found',
        files: { files: [], truncated: true, headSha: head },
        fetchedAt: DateTime.makeUnsafe('2026-12-26T10:00:00.000Z'),
      }),
    ).toMatchObject({ _tag: 'Found', files: { files: [], truncated: true, headSha: head } })
    expect(Schema.decodeSync(outputJson)({ _tag: 'HeadMoved', headSha: head, fetchedAt: '2026-12-26T10:00:00.000Z' })).toMatchObject({
      _tag: 'HeadMoved',
      headSha: head,
    })
    expect(Schema.decodeSync(outputJson)({ _tag: 'NotFound', message: 'gone' })).toEqual({ _tag: 'NotFound', message: 'gone' })
    expect(prCockpitPullRequestsFiles.id).toBe('prCockpit.pullRequests.files')
  })
})
