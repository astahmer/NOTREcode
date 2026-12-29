import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { makePullRequestListEntry, makeRepositoryRef } from '../support/pull-request-fixtures.ts'
import {
  PullRequestTarget,
  pullRequestTargetKey,
  pullRequestTargetOf,
  repositoryOfTarget,
  samePullRequestTarget,
} from '../../src/domain/pull-request-target.ts'

const decodeTarget = Schema.decodeUnknownSync(PullRequestTarget)

describe('PullRequestTarget', () => {
  it('names a pull request by host, owner/name and number, and refuses a repository that is not owner/name', () => {
    expect(decodeTarget({ host: 'github.com', repository: 'octo-org/octo-repo', number: 7 })).toEqual({
      host: 'github.com',
      repository: 'octo-org/octo-repo',
      number: 7,
    })
    expect(() => decodeTarget({ host: 'github.com', repository: 'octo-repo', number: 7 })).toThrow()
    expect(() => decodeTarget({ host: 'github.com', repository: 'octo-org/octo-repo/extra', number: 7 })).toThrow()
    expect(() => decodeTarget({ host: 'github.com', repository: 'octo-org/octo-repo', number: 0 })).toThrow()
  })

  it('goes from a list entry to its target and back to its repository', () => {
    const repository = makeRepositoryRef({ owner: 'Octo-Org', name: 'octo-repo' })
    const target = pullRequestTargetOf(makePullRequestListEntry({ repository, number: 12 }))

    expect(target).toEqual({ host: 'github.com', repository: 'Octo-Org/octo-repo', number: 12 })
    expect(repositoryOfTarget(target)).toEqual(repository)
  })

  it('keys one pull request the same way whatever case its repository is written in', () => {
    const upper = decodeTarget({ host: 'github.com', repository: 'Octo-Org/Octo-Repo', number: 7 })
    const lower = decodeTarget({ host: 'github.com', repository: 'octo-org/octo-repo', number: 7 })

    expect(pullRequestTargetKey(upper)).toBe('github.com/octo-org/octo-repo#7')
    expect(samePullRequestTarget(upper, lower)).toBe(true)
    expect(samePullRequestTarget(upper, { ...lower, number: decodeTarget({ ...lower, number: 8 }).number })).toBe(false)
  })
})
