import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { changedImagePlanOf, isGitLfsPointer, isImagePath } from '../../src/domain/pull-request-image.ts'

const sha = (character: string) => character.repeat(40)
const text = (value: string) => new TextEncoder().encode(value)

describe('isImagePath', () => {
  it('recognizes the image extensions, whatever their case, and nothing else', () => {
    for (const path of ['a.png', 'dir/b.JPG', 'c.jpeg', 'd.gif', 'e.webp', 'f.avif', 'g.svg', 'deep/dir/h.PnG']) {
      expect(isImagePath(path), path).toBe(true)
    }
    for (const path of ['a.png.txt', 'dir.png/file.ts', 'notes.md', '', 'svg']) {
      expect(isImagePath(path), path).toBe(false)
    }
  })
})

describe('isGitLfsPointer', () => {
  const valid = 'version https://git-lfs.github.com/spec/v1\noid sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nsize 1234\n'

  it('recognizes a basic pointer with LF or CRLF and one without a final newline', () => {
    expect(isGitLfsPointer(text(valid))).toBe(true)
    expect(isGitLfsPointer(text(valid.replaceAll('\n', '\r\n')))).toBe(true)
    expect(isGitLfsPointer(text(valid.trimEnd()))).toBe(true)
  })

  it('refuses text missing a line or with another format', () => {
    expect(isGitLfsPointer(text('version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 1\n'))).toBe(false)
    expect(
      isGitLfsPointer(text('version https://git-lfs.github.com/spec/v1\noid sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n')),
    ).toBe(false)
    expect(isGitLfsPointer(text(`${valid}extra\n`))).toBe(false)
    expect(
      isGitLfsPointer(text('version https://example.com/spec/v1\noid sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nsize 1\n')),
    ).toBe(false)
    expect(isGitLfsPointer(new Uint8Array([0xff, 0xfe]))).toBe(false)
    expect(isGitLfsPointer(new Uint8Array())).toBe(false)
  })
})

describe('changedImagePlanOf', () => {
  const all = { _tag: 'AllChanges', headSha: sha('b') } as const
  const one = { _tag: 'OneCommit', sha: sha('b'), parentSha: sha('a') } as const

  it('lets the status decide the sides, and reads a rename at its previous path on the old side', () => {
    expect(changedImagePlanOf({ shownDiff: all, path: 'a.png', previousPath: null, status: 'added' })).toEqual({
      _tag: 'Planned',
      beforePath: 'a.png',
      afterPath: 'a.png',
      before: { _tag: 'Absent' },
      after: { _tag: 'Commit', sha: sha('b') },
    })
    expect(changedImagePlanOf({ shownDiff: all, path: 'a.png', previousPath: null, status: 'removed' })).toEqual({
      _tag: 'Planned',
      beforePath: 'a.png',
      afterPath: 'a.png',
      before: { _tag: 'MergeBase', headSha: sha('b') },
      after: { _tag: 'Absent' },
    })
    expect(changedImagePlanOf({ shownDiff: all, path: 'new.png', previousPath: 'old.png', status: 'renamed' })).toEqual({
      _tag: 'Planned',
      beforePath: 'old.png',
      afterPath: 'new.png',
      before: { _tag: 'MergeBase', headSha: sha('b') },
      after: { _tag: 'Commit', sha: sha('b') },
    })
  })

  it('reads one commit against its parent, and has no before for a root commit', () => {
    expect(changedImagePlanOf({ shownDiff: one, path: 'a.png', previousPath: null, status: 'modified' })).toEqual({
      _tag: 'Planned',
      beforePath: 'a.png',
      afterPath: 'a.png',
      before: { _tag: 'Commit', sha: sha('a') },
      after: { _tag: 'Commit', sha: sha('b') },
    })
    expect(
      changedImagePlanOf({ shownDiff: { _tag: 'OneCommit', sha: sha('b'), parentSha: null }, path: 'a.png', previousPath: null, status: 'modified' }),
    ).toEqual({
      _tag: 'Planned',
      beforePath: 'a.png',
      afterPath: 'a.png',
      before: { _tag: 'Absent' },
      after: { _tag: 'Commit', sha: sha('b') },
    })
  })

  it('says there is no revision when all changes name no head, and refuses a bad path or revision', () => {
    expect(changedImagePlanOf({ shownDiff: { _tag: 'AllChanges', headSha: null }, path: 'a.png', previousPath: null, status: 'modified' })).toEqual({
      _tag: 'Planned',
      beforePath: 'a.png',
      afterPath: 'a.png',
      before: { _tag: 'NoRevision' },
      after: { _tag: 'NoRevision' },
    })
    for (const path of ['', '/a.png', 'a.png/', 'a//b.png', './a.png', 'a/../b.png', 'a/./b.png']) {
      expect(changedImagePlanOf({ shownDiff: all, path, previousPath: null, status: 'modified' }), path).toEqual({ _tag: 'MalformedPathOrRevision' })
    }
    expect(changedImagePlanOf({ shownDiff: all, path: 'a.png', previousPath: '../a.png', status: 'renamed' })).toEqual({ _tag: 'MalformedPathOrRevision' })
    expect(changedImagePlanOf({ shownDiff: { _tag: 'AllChanges', headSha: 'abc' }, path: 'a.png', previousPath: null, status: 'modified' })).toEqual({
      _tag: 'MalformedPathOrRevision',
    })
    expect(
      changedImagePlanOf({ shownDiff: { _tag: 'OneCommit', sha: 'abc', parentSha: null }, path: 'a.png', previousPath: null, status: 'modified' }),
    ).toEqual({ _tag: 'MalformedPathOrRevision' })
    expect(
      changedImagePlanOf({ shownDiff: { _tag: 'OneCommit', sha: sha('b'), parentSha: 'abc' }, path: 'a.png', previousPath: null, status: 'modified' }),
    ).toEqual({ _tag: 'MalformedPathOrRevision' })
  })
})
