import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import type { TransportClient } from '@notrecode/transport/client'
import { Effect, Option, Stream } from 'effect'
import { KernelClient } from '../src/client.ts'
import { learnInstallation, viewer } from '../src/viewer.ts'

/** A page connection whose `federation.installation.info` answers `answer`, counting the calls. */
const answering = (answer: ReturnType<TransportClient['invokeById']>) => {
  const calls: Array<string> = []
  const client = KernelClient.of({
    participant: { id: 'josselin', kind: 'human' },
    invoke: () => Effect.die('the viewer reads by id'),
    invokeById: operation => {
      calls.push(operation)
      return answer
    },
    stream: () => Stream.die('the viewer follows no watch'),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })
  return { calls, client }
}

const reset = Effect.ensuring(
  Effect.sync(() => {
    viewer.participant = Option.none()
    viewer.installation = Option.none()
  }),
)

// Multiplayer M77: a thread our own person started on a peer names them by this installation's did.
describe('the page learns its own installation', () => {
  it.effect('reads this installation’s did from federation.installation.info', () =>
    Effect.gen(function* () {
      const { calls, client } = answering(Effect.succeed({ did: 'did:key:z6MkSelf', url: 'https://self.example' }))
      viewer.participant = Option.some('josselin')
      yield* learnInstallation.pipe(Effect.provideService(KernelClient, client))
      assert.deepStrictEqual(viewer.installation, Option.some('did:key:z6MkSelf'))
      assert.deepStrictEqual(calls, ['federation.installation.info'])
    }).pipe(reset),
  )

  it.effect('stays empty when the read fails or answers something else: no federation is no did', () =>
    Effect.gen(function* () {
      viewer.participant = Option.some('josselin')
      yield* learnInstallation.pipe(
        Effect.provideService(
          KernelClient,
          answering(Effect.fail(new OperationDenied({ operationId: 'federation.installation.info', by: 'transport', reason: 'not exposed' }))).client,
        ),
      )
      assert.isTrue(Option.isNone(viewer.installation))
      yield* learnInstallation.pipe(Effect.provideService(KernelClient, answering(Effect.succeed({ url: 'x' })).client))
      assert.isTrue(Option.isNone(viewer.installation))
    }).pipe(reset),
  )

  it.effect('asks nothing for a guest, whose ceiling holds no federation read', () =>
    Effect.gen(function* () {
      const { calls, client } = answering(Effect.succeed({ did: 'did:key:z6MkSelf', url: 'https://self.example' }))
      viewer.participant = Option.some('guest:inv_a:1')
      yield* learnInstallation.pipe(Effect.provideService(KernelClient, client))
      assert.isTrue(Option.isNone(viewer.installation))
      assert.deepStrictEqual(calls, [])
    }).pipe(reset),
  )
})
