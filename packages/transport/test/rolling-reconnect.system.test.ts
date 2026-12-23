import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Exit, Fiber, Layer, Option, Queue, Schedule, Scope, Stream } from 'effect'
import { connect, ProtocolError } from '../src/client.ts'
import { type Authenticated, type Exposure, layerStaticTokens, serve } from '../src/index.ts'
import type { ProtocolRange } from '../src/protocol.ts'
import { logAppend, logWatch, makeFixtures } from './fixtures.ts'

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const tokens = new Map([['alice-token', alice]])

const exposed: Exposure = ['log.append', 'log.watch']

const fast = Schedule.spaced('10 millis')

const serveKernel = (options: { readonly kernel: KernelShape; readonly port?: number; readonly protocol?: ProtocolRange }) =>
  serve({ expose: exposed, port: options.port, protocol: options.protocol }).pipe(
    Effect.provideService(Kernel, options.kernel),
    Effect.provide(layerStaticTokens(tokens)),
  )

const firstOf = <A, E>(stream: Stream.Stream<A, E>, predicate: (value: A) => boolean) => Stream.runDrain(Stream.take(Stream.filter(stream, predicate), 1))

describe('rolling reconnect', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(it => {
    it.effect('running subscriptions see the upgrade hint on reconnect refusal', () =>
      Effect.gen(function* () {
        const fixtures = yield* makeFixtures
        const kernel = yield* makeKernel([fixtures.plugin])
        const firstServerScope = yield* Scope.make()
        const firstServer = yield* serveKernel({ kernel }).pipe(Scope.provide(firstServerScope))
        const port = Number(new URL(firstServer.url).port)
        const client = yield* connect(firstServer.wsUrl, { token: 'alice-token', reconnect: fast })
        const received = yield* Queue.unbounded<string>()
        const running = yield* Effect.forkScoped(
          client.stream(logWatch, {}).pipe(Stream.runForEach(item => Queue.offer(received, `${item.cursor}:${item.text}`))),
        )

        yield* kernel.invoke(logAppend, { text: 'a' })
        assert.deepStrictEqual(yield* Queue.take(received), '1:a', 'the subscription was live before the drop')

        yield* Scope.close(firstServerScope, Exit.void)
        yield* firstOf(client.status, status => status === 'reconnecting')

        // A replacement on the same loopback origin that speaks a version this client cannot: the reconnect is refused.
        const incompatibleScope = yield* Scope.make()
        yield* serveKernel({ kernel, port, protocol: { min: 4, max: 4 } }).pipe(Scope.provide(incompatibleScope))
        yield* firstOf(client.status, status => status === 'closed')

        const reached = yield* Fiber.await(running)
        const refused = Option.getOrNull(Exit.isFailure(reached) ? Exit.findErrorOption(reached) : Option.none())
        assert.instanceOf(refused, ProtocolError, 'the open subscription keeps the protocol error, not a bare disconnect')
        assert.strictEqual(refused instanceof ProtocolError ? refused.kind : 'untyped', 'version')
        assert.include(refused instanceof ProtocolError ? refused.hint : '', 'upgrade the client', 'the hint names the upgrade')
        assert.strictEqual(yield* Queue.size(received), 0, 'the refused subscription delivered nothing else')

        // A compatible server on that port does not revive it: a version refusal is terminal, so nothing is replayed.
        yield* Scope.close(incompatibleScope, Exit.void)
        yield* serveKernel({ kernel, port })
        yield* kernel.invoke(logAppend, { text: 'b' })
        yield* kernel.invoke(logAppend, { text: 'c' })
        assert.strictEqual(yield* Queue.size(received), 0, 'no retry after the refusal, and no replay of what the log holds')
        // A call now answers from the terminal state instead of waiting for a connection the client will never open.
        const afterRefusal = yield* Effect.flip(client.invoke(logAppend, { text: 'never sent' }))
        assert.instanceOf(afterRefusal, ProtocolError, 'the client stays terminal after a version refusal')
        assert.strictEqual(afterRefusal instanceof ProtocolError ? afterRefusal.kind : 'untyped', 'version')
      }),
    )
  })
})
