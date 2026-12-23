import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { backendSecretsLookup, secretBackends, secretsLookup, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { layerEnvSecrets, SecretNotFound, Secrets, type SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { fileBackend, secretStoresPlugin } from '@notrecode/secret-stores'
import { ConfigProvider, type Duration, Effect, FileSystem, Layer, Logger, Option, Path, Redacted, type Scope } from 'effect'
import { secretVaultsPlugin } from '../src/plugin.ts'
import type { SecretVaultsOptions } from '../src/settings.ts'
import { configureFake, fakeArgv, fakeVaults, type FakeVaults, hangFake, slowProbe } from './fake-vaults.ts'

/** The value no operation output, error or log of the chain may contain. */
const sentinel = 'sk-chain-vault-sentinel-never-print-5b7a'

/** The op reference the plugin maps one alias to; the fake answers exactly this item. */
const reference = 'op://notrecode/anthropic/api-key'

interface Session {
  readonly fake: FakeVaults
  readonly home: string
  readonly kernel: KernelShape
  readonly secrets: SecretsShape
}

/**
 * One kernel with the runtime's real wiring: the environment first, then the secret-stores chain over the plain file
 * and the five vault backends this plugin registers. The fakes are the only vault programs on `PATH`, so no real vault
 * is called; `writeTo: file` keeps `secrets.set` away from the read-only vault rows.
 */
const session = (options: { readonly vaults?: SecretVaultsOptions; readonly probeTtl?: Duration.Input; readonly timeout?: Duration.Input } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-secret-vaults-chain-' })
    const fake = yield* fakeVaults()
    const kernel = yield* makeKernel([
      secretStoresPlugin({ home, platform: 'darwin', backends: [yield* fileBackend({ home })], writeTo: 'file' }),
      secretVaultsPlugin({ platform: 'darwin', env: fake.env, vaults: options.vaults, probeTtl: options.probeTtl, timeout: options.timeout }),
    ])
    const lookup = backendSecretsLookup({ kernel: Effect.succeed(Option.some(kernel)) })
    const layer = layerEnvSecrets({ lookup }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))))
    const secrets = yield* Effect.service(Secrets).pipe(Effect.provide(layer))

    return { fake, home, kernel, secrets } satisfies Session
  }).pipe(Effect.provide(NodeServices.layer))

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), 10_000)

describe('the secret-vaults plugin', () => {
  live('registers five read-only vault rows, after the keyring and before the plain file', () =>
    Effect.gen(function* () {
      const { kernel } = yield* session({})
      const report = yield* kernel.invoke(secretBackends, {})
      assert.deepStrictEqual(report.order, ['bw', 'doppler', 'op', 'pass', 'secret-cli', 'file'])
      assert.strictEqual(report.writeTo, 'file')
      for (const row of report.backends.filter(each => each.kind === 'vault')) {
        assert.deepInclude(row, { state: 'ready', writable: false, order: 20, next: null })
        assert.isAbove(row.location.length, 0)
      }
      const file = report.backends.find(row => row.id === 'file')
      assert.deepInclude(file, { state: 'ready', writable: true, order: 90 })
    }),
  )

  live('resolves a mapped alias through the chain, and the value appears in no operation output', () =>
    Effect.gen(function* () {
      const { fake, kernel, secrets } = yield* session({ vaults: { op: { items: { ANTHROPIC_API_KEY: reference } } } })
      yield* configureFake(fake, { name: reference, value: sentinel })

      // Every log line a resolution and a backend report produce is captured: the value may never be in one.
      const logs: Array<string> = []
      const collector = Logger.make(options => {
        logs.push(String(options.message))
      })
      const capturing = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([collector])))
      const resolved = yield* capturing(secrets.resolve('secret:ANTHROPIC_API_KEY'))
      assert.strictEqual(Redacted.value(resolved), sentinel)
      yield* capturing(kernel.invoke(secretBackends, {}))
      assert.deepStrictEqual(
        logs.filter(line => line.includes(sentinel)),
        [],
      )
      const looked = yield* kernel.invoke(secretsLookup, { alias: 'ANTHROPIC_API_KEY' })
      assert.deepInclude(looked, { store: 'op' })

      // The internal lookup refuses to encode; every exposed output and the vault argv stay free of the value.
      const refused = yield* kernel.invokeEncoded('secrets.lookup', { alias: 'ANTHROPIC_API_KEY' }).pipe(Effect.exit)
      assert.isTrue(refused._tag === 'Failure')
      for (const encoded of [
        refused,
        yield* kernel.invokeEncoded('secrets.backends', {}),
        yield* kernel.invokeEncoded('secrets.backend.names', { backend: 'op' }),
        yield* kernel.invokeEncoded('secrets.backend.get', { backend: 'bw', alias: 'ANTHROPIC_API_KEY' }),
      ])
        assert.notInclude(JSON.stringify(encoded), sentinel)
      assert.notInclude(yield* fakeArgv(fake), sentinel)
    }),
  )

  live('a read-only vault never receives secrets.set: the key lands in the writable file store', () =>
    Effect.gen(function* () {
      const { kernel, secrets } = yield* session({ vaults: { bw: { names: { ANTHROPIC_API_KEY: 'anthropic' } } } })
      const stored = yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'STORED_KEY' })
      assert.deepInclude(stored, { alias: 'STORED_KEY', store: 'file' })
      const report = yield* kernel.invoke(secretBackends, {})
      assert.strictEqual(report.backends.find(row => row.id === 'bw')?.writable, false)
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:STORED_KEY')), sentinel)
      assert.notInclude(JSON.stringify(yield* kernel.invokeEncoded('secrets.backends', {})), sentinel)
    }),
  )

  live('a ready vault without the alias fails with the next command, not a value or a dead end', () =>
    Effect.gen(function* () {
      const { kernel, secrets } = yield* session({})
      const failure = yield* Effect.flip(secrets.resolve('secret:NOT_SET'))
      assert.instanceOf(failure, SecretNotFound)
      assert.include(failure.hint, 'notre secrets set NOT_SET')
      assert.notInclude(JSON.stringify(failure), sentinel)
      assert.isTrue(Option.isNone(yield* kernel.invoke(secretsLookup, { alias: 'NOT_SET' }).pipe(Effect.map(looked => Option.fromNullishOr(looked.value)))))
    }),
  )

  // The owner's install, 2026-12-06: with the plugin on, every resolution asked each vault for the alias by its own name,
  // and the `secret` CLI sat on a Bitwarden unlock prompt until the ten second bound, for every alias of every store.
  live('an alias no vault maps starts no vault command, so the file store answers it', () =>
    Effect.gen(function* () {
      const { fake, kernel, secrets } = yield* session({})
      yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'STORED_KEY' })
      yield* hangFake(fake)
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:STORED_KEY')), sentinel)
      const reads = (yield* fakeArgv(fake)).split('\n').filter(line => line.includes('STORED_KEY'))
      assert.deepStrictEqual(reads, [], 'no vault was asked for an alias its config does not map')
    }),
  )

  live('a vault status command runs once per window, not once per resolution', () =>
    Effect.gen(function* () {
      const { fake, kernel, secrets } = yield* session({ probeTtl: '1 hour' })
      yield* kernel.invoke(secretsSet, { value: Redacted.make(sentinel), alias: 'STORED_KEY' })
      yield* Effect.forEach([1, 2, 3], () => secrets.resolve('secret:STORED_KEY'), { discard: true })
      const statuses = (yield* fakeArgv(fake)).split('\n').filter(line => line.startsWith('bw status'))
      assert.lengthOf(statuses, 1)
    }),
  )

  // A readiness check is not a read: it never waits on an unlock prompt, so a slow machine must not turn an installed
  // vault into `missing`, which resolves a mapped alias to "not stored" with an install command nobody needs.
  live('a readiness check slower than the read bound is still believed, so the value is read', () =>
    Effect.gen(function* () {
      const { fake, secrets } = yield* session({ vaults: { bw: { names: { ANTHROPIC_API_KEY: 'anthropic' } } }, timeout: '300 millis' })
      yield* configureFake(fake, { name: 'anthropic', value: sentinel })
      yield* slowProbe(fake, 'bw')
      assert.strictEqual(Redacted.value(yield* secrets.resolve('secret:ANTHROPIC_API_KEY')), sentinel)
    }),
  )

  live('a mapped vault that hangs is cut at its bound and names the unlock command', () =>
    Effect.gen(function* () {
      const { fake, secrets } = yield* session({ vaults: { bw: { names: { ANTHROPIC_API_KEY: 'anthropic' } } }, timeout: '300 millis' })
      yield* hangFake(fake)
      const failure = yield* Effect.flip(secrets.resolve('secret:ANTHROPIC_API_KEY'))
      assert.instanceOf(failure, SecretNotFound)
      assert.include(failure.message, 'did not answer within')
      assert.include(failure.hint, 'bw unlock')
    }),
  )

  live('no vault CLI installed: every row says missing with its install command, and the boot still works', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-secret-vaults-absent-' })
      const empty = path.join(home, 'bin')
      yield* fs.makeDirectory(empty)
      const kernel = yield* makeKernel([
        secretStoresPlugin({ home, platform: 'darwin', backends: [yield* fileBackend({ home })] }),
        secretVaultsPlugin({ platform: 'darwin', env: { PATH: empty } }),
      ])
      const report = yield* kernel.invoke(secretBackends, {})
      const vaultRows = report.backends.filter(row => row.kind === 'vault')
      assert.lengthOf(vaultRows, 5)
      for (const row of vaultRows) {
        assert.strictEqual(row.state, 'missing')
        assert.isNotNull(row.next)
        assert.notInclude(String(row.next), 'undefined')
      }
    }),
  )

  live('loads alone without the secret-stores seams, leaving the registry quiet instead of failing', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([secretVaultsPlugin({ platform: 'darwin', env: { PATH: '/nonexistent' } })])
      assert.isTrue(Option.isNone(yield* Effect.option(kernel.operation('secrets.backends'))))
    }),
  )
})
