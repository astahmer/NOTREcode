import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Redacted, Schema, type Scope } from 'effect'
import { OwnerAuthorities, OwnerTokens } from '../src/index.ts'
import { layerEnvSecrets, Secrets } from '../src/secrets.ts'
import { scratch } from './harness.ts'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const owner = { id: 'owner', kind: 'human' as const }
const ConfigJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

describe('which addresses may mint an owner token', () => {
  it('allows loopback and the tailnet, refuses an address anyone else can reach', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', 'app.localhost', '::1', '[::1]', '100.64.0.2', '100.127.255.254', 'box.tail1234.ts.net'])
      assert.isTrue(OwnerTokens.isConnectableHost(host), host)
    for (const host of ['0.0.0.0', '::', '192.168.1.5', '10.0.0.1', '100.63.0.1', '100.128.0.1', 'example.com', 'store.ts.net.evil'])
      assert.isFalse(OwnerTokens.isConnectableHost(host), host)
  })
})

/**
 * Pins who the owner credential is: the token `notre serve` mints on a loopback or tailnet bind, whatever `server.expose`
 * says — the owner at their own machine reaches every operation the local CLI reaches, so a list it set limits other
 * callers only (`server.ts` asks this per participant). No minted token, or a bind anyone else can reach, has no owner
 * authority at all, and `server.expose` stays the most such a credential may call.
 */
describe('who the minted owner credential is', () => {
  /** The config `notre serve` writes, passed as a whole so `server.expose` is present and visibly unread. */
  const minted = (host: string, expose: ReadonlyArray<string> = ['@default']) => ({
    server: { host, expose, tokens: [{ token: 'secret:SERVER_OWNER', participant: owner }] },
  })

  it('is the owner participant on a reachable-only bind, whatever server.expose says', () => {
    for (const expose of [['@default'], ['@default', '@ui'], ['@ui'], ['@admin'], ['@default', '@tools'], ['@default', 'agent.run']])
      assert.deepStrictEqual(OwnerAuthorities.of(minted('127.0.0.1', expose)), { participantId: 'owner' }, expose.join(','))

    for (const host of ['localhost', '::1', '100.64.0.2', 'box.tail1234.ts.net']) assert.isDefined(OwnerAuthorities.of(minted(host)), host)
    for (const host of ['0.0.0.0', '192.168.1.5', '10.0.0.1', 'example.com']) assert.isUndefined(OwnerAuthorities.of(minted(host)), host)
    assert.isUndefined(
      OwnerAuthorities.of({ server: { ...minted('127.0.0.1').server, tokens: [{ token: 'secret:ALICE', participant: owner }] } }),
      'no minted owner token',
    )
  })

  it('keeps the owner on the LAN address the owner turned on (server.lan), and only there', () => {
    const lan = (host: string, enabled: boolean, lanHost = '0.0.0.0') => ({ server: { ...minted(host).server, lan: { enabled, host: lanHost } } })
    assert.deepStrictEqual(OwnerAuthorities.of(lan('0.0.0.0', true)), { participantId: 'owner' })
    assert.isDefined(OwnerAuthorities.of(lan('192.168.1.5', true, '192.168.1.5')))
    assert.isUndefined(OwnerAuthorities.of(lan('0.0.0.0', false)), 'LAN listening off: a wildcard bind is a public bind')
    assert.isUndefined(OwnerAuthorities.of(lan('203.0.113.7', true)), 'another address than the LAN one the owner named')
  })
})

describe('the owner server token', () => {
  live(
    'mints a 0600 secret once, records only its reference, and resolves it without an exported variable',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, { server: { host: '127.0.0.1' } })
        const first = yield* OwnerTokens.ensure({ home: dirs.home, participant: owner })
        assert.deepInclude(first, { minted: true, token: `secret:${OwnerTokens.alias}`, participant: owner })

        const config = yield* Schema.decodeUnknownEffect(ConfigJson)(yield* fs.readFileString(dirs.installationFile))
        assert.deepStrictEqual(config['server'], { host: '127.0.0.1', tokens: [{ token: `secret:${OwnerTokens.alias}`, participant: owner }] })
        const secretFile = path.join(dirs.home, 'secrets', OwnerTokens.alias)
        const info = yield* fs.stat(secretFile)
        assert.strictEqual(info.mode & 0o777, 0o600, 'the token file is owner-readable only')
        const value = yield* fs.readFileString(secretFile)
        assert.match(value, /^[0-9a-f]{64}$/u)
        assert.notInclude(yield* fs.readFileString(dirs.installationFile), value, 'the value is never written into config')
        assert.notInclude(JSON.stringify(first), value, 'the operation returns the reference, not the value')

        const again = yield* OwnerTokens.ensure({ home: dirs.home, participant: owner })
        assert.deepInclude(again, { minted: false, token: `secret:${OwnerTokens.alias}` })

        const resolved = yield* Effect.flatMap(Effect.service(Secrets), secrets => secrets.resolve(`secret:${OwnerTokens.alias}`)).pipe(
          Effect.provide(
            layerEnvSecrets({ homeSecrets: path.join(dirs.home, 'secrets') }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
          ),
        )
        assert.strictEqual(Redacted.value(resolved), value, 'the runtime resolves the minted token after a restart')
      }),
    10_000,
  )
})
