import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { FILE_TEXT_BYTE_LIMIT } from '../../../src/domain/pull-request-file-text.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { RawReplay } from '../../support/replaying-github-port.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import type { ForgeError } from '../../../src/server/forge/forge-strategy.ts'
import { makeGitHubCommitContentReader } from '../../../src/server/github/github-commit-content.ts'
import { makeGitHubFileTextReader } from '../../../src/server/github/github-file-text.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import type { GitHubPortError } from '../../../src/server/github/github-port.ts'

const target = makePullRequestTarget(7)
const headSha = 'b'.repeat(40)
const parentSha = 'a'.repeat(40)
const host = ForgeHost.make('github.com')
const text = 'const queue = [\n  { id: 1 },\n]\n'
const bytes = new TextEncoder().encode(text)

const toForgeError = (error: GitHubPortError): ForgeError =>
  error._tag === 'GitHubAuthUnavailable'
    ? new ForgeSignInRequired({ host: error.host, reason: error.reason, message: error.message, hint: 'Run `gh auth login`.' })
    : new ForgeRequestFailed({ host: error.host, message: error.message })

const copy = (value: Uint8Array): RawReplay => ({ _tag: 'Answer', body: { _tag: 'Read', bytes: value } })

const makeReader = (answerRaw: () => RawReplay) => {
  const replaying = makeReplayingGitHubPort({ viewer: 'ada', answerRaw })
  const readBytes = makeGitHubCommitContentReader({ raw: request => replaying.port.raw(request), toForgeError })
  return { readText: makeGitHubFileTextReader({ readBytes }), replaying }
}

describe('makeGitHubFileTextReader', () => {
  it.effect('reads the new side at the head commit, encodes the path, and reuses the cached bytes', () =>
    Effect.gen(function* () {
      const { readText, replaying } = makeReader(() => copy(bytes))
      const request = { shownDiff: { _tag: 'AllChanges' as const, headSha }, path: 'docs/my #1? café.ts' }
      expect(yield* readText(target, request)).toEqual({ _tag: 'Found', text })
      expect(yield* readText(target, request)).toEqual({ _tag: 'Found', text })
      expect(replaying.rawCalls()).toHaveLength(1)
      expect(replaying.rawCalls()[0]).toMatchObject({
        path: `/repos/octo-org/octo-repo/contents/docs/my%20%231%3F%20caf%C3%A9.ts?ref=${headSha}`,
        accept: 'application/vnd.github.raw+json',
        maxBytes: FILE_TEXT_BYTE_LIMIT,
      })
      expect(replaying.restCalls()).toEqual([])
    }),
  )

  it.effect('reads one commit at its own sha, with no merge base read', () =>
    Effect.gen(function* () {
      const { readText, replaying } = makeReader(() => copy(bytes))
      const answer = yield* readText(target, {
        shownDiff: { _tag: 'OneCommit', sha: headSha, parentSha },
        path: 'src/queue.ts',
      })
      expect(answer).toEqual({ _tag: 'Found', text })
      expect(replaying.rawCalls().map(call => call.path)).toEqual([`/repos/octo-org/octo-repo/contents/src/queue.ts?ref=${headSha}`])
      expect(replaying.restCalls()).toEqual([])
    }),
  )

  it.effect('reads a renamed file at its new path only', () =>
    Effect.gen(function* () {
      const { readText, replaying } = makeReader(() => copy(bytes))
      expect(yield* readText(target, { shownDiff: { _tag: 'AllChanges', headSha }, path: 'src/new-name.ts' })).toEqual({
        _tag: 'Found',
        text,
      })
      expect(replaying.rawCalls().map(call => call.path)).toEqual([`/repos/octo-org/octo-repo/contents/src/new-name.ts?ref=${headSha}`])
      expect(replaying.restCalls()).toEqual([])
    }),
  )

  it.effect('answers too-large, not-text, missing, time and other failure with their own reasons', () =>
    Effect.gen(function* () {
      const overLimit = makeReader(() => copy(new Uint8Array(FILE_TEXT_BYTE_LIMIT + 1)))
      expect(yield* overLimit.readText(target, { shownDiff: { _tag: 'AllChanges', headSha }, path: 'big.txt' })).toEqual({
        _tag: 'Unavailable',
        reason: 'too-large',
      })
      const overLimitBody = makeReader(() => ({ _tag: 'Answer', body: { _tag: 'OverLimit' } }))
      expect(yield* overLimitBody.readText(target, { shownDiff: { _tag: 'AllChanges', headSha }, path: 'big.txt' })).toEqual({
        _tag: 'Unavailable',
        reason: 'too-large',
      })
      const invalidText = makeReader(() => copy(new Uint8Array([0xff, 0xfe])))
      expect(yield* invalidText.readText(target, { shownDiff: { _tag: 'AllChanges', headSha }, path: 'bin.txt' })).toEqual({
        _tag: 'Unavailable',
        reason: 'not-text',
      })
      for (const [error, reason] of [
        [new GitHubRequestFailed({ host, status: 404, message: 'nope' }), 'missing'],
        [new GitHubRequestFailed({ host, status: null, kind: 'time', message: 'slow' }), 'time'],
        [new GitHubRequestFailed({ host, status: 500, message: 'boom' }), 'failed'],
        [new GitHubRequestFailed({ host, status: null, kind: 'network', message: 'reset' }), 'failed'],
      ] as const) {
        const failed = makeReader(() => ({ _tag: 'Failure', error }))
        expect(yield* failed.readText(target, { shownDiff: { _tag: 'AllChanges', headSha }, path: 'file.ts' })).toEqual({
          _tag: 'Unavailable',
          reason,
        })
      }
    }),
  )

  it.effect('passes auth failures through, refuses a missing revision or bad path with no read, and does not cache failures', () =>
    Effect.gen(function* () {
      const auth = makeReader(() => ({ _tag: 'Failure', error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'signed out' }) }))
      expect(yield* Effect.flip(auth.readText(target, { shownDiff: { _tag: 'AllChanges', headSha }, path: 'file.ts' }))).toMatchObject({
        _tag: 'ForgeSignInRequired',
      })

      let calls = 0
      const failing = makeReader(() => {
        calls += 1
        return { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 500, message: 'boom' }) }
      })
      expect(yield* failing.readText(target, { shownDiff: { _tag: 'AllChanges', headSha }, path: 'file.ts' })).toEqual({
        _tag: 'Unavailable',
        reason: 'failed',
      })
      expect(yield* failing.readText(target, { shownDiff: { _tag: 'AllChanges', headSha }, path: 'file.ts' })).toEqual({
        _tag: 'Unavailable',
        reason: 'failed',
      })
      expect(calls).toBe(2)

      const refused = makeReader(() => copy(bytes))
      expect(yield* Effect.flip(refused.readText(target, { shownDiff: { _tag: 'AllChanges', headSha: null }, path: 'file.ts' }))).toMatchObject({
        _tag: 'ForgeRequestFailed',
      })
      expect(yield* Effect.flip(refused.readText(target, { shownDiff: { _tag: 'AllChanges', headSha }, path: 'src/../file.ts' }))).toMatchObject({
        _tag: 'ForgeRequestFailed',
      })
      expect(refused.replaying.rawCalls()).toEqual([])
    }),
  )
})
