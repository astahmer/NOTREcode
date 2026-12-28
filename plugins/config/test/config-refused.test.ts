import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCaller } from '@notrecode/kernel-test/invocation'
import { pluginManagerBuiltin } from '@notrecode/plugin-manager/builtin'
import { distributionBuiltins, local, type ProfileOptions, runtimeInfo } from '@notrecode/runtime'
import { ConfigStoreFailure, type ConfigStoreShape, type JsonObject, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, Ref, Schema, Semaphore, type Scope } from 'effect'
import { withConfigBuiltin } from '../src/builtin.ts'
import type { ConfigHistoryShape } from '../src/history.ts'
import { configHistory, configSet, ConfigStores, configUnset, configWrite, makeConfigService, SettingsCatalog } from '../src/index.ts'
import { profilesUse } from '../src/profile-contracts.ts'
import { makeProfileService } from '../src/profiles.ts'
import { ConfigDocument } from '../src/resolve.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtins = withConfigBuiltin(await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer))))

/** The distribution plus the plugin manager, whose `sharing.stop` `profiles.use minimal` calls first. */
const withManager = [...builtins, pluginManagerBuiltin]

/** A wildcard host: `federation` refuses to load on it until `federation.publicUrl` is set. */
const wildcard = { server: { host: '0.0.0.0' } }

/** A runtime over a scratch home that starts with `config.json` holding `installation`, and that file's reader. */
const booted = <A, E>(
  installation: Schema.Json,
  use: (file: {
    readonly read: Effect.Effect<Schema.Json>
    readonly home: string
  }) => Effect.Effect<A, E, Kernel | FileSystem.FileSystem | Path.Path | Scope.Scope>,
  options: {
    readonly pluginLoad?: ProfileOptions['pluginLoad']
    readonly plugins?: ProfileOptions['plugins']
    readonly builtins?: ProfileOptions['builtins']
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-config-refused-' })
    const file = path.join(home, 'config.json')
    yield* fs.writeFileString(file, JSON.stringify(installation))
    const read = Effect.orDie(Effect.flatMap(fs.readFileString(file), Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))))
    const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))

    return yield* use({ read, home }).pipe(
      Effect.provide(
        local({
          project: null,
          builtins: options.builtins ?? (() => builtins),
          pluginLoad: options.pluginLoad ?? 'off',
          ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
        }).pipe(Layer.provide(environment)),
      ),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const serving = Effect.gen(function* () {
  const kernel = yield* Kernel
  const info = yield* kernel.invoke(runtimeInfo, {})

  return info.plugins.builtin
})

/** A plugin whose setup waits while tracing is on, so a test can interrupt a write in the middle of its apply. */
const blockingOnTracing = (entered: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-block-apply',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      const config = yield* RuntimeConfig
      if (config.plugins.builtin['tracing']?.enabled === true) {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
      }

      return []
    }),
  })

/** A plugin whose setup waits while the old configuration is applied back, so a test can interrupt the put-back step. */
const blockingSecondApply = (armed: Ref.Ref<boolean>, entered: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-block-second-apply',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      const config = yield* RuntimeConfig
      if ((yield* Ref.get(armed)) && config.plugins.builtin['federation']?.enabled !== true) {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
      }

      return []
    }),
  })

/** A plugin whose setup refuses the minimal profile, so the choice after `sharing.stop` is refused. */
const refusingMinimal = definePlugin({
  id: 'fixture-refuse-minimal',
  version: '1.0.0',
  setup: Effect.gen(function* () {
    const config = yield* RuntimeConfig
    if (config.profile?.name === 'minimal') return yield* Effect.fail(new Error('this build refuses minimal'))

    return []
  }),
})

describe('a setting the running plugins refuse', () => {
  it.live(
    'config.set puts the previous value back and says what to set, so the next plugin still switches on',
    () =>
      booted(wildcard, file =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const refused = yield* Effect.flip(kernel.invoke(configSet, { key: 'federation.enabled', value: true }))
          assert.strictEqual(refused._tag, 'ConfigValueInvalid')
          assert.include(refused.message, 'federation.enabled was not changed')
          assert.include(refused.message, '0.0.0.0')
          assert.include(refused.message, 'federation.publicUrl', 'the refusal carries the hint of the plugin that refused')
          assert.deepStrictEqual(yield* file.read, wildcard, 'the file never names a plugin that does not serve')
          assert.lengthOf(yield* kernel.invoke(configHistory, {}), 0, 'nothing changed, so there is nothing to undo')

          const next = yield* kernel.invoke(configSet, { key: 'tracing.enabled', value: true })
          assert.isNull(next.live?.failed)
          assert.include(yield* serving, 'tracing')
        }),
      ),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live(
    'a file edited by hand into one the plugins refuse keeps the next write, so it can be repaired one setting at a time',
    () =>
      booted(wildcard, file =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          assert.notInclude(yield* serving, 'tracing')
          yield* fs.writeFileString(
            path.join(file.home, 'config.json'),
            JSON.stringify({ ...wildcard, plugins: { builtin: { federation: { enabled: true } } } }),
          )
          const saved = yield* kernel.invoke(configSet, { key: 'tracing.enabled', value: true })
          assert.include(saved.live?.failed?.message, 'federation')
          assert.deepStrictEqual(yield* file.read, {
            ...wildcard,
            plugins: { builtin: { federation: { enabled: true }, tracing: { enabled: true } } },
          })

          const repaired = yield* kernel.invoke(configUnset, { key: 'federation.enabled' })
          assert.isNull(repaired.live?.failed)
          assert.include(yield* serving, 'tracing', 'the write that waited serves once the file is repaired')
        }),
      ),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live(
    'config.write and profiles.use put the file back too',
    () =>
      booted(wildcard, file =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const enabled = { plugins: { builtin: { federation: { enabled: true }, tracing: { enabled: true } } } }
          const written = yield* Effect.flip(kernel.invoke(configWrite, { document: { ...wildcard, ...enabled } }))
          assert.include(written.message, 'were not changed')
          assert.deepStrictEqual(yield* file.read, wildcard)

          yield* fs.makeDirectory(path.join(file.home, 'profiles'), { recursive: true })
          yield* fs.writeFileString(
            path.join(file.home, 'profiles', 'mine.json'),
            JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'mine', config: enabled }),
          )
          const used = yield* Effect.flip(kernel.invoke(profilesUse, { name: 'mine' }))
          assert.include(used.message, 'profile.default was not changed')
          assert.deepStrictEqual(yield* file.read, wildcard)
        }),
      ),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live(
    'a write from outside a person puts back a refused setting and keeps a person setting in the profile and the document',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-config-refused-' })
        const installation = {
          server: { host: '0.0.0.0' },
          approvals: { mode: 'ask' },
          profile: { default: 'mine' },
        }
        const profileDocument = {
          format: 'notrecode.profile',
          version: 1,
          name: 'mine',
          config: { approvals: { mode: 'full-access' } },
        }
        const installationFile = path.join(home, 'config.json')
        const profileFile = path.join(home, 'profiles', 'mine.json')
        yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
        yield* fs.writeFileString(installationFile, JSON.stringify(installation))
        yield* fs.writeFileString(profileFile, JSON.stringify(profileDocument))
        const readJson = (file: string) => Effect.orDie(Effect.flatMap(fs.readFileString(file), Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))))
        const environment = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const agent = withInvocation(agentCaller('agent:default', { correlationId: 'c' }))
          const refused = yield* Effect.flip(agent(kernel.invoke(configSet, { key: 'federation.enabled', value: true, scope: 'profile' })))
          assert.strictEqual(refused._tag, 'ConfigValueInvalid')
          assert.include(refused.message, 'federation.enabled was not changed')
          assert.deepStrictEqual(yield* readJson(profileFile), profileDocument, 'the profile keeps its person setting and loses the refused one')
          assert.strictEqual((yield* kernel.invoke(runtimeInfo, {})).approvals, 'full-access')

          const written = yield* Effect.flip(
            agent(
              kernel.invoke(configWrite, {
                document: { ...installation, plugins: { builtin: { federation: { enabled: true }, tracing: { enabled: true } } } },
              }),
            ),
          )
          assert.include(written.message, 'were not changed')
          assert.deepStrictEqual(yield* readJson(installationFile), installation, 'the whole document is put back with its person setting')

          const personRefused = yield* Effect.flip(agent(kernel.invoke(configSet, { key: 'approvals.mode', value: 'ask', scope: 'profile' })))
          assert.strictEqual(personRefused._tag, 'OperationDenied')
          assert.deepStrictEqual(yield* readJson(profileFile), profileDocument, 'an agent still cannot change the person setting')
        }).pipe(Effect.provide(local({ project: null, builtins: () => builtins, pluginLoad: 'off' }).pipe(Layer.provide(environment))))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live(
    'two writes at once: a bad one put back does not drop the good one',
    () =>
      booted(wildcard, file =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [bad, good] = yield* Effect.all(
            [
              Effect.flip(kernel.invoke(configSet, { key: 'federation.enabled', value: true })),
              kernel.invoke(configSet, { key: 'tracing.enabled', value: true }),
            ],
            { concurrency: 'unbounded' },
          )
          assert.strictEqual(bad._tag, 'ConfigValueInvalid')
          assert.include(bad.message, 'federation.enabled')
          assert.isNull(good.live?.failed)
          assert.deepStrictEqual(yield* file.read, {
            ...wildcard,
            plugins: { builtin: { tracing: { enabled: true } } },
          })
          assert.include(yield* serving, 'tracing')
        }),
      ),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live(
    'interrupting the write while the second apply waits leaves the old value and the old runtime',
    () =>
      Effect.gen(function* () {
        const armed = yield* Ref.make(false)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* booted(
          wildcard,
          file =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* Ref.set(armed, true)
              const write = yield* Effect.forkChild(kernel.invoke(configSet, { key: 'federation.enabled', value: true }))
              yield* Deferred.await(entered)
              const interrupted = yield* Deferred.make<void>()
              const cut = yield* Effect.forkChild(Fiber.interrupt(write).pipe(Effect.ensuring(Deferred.succeed(interrupted, undefined))), {
                startImmediately: true,
              })
              yield* Effect.repeat(Effect.yieldNow, { times: 50 })
              assert.isFalse(yield* Deferred.isDone(interrupted), 'the interrupt waits for the put-back step')
              yield* Deferred.succeed(release, undefined)
              yield* Fiber.join(cut)
              assert.deepStrictEqual(yield* file.read, wildcard)
              assert.notInclude(yield* serving, 'federation')
            }),
          { plugins: [blockingSecondApply(armed, entered, release)] },
        )
      }),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live(
    'config.write puts the whole document back, including fields no setting registered',
    () =>
      booted(wildcard, file =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const refused = yield* Effect.flip(
            kernel.invoke(configWrite, {
              document: {
                ...wildcard,
                plugins: {
                  installed: { ghost: { enabled: false } },
                  builtin: { federation: { enabled: true }, tracing: { enabled: true } },
                },
              },
            }),
          )
          assert.include(refused.message, 'were not changed')
          assert.deepStrictEqual(yield* file.read, wildcard, 'the whole document is put back, not only registered settings')

          const before = {
            ...wildcard,
            plugins: { installed: { old: { enabled: false } }, builtin: { federation: { enabled: true } } },
          }
          yield* fs.writeFileString(path.join(file.home, 'config.json'), JSON.stringify(before))
          const after = {
            ...wildcard,
            plugins: { installed: { fresh: { enabled: false } }, builtin: { federation: { enabled: true }, tracing: { enabled: true } } },
          }
          const kept = yield* kernel.invoke(configWrite, { document: after })
          assert.include(kept.live?.failed?.message, 'federation')
          assert.deepStrictEqual(yield* file.read, after, 'the whole write is put back in place when the second apply is refused too')
        }),
      ),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live(
    'config.write interrupted while the apply runs records its history while the file still holds it',
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* booted(
          wildcard,
          file =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const document = { ...wildcard, plugins: { builtin: { tracing: { enabled: true } } } }
              const write = yield* Effect.forkChild(kernel.invoke(configWrite, { document }))
              yield* Deferred.await(entered)
              yield* Fiber.interrupt(write)
              assert.deepStrictEqual(yield* file.read, document)
              const rows = yield* kernel.invoke(configHistory, {})
              assert.deepStrictEqual(
                rows.map(row => [row.key, row.via, row.after]),
                [['tracing.enabled', 'write', true]],
              )
            }),
          { plugins: [blockingOnTracing(entered, release)] },
        )
      }),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live(
    'a setting written while a plugin file on disk is broken is kept and reports the file',
    () =>
      booted(
        wildcard,
        file =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            yield* fs.makeDirectory(path.join(file.home, 'plugins'), { recursive: true })
            yield* fs.writeFileString(path.join(file.home, 'plugins', 'broken.plugin.ts'), 'export default 1\n')
            const saved = yield* kernel.invoke(configSet, { key: 'tracing.enabled', value: true })
            assert.include(saved.live?.failed?.message, 'broken.plugin.ts')
            assert.deepStrictEqual(yield* file.read, {
              ...wildcard,
              plugins: { builtin: { tracing: { enabled: true } } },
            })
          }),
        { pluginLoad: 'once' },
      ),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live(
    'profiles.use minimal says sharing was stopped when the choice is then refused',
    () =>
      booted(
        { sharing: true },
        file =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const refused = yield* Effect.flip(kernel.invoke(profilesUse, { name: 'minimal' }))
            assert.strictEqual(refused._tag, 'ConfigValueInvalid')
            assert.include(refused.message, 'profile.default was not changed')
            assert.include(refused.hint, 'Sharing was stopped before this choice')
            assert.include(refused.hint, 'notre sharing start')
            assert.deepStrictEqual(yield* file.read, { sharing: false })
          }),
        { builtins: () => withManager, plugins: [refusingMinimal] },
      ),
    // Boots a local runtime with every built-in and swaps it live: seconds on a loaded machine.
    30_000,
  )

  it.live('config.write to a thread scope never calls the live apply', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-config-refused-' })
      let calls = 0
      const service = yield* makeConfigService({
        registry: SettingsCatalog.make({ builtins }),
        store: yield* ConfigStores.file({ home, dataDir: path.join(home, 'data') }),
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        applyLive: () => {
          calls += 1
          return Effect.succeed({ applied: { generation: null, pendingRestart: [], failed: null }, refused: false })
        },
      })
      const written = yield* service.write({
        scope: 'thread',
        thread: 't1',
        document: { approvals: { mode: 'full-access' } },
      })
      assert.strictEqual(calls, 0)
      assert.isNull(written.live)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an undo waiting behind a config.set of its key is refused when the newer value lands', () =>
    Effect.gen(function* () {
      const memory = yield* ConfigStores.memory([])
      const armed = yield* Ref.make(false)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const store: ConfigStoreShape = {
        ...memory,
        write: (target, document) =>
          Effect.gen(function* () {
            if (yield* Ref.get(armed)) {
              yield* Ref.set(armed, false)
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
            }

            return yield* memory.write(target, document)
          }),
      }
      const entries = yield* Ref.make<ReadonlyArray<Parameters<ConfigHistoryShape['append']>[0]>>([])
      const history: ConfigHistoryShape = {
        append: entry => Ref.update(entries, list => [...list, entry]),
        list: Ref.get(entries),
      }
      const service = yield* makeConfigService({
        registry: SettingsCatalog.make({ builtins }),
        store,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        history,
        applyLive: () => Effect.succeed({ applied: { generation: null, pendingRestart: [], failed: null }, refused: false }),
      })
      yield* service.set({ key: 'server.port', value: 8123 })
      yield* Ref.set(armed, true)
      const newer = yield* Effect.forkChild(service.set({ key: 'server.port', value: 8124 }), { startImmediately: true })
      yield* Deferred.await(entered)
      const undo = yield* Effect.forkChild(service.undo({}), { startImmediately: true })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(newer)
      const refused = yield* Effect.flip(Fiber.join(undo))
      assert.strictEqual(refused._tag, 'ConfigValueInvalid')
      assert.include(refused.message, 'changed in')
      assert.include(refused.message, 'since that change')
      const document = yield* memory.read({ scope: 'installation' })
      assert.deepStrictEqual(Option.getOrThrow(document), { server: { port: 8124 } })
      assert.lengthOf(yield* history.list, 2, 'only the initial set and the newer one are remembered')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a no-scope config.set waiting behind a refused profiles.use lands in the old profile', () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const profile = (name: string) => ({ format: 'notrecode.profile' as const, version: 1 as const, name })
      const store = yield* ConfigStores.memory([
        [{ scope: 'installation' }, { profile: { default: 'old' } }],
        [{ scope: 'profile', name: 'old', project: null }, profile('old')],
        [{ scope: 'profile', name: 'new', project: null }, profile('new')],
      ])
      const writeLock = yield* Semaphore.make(1)
      const registry = SettingsCatalog.make({ builtins })
      const applyLive = () =>
        Effect.gen(function* () {
          const installation = Option.getOrElse(yield* store.read({ scope: 'installation' }).pipe(Effect.orDie), (): JsonObject => ({}))
          if (ConfigDocument.getAt(installation, ['profile', 'default']) === 'new') {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            return { applied: { generation: null, pendingRestart: [], failed: { message: 'new profile refused', hint: 'Use old.' } }, refused: true }
          }

          return { applied: { generation: null, pendingRestart: [], failed: null }, refused: false }
        })
      const config = yield* makeConfigService({
        registry,
        store,
        writeLock,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        applyLive,
      })
      const profiles = makeProfileService({
        config,
        registry,
        store,
        writeLock,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        packs: Effect.succeed(null),
      })
      const use = yield* Effect.forkChild(profiles.use({ name: 'new' }), { startImmediately: true })
      yield* Deferred.await(entered)
      const set = yield* Effect.forkChild(config.set({ key: 'tracing.enabled', value: true }), { startImmediately: true })
      yield* Deferred.succeed(release, undefined)
      const refused = yield* Effect.flip(Fiber.join(use))
      assert.strictEqual(refused._tag, 'ConfigValueInvalid')
      const saved = yield* Fiber.join(set)
      assert.strictEqual(saved.location, store.location({ scope: 'profile', name: 'old', project: null }))
      const oldDocument = Option.getOrThrow(yield* store.read({ scope: 'profile', name: 'old', project: null }))
      const newDocument = Option.getOrThrow(yield* store.read({ scope: 'profile', name: 'new', project: null }))
      assert.strictEqual(ConfigDocument.getAt(oldDocument, ['config', 'plugins', 'builtin', 'tracing', 'enabled']), true)
      assert.isUndefined(ConfigDocument.getAt(newDocument, ['config', 'plugins', 'builtin', 'tracing', 'enabled']))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a put-back the store refuses keeps the write, its refusal and its history row', () =>
    Effect.gen(function* () {
      const memory = yield* ConfigStores.memory([])
      const writes = yield* Ref.make(0)
      const store: ConfigStoreShape = {
        ...memory,
        write: (target, document) =>
          Effect.flatMap(
            Ref.updateAndGet(writes, count => count + 1),
            count =>
              count === 2
                ? Effect.fail(
                    new ConfigStoreFailure({
                      location: memory.location(target),
                      reason: 'unwritable',
                      message: 'the disk is full',
                      hint: 'Free some space.',
                    }),
                  )
                : memory.write(target, document),
          ),
      }
      const entries = yield* Ref.make<ReadonlyArray<Parameters<ConfigHistoryShape['append']>[0]>>([])
      const history: ConfigHistoryShape = {
        append: entry => Ref.update(entries, list => [...list, entry]),
        list: Ref.get(entries),
      }
      const refusal = { message: 'the plugins refuse the setting', hint: 'Fix the setting.' }
      const service = yield* makeConfigService({
        registry: SettingsCatalog.make({ builtins }),
        store,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        history,
        applyLive: () => Effect.succeed({ applied: { generation: null, pendingRestart: [], failed: refusal }, refused: true }),
      })
      const saved = yield* service.set({ key: 'runs.pollIntervalMillis', value: 250 })
      assert.deepStrictEqual(saved.live?.failed, refusal)
      const rows = yield* history.list
      assert.lengthOf(rows, 1)
      assert.deepInclude(rows[0], { key: 'runs.pollIntervalMillis', via: 'set', after: 250 })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a repair never writes an invalid old port back over a newer edit', () =>
    Effect.gen(function* () {
      const target = { scope: 'installation' } as const
      const store = yield* ConfigStores.memory([[target, { server: { port: -1 } }]])
      const refusal = { message: 'A plugin failed.', hint: 'Check the plugin.' }
      const service = yield* makeConfigService({
        registry: SettingsCatalog.make({ builtins }),
        store,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        applyLive: options =>
          Effect.gen(function* () {
            if (options?.force) return { applied: { generation: 1, pendingRestart: [], failed: null }, refused: false }
            yield* store.write(target, { server: { port: 9090, host: 'localhost' } }).pipe(Effect.orDie)

            return { applied: { generation: null, pendingRestart: [], failed: refusal }, refused: true }
          }),
      })
      const saved = yield* service.set({ key: 'server.port', value: 9090 })
      assert.deepStrictEqual(saved.live?.failed, refusal)
      assert.deepStrictEqual(Option.getOrThrow(yield* store.read(target)), { server: { port: 9090, host: 'localhost' } })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a write of several settings is put back whole or kept whole, never half', () =>
    Effect.gen(function* () {
      const target = { scope: 'installation' } as const
      const before = { approvals: { mode: 'ask' }, server: { port: -1, host: 'localhost' }, trust: { default: 'ask' } }
      const store = yield* ConfigStores.memory([[target, before]])
      const refusal = { message: 'A plugin failed.', hint: 'Check the plugin.' }
      const document = { approvals: { mode: 'full-access' }, server: { port: 9090, host: '127.0.0.1' }, trust: { default: 'trusted' } }
      const newer = { ...document, plugins: { installed: { ghost: { enabled: true } } } }
      const service = yield* makeConfigService({
        registry: SettingsCatalog.make({ builtins }),
        store,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        applyLive: () =>
          Effect.gen(function* () {
            // Another writer saves during the apply, so the document is no longer put back as one.
            yield* store.write(target, newer).pipe(Effect.orDie)

            return { applied: { generation: null, pendingRestart: [], failed: refusal }, refused: true }
          }),
      })
      const saved = yield* service.write({ document })
      assert.isAtLeast(saved.changes.length, 4)
      assert.deepStrictEqual(saved.live?.failed, refusal)
      assert.deepStrictEqual(Option.getOrThrow(yield* store.read(target)), newer)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a put-back skipped because another writer restored the old value is not written again', () =>
    Effect.gen(function* () {
      const store = yield* ConfigStores.memory([[{ scope: 'installation' }, { server: { port: 8080 } }]])
      const calls = yield* Ref.make(0)
      const entries = yield* Ref.make<ReadonlyArray<Parameters<ConfigHistoryShape['append']>[0]>>([])
      const history: ConfigHistoryShape = {
        append: entry => Ref.update(entries, list => [...list, entry]),
        list: Ref.get(entries),
      }
      const refusal = { message: 'the plugins refuse the setting', hint: 'Fix the setting.' }
      const service = yield* makeConfigService({
        registry: SettingsCatalog.make({ builtins }),
        store,
        history,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        applyLive: () =>
          Effect.gen(function* () {
            const call = yield* Ref.updateAndGet(calls, count => count + 1)
            if (call === 1) yield* store.write({ scope: 'installation' }, { server: { port: 8080 } }).pipe(Effect.orDie)

            return { applied: { generation: null, pendingRestart: [], failed: refusal }, refused: true }
          }),
      })
      const refused = yield* Effect.flip(service.set({ key: 'server.port', value: 9090 }))
      assert.strictEqual(refused._tag, 'ConfigValueInvalid')
      assert.include(refused.message, 'server.port was not changed')
      assert.deepStrictEqual(Option.getOrThrow(yield* store.read({ scope: 'installation' })), { server: { port: 8080 } })
      assert.lengthOf(yield* history.list, 0, 'a write that was not kept is not remembered')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a whole-document write keeps a whole document the other writer changed', () =>
    Effect.gen(function* () {
      const store = yield* ConfigStores.memory([[{ scope: 'installation' }, { server: { port: 8080 } }]])
      const calls = yield* Ref.make(0)
      const entries = yield* Ref.make<ReadonlyArray<Parameters<ConfigHistoryShape['append']>[0]>>([])
      const history: ConfigHistoryShape = {
        append: entry => Ref.update(entries, list => [...list, entry]),
        list: Ref.get(entries),
      }
      const refusal = { message: 'ghost cannot load', hint: 'Remove ghost.' }
      const service = yield* makeConfigService({
        registry: SettingsCatalog.make({ builtins }),
        store,
        history,
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        applyLive: () =>
          Effect.gen(function* () {
            const call = yield* Ref.updateAndGet(calls, count => count + 1)
            if (call === 1) {
              const current = Option.getOrThrow(yield* store.read({ scope: 'installation' }).pipe(Effect.orDie))
              yield* store.write({ scope: 'installation' }, { ...current, server: { port: 8081 } }).pipe(Effect.orDie)
            }

            return { applied: { generation: null, pendingRestart: [], failed: refusal }, refused: true }
          }),
      })
      const document = { server: { port: 9090 }, plugins: { installed: { ghost: { enabled: true } } } }
      const written = yield* service.write({ document })
      assert.deepStrictEqual(written.live?.failed, refusal)
      assert.deepStrictEqual(Option.getOrThrow(yield* store.read({ scope: 'installation' })), {
        server: { port: 8081 },
        plugins: { installed: { ghost: { enabled: true } } },
      })
      assert.lengthOf(yield* history.list, 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a write the plugins serve stays when only the server kept its settings, as with a port in use', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-config-refused-' })
      const failed = { message: 'the port is in use', hint: 'Free it.' }
      const service = yield* makeConfigService({
        registry: SettingsCatalog.make({ builtins }),
        store: yield* ConfigStores.file({ home, dataDir: path.join(home, 'data') }),
        project: null,
        projectActive: () => Effect.succeed(true),
        env: () => undefined,
        secretExists: () => Effect.succeed(false),
        installedPlugins: Effect.succeed(null),
        applyLive: () => Effect.succeed({ applied: { generation: null, pendingRestart: [], failed }, refused: false }),
      })
      const saved = yield* service.set({ key: 'server.port', value: 8123 })
      assert.deepStrictEqual(saved.live?.failed, failed)
      assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(path.join(home, 'config.json'))), { server: { port: 8123 } })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
