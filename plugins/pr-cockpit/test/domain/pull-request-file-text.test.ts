import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { decodeFileText, FILE_TEXT_BYTE_LIMIT, fileTextRevisionOf } from '../../src/domain/pull-request-file-text.ts'

describe('pull request file text', () => {
  it('reads the new side of either kind of shown diff', () => {
    const sha = 'b'.repeat(40)
    expect(fileTextRevisionOf({ _tag: 'AllChanges', headSha: sha })).toBe(sha)
    expect(fileTextRevisionOf({ _tag: 'AllChanges', headSha: null })).toBeNull()
    expect(fileTextRevisionOf({ _tag: 'OneCommit', sha, parentSha: null })).toBe(sha)
  })

  it('decodes UTF-8 text, refuses invalid bytes, and refuses more than 1 MB', () => {
    expect(decodeFileText(new TextEncoder().encode('line one\r\nline two\n'))).toEqual({
      _tag: 'Found',
      text: 'line one\r\nline two\n',
    })
    expect(decodeFileText(new Uint8Array([0xff, 0xfe]))).toEqual({ _tag: 'Unavailable', reason: 'not-text' })
    expect(decodeFileText(new Uint8Array(FILE_TEXT_BYTE_LIMIT))).toEqual({ _tag: 'Found', text: '\0'.repeat(FILE_TEXT_BYTE_LIMIT) })
    expect(decodeFileText(new Uint8Array(FILE_TEXT_BYTE_LIMIT + 1))).toEqual({ _tag: 'Unavailable', reason: 'too-large' })
  })
})
