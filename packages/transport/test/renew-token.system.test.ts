import * as NodeSocket from '@effect/platform-node/NodeSocket'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Exit, Option, Queue, Ref, Schedule, Scope, Stream } from 'effect'
import { connect } from '../src/client.ts'
import { type Authenticated, layerStaticTokens, serve } from '../src/index.ts'
import { logAppend, makeFixtures } from './fixtures.ts'

/**
 * A server that replaced the one a client first reached (`notre serve --restart`) may not know the client's token: the
 * loopback page's `/web/local` credential is minted per server process. `renewToken` lets such a client ask for a new
 * one on the refused reconnect and carry on, instead of ending and reloading the page; without it, or when it has none,
 * the refusal ends the client as before.
 */

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }

const serveKernel = (options: { readonly kernel: KernelShape; readonly token: string; readonly port?: number }) =>
  serve({ expose: ['log.append'], port: options.port }).pipe(
    Effect.provideService(Kernel, options.kernel),
    Effect.provide(layerStaticTokens(new Map([[options.token, alice]]))),
  )

/** One server on `first-token`, closed, then its replacement on the same port knowing only `second-token`. */
const replaced = (renewToken: Effect.Effect<Option.Option<string>> | undefined) =>
  Effect.gen(function* () {
    const fixtures = yield* makeFixtures
    const kernel = yield* makeKernel([fixtures.plugin])
    const firstScope = yield* Scope.make()
    const first = yield* serveKernel({ kernel, token: 'first-token' }).pipe(Scope.provide(firstScope))
    const port = Number(new URL(first.url).port)
    const client = yield* connect(first.wsUrl, {
      token: 'first-token',
      reconnect: Schedule.spaced('20 millis'),
      ...(renewToken === undefined ? {} : { renewToken }),
    })
    yield* Scope.close(firstScope, Exit.void)
    yield* client.status.pipe(
      Stream.filter(status => status === 'reconnecting'),
      Stream.runHead,
    )
    yield* serveKernel({ kernel, token: 'second-token', port })
    const settled = yield* client.status.pipe(
      Stream.filter(status => status !== 'reconnecting'),
      Stream.runHead,
    )

    return { client, status: Option.getOrUndefined(settled) }
  })

describe('renewing a refused token on reconnect', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('dials again with the renewed token, and calls run on the new server', () =>
      Effect.gen(function* () {
        const asked = yield* Ref.make(0)
        const { client, status } = yield* replaced(Ref.update(asked, n => n + 1).pipe(Effect.as(Option.some('second-token'))))
        assert.strictEqual(status, 'connected')
        assert.strictEqual(yield* Ref.get(asked), 1, 'asked once, on the refused reconnect only')
        assert.strictEqual((yield* client.invoke(logAppend, { text: 'after the takeover' })).cursor, '1')
      }),
    )

    it.effect('ends as a refusal does when nothing renews the token', () =>
      Effect.gen(function* () {
        const without = yield* replaced(undefined)
        assert.strictEqual(without.status, 'closed')
        const none = yield* replaced(Effect.succeed(Option.none()))
        assert.strictEqual(none.status, 'closed')
      }),
    )

    it.effect('sends nothing on a reconnect until the server proved itself, then resumes with the token it is told', () =>
      Effect.gen(function* () {
        const fixtures = yield* makeFixtures
        const kernel = yield* makeKernel([fixtures.plugin])
        const firstScope = yield* Scope.make()
        const first = yield* serveKernel({ kernel, token: 'first-token' }).pipe(Scope.provide(firstScope))
        const port = Number(new URL(first.url).port)
        const asked = yield* Queue.unbounded<void>()
        const proven = yield* Ref.make(Option.none<string>())
        const client = yield* connect(first.wsUrl, {
          token: 'first-token',
          reconnect: Schedule.spaced('20 millis'),
          provenToken: Effect.andThen(Queue.offer(asked, undefined), Ref.get(proven)),
        })
        assert.strictEqual(yield* Queue.size(asked), 0, 'the first dial is not asked')
        yield* Scope.close(firstScope, Exit.void)
        // Another program on the port, counting every connection: a reconnect that is not proven opens none.
        const heard = yield* Ref.make(0)
        const otherScope = yield* Scope.make()
        const other = yield* NodeSocketServer.make({ port, host: '127.0.0.1' }).pipe(Scope.provide(otherScope))
        yield* other.run(() => Ref.update(heard, n => n + 1)).pipe(Effect.forkIn(otherScope))
        yield* Queue.takeN(asked, 3)
        assert.strictEqual(yield* Ref.get(heard), 0)
        yield* Scope.close(otherScope, Exit.void)
        yield* serveKernel({ kernel, token: 'second-token', port })
        yield* Ref.set(proven, Option.some('second-token'))
        yield* client.status.pipe(
          Stream.filter(status => status === 'connected'),
          Stream.runHead,
        )
        assert.strictEqual((yield* client.invoke(logAppend, { text: 'after the proof' })).cursor, '1')
      }),
    )
  })
})
