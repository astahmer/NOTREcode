import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Schema } from 'effect'
import { CommitSha, PullRequestCommit, newestCommitsFirst } from '../../src/domain/pull-request-commits.ts'

const shaOf = (character: string): string => character.repeat(40)

const commit = (sha: string, committedAt: string): PullRequestCommit =>
  PullRequestCommit.make({
    sha,
    message: `Commit ${sha}`,
    author: 'ada',
    committedAt: DateTime.makeUnsafe(committedAt),
    isMerge: false,
  })

describe('newestCommitsFirst', () => {
  it('reverses GitHub order without changing equal dates or mutating the input', () => {
    const first = commit(shaOf('1'), '2026-12-12T09:00:00Z')
    const second = commit(shaOf('2'), '2026-12-12T09:00:00Z')
    const third = commit(shaOf('3'), '2026-12-12T09:00:00Z')
    const commits = [first, second, third]

    expect(newestCommitsFirst(commits).map(({ sha }) => sha)).toEqual([third.sha, second.sha, first.sha])
    expect(commits.map(({ sha }) => sha)).toEqual([first.sha, second.sha, third.sha])
  })

  it('keeps GitHub branch order when committed dates run backwards', () => {
    const olderOnBranch = commit(shaOf('1'), '2026-12-20T09:00:00Z')
    const newerOnBranch = commit(shaOf('2'), '2026-12-10T09:00:00Z')

    expect(newestCommitsFirst([olderOnBranch, newerOnBranch]).map(({ sha }) => sha)).toEqual([newerOnBranch.sha, olderOnBranch.sha])
  })
})

describe('CommitSha', () => {
  it('takes 40 to 64 lowercase hexadecimal characters only', () => {
    const decode = Schema.decodeUnknownSync(CommitSha)
    expect(decode(shaOf('a'))).toBe(shaOf('a'))
    expect(decode('0123456789abcdef'.repeat(4))).toBe('0123456789abcdef'.repeat(4))
    for (const invalid of ['a'.repeat(39), 'a'.repeat(65), 'A'.repeat(40), 'g'.repeat(40), '']) {
      expect(() => decode(invalid)).toThrow()
    }
  })
})
