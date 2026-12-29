import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { PullRequestLabelCandidate } from '../../../src/domain/pull-request-labels.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeOptions } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeThreadLinksTestServer } from '../../support/thread-links-test-server.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'

const target = makePullRequestTarget(7)
const host = ForgeHost.make('github.com')
const candidates: ReadonlyArray<PullRequestLabelCandidate> = [
  { name: 'area/web', color: '0000ff', description: 'The web area' },
  { name: 'bug', color: 'd73a4a', description: null },
  { name: 'good first issue', color: '00ff00', description: 'A small start' },
]
const detailWith = (overrides: Parameters<typeof makePullRequestDetail>[0] = {}) =>
  makePullRequestDetail({ number: 7, labels: [{ name: 'bug', color: 'd73a4a' }], ...overrides })

const serverWith = (forgeOptions: Partial<InMemoryForgeOptions> = {}) =>
  Effect.gen(function* () {
    const forge = makeInMemoryForgeStrategy({
      viewer: 'ada',
      forgeName: 'GitHub',
      details: [detailWith()],
      labelCandidates: candidates,
      ...forgeOptions,
    })
    const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [forge] })

    return { forge, server }
  })

describe('PullRequestLabels.labelCandidates', () => {
  it.effect('lists the repository labels and hasMore from the forge, with applied labels missing from the page first', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith({ labelsHasMore: true })
      forge.updateDetail(
        detailWith({
          labels: [
            { name: 'other/applied', color: 'abcdef' },
            { name: 'bug', color: 'd73a4a' },
          ],
        }),
      )
      expect(yield* server.labels.labelCandidates({ pullRequest: target })).toEqual({
        _tag: 'Found',
        labels: [{ name: 'other/applied', color: 'abcdef', description: null }, ...candidates],
        hasMore: true,
      })
      expect(forge.labelCandidateReads()).toEqual([target])
    }),
  )

  it.effect('answers unsupported host, not found, sign-in and forge failures as read outcomes', () =>
    Effect.gen(function* () {
      const { server } = yield* serverWith()
      expect(yield* server.labels.labelCandidates({ pullRequest: { ...target, host: ForgeHost.make('git.example.com') } })).toMatchObject({
        _tag: 'UnsupportedHost',
        host: 'git.example.com',
      })
      expect(yield* server.labels.labelCandidates({ pullRequest: makePullRequestTarget(99) })).toMatchObject({ _tag: 'NotFound' })

      const broken = yield* serverWith({ failLabelCandidates: () => new ForgeRequestFailed({ host, message: 'GitHub did not answer' }) })
      expect(yield* broken.server.labels.labelCandidates({ pullRequest: target })).toEqual({
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        message: 'GitHub did not answer',
      })

      const signedOut = yield* serverWith({
        viewer: new ForgeSignInRequired({ host, reason: 'signed-out', message: 'No GitHub account is signed in', hint: 'Run `gh auth login`.' }),
      })
      expect(yield* signedOut.server.labels.labelCandidates({ pullRequest: target })).toMatchObject({
        _tag: 'SignInRequired',
        host,
        forgeName: 'GitHub',
      })
    }),
  )
})

describe('PullRequestLabels.changeLabels', () => {
  it.effect('adds and removes labels, reads the pull request fresh afterwards and tells every open view to read again', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      yield* server.details.detail(target)
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      const outcome = yield* server.labels.changeLabels({ pullRequest: target, add: ['good first issue', 'area/web'], remove: ['bug'] })

      expect(outcome).toEqual({ _tag: 'Done' })
      expect(forge.labelChangeRuns()).toEqual([{ pullRequest: target, change: { add: ['good first issue', 'area/web'], remove: ['bug'] } }])
      expect(yield* Fiber.join(signals)).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      const reread = yield* server.details.detail(target)
      expect(reread).toMatchObject({
        _tag: 'Found',
        detail: {
          labels: [
            { name: 'good first issue', color: '00ff00' },
            { name: 'area/web', color: '0000ff' },
          ],
        },
      })
      expect(forge.detailReads()).toEqual([target, target, target])
    }),
  )

  it.effect('refuses without triage access before asking the forge to write, and still reads again', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith({ details: [detailWith({ viewerMayLabel: false })] })
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      expect(yield* server.labels.changeLabels({ pullRequest: target, add: ['bug'], remove: [] })).toEqual({
        _tag: 'NotPermitted',
        message: 'Your GitHub permissions do not let you change the labels of #7.',
      })
      expect(forge.labelChangeRuns()).toEqual([])
      expect(yield* Fiber.join(signals)).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
    }),
  )

  it.effect('answers a refused part of the change, a blocked one and a lost answer as the forge answered them', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      forge.answerNextChangeLabels({
        _tag: 'PartlyChanged',
        refused: [{ name: 'bug', change: 'remove', message: 'Label is locked' }],
      })
      expect(yield* server.labels.changeLabels({ pullRequest: target, add: ['area/web'], remove: ['bug'] })).toEqual({
        _tag: 'PartlyChanged',
        refused: [{ name: 'bug', change: 'remove', message: 'Label is locked' }],
      })

      forge.answerNextChangeLabels({ _tag: 'Blocked', message: 'Validation Failed' })
      expect(yield* server.labels.changeLabels({ pullRequest: target, add: ['missing'], remove: [] })).toEqual({
        _tag: 'Blocked',
        message: 'Validation Failed',
      })

      forge.answerNextChangeLabels(new ForgeRequestFailed({ host, message: 'answer lost' }))
      expect(yield* server.labels.changeLabels({ pullRequest: target, add: ['bug'], remove: [] })).toEqual({
        _tag: 'ForgeRequestFailed',
        host,
        forgeName: 'GitHub',
        message: 'answer lost',
      })
    }),
  )

  it.effect('answers unsupported host, not found and forge failures as read outcomes', () =>
    Effect.gen(function* () {
      const { server } = yield* serverWith()
      expect(
        yield* server.labels.changeLabels({ pullRequest: { ...target, host: ForgeHost.make('git.example.com') }, add: ['bug'], remove: [] }),
      ).toMatchObject({ _tag: 'UnsupportedHost', host: 'git.example.com' })
      expect(yield* server.labels.changeLabels({ pullRequest: makePullRequestTarget(99), add: ['bug'], remove: [] })).toMatchObject({
        _tag: 'NotFound',
      })
    }),
  )

  it.effect('finishes the whole label batch and announces it when the caller is interrupted after the write starts', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [detailWith()],
        labelCandidates: candidates,
      })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const wrapped = {
        ...forge,
        strategy: {
          ...forge.strategy,
          changeLabels: (pullRequest: Parameters<typeof forge.strategy.changeLabels>[0], change: Parameters<typeof forge.strategy.changeLabels>[1]) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* forge.strategy.changeLabels(pullRequest, change)
            }),
        },
      }
      const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [wrapped] })
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow
      const caller = yield* Effect.forkChild(server.labels.changeLabels({ pullRequest: target, add: ['good first issue', 'area/web'], remove: ['bug'] }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(release, undefined)
      const announced = yield* Fiber.join(signals).pipe(Effect.timeout('2 seconds'))
      expect(announced).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      expect(forge.labelChangeRuns()).toEqual([{ pullRequest: target, change: { add: ['good first issue', 'area/web'], remove: ['bug'] } }])
      const detail = yield* forge.strategy.pullRequestDetail(target)
      expect(detail.labels).toEqual([
        { name: 'good first issue', color: '00ff00' },
        { name: 'area/web', color: '0000ff' },
      ])
    }),
  )

  it.effect('finishes the label write and announces it when the caller is interrupted during the fresh read before it', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [detailWith()],
        labelCandidates: candidates,
      })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const wrapped = {
        ...forge,
        strategy: {
          ...forge.strategy,
          pullRequestDetail: (pullRequest: Parameters<typeof forge.strategy.pullRequestDetail>[0]) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* forge.strategy.pullRequestDetail(pullRequest)
            }),
        },
      }
      const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [wrapped] })
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow
      const caller = yield* Effect.forkChild(server.labels.changeLabels({ pullRequest: target, add: ['good first issue'], remove: ['bug'] }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(release, undefined)
      const announced = yield* Fiber.join(signals).pipe(Effect.timeout('2 seconds'))
      expect(announced).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      expect(forge.labelChangeRuns()).toEqual([{ pullRequest: target, change: { add: ['good first issue'], remove: ['bug'] } }])
      const detail = yield* forge.strategy.pullRequestDetail(target)
      expect(detail.labels).toEqual([{ name: 'good first issue', color: '00ff00' }])
    }),
  )

  it.effect('writes nothing when the permission check refuses after the caller left', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [detailWith({ viewerMayLabel: false })],
        labelCandidates: candidates,
      })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const wrapped = {
        ...forge,
        strategy: {
          ...forge.strategy,
          pullRequestDetail: (pullRequest: Parameters<typeof forge.strategy.pullRequestDetail>[0]) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* forge.strategy.pullRequestDetail(pullRequest)
            }),
        },
      }
      const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [wrapped] })
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow
      const caller = yield* Effect.forkChild(server.labels.changeLabels({ pullRequest: target, add: ['bug'], remove: [] }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(release, undefined)
      const announced = yield* Fiber.join(signals).pipe(Effect.timeout('2 seconds'))
      expect(announced).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      expect(forge.labelChangeRuns()).toEqual([])
      const detail = yield* forge.strategy.pullRequestDetail(target)
      expect(detail.labels).toEqual([{ name: 'bug', color: 'd73a4a' }])
    }),
  )
})
