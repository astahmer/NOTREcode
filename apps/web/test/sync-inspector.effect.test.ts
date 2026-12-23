// @vitest-environment happy-dom
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { type SyncProbe, syncProbe } from '@notrecode/transport/sync-snapshot'
import { Deferred, Effect, Schema, Stream } from 'effect'
import { ReadSync, SyncInspectorMessage, SyncInspectorNoDeps } from '../src/web/views/sync-inspector.ts'

/**
 * apps/web/README.md "How the page syncs": the dev sync inspector lists the keys its own page's transport holds. Two pages on
 * one server hold different reads, and each inspector shows its page's keys and subscriber counts, filtered on its own.
 */

const read = defineOperation({ id: 'scripted.read', kind: 'query', input: Schema.Struct({ room: Schema.String }), output: Schema.String })
const feed = defineOperation({ id: 'scripted.feed', kind: 'subscription', input: Schema.Struct({ room: Schema.String }), output: Schema.Number })
const write = defineOperation({ id: 'scripted.write', kind: 'mutation', input: Schema.Struct({}), output: Schema.String, invalidates: ['scripted.read'] })
const owner: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: {} }

const scripted = definePlugin({
  id: 'scripted',
  version: '1.0.0',
  operations: [read, feed, write],
  setup: Effect.succeed([
    contribute(read).impl({ name: 'impl', run: input => Effect.succeed(`room ${input.room}`) }),
    contribute(feed).impl({ name: 'impl', run: () => Stream.concat(Stream.make(1), Stream.never) }),
    contribute(write).impl({ name: 'impl', run: () => Effect.succeed('written') }),
  ]),
})

/** `consumers` views of one room's feed, held open until the test ends, each having drawn the first element. */
const hold = (client: TransportClient, room: string, consumers: number) =>
  Effect.forEach(
    Array.from({ length: consumers }),
    () =>
      Effect.gen(function* () {
        const drawn = yield* Deferred.make<void>()
        yield* client.stream(feed, { room }, { replay: true }).pipe(
          Stream.runForEach(() => Deferred.succeed(drawn, undefined)),
          Effect.forkScoped,
        )
        yield* Deferred.await(drawn)
      }),
    { discard: true },
  )

const rowKeys = (root: Parameters<typeof Locator.textOf>[0]) => Locator.all(root, Locator.attr('data-sync-key')).map(node => node.attrs?.['data-sync-key'])
const cell = (root: Parameters<typeof Locator.textOf>[0], key: string, part: string) =>
  Locator.textOf(Locator.get(root, Locator.inside(Locator.attr('data-sync-key', key), Locator.attr('data-part', part))))

const feedA = 'scripted.feed {"room":"a"}'
const feedB = 'scripted.feed {"room":"b"}'
const readA = 'scripted.read {"room":"a"}'

describe('the sync inspector', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect("shows each page's own keys and subscribers, and filters each inspector on its own", () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([scripted])
        const server = yield* serve({ expose: [read.id, feed.id, write.id], port: 0 }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.provide(layerStaticTokens(new Map([['alice-token', owner]]))),
        )
        const probeA = yield* syncProbe
        const probeB = yield* syncProbe
        const pageA = yield* connect(server.wsUrl, { token: 'alice-token', probe: probeA })
        const pageB = yield* connect(server.wsUrl, { token: 'alice-token', probe: probeB })
        yield* hold(pageA, 'a', 2)
        yield* pageA.invoke(read, { room: 'a' })
        yield* pageA.invoke(write, {})
        yield* hold(pageB, 'b', 1)

        const inspectorOf = (probe: SyncProbe) =>
          Effect.gen(function* () {
            const snapshot = yield* probe.inspect
            const scene = yield* HtmlScene.make(SyncInspectorNoDeps, {})

            scene.expectHas(ReadSync.make())
            scene.resolve(ReadSync, SyncInspectorMessage.Loaded({ snapshot }))
            return scene
          })
        const inspectorA = yield* inspectorOf(probeA)
        const inspectorB = yield* inspectorOf(probeB)

        assert.deepStrictEqual(rowKeys(inspectorA.root), [feedA, readA])
        assert.strictEqual(cell(inspectorA.root, feedA, 'subscribers'), '2', 'two views share one feed')
        assert.strictEqual(cell(inspectorA.root, feedA, 'streams'), '1', 'over one wire stream')
        assert.strictEqual(cell(inspectorA.root, feedA, 'revision'), '1')
        assert.isAbove(Number(cell(inspectorA.root, feedA, 'bytes')), 0)
        assert.strictEqual(cell(inspectorA.root, readA, 'subscribers'), '0', 'an answered read holds no subscriber')
        assert.match(cell(inspectorA.root, readA, 'invalidation'), /^scripted\.write at /u)
        assert.strictEqual(cell(inspectorA.root, feedA, 'invalidation'), '—')

        assert.deepStrictEqual(rowKeys(inspectorB.root), [feedB])
        assert.strictEqual(cell(inspectorB.root, feedB, 'subscribers'), '1')
        assert.strictEqual(cell(inspectorB.root, feedB, 'streams'), '1')

        inspectorA.type(Locator.attr('aria-label', 'Filter keys'), 'read')
        assert.deepStrictEqual(rowKeys(inspectorA.root), [readA], 'the filter narrows its own inspector')
        assert.deepStrictEqual(rowKeys(inspectorB.root), [feedB], 'and leaves the other one whole')
        inspectorB.type(Locator.attr('aria-label', 'Filter keys'), 'room":"b')
        assert.deepStrictEqual(rowKeys(inspectorB.root), [feedB])
        assert.deepStrictEqual(rowKeys(inspectorA.root), [readA])
      }).pipe(Effect.scoped),
    )
  })
})
