import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { PullRequestLabelsChange } from '../../../src/domain/pull-request-labels.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, RestReplay } from '../../support/replaying-github-port.ts'
import { GitHubAuthUnavailable, GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { GITHUB_LABEL_CANDIDATES_QUERY } from '../../../src/server/github/github-pull-request-labels.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)

const replaying = (answers: ReadonlyArray<GraphqlReplay>, answerRest?: (path: string, method: string) => RestReplay | undefined) =>
  Effect.gen(function* () {
    let next = 0
    const port = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: call => {
        const answer = answers[next]
        next += 1
        return answer ?? { _tag: 'Failure', error: new GitHubRequestFailed({ host, status: 400, message: `One call too many: ${call.operationName}` }) }
      },
      ...(answerRest === undefined ? null : { answerRest: request => answerRest(request.path, request.method) ?? { _tag: 'Answer', body: {} } }),
    })
    return { strategy: yield* makeGitHubStrategy(port.port), port }
  })

const labelNode = (name: string, color: string, description: string | null = null) => ({ name, color, description })

const candidatesAnswer = (options: {
  readonly labels?: ReadonlyArray<ReturnType<typeof labelNode> | null>
  readonly hasNextPage?: boolean
  readonly applied?: ReadonlyArray<{ readonly name: string; readonly color: string } | null>
}): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: {
      labels: {
        pageInfo: { hasNextPage: options.hasNextPage ?? false },
        nodes: options.labels ?? [],
      },
      pullRequest: {
        labels: { nodes: options.applied ?? [] },
      },
    },
  },
})

const failure = (status: number | null, message: string, refusal?: string): RestReplay => ({
  _tag: 'Failure',
  error: new GitHubRequestFailed({
    host,
    status,
    message,
    ...(refusal === undefined ? null : { refusal }),
  }),
})

const lookupAnswer = (labels: ReadonlyArray<{ readonly name: string } | null>): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: Object.fromEntries(labels.map((node, index) => [`label${index}`, node])),
  },
})

const foundLabels = (...names: Array<string>) => lookupAnswer(names.map(name => ({ name })))

describe('GitHubStrategy.labelCandidates', () => {
  it.effect('asks for the first 100 repository labels sorted by name and the pull request’s applied labels', () =>
    Effect.gen(function* () {
      const { strategy, port } = yield* replaying([candidatesAnswer({})])
      yield* strategy.labelCandidates(target)
      expect(port.graphqlCalls()).toEqual([{ operationName: 'PrCockpitLabelCandidates', variables: { owner: 'octo-org', name: 'octo-repo', number: 7 } }])
      expect(GITHUB_LABEL_CANDIDATES_QUERY).toContain('labels(first: 100')
      expect(GITHUB_LABEL_CANDIDATES_QUERY).toContain('orderBy: {field: NAME, direction: ASC}')
      expect(GITHUB_LABEL_CANDIDATES_QUERY).toContain('nodes { name color description }')
      expect(GITHUB_LABEL_CANDIDATES_QUERY).toContain('pageInfo { hasNextPage }')
    }),
  )

  it.effect('keeps names with spaces, slash and emoji, puts applied labels missing from the repository page first, and reports hasMore', () =>
    Effect.gen(function* () {
      const { strategy } = yield* replaying([
        candidatesAnswer({
          labels: [labelNode('area/web', '0000ff', 'The web area'), labelNode('good first issue', '00ff00'), labelNode('🎉 party', 'ff00ff')],
          applied: [
            { name: '🎉 party', color: 'ff00ff' },
            { name: 'applied/but/not/on/page', color: '123456' },
          ],
          hasNextPage: true,
        }),
      ])
      const found = yield* strategy.labelCandidates(target)
      expect(found).toEqual({
        labels: [
          { name: 'applied/but/not/on/page', color: '123456', description: null },
          { name: 'area/web', color: '0000ff', description: 'The web area' },
          { name: 'good first issue', color: '00ff00', description: null },
          { name: '🎉 party', color: 'ff00ff', description: null },
        ],
        hasMore: true,
      })
    }),
  )

  it.effect('skips null nodes in both label connections and does not take an answer without pullRequest as Found', () =>
    Effect.gen(function* () {
      const { strategy } = yield* replaying([
        candidatesAnswer({
          labels: [null, labelNode('bug', 'd73a4a'), null],
          applied: [null, { name: 'bug', color: 'd73a4a' }, null],
        }),
      ])
      expect(yield* strategy.labelCandidates(target)).toEqual({
        labels: [{ name: 'bug', color: 'd73a4a', description: null }],
        hasMore: false,
      })

      const withoutPullRequest = yield* replaying([
        {
          _tag: 'Answer',
          data: {
            repository: {
              labels: { pageInfo: { hasNextPage: false }, nodes: [labelNode('bug', 'd73a4a')] },
            },
          },
        },
      ])
      expect((yield* Effect.flip(withoutPullRequest.strategy.labelCandidates(target)))._tag).toBe('ForgeRequestFailed')

      const notFoundPullRequest = yield* replaying([
        {
          _tag: 'Answer',
          data: {
            repository: {
              labels: { pageInfo: { hasNextPage: false }, nodes: [labelNode('bug', 'd73a4a')] },
            },
          },
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest with the number of 7.' }],
        },
      ])
      expect((yield* Effect.flip(notFoundPullRequest.strategy.labelCandidates(target)))._tag).toBe('ForgePullRequestNotFound')
    }),
  )

  it.effect('reports a missing pull request, unreadable answer and sign-in failure', () =>
    Effect.gen(function* () {
      const missing = yield* replaying([
        {
          _tag: 'Answer',
          data: { repository: null },
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
        },
      ])
      expect((yield* Effect.flip(missing.strategy.labelCandidates(target)))._tag).toBe('ForgePullRequestNotFound')

      const unreadable = yield* replaying([{ _tag: 'Answer', data: null }])
      expect((yield* Effect.flip(unreadable.strategy.labelCandidates(target)))._tag).toBe('ForgeRequestFailed')

      const signedOut = yield* replaying([
        { _tag: 'Failure', error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'No GitHub account is signed in' }) },
      ])
      expect((yield* Effect.flip(signedOut.strategy.labelCandidates(target)))._tag).toBe('ForgeSignInRequired')
    }),
  )
})

describe('GitHubStrategy.changeLabels', () => {
  it.effect('adds labels together first, then takes each label off one at a time with its name encoded', () =>
    Effect.gen(function* () {
      const { strategy, port } = yield* replaying([foundLabels('good first issue', 'area/web', '🎉 ship')], () => ({ _tag: 'Answer', body: {} }))
      const change: PullRequestLabelsChange = {
        add: ['good first issue', 'area/web', '🎉 ship'],
        remove: ['area/web', '🎉 party'],
      }
      expect(yield* strategy.changeLabels(target, change)).toEqual({ _tag: 'Done' })
      expect(port.graphqlCalls()[0]).toEqual({
        operationName: 'PrCockpitLabelLookup',
        variables: { owner: 'octo-org', name: 'octo-repo', label0: 'good first issue', label1: 'area/web', label2: '🎉 ship' },
      })
      expect(port.restCalls()).toEqual([
        {
          method: 'POST',
          path: '/repos/octo-org/octo-repo/issues/7/labels',
          body: { labels: ['good first issue', 'area/web', '🎉 ship'] },
        },
        { method: 'DELETE', path: '/repos/octo-org/octo-repo/issues/7/labels/area%2Fweb' },
        { method: 'DELETE', path: '/repos/octo-org/octo-repo/issues/7/labels/%F0%9F%8E%89%20party' },
      ])
    }),
  )

  it.effect('sends nothing when nothing changed, and treats a 404 on a removal as already off', () =>
    Effect.gen(function* () {
      const { strategy, port } = yield* replaying([], (path, method) =>
        method === 'DELETE' && path.endsWith('missing') ? failure(404, 'Not Found') : { _tag: 'Answer', body: {} },
      )
      expect(yield* strategy.changeLabels(target, { add: [], remove: [] })).toEqual({ _tag: 'Done' })
      expect(port.restCalls()).toEqual([])
      expect(yield* strategy.changeLabels(target, { add: [], remove: ['missing'] })).toEqual({ _tag: 'Done' })
    }),
  )

  it.effect('reports failed addition labels instead of a batch refusal and still removes the labels taken off', () =>
    Effect.gen(function* () {
      for (const [status, message, refusal] of [
        [403, 'Forbidden', 'ada may not change labels'],
        [422, 'Unprocessable', 'Validation Failed'],
      ] as const) {
        const { strategy, port } = yield* replaying([foundLabels('bug', 'docs')], (path, method) =>
          method === 'POST' ? failure(status, message, refusal) : { _tag: 'Answer', body: {} },
        )
        expect(yield* strategy.changeLabels(target, { add: ['bug', 'docs'], remove: ['old'] })).toEqual({
          _tag: 'PartlyChanged',
          refused: [
            { name: 'bug', change: 'add', message: refusal },
            { name: 'docs', change: 'add', message: refusal },
          ],
        })
        expect(port.restCalls()).toEqual([
          { method: 'POST', path: '/repos/octo-org/octo-repo/issues/7/labels', body: { labels: ['bug', 'docs'] } },
          { method: 'DELETE', path: '/repos/octo-org/octo-repo/issues/7/labels/old' },
        ])
      }
    }),
  )

  it.effect('says an addition with a lost answer is unknown for each added label, continues removals, and loses no removal after a 429 or 5xx', () =>
    Effect.gen(function* () {
      const lostAdd = yield* replaying([foundLabels('bug')], (path, method) =>
        method === 'POST' ? failure(503, 'Service Unavailable') : { _tag: 'Answer', body: {} },
      )
      expect(yield* lostAdd.strategy.changeLabels(target, { add: ['bug'], remove: ['old'] })).toEqual({
        _tag: 'PartlyChanged',
        refused: [
          {
            name: 'bug',
            change: 'add',
            message: expect.stringContaining('which may have happened'),
            unknown: true,
          },
        ],
      })
      expect(lostAdd.port.restCalls().map(call => call.method)).toEqual(['POST', 'DELETE'])

      const failedRemovals = yield* replaying([], (path, method) => {
        if (method !== 'DELETE') {
          return { _tag: 'Answer', body: {} }
        }
        if (path.endsWith('rate-limited')) {
          return failure(429, 'Too Many Requests', 'Rate limit exceeded')
        }
        if (path.endsWith('locked')) {
          return failure(403, 'Forbidden', 'Label is locked')
        }
        if (path.endsWith('unanswered')) {
          return failure(502, 'Bad Gateway')
        }
        return { _tag: 'Answer', body: {} }
      })
      const result = yield* failedRemovals.strategy.changeLabels(target, {
        add: [],
        remove: ['rate-limited', 'locked', 'unanswered', 'still-removed'],
      })
      expect(result).toEqual({
        _tag: 'PartlyChanged',
        refused: [
          { name: 'rate-limited', change: 'remove', message: 'Rate limit exceeded' },
          { name: 'locked', change: 'remove', message: 'Label is locked' },
          {
            name: 'unanswered',
            change: 'remove',
            message: expect.stringContaining('taking unanswered off'),
            unknown: true,
          },
        ],
      })
      expect(failedRemovals.port.restCalls().map(call => call.path)).toEqual([
        '/repos/octo-org/octo-repo/issues/7/labels/rate-limited',
        '/repos/octo-org/octo-repo/issues/7/labels/locked',
        '/repos/octo-org/octo-repo/issues/7/labels/unanswered',
        '/repos/octo-org/octo-repo/issues/7/labels/still-removed',
      ])
    }),
  )

  it.effect('still reports a missing pull request found while adding', () =>
    Effect.gen(function* () {
      const missing = yield* replaying([foundLabels('bug')], () => failure(404, 'Not Found'))
      expect((yield* Effect.flip(missing.strategy.changeLabels(target, { add: ['bug'], remove: [] })))._tag).toBe('ForgePullRequestNotFound')
    }),
  )

  it.effect('keeps the other changes of the batch when one removal is refused', () =>
    Effect.gen(function* () {
      const { strategy } = yield* replaying([foundLabels('bug')], (path, method) =>
        method === 'DELETE' && path.endsWith('locked') ? failure(403, 'Forbidden', 'Label is locked') : { _tag: 'Answer', body: {} },
      )
      const result = yield* strategy.changeLabels(target, { add: ['bug'], remove: ['locked', 'gone'] })
      expect(result).toEqual({
        _tag: 'PartlyChanged',
        refused: [{ name: 'locked', change: 'remove', message: 'Label is locked' }],
      })
    }),
  )

  it.effect('asks GitHub which added labels exist, sends only those, refuses missing names case-insensitively, and sends nothing when that read fails', () =>
    Effect.gen(function* () {
      const { strategy, port } = yield* replaying([lookupAnswer([{ name: 'Bug' }, null])], () => ({ _tag: 'Answer', body: {} }))
      expect(yield* strategy.changeLabels(target, { add: ['BUG', 'missing'], remove: [] })).toEqual({
        _tag: 'PartlyChanged',
        refused: [{ name: 'missing', change: 'add', message: 'this repository has no label named missing' }],
      })
      expect(port.restCalls()).toEqual([{ method: 'POST', path: '/repos/octo-org/octo-repo/issues/7/labels', body: { labels: ['BUG'] } }])

      const noneExist = yield* replaying([lookupAnswer([null])], () => ({ _tag: 'Answer', body: {} }))
      expect(yield* noneExist.strategy.changeLabels(target, { add: ['missing'], remove: [] })).toEqual({
        _tag: 'PartlyChanged',
        refused: [{ name: 'missing', change: 'add', message: 'this repository has no label named missing' }],
      })
      expect(noneExist.port.restCalls()).toEqual([])

      const readFails = yield* replaying([{ _tag: 'Failure', error: new GitHubRequestFailed({ host, status: null, message: 'offline' }) }], () => ({
        _tag: 'Answer',
        body: {},
      }))
      expect((yield* Effect.flip(readFails.strategy.changeLabels(target, { add: ['bug'], remove: ['old'] })))._tag).toBe('ForgeRequestFailed')
      expect(readFails.port.restCalls()).toEqual([])
    }),
  )

  it.effect(
    'names only the labels that did not land when sign-in fails after writes landed, stops sending, and keeps whole-call sign-in failures only when nothing landed',
    () =>
      Effect.gen(function* () {
        const signedOut = yield* replaying([foundLabels('bug')], (path, method) =>
          method === 'DELETE' && path.endsWith('second') ? failure(401, 'Unauthorized', 'ada signed out') : { _tag: 'Answer', body: {} },
        )
        expect(yield* signedOut.strategy.changeLabels(target, { add: ['bug'], remove: ['first', 'second', 'third'] })).toEqual({
          _tag: 'PartlyChanged',
          refused: [
            { name: 'second', change: 'remove', message: 'ada signed out' },
            { name: 'third', change: 'remove', message: 'ada signed out' },
          ],
        })
        expect(signedOut.port.restCalls().map(call => call.path)).toEqual([
          '/repos/octo-org/octo-repo/issues/7/labels',
          '/repos/octo-org/octo-repo/issues/7/labels/first',
          '/repos/octo-org/octo-repo/issues/7/labels/second',
        ])

        const unavailable = yield* replaying([foundLabels('bug')], (path, method) =>
          method === 'DELETE' && path.endsWith('second')
            ? { _tag: 'Failure', error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'session ended' }) }
            : { _tag: 'Answer', body: {} },
        )
        expect(yield* unavailable.strategy.changeLabels(target, { add: ['bug'], remove: ['first', 'second', 'third'] })).toEqual({
          _tag: 'PartlyChanged',
          refused: [
            { name: 'second', change: 'remove', message: 'session ended' },
            { name: 'third', change: 'remove', message: 'session ended' },
          ],
        })
        expect(unavailable.port.restCalls().map(call => call.path)).toEqual([
          '/repos/octo-org/octo-repo/issues/7/labels',
          '/repos/octo-org/octo-repo/issues/7/labels/first',
          '/repos/octo-org/octo-repo/issues/7/labels/second',
        ])

        const nothingLanded = yield* replaying([], () => ({
          _tag: 'Failure',
          error: new GitHubAuthUnavailable({ host, reason: 'signed-out', message: 'session ended' }),
        }))
        expect((yield* Effect.flip(nothingLanded.strategy.changeLabels(target, { add: [], remove: ['first'] })))._tag).toBe('ForgeSignInRequired')

        const missingWithLandingRemoval = yield* replaying([foundLabels('bug')], (path, method) =>
          method === 'POST' ? failure(404, 'Not Found') : { _tag: 'Answer', body: {} },
        )
        expect(yield* missingWithLandingRemoval.strategy.changeLabels(target, { add: ['bug'], remove: ['old'] })).toEqual({
          _tag: 'PartlyChanged',
          refused: [{ name: 'bug', change: 'add', message: 'Not Found' }],
        })
      }),
  )

  it.effect('keeps unknown additions when a later removal loses sign-in or the pull request is not found', () =>
    Effect.gen(function* () {
      const signedOut = yield* replaying([foundLabels('bug')], (path, method) => {
        if (method === 'POST') {
          return failure(503, 'Service Unavailable')
        }
        return failure(401, 'Unauthorized', 'ada signed out')
      })
      expect(yield* signedOut.strategy.changeLabels(target, { add: ['bug'], remove: ['old'] })).toEqual({
        _tag: 'PartlyChanged',
        refused: [
          { name: 'bug', change: 'add', message: expect.stringContaining('putting bug on'), unknown: true },
          { name: 'old', change: 'remove', message: 'ada signed out' },
        ],
      })

      const notFound = yield* replaying([foundLabels('bug')], (path, method) => {
        if (method === 'POST') {
          return failure(503, 'Service Unavailable')
        }
        return failure(404, 'Not Found')
      })
      expect(yield* notFound.strategy.changeLabels(target, { add: ['bug'], remove: ['old'] })).toEqual({
        _tag: 'PartlyChanged',
        refused: [{ name: 'bug', change: 'add', message: expect.stringContaining('putting bug on'), unknown: true }],
      })
    }),
  )

  it.effect('treats a 2xx answer that cannot be read as unknown for additions and removals', () =>
    Effect.gen(function* () {
      const unreadable = failure(200, 'GitHub answer unreadable: POST /labels is not JSON')
      const add = yield* replaying([foundLabels('bug')], (path, method) => (method === 'POST' ? unreadable : { _tag: 'Answer', body: {} }))
      expect(yield* add.strategy.changeLabels(target, { add: ['bug'], remove: [] })).toEqual({
        _tag: 'PartlyChanged',
        refused: [{ name: 'bug', change: 'add', message: expect.stringContaining('putting bug on'), unknown: true }],
      })

      const remove = yield* replaying([], (path, method) => (method === 'DELETE' && path.endsWith('first') ? unreadable : { _tag: 'Answer', body: {} }))
      expect(yield* remove.strategy.changeLabels(target, { add: [], remove: ['first', 'second'] })).toEqual({
        _tag: 'PartlyChanged',
        refused: [{ name: 'first', change: 'remove', message: expect.stringContaining('taking first off'), unknown: true }],
      })
      expect(remove.port.restCalls().map(call => call.path)).toEqual([
        '/repos/octo-org/octo-repo/issues/7/labels/first',
        '/repos/octo-org/octo-repo/issues/7/labels/second',
      ])
    }),
  )
})
