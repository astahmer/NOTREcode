import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, Exit, Fiber, Layer, Schedule, Scope } from 'effect'
import * as Socket from 'effect/socket/Socket'
import { KernelClient } from '../src/web/kernel-client.ts'
import { servedKernel } from '../src/web/served-kernel.ts'

/**
 * Owner 2026-12-20: `notre serve` went down, the open tab loaded again meanwhile and drew the service worker's "notrecode
 * is offline" copy, and it stayed there after the server came back. That copy's first dial finds no server; the served
 * page's connection now dials until the server answers, then reloads onto what it serves.
 */
const serveOn = (options: { readonly kernel: KernelShape; readonly port?: number }) =>
  serve({ expose: [], port: options.port }).pipe(
    Effect.provideService(Kernel, options.kernel),
    Effect.provide(layerStaticTokens(new Map([['page-token', { participant: { id: 'owner', kind: 'human' }, scope: { project: 'p1' } }]]))),
  )

describe('a served page loaded while the server was down', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('reloads once the server answers again', () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([])
        const goneScope = yield* Scope.make()
        const gone = yield* serveOn({ kernel }).pipe(Scope.provide(goneScope))
        const port = Number(new URL(gone.url).port)
        yield* Scope.close(goneScope, Exit.void)

        const reloaded = yield* Deferred.make<void>()
        // The page has dialed into nothing a few times: the server is still down, and the page is still waiting.
        const dialedThrice = yield* Deferred.make<void>()
        let dials = 0
        const counting = Layer.succeed(Socket.WebSocketConstructor)(url => {
          dials += 1
          if (dials === 3) Deferred.doneUnsafe(dialedThrice, Exit.void)
          return new globalThis.WebSocket(url)
        })
        const refusals: Array<string> = []
        const page = servedKernel({
          kernel: Layer.effect(KernelClient, connect(gone.wsUrl, { token: 'page-token' })).pipe(Layer.provide(counting)),
          refused: () => void refusals.push('refused'),
          reload: Deferred.succeed(reloaded, undefined),
          redial: Schedule.spaced('20 millis'),
        })
        const booting = yield* Effect.forkChild(Effect.scoped(Layer.build(page)))
        yield* Deferred.await(dialedThrice)
        assert.isFalse(yield* Deferred.isDone(reloaded), 'reloaded while the server was still down')

        yield* serveOn({ kernel, port })
        yield* Deferred.await(reloaded).pipe(Effect.timeout('5 seconds'))
        assert.deepStrictEqual(refusals, [], 'a server that was down is not a refusal')
        yield* Fiber.interrupt(booting)
      }),
    )
  })
})
