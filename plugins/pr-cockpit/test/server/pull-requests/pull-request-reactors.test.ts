import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Effect, Option } from 'effect'
import { TestClock } from 'effect/testing'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeOptions } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestActivity, makePullRequestComment, makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeThreadLinksTestServer } from '../../support/thread-links-test-server.ts'
import { reactionSignatureOf } from '../../../src/domain/pull-request-reactors.ts'
import type { PullRequestReactors } from '../../../src/domain/pull-request-reactors.ts'
import { ForgeRequestFailed } from '../../../src/server/forge/forge-strategy.ts'

const target = makePullRequestTarget(7)
const other = makePullRequestTarget(8)
const commentReactions: PullRequestReactors = {
  reactions: [{ content: 'thumbs-up', count: 3, names: ['you', 'bo', 'chloe'] }],
}
const descriptionReactions: PullRequestReactors = {
  reactions: [{ content: 'heart', count: 1, names: ['grace'] }],
}
const otherReactions: PullRequestReactors = {
  reactions: [{ content: 'rocket', count: 1, names: ['linus'] }],
}
const signatureOf = (reactions: PullRequestReactors['reactions']) =>
  reactionSignatureOf(reactions.map(reaction => ({ ...reaction, viewerHasReacted: reaction.names.includes('you') })))
const commentSignature = signatureOf(commentReactions.reactions)
const commentSignatureFour = reactionSignatureOf([{ content: 'thumbs-up', count: 4, viewerHasReacted: true }])
const descriptionSignature = signatureOf(descriptionReactions.reactions)
const otherSignature = signatureOf(otherReactions.reactions)

const serverWith = (options: Partial<InMemoryForgeOptions> = {}) =>
  Effect.gen(function* () {
    const detail = makePullRequestDetail({ number: 7 })
    const forge = makeInMemoryForgeStrategy({
      viewer: 'ada',
      forgeName: 'GitHub',
      details: [detail, makePullRequestDetail({ number: 8 })],
      activities: [
        {
          pullRequest: target,
          activity: makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1' })] }),
        },
        {
          pullRequest: other,
          activity: makePullRequestActivity(),
        },
      ],
      reactors: [
        { pullRequest: target, subjectId: 'comment-1', reactors: commentReactions },
        { pullRequest: target, subjectId: null, reactors: descriptionReactions },
        { pullRequest: other, subjectId: null, reactors: otherReactions },
      ],
      ...options,
    })
    const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [forge] })

    return { forge, server, detail }
  })

describe('PullRequestDetails.reactors', () => {
  it.effect('shares one read of who reacted for 60 seconds, for each remark separately, and reads again after that', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()

      expect(yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })).toEqual({
        _tag: 'Found',
        reactors: commentReactions,
      })
      expect(yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })).toEqual({
        _tag: 'Found',
        reactors: commentReactions,
      })
      expect(forge.reactorReads()).toHaveLength(1)

      expect(yield* server.details.reactors({ pullRequest: target, subjectId: null, signature: descriptionSignature })).toEqual({
        _tag: 'Found',
        reactors: descriptionReactions,
      })
      expect(forge.reactorReads()).toHaveLength(2)

      yield* TestClock.adjust('59 seconds')
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      expect(forge.reactorReads()).toHaveLength(2)

      yield* TestClock.adjust('2 seconds')
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      expect(forge.reactorReads()).toHaveLength(3)
    }),
  )

  it.effect('does not keep a failed reading, and answers a missing pull request or an unsupported host', () =>
    Effect.gen(function* () {
      let fail = true
      const { server, forge } = yield* serverWith({
        failReactors: () => (fail ? new ForgeRequestFailed({ host: target.host, message: 'answered 502' }) : undefined),
      })

      expect(yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })).toMatchObject({
        _tag: 'ForgeRequestFailed',
      })
      fail = false
      expect(yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })).toEqual({
        _tag: 'Found',
        reactors: commentReactions,
      })
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      expect(forge.reactorReads()).toHaveLength(2)

      const unsupported = PullRequestTarget.make({ ...target, host: ForgeHost.make('forge.example') })
      expect(yield* server.details.reactors({ pullRequest: unsupported, subjectId: null, signature: descriptionSignature })).toMatchObject({
        _tag: 'UnsupportedHost',
      })

      const missing = yield* serverWith({ reactors: [] })
      expect(yield* missing.server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })).toMatchObject({
        _tag: 'ForgeRequestFailed',
      })
    }),
  )

  it.effect('forgets one pull request’s names on invalidate, keeps another one’s, and forgets them all when none is named', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      yield* server.details.reactors({ pullRequest: target, subjectId: null, signature: descriptionSignature })
      yield* server.details.reactors({ pullRequest: other, subjectId: null, signature: otherSignature })
      expect(forge.reactorReads()).toHaveLength(3)

      yield* server.details.invalidate(Option.some(target))
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      yield* server.details.reactors({ pullRequest: target, subjectId: null, signature: descriptionSignature })
      yield* server.details.reactors({ pullRequest: other, subjectId: null, signature: otherSignature })
      expect(forge.reactorReads()).toHaveLength(5)

      yield* server.details.invalidate(Option.none())
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      yield* server.details.reactors({ pullRequest: other, subjectId: null, signature: otherSignature })
      expect(forge.reactorReads()).toHaveLength(7)
    }),
  )

  it.effect('reads past the cache when the counts the view shows change, once per disagreement, and keeps each signature until it expires', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      expect(forge.reactorReads()).toHaveLength(1)

      const changed = yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignatureFour })
      expect(changed).toEqual({ _tag: 'Found', reactors: commentReactions })
      expect(forge.reactorReads()).toHaveLength(2)
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignatureFour })
      expect(forge.reactorReads()).toHaveLength(2)
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      expect(forge.reactorReads()).toHaveLength(2)

      yield* TestClock.adjust('61 seconds')
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignatureFour })
      expect(forge.reactorReads()).toHaveLength(3)
    }),
  )

  it.effect('forgets the names when the pull request is seen to change and the conversation starts over', () =>
    Effect.gen(function* () {
      const { server, forge, detail } = yield* serverWith()
      yield* server.details.detail(target)
      yield* server.details.activity(target)
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      expect(forge.reactorReads()).toHaveLength(1)

      forge.updateDetail({ ...detail, updatedAt: DateTime.makeUnsafe('2026-12-02T09:00:00Z') })
      yield* server.details.readFreshDetail(target)
      yield* server.details.activity(target)
      yield* server.details.reactors({ pullRequest: target, subjectId: 'comment-1', signature: commentSignature })
      expect(forge.activityReads()).toHaveLength(2)
      expect(forge.reactorReads()).toHaveLength(2)
    }),
  )
})
