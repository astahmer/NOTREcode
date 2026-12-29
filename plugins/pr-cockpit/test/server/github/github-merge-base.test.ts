import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { RestReplay } from '../../support/replaying-github-port.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import type { ForgeError } from '../../../src/server/forge/forge-strategy.ts'
import { makeGitHubMergeBaseReader } from '../../../src/server/github/github-merge-base.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import type { GitHubPortError } from '../../../src/server/github/github-port.ts'

const target = makePullRequestTarget(7)
const baseSha = 'a'.repeat(40)
const headSha = 'b'.repeat(40)
const mergeBaseSha = 'c'.repeat(40)
const host = target.host

const toForgeError = (error: GitHubPortError): ForgeError =>
  error._tag === 'GitHubAuthUnavailable'
    ? new ForgeSignInRequired({ host: error.host, reason: error.reason, message: error.message, hint: 'Run `gh auth login`.' })
    : new ForgeRequestFailed({ host: error.host, message: error.message })

const makeReader = (answerRest: (path: string) => RestReplay) => {
  const replaying = makeReplayingGitHubPort({ viewer: 'ada', answerRest: request => answerRest(request.path) })
  const mergeBaseOf = makeGitHubMergeBaseReader({ rest: request => replaying.port.rest(request), toForgeError })
  return { mergeBaseOf, restCalls: replaying.restCalls }
}

describe('makeGitHubMergeBaseReader', () => {
  it.effect('reads the base commit of the pull request, the merge base of the two commits, and caches it by the two commits', () =>
    Effect.gen(function* () {
      const { mergeBaseOf, restCalls } = makeReader(path =>
        path === '/repos/octo-org/octo-repo/pulls/7'
          ? { _tag: 'Answer', body: { base: { sha: baseSha } } }
          : { _tag: 'Answer', body: { merge_base_commit: { sha: mergeBaseSha } } },
      )
      expect(yield* mergeBaseOf(target, headSha)).toBe(mergeBaseSha)
      expect(yield* mergeBaseOf(target, headSha)).toBe(mergeBaseSha)
      expect(restCalls().filter(request => request.path.includes('/compare/'))).toHaveLength(1)
      expect(restCalls()[0]?.path).toBe('/repos/octo-org/octo-repo/pulls/7')
      expect(restCalls()[1]?.path).toBe(`/repos/octo-org/octo-repo/compare/${baseSha}...${headSha}?per_page=1&page=2`)
    }),
  )

  it.effect('answers null when the base or compare cannot be read or is malformed, and passes auth failures through', () =>
    Effect.gen(function* () {
      const missingBase = makeReader(() => ({ _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 404, message: 'nope' }) }))
      expect(yield* missingBase.mergeBaseOf(target, headSha)).toBeNull()

      const missingCompare = makeReader(path =>
        path.includes('/pulls/')
          ? { _tag: 'Answer', body: { base: { sha: baseSha } } }
          : { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 422, message: 'nope' }) },
      )
      expect(yield* missingCompare.mergeBaseOf(target, headSha)).toBeNull()

      const malformed = makeReader(path =>
        path.includes('/pulls/') ? { _tag: 'Answer', body: { base: { sha: baseSha } } } : { _tag: 'Answer', body: { merge_base_commit: { sha: 'abc' } } },
      )
      expect(yield* malformed.mergeBaseOf(target, headSha)).toBeNull()

      const auth = makeReader(() => ({
        _tag: 'Failure',
        error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'signed out' }),
      }))
      expect(yield* Effect.flip(auth.mergeBaseOf(target, headSha))).toMatchObject({ _tag: 'ForgeSignInRequired' })
    }),
  )
})
