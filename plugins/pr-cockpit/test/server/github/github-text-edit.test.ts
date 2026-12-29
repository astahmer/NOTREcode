import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { PullRequestTextEdit } from '../../../src/domain/pull-request-text-edit.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { RestReplay } from '../../support/replaying-github-port.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)
const path = '/repos/octo-org/octo-repo/pulls/7'

const runEdit = (edit: PullRequestTextEdit, rest: RestReplay) =>
  Effect.gen(function* () {
    const replaying = makeReplayingGitHubPort({ viewer: 'ada', answerRest: () => rest })
    const strategy = yield* makeGitHubStrategy(replaying.port)
    const settled = yield* Effect.result(strategy.editPullRequestText(target, edit))

    return {
      outcome: settled._tag === 'Success' ? settled.success : settled.failure,
      calls: replaying.restCalls(),
    }
  })

const accepted: RestReplay = { _tag: 'Answer', body: {} }

const failed = (status: number | null, refusal?: string): RestReplay => ({
  _tag: 'Failure',
  error: new GitHubRequestFailed({ host, status, message: `answered ${status}`, ...(refusal === undefined ? null : { refusal }) }),
})

describe('GitHubStrategy.editPullRequestText', () => {
  it.effect('sends only the title over a PATCH of the pull request', () =>
    Effect.gen(function* () {
      const { outcome, calls } = yield* runEdit({ _tag: 'Title', title: 'New title', expectedTitle: 'Old title' }, accepted)

      expect(outcome).toEqual({ _tag: 'Done' })
      expect(calls).toEqual([{ method: 'PATCH', path, body: { title: 'New title' } }])
    }),
  )

  it.effect('sends only the body over a PATCH of the pull request, keeping CRLF exactly', () =>
    Effect.gen(function* () {
      const body = 'one\r\ntwo\r\n'
      const { outcome, calls } = yield* runEdit({ _tag: 'Description', body, expectedBody: 'old' }, accepted)

      expect(outcome).toEqual({ _tag: 'Done' })
      expect(calls).toEqual([{ method: 'PATCH', path, body: { body } }])
    }),
  )

  it.effect('tells what GitHub forbids the viewer as not permitted on 403', () =>
    Effect.gen(function* () {
      const { outcome } = yield* runEdit(
        { _tag: 'Title', title: 'New title', expectedTitle: 'Old title' },
        failed(403, 'Resource not accessible by integration'),
      )

      expect(outcome).toEqual({ _tag: 'NotPermitted', message: 'Resource not accessible by integration' })
    }),
  )

  it.effect('tells a pull request GitHub no longer shows as not permitted on 404', () =>
    Effect.gen(function* () {
      const { outcome } = yield* runEdit({ _tag: 'Title', title: 'New title', expectedTitle: 'Old title' }, failed(404, 'Not Found'))

      expect(outcome).toEqual({ _tag: 'NotPermitted', message: 'Not Found' })
    }),
  )

  it.effect('answers blocked with GitHub’s own reason on 422', () =>
    Effect.gen(function* () {
      const { outcome } = yield* runEdit({ _tag: 'Title', title: 'New title', expectedTitle: 'Old title' }, failed(422, 'Validation Failed'))

      expect(outcome).toEqual({ _tag: 'Blocked', message: 'Validation Failed' })
    }),
  )

  it.effect('says the edit may have happened when GitHub answers 2xx with an unreadable body', () =>
    Effect.gen(function* () {
      const { outcome } = yield* runEdit(
        { _tag: 'Title', title: 'New title', expectedTitle: 'Old title' },
        {
          _tag: 'Failure',
          error: new GitHubRequestFailed({
            host,
            status: 200,
            message: 'GitHub answer unreadable: PATCH /repos/octo-org/octo-repo/pulls/7 is not JSON',
          }),
        },
      )
      expect(outcome).toMatchObject({
        _tag: 'ForgeRequestFailed',
        message:
          'GitHub did not confirm the edit of octo-org/octo-repo#7, which may have happened: GitHub answer unreadable: PATCH /repos/octo-org/octo-repo/pulls/7 is not JSON. Read the pull request again before you retry.',
      })
    }),
  )

  it.effect('says the result is unknown when GitHub’s answer is lost, and asks the viewer to sign in when they are signed out', () =>
    Effect.gen(function* () {
      const lost = yield* runEdit({ _tag: 'Title', title: 'New title', expectedTitle: 'Old title' }, failed(502))
      expect(lost.outcome).toMatchObject({
        _tag: 'ForgeRequestFailed',
        message:
          'GitHub did not confirm the edit of octo-org/octo-repo#7, which may have happened: answered 502. Read the pull request again before you retry.',
      })

      const noAnswer = yield* runEdit({ _tag: 'Description', body: 'New body', expectedBody: 'Old body' }, failed(null))
      expect(noAnswer.outcome).toMatchObject({ _tag: 'ForgeRequestFailed', message: expect.stringContaining('may have happened') })

      const signedOut = yield* runEdit(
        { _tag: 'Title', title: 'New title', expectedTitle: 'Old title' },
        {
          _tag: 'Failure',
          error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'No GitHub account is signed in' }),
        },
      )
      expect(signedOut.outcome).toMatchObject({ _tag: 'ForgeSignInRequired', reason: 'signed-out' })
    }),
  )
})
