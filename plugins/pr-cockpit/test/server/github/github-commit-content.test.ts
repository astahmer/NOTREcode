import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { RawReplay } from '../../support/replaying-github-port.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import type { ForgeError } from '../../../src/server/forge/forge-strategy.ts'
import { makeGitHubCommitContentReader } from '../../../src/server/github/github-commit-content.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import type { GitHubPortError } from '../../../src/server/github/github-port.ts'

const target = makePullRequestTarget(7)
const revision = 'b'.repeat(40)
const bytes = new TextEncoder().encode('version one\nline two\n')
const host = ForgeHost.make('github.com')

const toForgeError = (error: GitHubPortError): ForgeError =>
  error._tag === 'GitHubAuthUnavailable'
    ? new ForgeSignInRequired({ host: error.host, reason: error.reason, message: error.message, hint: 'Run `gh auth login`.' })
    : new ForgeRequestFailed({ host: error.host, message: error.message })

const copy = (value: Uint8Array): RawReplay => ({ _tag: 'Answer', body: { _tag: 'Read', bytes: value } })

describe('makeGitHubCommitContentReader', () => {
  it.effect('reads raw bytes by path and revision with the encoded path and byte limit, and caches a success by repository, commit and path', () =>
    Effect.gen(function* () {
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answerRaw: () => copy(bytes),
      })
      const readBytes = makeGitHubCommitContentReader({
        raw: request => replaying.port.raw(request),
        toForgeError,
      })

      expect(yield* readBytes(target, { revision, path: 'docs/my #1? file.txt', maxBytes: 4096 })).toEqual({ _tag: 'Read', bytes })
      expect(yield* readBytes(target, { revision, path: 'docs/my #1? file.txt', maxBytes: 4096 })).toEqual({ _tag: 'Read', bytes })

      expect(replaying.rawCalls()).toHaveLength(1)
      expect(replaying.rawCalls()[0]).toMatchObject({
        path: `/repos/octo-org/octo-repo/contents/docs/my%20%231%3F%20file.txt?ref=${revision}`,
        accept: 'application/vnd.github.raw+json',
        maxBytes: 4096,
      })
    }),
  )

  it.effect('answers a typed failure for each port failure without reading its message, does not cache it, and passes auth failures through', () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<{
        readonly error: GitHubRequestFailed
        readonly reason: string
      }> = [
        { error: new GitHubRequestFailed({ host, status: 404, message: 'nope' }), reason: 'missing' },
        { error: new GitHubRequestFailed({ host, status: 500, message: 'boom' }), reason: 'status' },
        { error: new GitHubRequestFailed({ host, status: 302, kind: 'redirects', message: 'docs/redirect-flow.png' }), reason: 'redirects' },
        { error: new GitHubRequestFailed({ host, status: null, kind: 'time', message: 'slow' }), reason: 'time' },
        { error: new GitHubRequestFailed({ host, status: null, kind: 'network', message: 'GET docs/redirect-flow.png: reset' }), reason: 'network' },
      ]
      for (const entry of cases) {
        let calls = 0
        const replaying = makeReplayingGitHubPort({
          viewer: 'ada',
          answerRaw: () => {
            calls += 1
            return { _tag: 'Failure', error: entry.error }
          },
        })
        const readBytes = makeGitHubCommitContentReader({ raw: request => replaying.port.raw(request), toForgeError })
        expect(yield* readBytes(target, { revision, path: 'a.txt', maxBytes: 10 }), entry.reason).toEqual({
          _tag: 'Unavailable',
          reason: entry.reason,
        })
        expect(calls).toBe(1)
        expect(yield* readBytes(target, { revision, path: 'a.txt', maxBytes: 10 })).toEqual({ _tag: 'Unavailable', reason: entry.reason })
        expect(calls).toBe(2)
      }

      const overLimit = makeReplayingGitHubPort({
        viewer: 'ada',
        answerRaw: () => ({ _tag: 'Answer', body: { _tag: 'OverLimit' } }),
      })
      const readOverLimit = makeGitHubCommitContentReader({ raw: request => overLimit.port.raw(request), toForgeError })
      expect(yield* readOverLimit(target, { revision, path: 'a.txt', maxBytes: 10 })).toEqual({ _tag: 'Unavailable', reason: 'size' })

      const auth = makeReplayingGitHubPort({
        viewer: 'ada',
        answerRaw: () => ({ _tag: 'Failure', error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'signed out' }) }),
      })
      const readAuth = makeGitHubCommitContentReader({ raw: request => auth.port.raw(request), toForgeError })
      expect(yield* Effect.flip(readAuth(target, { revision, path: 'a.txt', maxBytes: 10 }))).toMatchObject({ _tag: 'ForgeSignInRequired' })
    }),
  )

  it.effect('answers size from a cached file larger than the limit asked for', () =>
    Effect.gen(function* () {
      const replaying = makeReplayingGitHubPort({ viewer: 'ada', answerRaw: () => copy(bytes) })
      const readBytes = makeGitHubCommitContentReader({ raw: request => replaying.port.raw(request), toForgeError })
      expect(yield* readBytes(target, { revision, path: 'a.txt', maxBytes: 100 })).toEqual({ _tag: 'Read', bytes })
      expect(yield* readBytes(target, { revision, path: 'a.txt', maxBytes: 3 })).toEqual({ _tag: 'Unavailable', reason: 'size' })
      expect(replaying.rawCalls()).toHaveLength(1)
    }),
  )
})
