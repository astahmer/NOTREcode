import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { pairingOffer, pairingPlugin } from '@notrecode/pairing'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { relayCryptoLayer } from '../src/channel.ts'
import { type DeviceCredentials, pairDevice, RelaySocket } from '../src/client.ts'
import { devicesPair, devicesSelf, relayServe } from '../src/contracts.ts'
import { deviceExposure } from '../src/device-exposure.ts'
import { PairingLinks } from '../src/link.ts'
import { serveRelay } from '../src/node.ts'
import { relayPlugin } from '../src/plugin.ts'

/**
 * Two holes, one guard. (a) `@tools` stood for every id `tools.ids` answers with, while the transport's own
 * `grantOf` drops the admin ones from the same set: a phone paired `--expose @tools` could write secrets, mint browser
 * logins, install MCP servers and pair more devices. (b) `devices.pair` and `pairing.offer` took any `expose` and any
 * `approve` from whoever called them: a device paired `@admin` without `--approve` minted a link that carried both, and
 * answered through it the approvals the installation refused it.
 */

const secretsSet = defineOperation({
  id: 'secrets.set',
  kind: 'mutation',
  description: 'Stores a secret: an @admin write, stood in for here so a device reaching for it is caught.',
  input: Schema.Struct({ name: Schema.String, value: Schema.String }),
  output: Schema.Struct({ stored: Schema.Boolean }),
})

const webSignIn = defineOperation({
  id: 'web.signIn',
  kind: 'mutation',
  description: 'Mints a browser login: an @admin write, stood in for here so a device reaching for it is caught.',
  input: Schema.Struct({}),
  output: Schema.Struct({ minted: Schema.Boolean }),
})

const toolsIds = defineOperation({
  id: 'tools.ids',
  kind: 'query',
  description: 'The operation ids this generation offers as tools. The MCP plugin declares it; this kernel stands in for it.',
  input: Schema.Struct({}),
  output: Schema.Struct({ operations: Schema.Array(Schema.String), views: Schema.Array(Schema.String) }),
})

const panelRead = defineOperation({
  id: 'panel.read',
  kind: 'query',
  description: 'What a plugin panel draws: a View exposure, which `tools.ids` names under `views` and `@tools` never grants.',
  input: Schema.Struct({}),
  output: Schema.Boolean,
})

/** The tool catalog this kernel answers with: a read a device holding `@tools` keeps, and two `@admin` writes. */
const toolIds = [threadsList.id, secretsSet.id, webSignIn.id]

const catalogOf = (ids: Effect.Effect<ReadonlyArray<string>>, version = '0.0.0') =>
  definePlugin({
    id: 'test-tool-catalog',
    version,
    operations: [toolsIds, secretsSet, webSignIn, panelRead],
    setup: Effect.succeed([
      contribute(toolsIds).impl({ name: 'test', strength: 'default', run: () => Effect.map(ids, operations => ({ operations, views: [panelRead.id] })) }),
      contribute(panelRead).impl({ name: 'test', strength: 'default', run: () => Effect.succeed(true) }),
      contribute(secretsSet).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ stored: true }) }),
      contribute(webSignIn).impl({ name: 'test', strength: 'default', run: () => Effect.succeed({ minted: true }) }),
    ]),
  })

/**
 * `@default` is the real client set's shape (a read of threads and of the device's own row); `@admin` is the group that
 * pairs and lists devices and mints offers. The admin write ids are the runtime's `admin` audience members the
 * catalog above offers, so the relay's set and this expansion agree on what is admin.
 */
const expandExposure = (options: { readonly expose: ReadonlyArray<string> }) =>
  options.expose.flatMap(entry =>
    entry === '@default'
      ? ['devices.self']
      : entry === '@admin'
        ? [devicesPair.id, 'devices.list', 'devices.revoke', pairingOffer.id, secretsSet.id, webSignIn.id]
        : [entry],
  )

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'relay.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const environment = Layer.mergeAll(database, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

const provided = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.scoped, Effect.provide(environment))

const served = Effect.fn(function* (catalog: ReturnType<typeof catalogOf>) {
  const relay = yield* serveRelay({})
  const relayed = relayPlugin({ url: relay.wsUrl, appUrl: 'https://app.notrecode.test/', expandExposure })
  const pluginsWith = (tools: ReturnType<typeof catalogOf>) => [threadsPlugin, pairingPlugin(), tools, relayed]
  const kernel = yield* makeKernelWithBus(pluginsWith(catalog))
  const connected = yield* Deferred.make<void>()
  yield* kernel.stream(relayServe, {}).pipe(
    Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
    Effect.forkScoped,
  )

  /**
   * A pairing link granting `grants` to the device it pairs; `approve` is the owner-granted approval capability and
   * `deviceTtlSeconds` the device's lifetime (absent: it never expires).
   */
  const pair = (grants: ReadonlyArray<string>, approve = false, deviceTtlSeconds?: number) =>
    Effect.gen(function* () {
      const pairing = yield* kernel.invoke(devicesPair, { expose: grants, approve, ...(deviceTtlSeconds === undefined ? {} : { deviceTtlSeconds }) })

      const link = PairingLinks.parse(pairing.link)
      if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
      return link.value
    })
  return { kernel, pair, pluginsWith, connected: Deferred.await(connected) }
})

const installation = Effect.tap(served(catalogOf(Effect.succeed(toolIds))), ({ connected }) => connected)

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

/** The refusal an unexposed operation earns: the relay's own exposure, told apart from a credential that stopped holding. */
const refusedByExposure = (refused: { readonly _tag: string; readonly by?: string | undefined }) => {
  assert.strictEqual(refused._tag, 'OperationDenied')
  assert.strictEqual(refused.by, 'transport')
}

describe('what one paired device may call', () => {
  it.effect('@tools resolves to the tool set minus the ids only @admin grants', () =>
    Effect.sync(() => {
      const expand = (entries: ReadonlyArray<string>) =>
        entries.flatMap(entry => (entry === '@default' ? ['threads.list'] : entry === '@admin' ? ['secrets.set', 'devices.pair'] : [entry]))
      const tools = new Set(['threads.list', 'secrets.set', 'devices.pair'])
      const admin = new Set(['secrets.set', 'devices.pair'])
      // A device that asked for `@tools` and not for `@admin` keeps the ordinary tools and none of the admin ones.
      const plain = [...deviceExposure({ entries: ['@default', '@tools'], expand, tools, admin })]
      assert.include(plain, 'threads.list', 'an ordinary tool is what @tools is for')
      assert.notInclude(plain, 'secrets.set')
      assert.notInclude(plain, 'devices.pair')
      // The same pairing listing `@admin` reaches them: the group it named carries them, not `@tools`.
      const widened = [...deviceExposure({ entries: ['@admin', '@tools'], expand, tools, admin })]
      assert.includeMembers(widened, ['threads.list', 'secrets.set', 'devices.pair'])
    }),
  )

  it.live(
    'a device paired `@tools` calls the tools it was given, and is refused the admin writes among them',
    () =>
      provided(
        Effect.gen(function* () {
          const { pair } = yield* installation
          const client = yield* clientOf(yield* pairDevice({ link: yield* pair(['@default', '@tools']), name: 'phone' }))
          // The tools half of the grant still works: `@tools` is the one group a device needs to act on its own, and
          // `threads.list` is only reachable through it here (`@default` is `devices.self` alone).
          assert.deepStrictEqual((yield* client.invoke(threadsList, {})).threads, [])
          // The admin half does not: writing a secret and minting a browser login are the owner's own.
          refusedByExposure(yield* Effect.flip(client.invoke(secretsSet, { name: 'OPENAI_API_KEY', value: 'sk-test' })))
          refusedByExposure(yield* Effect.flip(client.invoke(webSignIn, {})))
          // A plugin's View exposure is discoverable through `tools.ids`, but `@tools` does not grant it.
          refusedByExposure(yield* Effect.flip(client.invoke(panelRead, {})))
        }),
      ),
    10_000,
  )

  it.live(
    'a device paired `@tools` calls a tool that a plugin reload brought while the relay read its first list',
    () =>
      provided(
        Effect.gen(function* () {
          const reading = yield* Deferred.make<void>()
          const answer = yield* Deferred.make<ReadonlyArray<string>>()
          const { kernel, pair, pluginsWith, connected } = yield* served(
            catalogOf(Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(answer))),
          )
          yield* Deferred.await(reading)
          const readAgain = yield* Deferred.make<void>()
          yield* kernel.reload(pluginsWith(catalogOf(Effect.as(Deferred.succeed(readAgain, undefined), toolIds), '0.0.1')))
          // The list asked for before the reload arrives after it, without the new tool.
          yield* Deferred.succeed(answer, [])
          yield* connected
          yield* Deferred.await(readAgain)
          const client = yield* clientOf(yield* pairDevice({ link: yield* pair(['@default', '@tools']), name: 'phone' }))
          assert.deepStrictEqual((yield* client.invoke(threadsList, {})).threads, [])
        }),
      ),
    10_000,
  )
})

describe('a device widening its own grant', () => {
  it.live(
    'a device paired @admin without --approve cannot pair a device that approves, nor one wider than itself',
    () =>
      provided(
        Effect.gen(function* () {
          const { pair } = yield* installation
          const device = yield* clientOf(yield* pairDevice({ link: yield* pair(['@default', '@admin']), name: 'phone' }))
          assert.isFalse((yield* device.invoke(devicesSelf, {})).approve)

          // The approval capability it was refused, minted through a link it opens itself.
          const approving = yield* Effect.flip(device.invoke(devicesPair, { expose: ['@default'], approve: true }))
          assert.strictEqual(approving._tag, 'OperationDenied')
          assert.include(approving._tag === 'OperationDenied' ? approving.reason : '', 'notre devices pair --approve')
          assert.isTrue(approving._tag === 'OperationDenied' && approving.by.endsWith('paired-device'), 'the relay guard refuses it')

          // An entry it holds nothing of: `shell.run` is in no group, so the device never had it.
          const wider = yield* Effect.flip(device.invoke(devicesPair, { expose: ['shell.run'] }))
          assert.strictEqual(wider._tag, 'OperationDenied')
          assert.include(wider._tag === 'OperationDenied' ? wider.reason : '', 'shell.run')

          // A second installation is a peer pairing: only the owner mints one.
          const peer = yield* Effect.flip(device.invoke(devicesPair, { peer: true }))
          assert.strictEqual(peer._tag, 'OperationDenied')

          // The same call inside its own grant still mints a link: the guard bounds a device, it does not freeze it.
          const own = yield* device.invoke(devicesPair, { expose: ['@default'] })
          assert.isTrue(own.link.length > 0)
        }),
      ),
    15_000,
  )

  it.live(
    'a device paired with a lifetime cannot pair a device that outlives it, on either door',
    () =>
      provided(
        Effect.gen(function* () {
          const { pair } = yield* installation
          const device = yield* clientOf(yield* pairDevice({ link: yield* pair(['@default', '@admin'], false, 3_600), name: 'phone' }))

          // No lifetime is a device that never expires: an hour-long grant must not mint one.
          const forever = yield* Effect.result(device.invoke(devicesPair, { expose: ['@default'] }))
          assert.isTrue(
            forever._tag === 'Failure' && forever.failure._tag === 'OperationDenied' && forever.failure.by.endsWith('paired-device'),
            'the relay guard refuses a never-expiring child',
          )
          assert.include(forever._tag === 'Failure' && forever.failure._tag === 'OperationDenied' ? forever.failure.reason : '', 'notre devices pair --expires')
          const longer = yield* Effect.result(device.invoke(devicesPair, { expose: ['@default'], deviceTtlSeconds: 7_200 }))
          assert.isTrue(longer._tag === 'Failure' && longer.failure._tag === 'OperationDenied', 'a child outliving its parent is refused')
          const offer = yield* Effect.result(device.invoke(pairingOffer, { method: 'link', grant: { expose: ['@default'] } }))
          assert.isTrue(offer._tag === 'Failure' && offer.failure._tag === 'OperationDenied', 'pairing.offer is held to the same lifetime')

          // Inside the parent's remaining lifetime both doors still mint.
          const within = yield* device.invoke(devicesPair, { expose: ['@default'], deviceTtlSeconds: 1_800 })
          assert.isTrue(within.link.length > 0)
          const offered = yield* device.invoke(pairingOffer, { method: 'link', grant: { expose: ['@default'], deviceTtlSeconds: 1_800 } })
          assert.isTrue(offered.present.length > 0)
        }),
      ),
    15_000,
  )

  it.live(
    'the same ceiling holds on pairing.offer, the other door onto a pairing grant',
    () =>
      provided(
        Effect.gen(function* () {
          const { pair } = yield* installation
          const device = yield* clientOf(yield* pairDevice({ link: yield* pair(['@default', '@admin']), name: 'phone' }))
          const approving = yield* Effect.flip(device.invoke(pairingOffer, { method: 'link', grant: { expose: ['@default'], approve: true } }))
          assert.strictEqual(approving._tag, 'OperationDenied')
          assert.include(approving._tag === 'OperationDenied' ? approving.reason : '', 'notre devices pair --approve')
          const wider = yield* Effect.flip(device.invoke(pairingOffer, { method: 'link', grant: { expose: ['shell.run'] } }))
          assert.strictEqual(wider._tag, 'OperationDenied')
          const own = yield* device.invoke(pairingOffer, { method: 'link', grant: { expose: ['@default'] } })
          assert.isTrue(own.present.length > 0)
        }),
      ),
    15_000,
  )
})
