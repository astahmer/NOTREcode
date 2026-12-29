import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestFile } from '../support/pull-request-fixtures.ts'
import { initiallyOpenPaths, missingPatchReasonOf, withinPatchLimit } from '../../src/domain/pull-request-files.ts'

describe('withinPatchLimit', () => {
  it('drops the patches that do not fit, keeping each file and its counts', () => {
    const files = [
      makePullRequestFile({ path: 'a', patch: 'x'.repeat(6) }),
      makePullRequestFile({ path: 'b', patch: 'x'.repeat(6), additions: 3 }),
      makePullRequestFile({ path: 'c', patch: 'x'.repeat(4) }),
    ]

    expect(withinPatchLimit(files, 10)).toEqual([files[0], { ...files[1], patch: null }, files[2]])
  })
})

describe('missingPatchReasonOf', () => {
  it('tells a diff too large to carry from a pure move and from a file without text', () => {
    const missing = { patch: null, additions: 0, deletions: 0 }
    expect(missingPatchReasonOf(makePullRequestFile({ ...missing, additions: 9000 }))).toBe('too-large')
    expect(missingPatchReasonOf(makePullRequestFile({ ...missing, status: 'renamed', previousPath: 'old.ts' }))).toBe('moved-unchanged')
    expect(missingPatchReasonOf(makePullRequestFile({ ...missing, path: 'logo.png', status: 'added' }))).toBe('no-text')
  })
})

describe('initiallyOpenPaths', () => {
  it('folds a file too large to read at once, and the files past what one page draws', () => {
    const files = [
      makePullRequestFile({ path: 'lockfile', additions: 401, deletions: 0 }),
      ...['a', 'b', 'c', 'd'].map(path => makePullRequestFile({ path, additions: 200, deletions: 200 })),
      makePullRequestFile({ path: 'small', additions: 10, deletions: 0 }),
    ]

    expect([...initiallyOpenPaths(files)]).toEqual(['a', 'b', 'c', 'small'])
  })
})
