import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { membersAdd, membersRemove, orgsCreate } from '@notrecode/members/contracts'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { Effect, Layer, Option } from 'effect'
import { Runtime, server } from '../src/index.ts'
import { pluginsList } from '../src/plugin-switch-contracts.ts'
import { environment, platform, scratch } from './harness.ts'

/**
 * The page keeps the plugin list and the tool list in the browser (`pageCatalogs`, apps/web/src/web/kernel-client.ts).
 * A kept one may hold nothing its reader would be refused once removed from the organization: on a real served
 * installation, the same person still gets the same list.
 */

const aliceToken = 'alice-token-kept-lists'
const alice = human('alice', { correlationId: 'corr-kept-lists-alice' })
const owner = human('local', { correlationId: 'corr-kept-lists-owner' })

const servedConfig = {
  server: {
    host: '127.0.0.1',
    port: 0,
    expose: ['@default', '@ui'],
    tokens: [{ token: 'secret:ALICE', participant: { id: 'alice', kind: 'human' } }],
  },
}

const lists: ReadonlyArray<{ readonly name: string; readonly read: (client: TransportClient) => Effect.Effect<ReadonlyArray<unknown>, unknown> }> = [
  { name: 'plugin', read: client => client.invoke(pluginsList, { onboarding: false }) },
  { name: 'tool', read: client => Effect.map(client.invoke(toolsList, { channel: 'palette' }), answer => answer.tools) },
]

describe('the lists a page keeps in the browser', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, platform), { excludeTestServices: true })(it => {
    it.effect.each(lists)(
      'a kept $name list holds nothing a person removed from the organization may not see',
      ({ read }) =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, servedConfig)
          yield* Effect.gen(function* () {
            const kernel = yield* Kernel
            const running = Option.getOrThrow((yield* Runtime).server)
            yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(owner))
            yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(owner))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'Fix login' }).pipe(withInvocation(alice))
            const kept = yield* Effect.scoped(Effect.flatMap(connect(running.wsUrl, { token: aliceToken }), read))
            assert.isAbove(kept.length, 0)

            yield* kernel.invoke(membersRemove, { org: 'acme', participant: 'alice', confirm: true }).pipe(withInvocation(owner))
            yield* Effect.scoped(
              Effect.gen(function* () {
                const client = yield* connect(running.wsUrl, { token: aliceToken })
                assert.instanceOf(yield* Effect.flip(client.invoke(messagesList, { thread: thread.id })), OperationDenied, 'alice is removed')
                assert.deepStrictEqual(yield* read(client), kept)
              }),
            )
          }).pipe(
            Effect.provide(
              server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: aliceToken }))),
            ),
          )
        }).pipe(Effect.scoped),
      // A full runtime boot, the members migrations and two connections; the first case also loads every plugin (up to 15 s on a busy host).
      60_000,
    )
  })
})
