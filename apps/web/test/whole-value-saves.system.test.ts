import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { ConfigStoreFailure, configSet } from '@notrecode/config/contracts'
import { layoutSet, LayoutStorageFailure } from '@notrecode/docklayout/contracts'
import { emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type OperationDef, type UnaryKind } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { connect } from '@notrecode/transport/client'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { Deferred, Effect, Exit, Fiber, Ref, Schedule, Scope, Stream } from 'effect'

/**
 * Owner item 6: the page's whole-value saves ride out a dropped connection instead of a "not saved" row or toast. Each
 * save's contract declares `idempotent`, so the transport sends a save the drop cut again on the next connection
 * (`packages/transport/src/client.ts`). The server here answers the resent save with its store's own failure: a typed
 * answer from the second server, never `Disconnected`, proves the save was sent again.
 */

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }
const tokens = new Map([['alice-token', alice]])

const resentAfterDrop = <I, O, E>(options: {
  readonly operation: OperationDef<I, O, E, UnaryKind>
  readonly input: I
  readonly answer: Effect.Effect<never, E>
}) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0)
    const inFlight = yield* Deferred.make<void>()
    const run = Ref.updateAndGet(calls, count => count + 1).pipe(
      Effect.flatMap(count => (count === 1 ? Deferred.succeed(inFlight, undefined).pipe(Effect.andThen(Effect.never)) : options.answer)),
    )
    const plugin = definePlugin({
      id: 'whole-value-saves',
      version: '1.0.0',
      operations: [options.operation],
      setup: Effect.succeed([contribute(options.operation).impl({ name: 'impl', run: () => run })]),
    })
    const kernel = yield* makeKernel([plugin])
    const served = (port?: number) =>
      serve({ expose: [options.operation.id], port }).pipe(Effect.provideService(Kernel, kernel), Effect.provide(layerStaticTokens(tokens)))
    const firstScope = yield* Scope.make()
    const first = yield* served().pipe(Scope.provide(firstScope))
    const client = yield* connect(first.wsUrl, { token: 'alice-token', reconnect: Schedule.spaced('1 hour') })

    const saving = yield* client.invoke(options.operation, options.input).pipe(Effect.exit, Effect.forkScoped)
    yield* Deferred.await(inFlight)
    yield* Scope.close(firstScope, Exit.void)
    yield* client.status.pipe(
      Stream.filter(status => status === 'reconnecting'),
      Stream.take(1),
      Stream.runDrain,
    )
    yield* served(Number(new URL(first.url).port))
    yield* client.retryNow

    return { exit: yield* Fiber.join(saving), calls: yield* Ref.get(calls) }
  })

const storeFailure = new ConfigStoreFailure({ location: 'config.json', message: 'disk full', hint: 'Free some space.' })

describe('whole-value saves across a dropped connection', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('the layout save is sent again on the next connection', () =>
      Effect.gen(function* () {
        const result = yield* resentAfterDrop({
          operation: layoutSet,
          input: { device: 'desk', document: { version: 2, layout: Layouts.openPanel(emptyLayout, { kind: 'usage' }), states: {} } },
          answer: Effect.fail(new LayoutStorageFailure({ message: 'disk full', hint: 'Free some space.' })),
        })
        assert.strictEqual(result.calls, 2, 'the second server got the save')
        assert.include(JSON.stringify(result.exit), 'LayoutStorageFailure')
      }),
    )

    it.effect('the status bar arrangement (web.regions) is sent again on the next connection', () =>
      Effect.gen(function* () {
        const result = yield* resentAfterDrop({ operation: configSet, input: { key: 'web.regions', value: { order: [] } }, answer: Effect.fail(storeFailure) })
        assert.strictEqual(result.calls, 2, 'the second server got the save')
        assert.include(JSON.stringify(result.exit), 'ConfigStoreFailure')
      }),
    )

    it.effect('a panel name (web.panelNames) is sent again on the next connection', () =>
      Effect.gen(function* () {
        const result = yield* resentAfterDrop({
          operation: configSet,
          input: { key: 'web.panelNames', value: { p1: 'Logs' } },
          answer: Effect.fail(storeFailure),
        })
        assert.strictEqual(result.calls, 2, 'the second server got the save')
        assert.include(JSON.stringify(result.exit), 'ConfigStoreFailure')
      }),
    )
  })
})
