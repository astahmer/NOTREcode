import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Option, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { PullRequestFileViewedWrite } from '../../../src/domain/pull-request-viewed-files.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay, ReplayedGraphqlCall } from '../../support/replaying-github-port.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import type { GitHubGraphqlResponse, GitHubGraphqlVariables, GitHubPort, GitHubPortError } from '../../../src/server/github/github-port.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'
import { toViewedFileState } from '../../../src/server/github/github-viewed-files.ts'

const host = ForgeHost.make('github.com')
const target = makePullRequestTarget(7)
const head = 'df52a2691ec8df8e545c0762920b09795c74d3d2'
const newHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const nodeId = 'PR_kwDOAbCdEf5xYz12'
const spacedPath = 'src/dir with space/a b.ts'

const strategyWith = (answer: (call: ReplayedGraphqlCall) => GraphqlReplay) =>
  Effect.gen(function* () {
    const port = makeReplayingGitHubPort({ viewer: 'ada', answer })
    return { strategy: yield* makeGitHubStrategy(port.port), port }
  })

type RawViewedState = 'VIEWED' | 'UNVIEWED' | 'DISMISSED'

const pageAnswer = (
  headRefOid: string,
  nodes: ReadonlyArray<{ readonly path: string; readonly viewerViewedState: RawViewedState } | null>,
  nextCursor: string | null = null,
  hasNextPage: boolean = nextCursor !== null,
): GraphqlReplay => ({
  _tag: 'Answer',
  data: {
    repository: {
      pullRequest: {
        headRefOid,
        files: {
          pageInfo: { hasNextPage, endCursor: nextCursor },
          nodes,
        },
      },
    },
  },
})

const targetData = (headRefOid: string = head) => ({
  repository: { pullRequest: { id: nodeId, state: 'OPEN', isDraft: false, headRefOid } },
})

const markedData = (headRefOid: string) => ({ markFileAsViewed: { pullRequest: { headRefOid } } })

const unmarkedData = { unmarkFileAsViewed: { clientMutationId: null } }

const targetAnswer = (headRefOid: string = head): GraphqlReplay => ({
  _tag: 'Answer',
  data: targetData(headRefOid),
})

const markedAnswer = (headRefOid: string): GraphqlReplay => ({
  _tag: 'Answer',
  data: markedData(headRefOid),
})

const unmarkedAnswer: GraphqlReplay = { _tag: 'Answer', data: unmarkedData }

const refused = (field: string, type: string | undefined, message: string): GraphqlReplay => ({
  _tag: 'Answer',
  data: { [field]: null },
  errors: [{ message, type }],
})

const failure = (status: number | null, message: string): GraphqlReplay => ({
  _tag: 'Failure',
  error: new GitHubRequestFailed({ host, status, message }),
})

const operationNameOf = (query: string): string => /^\s*(?:query|mutation)\s+(?<name>\w+)/u.exec(query)?.groups?.name ?? 'anonymous'

const controlledStrategy = (answer: (operationName: string, variables: GitHubGraphqlVariables) => Effect.Effect<GitHubGraphqlResponse, GitHubPortError>) =>
  Effect.gen(function* () {
    const calls: Array<ReplayedGraphqlCall> = []
    const port: GitHubPort = {
      host,
      graphql: (query, variables) =>
        Effect.suspend(() => {
          const operationName = operationNameOf(query)
          calls.push({ operationName, variables })
          return answer(operationName, variables)
        }),
      rest: () => Effect.fail(new GitHubRequestFailed({ host, status: 500, message: 'REST not used' })),
      raw: () => Effect.fail(new GitHubRequestFailed({ host, status: 500, message: 'Raw read not used' })),
      markdown: () => Effect.fail(new GitHubRequestFailed({ host, status: 500, message: 'Markdown not used' })),
      viewerLogin: Effect.succeed('ada'),
    }
    return { strategy: yield* makeGitHubStrategy(port), calls: () => [...calls] }
  })

const answerOf = (data: typeof Schema.Json.Type): Effect.Effect<GitHubGraphqlResponse> => Effect.succeed({ data, errors: [], rateLimit: Option.none() })

const inOrder = (answers: ReadonlyArray<GraphqlReplay>): ((call: ReplayedGraphqlCall) => GraphqlReplay) => {
  let next = 0
  return () => {
    const answer = answers[Math.min(next, answers.length - 1)]
    next += 1
    return answer ?? failure(400, 'One call too many')
  }
}

const settledOf = <A, E>(result: { readonly _tag: 'Success'; readonly success: A } | { readonly _tag: 'Failure'; readonly failure: E }) =>
  result._tag === 'Success' ? { _tag: 'Success' as const, success: result.success } : { _tag: 'Failure' as const, failure: result.failure }

const runRead = (answer: (call: ReplayedGraphqlCall) => GraphqlReplay) =>
  Effect.gen(function* () {
    const { strategy, port } = yield* strategyWith(answer)
    const result = settledOf(yield* Effect.result(strategy.pullRequestViewedFiles(target)))

    return { result, calls: port.graphqlCalls() }
  })

const runWrite = (write: PullRequestFileViewedWrite, answer: (call: ReplayedGraphqlCall) => GraphqlReplay) =>
  Effect.gen(function* () {
    const { strategy, port } = yield* strategyWith(answer)
    const result = settledOf(yield* Effect.result(strategy.setPullRequestFileViewed(target, write)))

    return { result, calls: port.graphqlCalls() }
  })

describe('toViewedFileState', () => {
  it.effect('names GitHub’s three viewer states', () =>
    Effect.sync(() => {
      const states: ReadonlyArray<RawViewedState> = ['VIEWED', 'UNVIEWED', 'DISMISSED']
      expect(states.map(state => toViewedFileState(state))).toEqual(['viewed', 'unviewed', 'changed-since-viewed'])
    }),
  )
})

describe('GitHubStrategy.pullRequestViewedFiles', () => {
  it.effect('reads every page, keeps each path exactly, and maps the three states', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runRead(call =>
        call.variables.after === null
          ? pageAnswer(
              head,
              [
                { path: 'src/a.ts', viewerViewedState: 'VIEWED' },
                { path: spacedPath, viewerViewedState: 'DISMISSED' },
              ],
              'cursor-1',
            )
          : pageAnswer(head, [{ path: 'src/b.ts', viewerViewedState: 'UNVIEWED' }]),
      )

      expect(result).toEqual({
        _tag: 'Success',
        success: {
          headSha: head,
          states: {
            'src/a.ts': 'viewed',
            [spacedPath]: 'changed-since-viewed',
            'src/b.ts': 'unviewed',
          },
          truncated: false,
        },
      })
      expect(calls.map(call => [call.operationName, call.variables.after])).toEqual([
        ['PrCockpitPullRequestViewedFiles', null],
        ['PrCockpitPullRequestViewedFiles', 'cursor-1'],
      ])
      expect(calls[0]?.variables).toEqual({ owner: 'octo-org', name: 'octo-repo', number: 7, after: null })
    }),
  )

  it.effect('reads only the one page after a cursor, and says whether another follows', () =>
    Effect.gen(function* () {
      const { strategy, port } = yield* strategyWith(call =>
        call.variables.after === 'cursor-3' ? pageAnswer(head, [{ path: 'src/late.ts', viewerViewedState: 'VIEWED' }], 'cursor-4') : pageAnswer(head, [], null),
      )
      const result = yield* Effect.result(strategy.pullRequestViewedFiles(target, { after: 'cursor-3' }))
      expect(settledOf(result)).toEqual({
        _tag: 'Success',
        success: { headSha: head, states: { 'src/late.ts': 'viewed' }, truncated: true, nextCursor: 'cursor-4' },
      })
      expect(port.graphqlCalls().map(call => [call.operationName, call.variables.after])).toEqual([['PrCockpitPullRequestViewedFiles', 'cursor-3']])
    }),
  )

  it.effect('stops after three pages and says the list is truncated', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runRead(call => {
        const after = call.variables.after
        const page = after === null ? 0 : Number(String(after).replace('cursor-', ''))
        return pageAnswer(head, [{ path: `f${page}.ts`, viewerViewedState: 'VIEWED' }], `cursor-${page + 1}`)
      })

      expect(result).toEqual({
        _tag: 'Success',
        success: {
          headSha: head,
          states: { 'f0.ts': 'viewed', 'f1.ts': 'viewed', 'f2.ts': 'viewed' },
          truncated: true,
          nextCursor: 'cursor-3',
        },
      })
      expect(calls.map(call => call.variables.after)).toEqual([null, 'cursor-1', 'cursor-2'])
    }),
  )

  it.effect('starts again once when the head moves between pages, dropping what it read at the old head', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runRead(
        inOrder([
          pageAnswer(head, [{ path: 'old-a.ts', viewerViewedState: 'VIEWED' }], 'cursor-1'),
          pageAnswer(newHead, [{ path: 'old-b.ts', viewerViewedState: 'UNVIEWED' }]),
          pageAnswer(newHead, [{ path: 'new-a.ts', viewerViewedState: 'VIEWED' }], 'cursor-1'),
          pageAnswer(newHead, [{ path: 'new-b.ts', viewerViewedState: 'UNVIEWED' }]),
        ]),
      )

      expect(result).toEqual({
        _tag: 'Success',
        success: {
          headSha: newHead,
          states: { 'new-a.ts': 'viewed', 'new-b.ts': 'unviewed' },
          truncated: false,
        },
      })
      expect(calls).toHaveLength(4)
    }),
  )

  it.effect('fails with a forge failure when the head moves again during the restarted read', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runRead(
        inOrder([
          pageAnswer(head, [{ path: 'a.ts', viewerViewedState: 'VIEWED' }], 'cursor-1'),
          pageAnswer(newHead, [{ path: 'b.ts', viewerViewedState: 'VIEWED' }]),
          pageAnswer(newHead, [{ path: 'c.ts', viewerViewedState: 'VIEWED' }], 'cursor-1'),
          pageAnswer(head, [{ path: 'd.ts', viewerViewedState: 'VIEWED' }]),
        ]),
      )

      expect(result._tag).toBe('Failure')
      expect(result._tag === 'Failure' && result.failure._tag).toBe('ForgeRequestFailed')
      expect(calls).toHaveLength(4)
    }),
  )

  it.effect('takes no files or a missing node as an unreadable answer, while an empty file list stays valid', () =>
    Effect.gen(function* () {
      const missingFiles = yield* runRead(
        inOrder([
          {
            _tag: 'Answer',
            data: { repository: { pullRequest: { headRefOid: head, files: null } } },
          },
        ]),
      )
      const missingNode = yield* runRead(inOrder([pageAnswer(head, [null])]))
      const empty = yield* runRead(inOrder([pageAnswer(head, [])]))

      expect(missingFiles.result._tag === 'Failure' && missingFiles.result.failure._tag).toBe('ForgeRequestFailed')
      expect(missingNode.result._tag === 'Failure' && missingNode.result.failure._tag).toBe('ForgeRequestFailed')
      expect(empty.result).toEqual({ _tag: 'Success', success: { headSha: head, states: {}, truncated: false } })
    }),
  )

  it.effect('says the list is truncated when GitHub has a next page without a cursor', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runRead(inOrder([pageAnswer(head, [{ path: 'a.ts', viewerViewedState: 'VIEWED' }], null, true)]))

      expect(result).toEqual({
        _tag: 'Success',
        success: { headSha: head, states: { 'a.ts': 'viewed' }, truncated: true },
      })
      expect(calls).toHaveLength(1)
    }),
  )

  it.effect('reports a missing pull request as not found', () =>
    Effect.gen(function* () {
      const { result } = yield* runRead(
        inOrder([
          {
            _tag: 'Answer',
            data: { repository: null },
            errors: [{ message: 'Could not resolve to a PullRequest with the number of 7.', type: 'NOT_FOUND' }],
          },
        ]),
      )

      expect(result._tag === 'Failure' && result.failure._tag).toBe('ForgePullRequestNotFound')
    }),
  )
})

describe('GitHubStrategy.setPullRequestFileViewed', () => {
  it.effect('marks a file as viewed at the head the person saw', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWrite({ path: spacedPath, viewed: true, expectedHeadSha: head }, inOrder([targetAnswer(head), markedAnswer(head)]))

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls).toEqual([
        { operationName: 'PrCockpitPullRequestActionTarget', variables: { owner: 'octo-org', name: 'octo-repo', number: 7 } },
        { operationName: 'PrCockpitMarkFileAsViewed', variables: { pullRequestId: nodeId, path: spacedPath } },
      ])
    }),
  )

  it.effect('removes the mark without a head check, even when the head has moved', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWrite({ path: spacedPath, viewed: false, expectedHeadSha: head }, inOrder([targetAnswer(newHead), unmarkedAnswer]))

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'Done' } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitUnmarkFileAsViewed'])
      expect(calls[1]?.variables).toEqual({ pullRequestId: nodeId, path: spacedPath })
    }),
  )

  it.effect('refuses to mark when the head already moved, sending nothing else', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWrite({ path: spacedPath, viewed: true, expectedHeadSha: head }, inOrder([targetAnswer(newHead)]))

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'HeadMoved', headSha: newHead } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
    }),
  )

  it.effect('takes the mark back and answers head moved when the head moved during the write', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWrite(
        { path: spacedPath, viewed: true, expectedHeadSha: head },
        inOrder([targetAnswer(head), markedAnswer(newHead), unmarkedAnswer]),
      )

      expect(result).toEqual({ _tag: 'Success', success: { _tag: 'HeadMoved', headSha: newHead } })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitMarkFileAsViewed', 'PrCockpitUnmarkFileAsViewed'])
      expect(calls[2]?.variables).toEqual({ pullRequestId: nodeId, path: spacedPath })
    }),
  )

  it.effect('answers unconfirmed and says the mark may be wrong when taking it back fails or has no answer', () =>
    Effect.gen(function* () {
      const lost = yield* runWrite(
        { path: spacedPath, viewed: true, expectedHeadSha: head },
        inOrder([targetAnswer(head), markedAnswer(newHead), failure(502, 'graphql answered 502')]),
      )
      const unanswered = yield* runWrite(
        { path: spacedPath, viewed: true, expectedHeadSha: head },
        inOrder([targetAnswer(head), markedAnswer(newHead), refused('unmarkFileAsViewed', 'FORBIDDEN', 'File is locked')]),
      )

      for (const written of [lost, unanswered]) {
        expect(written.result._tag).toBe('Success')
        expect(written.result._tag === 'Success' && written.result.success._tag).toBe('Unconfirmed')
        expect(written.result._tag === 'Success' && written.result.success._tag === 'Unconfirmed' && written.result.success.message).toContain(
          'may show as viewed',
        )
        expect(written.calls).toHaveLength(3)
      }
    }),
  )

  it.effect('reports what GitHub refuses as not permitted or blocked', () =>
    Effect.gen(function* () {
      const forbidden = yield* runWrite(
        { path: spacedPath, viewed: true, expectedHeadSha: head },
        inOrder([targetAnswer(head), refused('markFileAsViewed', 'FORBIDDEN', 'ada does not have permission to mark files as viewed')]),
      )
      const blocked = yield* runWrite(
        { path: spacedPath, viewed: true, expectedHeadSha: head },
        inOrder([targetAnswer(head), refused('markFileAsViewed', 'UNPROCESSABLE', 'File is locked')]),
      )

      expect(forbidden.result).toEqual({
        _tag: 'Success',
        success: { _tag: 'NotPermitted', message: 'ada does not have permission to mark files as viewed' },
      })
      expect(blocked.result).toEqual({ _tag: 'Success', success: { _tag: 'Blocked', message: 'File is locked' } })
    }),
  )

  it.effect('answers unconfirmed without retrying when the write never answered', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWrite(
        { path: spacedPath, viewed: true, expectedHeadSha: head },
        inOrder([targetAnswer(head), failure(null, 'connection reset')]),
      )

      expect(result).toEqual({
        _tag: 'Success',
        success: {
          _tag: 'Unconfirmed',
          message: `GitHub did not confirm marking ${spacedPath} as viewed on octo-org/octo-repo#7, which may have happened: connection reset. Read the pull request again before you retry.`,
        },
      })
      expect(calls.map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitMarkFileAsViewed'])
    }),
  )

  it.effect('never reports success when a mark answer names no head', () =>
    Effect.gen(function* () {
      const { result, calls } = yield* runWrite(
        { path: spacedPath, viewed: true, expectedHeadSha: head },
        inOrder([targetAnswer(head), { _tag: 'Answer', data: { markFileAsViewed: { pullRequest: null } } }]),
      )

      expect(result._tag).toBe('Success')
      expect(result._tag === 'Success' && result.success._tag).toBe('Unconfirmed')
      expect(calls).toHaveLength(2)
    }),
  )

  it.effect('reports a missing pull request as not found before or during the write', () =>
    Effect.gen(function* () {
      const missing = {
        _tag: 'Answer',
        data: { repository: null },
        errors: [{ message: 'Could not resolve to a PullRequest with the number of 7.', type: 'NOT_FOUND' }],
      } satisfies GraphqlReplay
      const before = yield* runWrite({ path: spacedPath, viewed: true, expectedHeadSha: head }, inOrder([missing]))
      const during = yield* runWrite(
        { path: spacedPath, viewed: true, expectedHeadSha: head },
        inOrder([targetAnswer(head), refused('markFileAsViewed', 'NOT_FOUND', 'Pull request was deleted')]),
      )

      expect(before.result._tag === 'Failure' && before.result.failure._tag).toBe('ForgePullRequestNotFound')
      expect(before.calls).toHaveLength(1)
      expect(during.result._tag === 'Failure' && during.result.failure._tag).toBe('ForgePullRequestNotFound')
      expect(during.calls).toHaveLength(2)
    }),
  )

  it.effect('takes the mark back when the caller is interrupted while the mark is in flight and the head moved', () =>
    Effect.gen(function* () {
      const markStarted = yield* Deferred.make<void>()
      const releaseMark = yield* Deferred.make<void>()
      const unmarkSent = yield* Deferred.make<void>()
      const { strategy, calls } = yield* controlledStrategy(operationName => {
        if (operationName === 'PrCockpitPullRequestActionTarget') {
          return answerOf(targetData(head))
        }
        if (operationName === 'PrCockpitMarkFileAsViewed') {
          return Effect.gen(function* () {
            yield* Deferred.succeed(markStarted, undefined)
            yield* Deferred.await(releaseMark)
            return yield* answerOf(markedData(newHead))
          })
        }
        if (operationName === 'PrCockpitUnmarkFileAsViewed') {
          return Effect.gen(function* () {
            yield* Deferred.succeed(unmarkSent, undefined)
            return yield* answerOf(unmarkedData)
          })
        }
        return Effect.fail(new GitHubRequestFailed({ host, status: 500, message: `unexpected ${operationName}` }))
      })
      const caller = yield* Effect.forkChild(strategy.setPullRequestFileViewed(target, { path: spacedPath, viewed: true, expectedHeadSha: head }))
      yield* Deferred.await(markStarted)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(releaseMark, undefined)
      yield* Deferred.await(unmarkSent)
      yield* Effect.yieldNow

      expect(calls().map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitMarkFileAsViewed', 'PrCockpitUnmarkFileAsViewed'])
    }),
  )

  it.effect('keeps the mark and sends nothing else when the caller is interrupted and the head did not move', () =>
    Effect.gen(function* () {
      const markStarted = yield* Deferred.make<void>()
      const releaseMark = yield* Deferred.make<void>()
      const { strategy, calls } = yield* controlledStrategy(operationName => {
        if (operationName === 'PrCockpitPullRequestActionTarget') {
          return answerOf(targetData(head))
        }
        if (operationName === 'PrCockpitMarkFileAsViewed') {
          return Effect.gen(function* () {
            yield* Deferred.succeed(markStarted, undefined)
            yield* Deferred.await(releaseMark)
            return yield* answerOf(markedData(head))
          })
        }
        return Effect.fail(new GitHubRequestFailed({ host, status: 500, message: `unexpected ${operationName}` }))
      })
      const caller = yield* Effect.forkChild(strategy.setPullRequestFileViewed(target, { path: spacedPath, viewed: true, expectedHeadSha: head }))
      yield* Deferred.await(markStarted)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(releaseMark, undefined)
      yield* Effect.yieldNow
      yield* Effect.yieldNow

      expect(calls().map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitMarkFileAsViewed'])
    }),
  )

  it.effect('answers unconfirmed after the limit when the mark never answers', () =>
    Effect.gen(function* () {
      const markStarted = yield* Deferred.make<void>()
      const { strategy, calls } = yield* controlledStrategy(operationName => {
        if (operationName === 'PrCockpitPullRequestActionTarget') {
          return answerOf(targetData(head))
        }
        if (operationName === 'PrCockpitMarkFileAsViewed') {
          return Deferred.succeed(markStarted, undefined).pipe(Effect.andThen(Effect.never))
        }
        return Effect.fail(new GitHubRequestFailed({ host, status: 500, message: `unexpected ${operationName}` }))
      })
      const waiting = yield* Effect.forkChild(strategy.setPullRequestFileViewed(target, { path: spacedPath, viewed: true, expectedHeadSha: head }))
      yield* Deferred.await(markStarted)
      yield* TestClock.adjust('29 seconds')
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust('1 second')
      const result = yield* Fiber.join(waiting)

      expect(result._tag).toBe('Unconfirmed')
      expect(result._tag === 'Unconfirmed' ? result.message : '').toContain('30 seconds')
      expect(calls().map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget', 'PrCockpitMarkFileAsViewed'])
    }),
  )

  it.effect('answers the existing failure after the limit when the head read never answers', () =>
    Effect.gen(function* () {
      const headReadStarted = yield* Deferred.make<void>()
      const { strategy, calls } = yield* controlledStrategy(operationName => {
        if (operationName === 'PrCockpitPullRequestActionTarget') {
          return Deferred.succeed(headReadStarted, undefined).pipe(Effect.andThen(Effect.never))
        }
        return Effect.fail(new GitHubRequestFailed({ host, status: 500, message: `unexpected ${operationName}` }))
      })
      const waiting = yield* Effect.forkChild(strategy.setPullRequestFileViewed(target, { path: spacedPath, viewed: true, expectedHeadSha: head }))
      yield* Deferred.await(headReadStarted)
      yield* TestClock.adjust('29 seconds')
      expect(waiting.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust('1 second')
      const settled = yield* Effect.result(Fiber.join(waiting))

      expect(settled._tag).toBe('Failure')
      expect(settled._tag === 'Failure' && settled.failure._tag).toBe('ForgeRequestFailed')
      expect(calls().map(call => call.operationName)).toEqual(['PrCockpitPullRequestActionTarget'])
    }),
  )

  it.effect('answers the existing unconfirmed result after the limit when the take back never answers', () =>
    Effect.gen(function* () {
      const unmarkStarted = yield* Deferred.make<void>()
      const { strategy, calls } = yield* controlledStrategy(operationName => {
        if (operationName === 'PrCockpitPullRequestActionTarget') {
          return answerOf(targetData(head))
        }
        if (operationName === 'PrCockpitMarkFileAsViewed') {
          return answerOf(markedData(newHead))
        }
        if (operationName === 'PrCockpitUnmarkFileAsViewed') {
          return Deferred.succeed(unmarkStarted, undefined).pipe(Effect.andThen(Effect.never))
        }
        return Effect.fail(new GitHubRequestFailed({ host, status: 500, message: `unexpected ${operationName}` }))
      })
      const waiting = yield* Effect.forkChild(strategy.setPullRequestFileViewed(target, { path: spacedPath, viewed: true, expectedHeadSha: head }))
      yield* Deferred.await(unmarkStarted)
      yield* TestClock.adjust('30 seconds')
      const result = yield* Fiber.join(waiting)

      expect(result._tag).toBe('Unconfirmed')
      expect(result._tag === 'Unconfirmed' ? result.message : '').toContain('may show as viewed')
      expect(calls()).toHaveLength(3)
    }),
  )
})
