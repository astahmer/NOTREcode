import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeOptions } from '../../support/in-memory-forge-strategy.ts'
import {
  makePullRequestActivity,
  makePullRequestComment,
  makePullRequestDetail,
  makePullRequestTarget,
  makeReviewThread,
} from '../../support/pull-request-fixtures.ts'
import { makeThreadLinksTestServer } from '../../support/thread-links-test-server.ts'
import { ForgeRequestFailed } from '../../../src/server/forge/forge-strategy.ts'

const target = makePullRequestTarget(7)
const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'

const serverWith = (forgeOptions: Partial<InMemoryForgeOptions> = {}) =>
  Effect.gen(function* () {
    const forge = makeInMemoryForgeStrategy({
      viewer: 'ada',
      forgeName: 'GitHub',
      details: [makePullRequestDetail({ number: 7, headSha: head })],
      activities: [{ pullRequest: target, activity: makePullRequestActivity({ threads: [makeReviewThread()] }) }],
      ...forgeOptions,
    })
    return { forge, server: yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [forge] }) }
  })

type Server = Effect.Success<ReturnType<typeof serverWith>>['server']

const activityOf = (server: Server) =>
  Effect.map(server.details.activity(target), answer => {
    if (answer._tag !== 'Found') {
      throw new Error(`no conversation: ${answer._tag}`)
    }
    return answer.activity
  })

describe('PullRequestDetails.activity', () => {
  it.effect('shares one read of the conversation until somebody writes to it', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      yield* server.details.activity(target)
      yield* server.details.activity(target)
      expect(forge.activityReads()).toHaveLength(1)

      yield* server.reviews.write({ pullRequest: target, write: { _tag: 'Comment', body: 'Hello' } })

      expect((yield* activityOf(server)).comments.map(({ body }) => body)).toEqual(['Hello'])
      expect(forge.activityReads()).toHaveLength(2)
    }),
  )
  it.effect('reads the conversation again in every depth after somebody writes to it', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      yield* server.details.activity(target)
      yield* server.details.activity({ ...target, depth: 2 })
      expect(forge.activityReads()).toHaveLength(2)

      yield* server.reviews.write({ pullRequest: target, write: { _tag: 'Comment', body: 'Hello' } })

      yield* server.details.activity(target)
      yield* server.details.activity({ ...target, depth: 2 })
      expect(forge.activityReads()).toHaveLength(4)
    }),
  )
})

describe('PullRequestReviews.write', () => {
  it.effect('submits a review with its inline comments, then tells every open view to read again', () =>
    Effect.gen(function* () {
      const { server } = yield* serverWith()
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      const outcome = yield* server.reviews.write({
        pullRequest: target,
        write: {
          _tag: 'SubmitReview',
          verdict: 'approve',
          body: 'Ship it.',
          comments: [{ anchor: { path: 'src/queue.ts', start: null, end: { side: 'old', line: 2 } }, body: 'Good riddance.' }],
          expectedHeadSha: head,
        },
      })

      expect(outcome).toEqual({ _tag: 'Done' })
      const activity = yield* activityOf(server)
      expect(activity.reviews).toMatchObject([{ state: 'approved', body: 'Ship it.', author: { login: 'ada' } }])
      expect(activity.threads.at(-1)).toMatchObject({ path: 'src/queue.ts', side: 'old', line: 2, comments: [{ body: 'Good riddance.' }] })
      expect([...(yield* Fiber.join(signals))]).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
    }),
  )

  it.effect('reads again after a lost answer too, since the comment may have been posted', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      yield* server.details.activity(target)
      forge.answerNextReviewWrite(new ForgeRequestFailed({ host: ForgeHost.make('github.com'), message: 'answer lost' }))

      const outcome = yield* server.reviews.write({ pullRequest: target, write: { _tag: 'Comment', body: 'Hello' } })

      expect(outcome).toMatchObject({ _tag: 'ForgeRequestFailed', message: 'answer lost' })
      yield* server.details.activity(target)
      expect(forge.activityReads()).toHaveLength(2)
    }),
  )

  it.effect('finishes a review write and announces it when the caller is interrupted during the write', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [makePullRequestDetail({ number: 7, headSha: head })],
        activities: [{ pullRequest: target, activity: makePullRequestActivity({ threads: [makeReviewThread()] }) }],
      })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const wrapped = {
        ...forge,
        strategy: {
          ...forge.strategy,
          runReviewWrite: (pullRequest: Parameters<typeof forge.strategy.runReviewWrite>[0], write: Parameters<typeof forge.strategy.runReviewWrite>[1]) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* forge.strategy.runReviewWrite(pullRequest, write)
            }),
        },
      }
      const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [wrapped] })
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow
      const caller = yield* Effect.forkChild(server.reviews.write({ pullRequest: target, write: { _tag: 'Comment', body: 'Hello' } }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(release, undefined)
      const announced = yield* Fiber.join(signals).pipe(Effect.timeout('2 seconds'))
      expect(announced).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      expect(forge.reviewWrites()).toEqual([{ pullRequest: target, write: { _tag: 'Comment', body: 'Hello' } }])
      expect((yield* activityOf(server)).comments.map(({ body }) => body)).toEqual(['Hello'])
    }),
  )

  it.effect('answers UnsupportedHost for a forge nobody serves', () =>
    Effect.gen(function* () {
      const { server } = yield* serverWith()
      const elsewhere = PullRequestTarget.make({ ...target, host: ForgeHost.make('git.example.com') })
      const outcome = yield* server.reviews.write({ pullRequest: elsewhere, write: { _tag: 'Comment', body: 'Hello' } })
      expect(outcome).toMatchObject({ _tag: 'UnsupportedHost', host: 'git.example.com' })
    }),
  )
})

describe('PullRequestReviews reads', () => {
  it.effect('reads the rest of a long thread', () =>
    Effect.gen(function* () {
      const { server } = yield* serverWith({
        laterThreadComments: [{ threadId: 'thread-1', comments: [makePullRequestComment({ id: 'later' })] }],
      })
      const answer = yield* server.reviews.threadComments({ pullRequest: target, threadId: 'thread-1', cursor: 'next' })
      expect(answer).toMatchObject({ _tag: 'Found', page: { comments: [{ id: 'later' }], nextCommentsCursor: null } })
    }),
  )

  it.effect('finds reviewers by login, and shows one as asked once the request went through', () =>
    Effect.gen(function* () {
      const { server } = yield* serverWith({
        reviewerCandidates: ['grace', 'linus'].map(login => ({ login, kind: 'person', name: null, avatarUrl: null, isRequested: false })),
      })
      yield* server.reviews.write({
        pullRequest: target,
        write: { _tag: 'SetReviewerRequested', reviewer: { login: 'grace', kind: 'person' }, requested: true },
      })
      const answer = yield* server.reviews.reviewerCandidates({ pullRequest: target, query: 'gra' })
      expect(answer).toMatchObject({ _tag: 'Found', reviewers: { candidates: [{ login: 'grace', isRequested: true }] } })
    }),
  )
})
