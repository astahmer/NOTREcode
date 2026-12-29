import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import type { PullRequestListProblem } from '../../../src/contracts/pull-request-list-contract.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { describePullRequestListProblem } from '../../../src/ui/pull-requests/pull-request-list-problems.ts'

const host = ForgeHost.make('github.com')
const now = Date.UTC(2026, 11, 13, 12, 0, 0)
const project = { path: '/work/notes', name: 'notes' }

describe('describePullRequestListProblem', () => {
  it('names what could not be listed and why, in the server’s words', () => {
    const problems: ReadonlyArray<PullRequestListProblem> = [
      {
        _tag: 'UnsupportedHost',
        repository: makeRepositoryRef({ host: 'gitlab.example', owner: 'team', name: 'app' }),
        projects: [project],
        message: 'No forge serves gitlab.example',
      },
      { _tag: 'RepositoryUnreadable', project, reason: 'no-origin', message: 'The project has no origin remote' },
      { _tag: 'RepositoryNotFound', repository: makeRepositoryRef({ name: 'gone' }), projects: [project], message: 'GitHub shows no such repository' },
      { _tag: 'ForgeRequestFailed', host, forgeName: 'GitHub', message: 'GitHub answered 502' },
    ]
    expect(problems.map(problem => describePullRequestListProblem(problem, now))).toEqual([
      { subject: 'team/app', text: 'No forge serves gitlab.example', hint: null },
      { subject: 'notes', text: 'The project has no origin remote', hint: null },
      { subject: 'octo-org/gone', text: 'GitHub shows no such repository', hint: null },
      { subject: 'GitHub', text: 'GitHub answered 502', hint: null },
    ])
  })

  it('keeps what to run for a forge that needs a sign-in, and when a skipped forge’s rate limit resets', () => {
    expect(
      describePullRequestListProblem(
        {
          _tag: 'SignInRequired',
          host,
          forgeName: 'GitHub',
          reason: 'signed-out',
          message: 'Nobody is signed in to GitHub',
          hint: 'Run `gh auth login --hostname github.com`.',
        },
        now,
      ),
    ).toEqual({ subject: 'GitHub', text: 'Nobody is signed in to GitHub', hint: 'Run `gh auth login --hostname github.com`.' })
    expect(describePullRequestListProblem({ _tag: 'RateLimited', host, forgeName: 'GitHub', resetAt: DateTime.makeUnsafe(now + 12 * 60_000) }, now)).toEqual({
      subject: 'GitHub',
      text: 'Skipped to save the rest of the rate limit; it resets in 12 minutes',
      hint: null,
    })
  })
})
