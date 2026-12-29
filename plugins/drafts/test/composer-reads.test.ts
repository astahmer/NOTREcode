import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { connect } from '@notrecode/transport/client'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { Deferred, Effect, Fiber, Queue, Schema } from 'effect'
import { draftsClaim, draftsCursor, draftsKeep, draftsKept, draftsOpen } from '../src/contracts.ts'
import { draftsPlugin } from '../src/index.ts'
import { database } from './harness.ts'

it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
  it.effect('composer writes keep unrelated turn reads in flight and refresh the kept draft', () =>
    Effect.gen(function* () {
      const ids = ['agent.queue.list', 'threads.facts', 'ui.contextCards', 'config.get']
      const operations = ids.map(id => defineOperation({ id, kind: 'query', input: Schema.Struct({}), output: Schema.String }))
      const calls: string[] = []
      const started = yield* Queue.unbounded<string>()
      const release = yield* Deferred.make<void>()
      const reads = definePlugin({
        id: 'turn-reads',
        version: '1.0.0',
        operations,
        setup: Effect.succeed(
          operations.map(operation =>
            contribute(operation).impl({
              name: 'read',
              run: () =>
                Effect.gen(function* () {
                  calls.push(operation.id)
                  yield* Queue.offer(started, operation.id)
                  yield* Deferred.await(release)

                  return operation.id
                }),
            }),
          ),
        ),
      })
      const kernel = yield* makeKernelWithBus([draftsPlugin, reads])
      const server = yield* serve({ expose: [...ids, draftsClaim.id, draftsCursor.id, draftsKeep.id, draftsKept.id, draftsOpen.id], port: 0 }).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.provide(layerStaticTokens(new Map([['owner-token', { participant: { id: 'owner', kind: 'human' }, scope: {} }]]))),
      )
      const client = yield* connect(server.wsUrl, { token: 'owner-token' })
      const thread = 'thread-1'
      const kept = client.invoke(draftsKept, { thread }, { keep: true })
      assert.strictEqual((yield* kept).text, '')
      const read = (id: string) => client.invokeById(id, {}, { readOnly: true })
      const pending = yield* Effect.forkScoped(Effect.forEach(ids, read, { concurrency: 'unbounded' }))
      yield* Effect.forEach(ids, () => Queue.take(started))
      const { draft } = yield* client.invoke(draftsOpen, { thread, purpose: 'composer' })
      yield* client.invoke(draftsCursor, { draftId: draft.id, session: 'tab', anchor: null, head: null })
      yield* client.invoke(draftsKeep, { thread, base: 0, text: 'send this', write: 'w1' })
      yield* client.invoke(draftsClaim, { draftId: draft.id, seq: 0, text: 'send this' })
      const joining = yield* Effect.forEach(ids, id => Effect.forkScoped(read(id), { startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(pending)
      yield* Effect.forEach(joining, Fiber.join)
      assert.sameMembers(calls, ids)
      assert.strictEqual((yield* kept).text, 'send this')
    }).pipe(Effect.provide(database)),
  )
})
