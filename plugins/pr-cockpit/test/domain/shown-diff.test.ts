import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { commitsOfShownDiff } from '../../src/domain/shown-diff.ts'

describe('commitsOfShownDiff', () => {
  it('names the head as the new side for all changes and leaves the old side unknown', () => {
    expect(commitsOfShownDiff({ _tag: 'AllChanges', headSha: 'a'.repeat(40) })).toEqual({ newSide: 'a'.repeat(40), oldSide: null })
    expect(commitsOfShownDiff({ _tag: 'AllChanges', headSha: null })).toEqual({ newSide: null, oldSide: null })
  })

  it('names the commit and its first parent for one commit, and no old side for a root commit', () => {
    expect(commitsOfShownDiff({ _tag: 'OneCommit', sha: 'b'.repeat(40), parentSha: 'a'.repeat(40) })).toEqual({
      newSide: 'b'.repeat(40),
      oldSide: 'a'.repeat(40),
    })
    expect(commitsOfShownDiff({ _tag: 'OneCommit', sha: 'b'.repeat(40), parentSha: null })).toEqual({
      newSide: 'b'.repeat(40),
      oldSide: null,
    })
  })
})
