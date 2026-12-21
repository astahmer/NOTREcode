import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsList } from '@notrecode/models/contracts'
import { connect } from '@notrecode/transport/client'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { pairedServersPlugin } from '@notrecode/paired-servers'
import { Effect, Exit } from 'effect'
import { FleetCatalog } from '@notrecode/paired-servers/fleet-catalog'
import { KernelClient } from '../src/web/kernel-client.ts'

/**
 * An open fleet thread's model picker (plugins/web-app/README.md): the models it offers are the paired machine's,
 * read through this server's link with the token it keeps, never this machine's. A page connected to A asks A; A has no
 * model catalog of its own at all, so an answer can only have come from B.
 */
const owner: Authenticated = { participant: { id: 'owner', kind: 'human' }, scope: {} }
const onB = { id: 'claude-code/opus', provider: 'claude-code', available: true, price: null }

const bModels = definePlugin({
  id: 'fixture-b-models',
  version: '1.0.0',
  operations: [modelsList],
  setup: Effect.succeed([contribute(modelsList).impl({ name: 'b', run: () => Effect.succeed([onB]) })]),
})

const served = (kernel: KernelShape, token: string, expose: ReadonlyArray<string>) =>
  serve({ expose, port: 0 }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(layerStaticTokens(new Map([[token, owner]]))))

describe("an open fleet thread's model picker", () => {
  it.live(
    "lists the paired machine's models, read through this server",
    () =>
      Effect.gen(function* () {
        const b = yield* served(yield* makeKernel([bModels]), 'b-token', [modelsList.id])
        const a = yield* makeKernel([
          pairedServersPlugin({
            servers: [{ name: 'build-box', url: b.url, token: 'secret:SERVER_BuildBox' }],
            resolveSecret: ref => (ref === 'secret:SERVER_BuildBox' ? Effect.succeed('b-token') : Effect.fail({ message: `no secret ${ref}` })),
          }),
        ])
        const aServer = yield* served(a, 'page-token', ['web.serverInvoke', modelsList.id])
        const page = yield* connect(aServer.wsUrl, { token: 'page-token' })

        const models = yield* FleetCatalog.models('build-box').pipe(Effect.provideService(KernelClient, page))
        assert.deepStrictEqual(
          models.map(model => model.id),
          [onB.id],
        )
        const here = yield* Effect.exit(page.invokeById(modelsList.id, {}))
        assert.isTrue(Exit.isFailure(here), 'this server has no catalog of its own to offer')
      }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NodeSocket.layerWebSocketConstructor])),
    20_000,
  )
})
