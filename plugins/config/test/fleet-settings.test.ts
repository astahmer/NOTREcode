import * as NodeServices from '@effect/platform-node/NodeServices'
import { distributionBuiltins } from '@notrecode/runtime'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { withConfigBuiltin } from '../src/builtin.ts'
import { ConfigStores, makeConfigService, SettingsCatalog } from '../src/index.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const registry = SettingsCatalog.make({ builtins: withConfigBuiltin(builtinPlugins) })

/** A record-only store, so one write can be read back as the JSON the installation file holds. */
const memoryService = Effect.fn('fleet settings service')(function* () {
  const store = yield* ConfigStores.memory([])
  const service = yield* makeConfigService({
    registry,
    store,
    project: null,
    projectActive: () => Effect.succeed(true),
    env: () => undefined,
    secretExists: () => Effect.succeed(false),
    installedPlugins: Effect.succeed(null),
  })

  return { service, document: store.read({ scope: 'installation' }) }
})

describe('fleet settings', () => {
  it("registers the fleet command limit, test command and disk floor as the fleet built-in's settings, kept per machine", () => {
    const timeout = registry.byKey.get('fleet.commandTimeoutMs')?.info
    assert.deepInclude(timeout, { key: 'fleet.commandTimeoutMs', plugin: 'fleet', apply: 'live', saves: 'installation', hasDefault: true, default: 120_000 })
    assert.include(timeout?.description, 'fleet.run')

    const testCommand = registry.byKey.get('fleet.testCommand')?.info
    assert.deepInclude(testCommand, { key: 'fleet.testCommand', plugin: 'fleet', apply: 'live', saves: 'installation', hasDefault: false })
    assert.include(testCommand?.description, '{file}')

    const disk = registry.byKey.get('fleet.minFreeDiskMb')?.info
    assert.deepInclude(disk, { key: 'fleet.minFreeDiskMb', plugin: 'fleet', apply: 'live', saves: 'installation', hasDefault: true, default: 8192 })

    const away = registry.byKey.get('fleet.awayNoticeMs')?.info
    assert.deepInclude(away, { key: 'fleet.awayNoticeMs', plugin: 'fleet', apply: 'live', saves: 'installation', hasDefault: true, default: 300_000 })

    const kept = registry.byKey.get('fleet.keepFolders')?.info
    assert.deepInclude(kept, { key: 'fleet.keepFolders', plugin: 'fleet', apply: 'live', saves: 'installation', hasDefault: true, default: true })
  })

  it.effect("config set writes the test command under the fleet built-in's config and refuses one with no {file}", () =>
    Effect.gen(function* () {
      const { service, document } = yield* memoryService()
      const command = ['pnpm', 'exec', 'vitest', 'run', '{file}']
      const set = yield* service.set({ key: 'fleet.testCommand', value: command })
      assert.deepInclude(set, { key: 'fleet.testCommand', scope: 'installation', value: command, apply: 'live', restartRequired: false })
      assert.deepStrictEqual(Option.getOrNull(yield* document), { plugins: { builtin: { fleet: { config: { testCommand: command } } } } })

      const refused = yield* Effect.flip(service.set({ key: 'fleet.testCommand', value: ['node'] }))
      assert.strictEqual(refused._tag, 'ConfigValueInvalid')
      assert.include(refused.message, '{file}')
      assert.deepStrictEqual(
        Option.getOrNull(yield* document),
        { plugins: { builtin: { fleet: { config: { testCommand: command } } } } },
        'the refused write left the file alone',
      )
    }),
  )

  it.effect('config search fleet finds all three of them', () =>
    Effect.gen(function* () {
      const { service } = yield* memoryService()
      const found = new Set((yield* service.search({ query: 'fleet' })).hits.map(hit => hit.setting.key))
      for (const key of ['fleet.commandTimeoutMs', 'fleet.testCommand', 'fleet.minFreeDiskMb']) assert.isTrue(found.has(key), `search finds ${key}`)
    }),
  )

  it.effect('config set writes both integration-queue.fleet paths in one object write', () =>
    Effect.gen(function* () {
      const { service, document } = yield* memoryService()
      const fleet = { queue: '/fleet/land-queue.txt', ledger: '/fleet/ledger.tsv' }
      const set = yield* service.set({ key: 'integration-queue.fleet', value: fleet })
      assert.deepInclude(set, { key: 'integration-queue.fleet', scope: 'installation', value: fleet })
      assert.deepStrictEqual(Option.getOrNull(yield* document), {
        plugins: { builtin: { 'integration-queue': { config: { fleet } } } },
      })
    }),
  )
})
