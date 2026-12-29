import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { prCockpitPullRequestsEditText } from '../../../src/contracts/pull-request-text-edit-contract.ts'
import { prCockpitViewExposures } from '../../../src/exposures.ts'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeOptions } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestDetail, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeThreadLinksTestServer } from '../../support/thread-links-test-server.ts'
import { ForgeRequestFailed } from '../../../src/server/forge/forge-strategy.ts'

const target = makePullRequestTarget(7)
const head = 'f3c2a1b0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4'

const serverWith = (forgeOptions: Partial<InMemoryForgeOptions> = {}) =>
  Effect.gen(function* () {
    const forge = makeInMemoryForgeStrategy({
      viewer: 'ada',
      forgeName: 'GitHub',
      details: [makePullRequestDetail({ number: 7, title: 'Add the merge queue', body: 'Line one\r\nLine two', headSha: head })],
      ...forgeOptions,
    })
    return { forge, server: yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [forge] }) }
  })

describe('PullRequestTextEdits.edit', () => {
  it.effect('edits the title when the text still matches, then tells every open view to read again', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      const edit = { _tag: 'Title' as const, title: 'Add the merge queue (fixed)', expectedTitle: 'Add the merge queue' }
      const outcome = yield* server.textEdits.edit({ pullRequest: target, edit })

      expect(outcome).toEqual({ _tag: 'Done' })
      expect(forge.textEdits()).toEqual([{ pullRequest: target, edit }])
      const detail = yield* server.details.detail(target)
      expect(detail._tag === 'Found' && detail.detail.title).toBe('Add the merge queue (fixed)')
      expect([...(yield* Fiber.join(signals))]).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
    }),
  )

  it.effect('treats a save whose text is already on the forge as Done when its answer was lost, without writing again', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()

      const title = yield* server.textEdits.edit({
        pullRequest: target,
        edit: { _tag: 'Title', title: 'Add the merge queue', expectedTitle: 'Old title' },
      })
      expect(title).toEqual({ _tag: 'Done' })
      const description = yield* server.textEdits.edit({
        pullRequest: target,
        edit: { _tag: 'Description', body: 'Line one\r\nLine two', expectedBody: 'Old body' },
      })
      expect(description).toEqual({ _tag: 'Done' })
      const alreadyExpected = yield* server.textEdits.edit({
        pullRequest: target,
        edit: { _tag: 'Title', title: 'Add the merge queue', expectedTitle: 'Add the merge queue' },
      })
      expect(alreadyExpected).toEqual({ _tag: 'Done' })
      expect(forge.textEdits()).toEqual([])
    }),
  )

  it.effect('runs concurrent description edits for one pull request one after another in arrival order', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const base = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [makePullRequestDetail({ number: 7, title: 'Add the merge queue', body: '- [ ] One\n- [ ] Two\n', headSha: head })],
      })
      let editCalls = 0
      const wrapped = {
        ...base,
        strategy: {
          ...base.strategy,
          editPullRequestText: (
            pullRequest: Parameters<typeof base.strategy.editPullRequestText>[0],
            asked: Parameters<typeof base.strategy.editPullRequestText>[1],
          ) =>
            Effect.gen(function* () {
              editCalls += 1
              if (editCalls === 1) {
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(release)
              }
              return yield* base.strategy.editPullRequestText(pullRequest, asked)
            }),
        },
      }
      const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [wrapped] })
      const firstEdit = { _tag: 'Description' as const, body: '- [x] One\n- [ ] Two\n', expectedBody: '- [ ] One\n- [ ] Two\n' }
      const secondEdit = { _tag: 'Description' as const, body: '- [x] One\n- [x] Two\n', expectedBody: '- [x] One\n- [ ] Two\n' }
      const first = yield* Effect.forkChild(server.textEdits.edit({ pullRequest: target, edit: firstEdit }))
      yield* Deferred.await(started)
      const second = yield* Effect.forkChild(server.textEdits.edit({ pullRequest: target, edit: secondEdit }))
      yield* Effect.repeat(Effect.yieldNow, { times: 20 })
      expect(second.pollUnsafe()).toBeUndefined()
      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(first)).toEqual({ _tag: 'Done' })
      expect(yield* Fiber.join(second)).toEqual({ _tag: 'Done' })
      expect(base.textEdits()).toEqual([
        { pullRequest: target, edit: firstEdit },
        { pullRequest: target, edit: secondEdit },
      ])
      const detail = yield* base.strategy.pullRequestDetail(target)
      expect(detail.body).toBe(secondEdit.body)
    }),
  )

  it.effect('answers ChangedOnForge with the current title and writes nothing when the title changed on the forge', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()

      const outcome = yield* server.textEdits.edit({
        pullRequest: target,
        edit: { _tag: 'Title', title: 'My title', expectedTitle: 'Old title' },
      })

      expect(outcome).toEqual({ _tag: 'ChangedOnForge', current: 'Add the merge queue' })
      expect(forge.textEdits()).toEqual([])
    }),
  )

  it.effect('answers ChangedOnForge with the current description and writes nothing when the description changed on the forge', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()

      const outcome = yield* server.textEdits.edit({
        pullRequest: target,
        edit: { _tag: 'Description', body: 'My body', expectedBody: 'Old body' },
      })

      expect(outcome).toEqual({ _tag: 'ChangedOnForge', current: 'Line one\r\nLine two' })
      expect(forge.textEdits()).toEqual([])
    }),
  )

  it.effect('compares raw text exactly: a description with LF instead of CRLF is already changed on the forge', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()

      const outcome = yield* server.textEdits.edit({
        pullRequest: target,
        edit: { _tag: 'Description', body: 'Line one\nLine two', expectedBody: 'Line one\nLine two' },
      })

      expect(outcome).toEqual({ _tag: 'ChangedOnForge', current: 'Line one\r\nLine two' })
      expect(forge.textEdits()).toEqual([])
    }),
  )

  it.effect('writes a description exactly as given, keeping CRLF, and never normalises either side', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      const edit = { _tag: 'Description' as const, body: 'New one\r\nNew two\r\n', expectedBody: 'Line one\r\nLine two' }

      const outcome = yield* server.textEdits.edit({ pullRequest: target, edit })

      expect(outcome).toEqual({ _tag: 'Done' })
      expect(forge.textEdits()).toEqual([{ pullRequest: target, edit }])
      const detail = yield* server.details.detail(target)
      expect(detail._tag === 'Found' && detail.detail.body).toBe('New one\r\nNew two\r\n')
    }),
  )

  it.effect('refuses to edit when the viewer may not edit, without asking the forge, even when the text changed', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith({
        details: [makePullRequestDetail({ number: 7, title: 'Add the merge queue', viewerMayEdit: false })],
      })

      const outcome = yield* server.textEdits.edit({
        pullRequest: target,
        edit: { _tag: 'Title', title: 'My title', expectedTitle: 'Old title' },
      })

      expect(outcome).toEqual({ _tag: 'NotPermitted', message: 'Your GitHub permissions do not let you edit #7.' })
      expect(forge.textEdits()).toEqual([])
    }),
  )

  it.effect('reports an unreachable forge as ForgeRequestFailed and still forgets the shared answers', () =>
    Effect.gen(function* () {
      const { server, forge } = yield* serverWith()
      forge.answerNextTextEdit(new ForgeRequestFailed({ host: ForgeHost.make('github.com'), message: 'answer lost' }))

      const outcome = yield* server.textEdits.edit({
        pullRequest: target,
        edit: { _tag: 'Title', title: 'My title', expectedTitle: 'Add the merge queue' },
      })

      expect(outcome).toEqual({ _tag: 'ForgeRequestFailed', host: 'github.com', forgeName: 'GitHub', message: 'answer lost' })
      expect(forge.textEdits()).toHaveLength(1)
      yield* server.details.detail(target)
      expect(forge.detailReads()).toHaveLength(2)
    }),
  )

  it.effect('answers UnsupportedHost for a forge nobody serves', () =>
    Effect.gen(function* () {
      const { server } = yield* serverWith()
      const elsewhere = PullRequestTarget.make({ ...target, host: ForgeHost.make('git.example.com') })

      const outcome = yield* server.textEdits.edit({
        pullRequest: elsewhere,
        edit: { _tag: 'Title', title: 'My title', expectedTitle: 'Add the merge queue' },
      })

      expect(outcome).toMatchObject({ _tag: 'UnsupportedHost', host: 'git.example.com' })
    }),
  )

  it.effect('finishes the edit and announces it when the caller is interrupted after the write starts', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [makePullRequestDetail({ number: 7, title: 'Add the merge queue', body: 'Line one\r\nLine two', headSha: head })],
      })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const edit = { _tag: 'Title' as const, title: 'Add the merge queue (fixed)', expectedTitle: 'Add the merge queue' }
      const wrapped = {
        ...forge,
        strategy: {
          ...forge.strategy,
          editPullRequestText: (
            pullRequest: Parameters<typeof forge.strategy.editPullRequestText>[0],
            asked: Parameters<typeof forge.strategy.editPullRequestText>[1],
          ) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* forge.strategy.editPullRequestText(pullRequest, asked)
            }),
        },
      }
      const server = yield* makeThreadLinksTestServer({ threads: [], origins: {}, forges: [wrapped] })
      const signals = yield* server.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow
      const caller = yield* Effect.forkChild(server.textEdits.edit({ pullRequest: target, edit }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(release, undefined)
      const announced = yield* Fiber.join(signals).pipe(Effect.timeout('2 seconds'))
      expect(announced).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      expect(forge.textEdits()).toEqual([{ pullRequest: target, edit }])
      const detail = yield* forge.strategy.pullRequestDetail(target)
      expect(detail.title).toBe('Add the merge queue (fixed)')
    }),
  )

  it.effect('finishes the edit and announces it when the caller is interrupted during the fresh read before it', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [makePullRequestDetail({ number: 7, title: 'Add the merge queue', body: 'Line one\r\nLine two', headSha: head })],
      })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const edit = { _tag: 'Title' as const, title: 'New title', expectedTitle: 'Add the merge queue' }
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
      const caller = yield* Effect.forkChild(server.textEdits.edit({ pullRequest: target, edit }))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(release, undefined)
      const announced = yield* Fiber.join(signals).pipe(Effect.timeout('2 seconds'))
      expect(announced).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      expect(forge.textEdits()).toEqual([{ pullRequest: target, edit }])
      const detail = yield* forge.strategy.pullRequestDetail(target)
      expect(detail.title).toBe('New title')
    }),
  )

  it.effect('writes nothing when the changed-on-forge check refuses after the caller left', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [makePullRequestDetail({ number: 7, title: 'Add the merge queue', body: 'Line one\r\nLine two', headSha: head })],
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
      const caller = yield* Effect.forkChild(
        server.textEdits.edit({
          pullRequest: target,
          edit: { _tag: 'Title', title: 'New title', expectedTitle: 'Old title' },
        }),
      )
      yield* Deferred.await(started)
      yield* Fiber.interrupt(caller)
      yield* Deferred.succeed(release, undefined)
      const announced = yield* Fiber.join(signals).pipe(Effect.timeout('2 seconds'))
      expect(announced).toMatchObject([{ reason: 'invalidated', pullRequest: target }])
      expect(forge.textEdits()).toEqual([])
      const detail = yield* forge.strategy.pullRequestDetail(target)
      expect(detail.title).toBe('Add the merge queue')
    }),
  )
})

describe('prCockpit.pullRequests.editText exposure', () => {
  it('is exposed to PR Cockpit views only, never as an agent tool', () => {
    const exposures = prCockpitViewExposures.filter(entry => entry.operation === prCockpitPullRequestsEditText.id)
    expect(exposures).toHaveLength(1)
    expect(exposures[0]).toMatchObject({ _tag: 'View', operation: 'prCockpit.pullRequests.editText' })
  })
})
