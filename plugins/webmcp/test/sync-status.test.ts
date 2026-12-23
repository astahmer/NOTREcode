import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { afterAll, assert, beforeAll, describe, it, vi } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CallerSession, type CallerSessionShape, CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { type SyncProbe, SyncSnapshot, syncProbe } from '@notrecode/transport/sync-snapshot'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Schema, Stream } from 'effect'
import { syncStatusTool } from '../src/bridge.ts'
import { syncStatusLines } from '../src/cli/sync.ts'
import { pageCallOp, webmcpTab } from '../src/contracts.ts'
import { makeWebMcpPlugin } from '../src/plugin.ts'
import { pageAgent } from '../src/web/page-agent.ts'

/**
 * apps/web/README.md "How the page syncs": `notre sync status` asks the paired tab, through `page.call` and its
 * `page.syncStatus` tool, for the keys its transport holds. A scripted page holds three; the answer lists exactly those.
 */

beforeAll(() => {
  vi.stubGlobal('location', { origin: 'http://127.0.0.1:7340' })
  vi.stubGlobal('requestAnimationFrame', () => 0)
})
// Test files share a worker: a later file must not find this page.
afterAll(() => void vi.unstubAllGlobals())

const read = defineOperation({ id: 'scripted.read', kind: 'query', input: Schema.Struct({ room: Schema.String }), output: Schema.String })
const feed = defineOperation({ id: 'scripted.feed', kind: 'subscription', input: Schema.Struct({ room: Schema.String }), output: Schema.Number })
const write = defineOperation({ id: 'scripted.write', kind: 'mutation', input: Schema.Struct({}), output: Schema.String, invalidates: ['scripted.read'] })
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

const owner = { id: 'owner', kind: 'human' } as const
const signedIn: Authenticated = { participant: owner, scope: {} }
const authority = { participant: owner, scope: {}, owner: true, grant: new Set([webmcpTab.id, 'webmcp.offers', 'webmcp.page', pageCallOp.id]) }
const source = {}
const credential = (connection?: { readonly pairedAt: number }): CallerSessionShape => ({
  source,
  connection,
  check: operation =>
    authority.grant.has(operation)
      ? Effect.succeed(authority)
      : Effect.fail(new OperationDenied({ operationId: operation, by: 'transport', reason: 'outside the current credential ceiling' })),
})
const browser = credential({ pairedAt: 0 })
const as =
  (session: CallerSessionShape) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(CallerSession, session), Effect.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' })))

/** The tab's pairing runs on the webmcp kernel; its transport memory is the scripted page's real client, through its probe. */
const pageClient = (kernel: KernelShape, probe: SyncProbe): TransportClient => ({
  participant: owner,
  invoke: (operation, input) => as(browser)(kernel.invoke(operation, input)),
  invokeById: (operation, input) => as(browser)(kernel.invokeEncoded(operation, input)),
  stream: (operation, input) =>
    kernel
      .stream(operation, input)
      .pipe(Stream.provideService(CallerSession, browser), Stream.provideService(CurrentInvocation, human(owner.id, { correlationId: 'test' }))),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
  inspect: probe.inspect,
})

const hold = (client: TransportClient, room: string) =>
  Effect.gen(function* () {
    const drawn = yield* Deferred.make<void>()
    yield* client.stream(feed, { room }, { replay: true }).pipe(
      Stream.runForEach(() => Deferred.succeed(drawn, undefined)),
      Effect.forkScoped,
    )
    yield* Deferred.await(drawn)
  })

type Message = { readonly _tag: 'Paired'; readonly id: string } | { readonly _tag: 'Ended'; readonly error: string }

describe('notre sync status', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('lists exactly the keys the paired page holds, through page.call', () =>
      Effect.gen(function* () {
        const app = yield* makeKernel([scripted])
        const server = yield* serve({ expose: [read.id, feed.id, write.id], port: 0 }).pipe(
          Effect.provideService(Kernel, app),
          Effect.provide(layerStaticTokens(new Map([['owner-token', signedIn]]))),
        )
        const probe = yield* syncProbe
        const page = yield* connect(server.wsUrl, { token: 'owner-token', probe })
        yield* hold(page, 'a')
        yield* hold(page, 'a')
        yield* hold(page, 'b')
        yield* page.invoke(read, { room: 'a' })
        yield* page.invoke(write, {})

        const kernel = yield* makeKernel([makeWebMcpPlugin()])
        const paired = yield* Deferred.make<string>()
        yield* pageAgent<Message, object>({
          model: () => ({}),
          holds: () => true,
          autoPairing: () => false,
          openKinds: () => [],
          controller: () => Effect.succeed({ actions: () => [], state: () => ({ visible: true }), run: () => Effect.void }),
          paired: pairing => ({ _tag: 'Paired', id: pairing.id }),
          ended: error => ({ _tag: 'Ended', error }),
        }).pipe(
          Stream.runForEach(message => (message._tag === 'Paired' ? Deferred.succeed(paired, message.id) : Effect.die(message.error))),
          Effect.provideService(KernelClient, KernelClient.of(pageClient(kernel, probe))),
          Effect.forkScoped,
        )
        const pairing = yield* Deferred.await(paired)

        const answer = yield* as(credential())(kernel.invoke(pageCallOp, { pairing, tool: syncStatusTool }))
        const snapshot = yield* Schema.decodeUnknownEffect(SyncSnapshot)(answer.structuredContent)
        assert.deepStrictEqual(
          snapshot.keys.map(key => ({ operation: key.operation, input: key.input, subscribers: key.subscribers, streams: key.streams, answer: key.answer })),
          [
            { operation: 'scripted.feed', input: { room: 'a' }, subscribers: 2, streams: 1, answer: null },
            { operation: 'scripted.feed', input: { room: 'b' }, subscribers: 1, streams: 1, answer: null },
            { operation: 'scripted.read', input: { room: 'a' }, subscribers: 0, streams: 0, answer: 'stale' },
          ],
        )
        assert.strictEqual(snapshot.keys[2]?.lastInvalidation?.by, 'scripted.write')
        assert.deepStrictEqual(JSON.parse(answer.text), JSON.parse(JSON.stringify(snapshot)), 'the text carries the same snapshot')
        const lines = syncStatusLines(snapshot)
        assert.strictEqual(lines[0], `3 keys, generation ${snapshot.generation}`)
        assert.match(lines[1] ?? '', /^scripted\.feed\t\{"room":"a"\}\tsubs=2\tstreams=1\t/u)
      }).pipe(Effect.scoped),
    )
  })
})
