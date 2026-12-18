import { ConfigStore, LiveConfig } from '@notrecode/runtime-contracts/services'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { connect } from '@notrecode/transport/client'
import { defineOperation } from '@notrecode/kernel/operation'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Layer, Option, Schedule, Schema } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { builtin, Runtime, server } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

const alice = 'alice-token-7c1e'
const bob = 'bob-token-91ad'

const status = (options: { readonly url: string; readonly operation: string; readonly token: string }) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient

    const request = HttpClientRequest.post(`${options.url}/invoke/${options.operation}`).pipe(
      HttpClientRequest.bodyText('{}', 'application/json'),
      HttpClientRequest.setHeader('authorization', `Bearer ${options.token}`),
    )
    return (yield* client.execute(request)).status
  })

const tokens = (...names: ReadonlyArray<'ALICE' | 'BOB'>) =>
  names.map(name => ({ token: `secret:${name}`, participant: { id: name.toLowerCase(), kind: 'human' as const } }))

const lateOperation = defineOperation({
  id: 'fixture.late',
  kind: 'query',
  description: 'fixture: an operation a plugin enabled after the connection opened serves to @default',
  input: Schema.Struct({}),
  output: Schema.String,
  exposure: ['default'],
})

const lateEntry = builtin({
  id: 'fixture-late',
  description: 'fixture: enabled and disabled while a connection stays open',
  enabledByDefault: false,
  config: Schema.Struct({}),
  plugins: () => [
    definePlugin({
      id: 'fixture-late',
      version: '1.0.0',
      operations: [lateOperation],
      setup: Effect.succeed([contribute(lateOperation).impl({ name: 'late', run: () => Effect.succeed('served') })]),
    }),
  ],
})

describe('live server settings', () => {
  it.layer(Layer.mergeAll(NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer, platform), { excludeTestServices: true })(it => {
    it.effect(
      'tokens and exposure re-key in place; a new host rebinds before the old address closes',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, { server: { host: '127.0.0.1', port: 0, tokens: tokens('ALICE') } })
          yield* Effect.gen(function* () {
            const runtime = yield* Runtime
            const store = yield* ConfigStore
            const live = yield* LiveConfig
            const first = Option.getOrThrow(runtime.server)
            assert.strictEqual(yield* status({ url: first.url, operation: 'runtime.info', token: bob }), 401, 'bob is not configured yet')
            assert.strictEqual(yield* status({ url: first.url, operation: 'runs.kinds', token: alice }), 200)

            // Same address: tokens and exposure change in place, nothing rebinds.
            yield* store.write({ scope: 'installation' }, { server: { host: '127.0.0.1', port: 0, tokens: tokens('ALICE', 'BOB'), expose: ['runtime.info'] } })
            const rekeyed = yield* live.apply()
            assert.includeMembers([...rekeyed.changed], ['server.tokens', 'server.expose'])
            assert.deepStrictEqual(Option.getOrThrow(yield* runtime.address), first, 'no rebind')
            assert.strictEqual(yield* status({ url: first.url, operation: 'runtime.info', token: bob }), 200, 'the new token authenticates without a restart')
            assert.strictEqual(yield* status({ url: first.url, operation: 'runs.kinds', token: alice }), 403, 'the narrower exposure applies at once')

            // A new host: the new address listens first, then the old one closes.
            yield* store.write({ scope: 'installation' }, { server: { host: 'localhost', port: 0, tokens: tokens('ALICE') } })
            const rebound = yield* live.apply()
            assert.include(rebound.changed, 'server.host')
            const second = Option.getOrThrow(yield* runtime.address)
            assert.notStrictEqual(second.url, first.url)
            assert.strictEqual(yield* status({ url: second.url, operation: 'runtime.info', token: alice }), 200)
            assert.strictEqual(yield* status({ url: second.url, operation: 'runtime.info', token: bob }), 401, 'bob was removed')
            const info = yield* runtime.info
            assert.strictEqual(info.server?.url, second.url, 'runtime.info follows the rebind')
            // The old server drains in the background; wait for its close (bounded) instead of a fixed sleep.
            const closed = yield* status({ url: first.url, operation: 'runtime.info', token: alice }).pipe(
              Effect.map(code => code !== 200),
              Effect.orElseSucceed(() => true),
              Effect.repeat({ until: done => done, schedule: Schedule.spaced('10 millis'), times: 200 }),
            )
            assert.isTrue(closed, 'the old address stopped serving')
          }).pipe(
            Effect.provide(
              server({ project: null, pluginLoad: 'off' }).pipe(
                Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: alice, NOTRECODE_SECRET_BOB: bob })),
              ),
            ),
          )
        }).pipe(Effect.scoped),
      // A fresh home, a real server bind and a live config apply, on a fleet host running other system files beside it.
      30_000,
    )

    it.effect(
      'an open connection is served what a wider exposure adds, without reconnecting',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, { server: { host: '127.0.0.1', port: 0, tokens: tokens('ALICE'), expose: ['runtime.info'] } })
          yield* Effect.gen(function* () {
            const runtime = yield* Runtime
            const store = yield* ConfigStore
            const live = yield* LiveConfig
            const client = yield* connect(Option.getOrThrow(runtime.server).wsUrl, { token: alice })
            const refused = yield* Effect.flip(client.invokeById('runs.kinds', {}))
            assert.strictEqual(refused._tag, 'OperationDenied', 'runs.kinds is not served yet')

            yield* store.write(
              { scope: 'installation' },
              { server: { host: '127.0.0.1', port: 0, tokens: tokens('ALICE'), expose: ['runtime.info', 'runs.kinds'] } },
            )
            yield* live.apply()
            yield* client.invokeById('runs.kinds', {})
          }).pipe(
            Effect.provide(
              server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: alice }))),
            ),
          )
        }).pipe(Effect.scoped),
      // A fresh home, a real server bind, a WebSocket handshake and a live reload, on a machine running several agents at once.
      30_000,
    )

    it.effect(
      'an open connection gains a plugin enabled later and loses it once disabled, without reconnecting',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const settings = (enabled: boolean) => ({
            server: { host: '127.0.0.1', port: 0, tokens: tokens('ALICE'), expose: ['@default'] },
            plugins: { builtin: { 'fixture-late': { enabled } } },
          })
          yield* dirs.writeJson(dirs.installationFile, settings(false))
          yield* Effect.gen(function* () {
            const runtime = yield* Runtime
            const store = yield* ConfigStore
            const live = yield* LiveConfig
            const client = yield* connect(Option.getOrThrow(runtime.server).wsUrl, { token: alice })
            assert.strictEqual((yield* Effect.flip(client.invokeById(lateOperation.id, {})))._tag, 'OperationDenied', 'not loaded yet')

            yield* store.write({ scope: 'installation' }, settings(true))
            yield* live.apply()
            assert.strictEqual(yield* client.invokeById(lateOperation.id, {}), 'served')

            yield* store.write({ scope: 'installation' }, settings(false))
            yield* live.apply()
            assert.strictEqual((yield* Effect.flip(client.invokeById(lateOperation.id, {})))._tag, 'OperationDenied', 'disabling narrows the open connection')
          }).pipe(
            Effect.provide(
              server({ project: null, pluginLoad: 'off', builtins: distribution => [...distribution, lateEntry] }).pipe(
                Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: alice })),
              ),
            ),
          )
        }).pipe(Effect.scoped),
      // A fresh home, a real server bind, a WebSocket handshake and a live reload, on a machine running several agents at once.
      30_000,
    )

    it.effect(
      'a token whose secret is missing is refused and the running settings stay',
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          yield* dirs.writeJson(dirs.installationFile, { server: { port: 0, tokens: tokens('ALICE') } })
          yield* Effect.gen(function* () {
            const runtime = yield* Runtime
            const store = yield* ConfigStore
            const live = yield* LiveConfig
            const address = Option.getOrThrow(runtime.server)
            yield* store.write({ scope: 'installation' }, { server: { port: 0, tokens: tokens('BOB') } })
            const failed = yield* Effect.flip(live.apply())
            assert.include(failed.message, 'the server kept its previous settings')
            assert.include(failed.hint, 'server.tokens')
            assert.strictEqual(yield* status({ url: address.url, operation: 'runtime.info', token: alice }), 200, 'alice still connects')
          }).pipe(
            Effect.provide(
              server({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home, NOTRECODE_SECRET_ALICE: alice }))),
            ),
          )
        }).pipe(Effect.scoped),
      // A fresh home, a real server bind and a live config apply, on a fleet host running other system files beside it.
      30_000,
    )
  })
})
