import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { type NotificationEvent, notifyPublish, notifyResolve, type ResolveEvent } from '@notrecode/runtime-contracts/notifications'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Path, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { type WebAuthPluginOptions, webAuthPlugin } from '../src/plugin.ts'
import { webAccessRequests, webApproveAccess, webDenyAccess, webRequestAccess, webRequestStatus } from '../src/contracts.ts'
import { webAccessRequestKind } from '../src/notification.ts'

const owner = human('owner')
const start = 1_000_000

type Published = ReadonlyArray<{ readonly event: NotificationEvent; readonly by: string }>

interface Received {
  readonly published: Ref.Ref<Published>
  readonly resolved: Ref.Ref<ReadonlyArray<ResolveEvent>>
}

/** A stand-in receiver (not the inbox): records each event and who published it. */
const recordingReceiver = (received: Received) =>
  definePlugin({
    id: 'recording-receiver',
    version: '1',
    operations: [notifyPublish, notifyResolve],
    setup: Effect.succeed([
      contribute(notifyPublish).impl({
        name: 'record',
        run: event =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            yield* Ref.update(received.published, all => [...all, { event, by: invocation.participant.id }])

            return { _tag: 'Accepted' as const }
          }),
      }),
      contribute(notifyResolve).impl({
        name: 'record',
        run: input => Ref.update(received.resolved, all => [...all, input]).pipe(Effect.as({ _tag: 'Accepted' as const })),
      }),
    ]),
  })

const scenario = (title: string, body: (kernel: KernelShape, received: Received) => Effect.Effect<void, unknown>, options: WebAuthPluginOptions = {}) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-app.db')
      yield* TestClock.setTime(start)
      const received: Received = { published: yield* Ref.make<Published>([]), resolved: yield* Ref.make<ReadonlyArray<ResolveEvent>>([]) }
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([recordingReceiver(received), webAuthPlugin({ ownerParticipant: owner.participant, ...options })])
        yield* body(kernel, received)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

const onlyEvent = (received: Received) =>
  Effect.gen(function* () {
    const published = yield* Ref.get(received.published)
    assert.strictEqual(published.length, 1)
    const first = published[0]
    if (first === undefined) return yield* Effect.die('nothing published')

    return first
  })

describe('web.access-request notification', () => {
  scenario('a request publishes one owner notification with Approve and Deny, and never the browser’s request id', (kernel, received) =>
    Effect.gen(function* () {
      const created = yield* kernel.invoke(webRequestAccess, { name: 'Laptop', address: '203.0.113.9', host: '127.0.0.1:3000' })
      const { event, by } = yield* onlyEvent(received)
      const pending = (yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(owner))).requests[0]
      assert.strictEqual(by, 'web-auth', 'published as the kind’s in-process producer, not the anonymous browser')
      assert.strictEqual(event.kind, webAccessRequestKind.id)
      assert.strictEqual(event.severity, 'blocking')
      assert.deepStrictEqual(event.audience, { _tag: 'Owner' })
      assert.deepStrictEqual(event.subject, { kind: 'web.access-request', id: pending?.id ?? '', label: created.matchCode })
      assert.deepStrictEqual(event.payload, { matchCode: created.matchCode, host: '127.0.0.1:3000', name: 'Laptop' })
      assert.deepStrictEqual(
        event.actions.map(action => [action.id, action.operation, action.style]),
        [
          ['approve', 'web.approveAccess', 'primary'],
          ['deny', 'web.denyAccess', 'danger'],
        ],
      )
      assert.strictEqual(event.expiresAt, created.expiresAt)
      assert.notInclude(JSON.stringify(event), created.requestId, 'the browser’s secret request id stays in the browser')
    }),
  )

  scenario('direct approval signs the browser in as the approver and closes the notification', (kernel, received) =>
    Effect.gen(function* () {
      const created = yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
      const { event } = yield* onlyEvent(received)
      const approved = yield* kernel.invoke(webApproveAccess, { id: event.subject.id }).pipe(withInvocation(owner))
      assert.include(JSON.stringify(approved), '"participant":{"id":"owner","kind":"human"}', 'the session speaks for whoever clicked')
      const status = yield* kernel.invoke(webRequestStatus, { requestId: created.requestId })
      assert.strictEqual(status._tag, 'Approved')
      assert.deepStrictEqual(
        (yield* Ref.get(received.resolved)).map(resolve => [resolve.kind, resolve.dedupeKey, resolve.resolution]),
        [['web.access-request', `web.access-request:${event.subject.id}`, 'resolved']],
      )
    }),
  )

  scenario('direct denial closes the notification and later approval is refused by the source', (kernel, received) =>
    Effect.gen(function* () {
      const created = yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
      const { event } = yield* onlyEvent(received)
      yield* kernel.invoke(webDenyAccess, { id: event.subject.id }).pipe(withInvocation(owner))
      const late = yield* Effect.flip(kernel.invoke(webApproveAccess, { id: event.subject.id }).pipe(withInvocation(owner)))
      assert.include(JSON.stringify(late), 'already refused')
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: created.requestId }))._tag, 'Denied')
      assert.strictEqual((yield* Ref.get(received.resolved)).length, 1)
    }),
  )

  scenario('the source refuses approval of an expired request', (kernel, received) =>
    Effect.gen(function* () {
      yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
      const { event } = yield* onlyEvent(received)
      yield* TestClock.adjust('6 minutes')
      const late = yield* Effect.flip(kernel.invoke(webApproveAccess, { id: event.subject.id }).pipe(withInvocation(owner)))
      assert.include(JSON.stringify(late), 'expired')
    }),
  )

  scenario(
    'with no owner configured nothing is published and the request still waits',
    (kernel, received) =>
      Effect.gen(function* () {
        yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
        assert.deepStrictEqual(yield* Ref.get(received.published), [])
        assert.strictEqual((yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(owner))).requests.length, 1)
      }),
    { ownerParticipant: undefined },
  )
})
