import { ConfigStore, type JsonObject, LiveConfig, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Effect, Fiber, FileSystem, Layer, Option, Path, Ref, Schema, Stream } from 'effect'
import { builtin, configResolve, local, Runtime, runtimeInfo, runtimeSettings, sqliteConfigStore, trustGrant } from '../src/index.ts'
import { registerPluginApiModules } from '@notrecode/runtime/plugin-api-registry'
import { environment, platform, scratch } from './harness.ts'

/** A plugin whose setup records the `approvals.mode` its generation was built with. */
const recorder = (seen: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-recorder',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      const config = yield* RuntimeConfig
      yield* Ref.update(seen, list => [...list, config.approvals.mode])

      return []
    }),
  })

const fixtureEcho = defineOperation({
  id: 'fixture.echo',
  kind: 'query',
  description: 'Echoes its text.',
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.String,
})

/** An in-code plugin passed to the runtime, as the web dev entry passes `demo-tools`: part of what a run pins. */
const echoFixture = definePlugin({
  id: 'fixture-echo',
  version: '1.0.0',
  operations: [fixtureEcho],
  setup: Effect.succeed([contribute(fixtureEcho).impl({ name: 'echo', run: input => Effect.succeed(input.text) })]),
})

const hasOperation = (id: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel

    return (yield* kernel.operations).some(operation => operation.id === id)
  })

/** The next apply that changed something; subscribed before `trigger` runs, so it cannot be missed. */
const nextApplied = <E, R>(trigger: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const live = yield* LiveConfig
    const waiting = yield* Effect.forkScoped(Stream.runHead(live.applied), { startImmediately: true })
    yield* trigger

    return Option.getOrThrow(yield* Fiber.join(waiting))
  })

/** A built-in whose one setting is read in each call, so a change to it alone takes the live-settings fast path. */
const liveFixture = builtin({
  id: 'fixture-live',
  description: 'A built-in with a setting read in each call.',
  enabledByDefault: true,
  config: Schema.Struct({ limit: Schema.optionalKey(Schema.Int) }),
  liveSettings: ['limit'],
  plugins: () => [],
})

// A plugin file's imports resolve to this process's copies, as at a real entry point (`apps/cli/src/start.ts`).
registerPluginApiModules(() => import('@notrecode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))

/** A plugin file in a project's `.notrecode/plugins`, whose one operation tells whether it is loaded. */
const projectPluginFile = `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'

const greet = defineOperation({ id: 'local.greet', kind: 'query', description: 'Greets. Read-only.', input: Schema.Struct({}), output: Schema.String })

export default definePlugin({
  id: 'local',
  version: '1.0.0',
  operations: [greet],
  setup: Effect.succeed([contribute(greet).impl({ name: 'local', run: () => Effect.succeed('hello') })]),
})
`

const liveLimit = (limit: number) => ({ plugins: { builtin: { 'fixture-live': { config: { limit } } } } })

/** A runtime that loads plugin files, over a project with its own plugin file. */
const withProjectPlugin = <A, E, R>(use: (dirs: Effect.Success<typeof scratch>) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* dirs.writeJson(dirs.installationFile, liveLimit(1))
    yield* dirs.writeText(`${dirs.project}/.notrecode/plugins/local.plugin.ts`, projectPluginFile)

    return yield* use(dirs).pipe(
      Effect.provide(
        local({ project: dirs.project, builtins: distribution => [...distribution, liveFixture], pluginLoad: 'once' }).pipe(
          Layer.provide(environment({ NOTRECODE_HOME: dirs.home })),
        ),
      ),
    )
  }).pipe(Effect.provide(platform))

/** Saves a trust policy together with a budget the plugins refuse. */
const refusedPolicy = (trust: JsonObject) =>
  Effect.gen(function* () {
    const store = yield* ConfigStore
    const live = yield* LiveConfig
    yield* store.write({ scope: 'installation' }, { trust, plugins: { builtin: { budgets: { enabled: true, config: { budgets: [{ id: 'daily' }] } } } } })
    assert.isTrue((yield* Effect.flip(live.apply())).refused)
  })

describe('live configuration', () => {
  it.effect('config.set-style writes apply without a restart: built-ins rebuilt, setups see the new config, restart keys held', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const seen = yield* Ref.make<ReadonlyArray<string>>([])
      yield* Effect.gen(function* () {
        const store = yield* ConfigStore
        const live = yield* LiveConfig
        const kernel = yield* Kernel
        assert.isTrue(yield* hasOperation('inbox.list'))
        const before = (yield* kernel.generation).id

        yield* store.write(
          { scope: 'installation' },
          { approvals: { mode: 'auto-edit' }, plugins: { builtin: { inbox: { enabled: false } } }, sqlite: 'other.sqlite' },
        )
        const applied = yield* live.apply()
        assert.isAbove(applied.generation ?? 0, before, 'a new generation swapped in')
        assert.includeMembers([...applied.changed], ['approvals.mode', 'plugins.builtin.inbox', 'sqlite'])
        assert.isFalse(yield* hasOperation('inbox.list'), 'the disabled built-in is gone without a restart')
        assert.deepStrictEqual(yield* Ref.get(seen), ['ask', 'auto-edit'], 'the rebuilt setup read the new RuntimeConfig')
        const info = yield* kernel.invoke(runtimeInfo, {})
        assert.strictEqual(info.approvals, 'auto-edit')
        assert.deepStrictEqual(
          info.pendingRestart.map(each => each.key),
          ['sqlite'],
          'the database file only changes at a restart, and says so',
        )
        assert.strictEqual(info.sqlite, `${dirs.home}/data/notrecode.sqlite`, 'the running database is untouched')
        assert.strictEqual((yield* live.current).sqlite, `${dirs.home}/data/notrecode.sqlite`)

        const again = yield* live.apply()
        assert.isNull(again.generation, 'unchanged documents build no generation')
      }).pipe(
        Effect.provide(
          local({ project: dirs.project, pluginLoad: 'off', plugins: [recorder(seen)] }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
        ),
      )
    }).pipe(Effect.provide(platform)),
  )

  // Live clock: the watcher debounces real file-system events.
  it.live(
    'an edit of the config file on disk applies through the watcher',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, {})
        yield* Effect.gen(function* () {
          assert.isTrue(yield* hasOperation('inbox.list'))
          const applied = yield* nextApplied(dirs.writeJson(dirs.installationFile, { plugins: { builtin: { inbox: { enabled: false } } } }))
          assert.include(applied.changed, 'plugins.builtin.inbox')
          assert.isFalse(yield* hasOperation('inbox.list'))
        }).pipe(
          Effect.provide(
            local({ project: dirs.project, pluginLoad: 'off', watchConfig: true }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
          ),
        )
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime and waits on a real file-system event: over 2 s when the full suite saturates the CPU.
    10_000,
  )

  // Live clock: the watcher debounces real file-system events. The file keeps an id this build does not ship.
  it.live(
    'a reload while the file still names a removed plugin applies the other change and does not fail',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'gone-plugin': { enabled: true } } } })
        yield* Effect.gen(function* () {
          assert.isTrue(yield* hasOperation('inbox.list'))
          const applied = yield* nextApplied(
            dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'gone-plugin': { enabled: true }, inbox: { enabled: false } } } }),
          )
          assert.include(applied.changed, 'plugins.builtin.inbox')
          assert.isFalse(yield* hasOperation('inbox.list'))
        }).pipe(
          Effect.provide(
            local({ project: dirs.project, pluginLoad: 'off', watchConfig: true }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
          ),
        )
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime and waits on a real file-system event: the same budget as the watcher case above.
    10_000,
  )

  // R13-J: a held run resumed after `notre budgets set` answered PlanDrift beside the dev server; the server itself kept the
  // pin (the drift was the CLI's own process, which never has the dev server's in-code plugins). A config-only generation
  // must keep it so.
  it.effect('a config-only generation keeps the plan identity, so a run pinned before it resumes after the old one closes', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* Effect.gen(function* () {
        const store = yield* ConfigStore
        const live = yield* LiveConfig
        const kernel = yield* Kernel
        const pin = yield* kernel.pin
        yield* pin.release
        yield* store.write({ scope: 'installation' }, { approvals: { mode: 'auto-edit' } })
        const applied = yield* live.apply()
        assert.isAbove(applied.generation ?? 0, pin.generation, 'a new generation swapped in')
        assert.strictEqual(yield* kernel.invoke(fixtureEcho, { text: 'still pinned' }, { pin }), 'still pinned', 'the new generation serves the pin')
      }).pipe(
        Effect.provide(
          local({ project: dirs.project, pluginLoad: 'once', plugins: [echoFixture] }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
        ),
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a rejected configuration keeps the previous generation serving', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* Effect.gen(function* () {
        const store = yield* ConfigStore
        const live = yield* LiveConfig
        const kernel = yield* Kernel
        const before = (yield* kernel.generation).id
        yield* store.write({ scope: 'installation' }, { plugins: { builtin: { budgets: { enabled: true, config: { budgets: [{ id: 'daily' }] } } } } })
        const failed = yield* Effect.flip(live.apply())
        assert.include(failed.message, 'plugins.builtin.budgets.config is invalid')
        assert.strictEqual((yield* kernel.generation).id, before)
        assert.isTrue(yield* hasOperation('inbox.list'))
      }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
    }).pipe(Effect.provide(platform)),
  )

  it.effect('config.resolve: a thread value overrides the project and installation for that thread only', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, { approvals: { mode: 'auto-edit' } })
      yield* Effect.gen(function* () {
        const store = yield* ConfigStore
        const kernel = yield* Kernel
        yield* store.write({ scope: 'thread', thread: 't1' }, { approvals: { mode: 'full-access' } })
        const own = yield* kernel.invoke(configResolve, { key: 'approvals.mode', threadId: 't1' })
        const other = yield* kernel.invoke(configResolve, { key: 'approvals.mode', threadId: 't2' })
        const none = yield* kernel.invoke(configResolve, { key: 'approvals.mode' })
        assert.deepInclude(own, { value: 'full-access', source: 'thread', threadScoped: true })
        assert.deepInclude(other, { value: 'auto-edit', source: 'installation' })
        assert.deepInclude(none, { value: 'auto-edit', source: 'installation', apply: 'live' })
        // A key that is not thread-scoped ignores the thread document.
        yield* store.write({ scope: 'thread', thread: 't1' }, { server: { port: 1 } })
        assert.deepInclude(yield* kernel.invoke(configResolve, { key: 'server.port', threadId: 't1' }), { value: 7340, source: 'default', apply: 'reconnect' })
        assert.deepInclude(yield* kernel.invoke(configResolve, { key: 'runs.enabled' }), { value: true, source: 'default' })
        const unknown = yield* Effect.flip(kernel.invoke(configResolve, { key: 'nope.thing' }))
        assert.strictEqual(unknown._tag, 'ConfigResolveFailed')
      }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
    }).pipe(Effect.provide(platform)),
  )

  it.live('a SQLite ConfigStore drives boot and live reloads, with no config file at all', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const database = path.join(dirs.home, 'config-store.sqlite')
      yield* fs.makeDirectory(dirs.home, { recursive: true })
      const configStore = sqliteConfigStore.pipe(Layer.provide(SqlitePlatform.node({ filename: database })))
      // Seed through a store of its own, then boot from the same database.
      yield* Effect.scoped(
        Effect.flatMap(Layer.build(configStore), context =>
          Context.get(context, ConfigStore).write({ scope: 'installation' }, { plugins: { builtin: { inbox: { enabled: false } } } }),
        ),
      )
      yield* Effect.gen(function* () {
        const runtime = yield* Runtime
        assert.notInclude((yield* runtime.info).plugins.builtin, 'inbox', 'boot read the SQLite document')
        assert.isFalse(yield* fs.exists(dirs.installationFile))
        const store = yield* ConfigStore
        assert.strictEqual(store.location({ scope: 'installation' }), 'sqlite:config_documents/installation')
        const applied = yield* nextApplied(store.write({ scope: 'installation' }, { plugins: { builtin: { inbox: { enabled: true } } } }))
        assert.include(applied.changed, 'plugins.builtin.inbox')
        assert.isTrue(yield* hasOperation('inbox.list'), 'the write through the store applied live')
      }).pipe(
        Effect.provide(
          local({ project: dirs.project, pluginLoad: 'off', watchConfig: true, configStore }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
        ),
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('trust.default turned to trusted loads the project config live', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.projectFile, { plugins: { builtin: { inbox: { enabled: false } } } })
      yield* Effect.gen(function* () {
        const store = yield* ConfigStore
        const live = yield* LiveConfig
        const runtime = yield* Runtime
        assert.strictEqual((yield* runtime.info).trust?.status, 'untrusted')
        assert.isTrue(yield* hasOperation('inbox.list'), 'the untrusted project config does not load')
        yield* store.write({ scope: 'installation' }, { trust: { default: 'trusted' } })
        yield* live.apply()
        assert.strictEqual((yield* runtime.info).trust?.status, 'trusted')
        assert.isFalse(yield* hasOperation('inbox.list'), 'the project config applies without a restart')
      }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a forced apply after a refused trust.default puts trust back and drops the project plugin sources', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeText(`${dirs.project}/.notrecode/plugins/.keep`, '')
      yield* Effect.gen(function* () {
        const store = yield* ConfigStore
        const live = yield* LiveConfig
        const kernel = yield* Kernel
        const runtime = yield* Runtime
        assert.strictEqual((yield* runtime.info).trust?.status, 'untrusted')
        assert.notInclude(
          (yield* runtime.info).plugins.sources.map(source => source.name),
          'project',
        )
        yield* store.write(
          { scope: 'installation' },
          { trust: { default: 'trusted' }, plugins: { builtin: { budgets: { enabled: true, config: { budgets: [{ id: 'daily' }] } } } } },
        )
        const refused = yield* Effect.flip(live.apply())
        assert.strictEqual(refused._tag, 'PluginApplyFailed')
        assert.isTrue(refused.refused)
        assert.include(refused.message, 'plugins.builtin.budgets.config is invalid')
        const afterRefusal = yield* runtime.info
        assert.strictEqual(afterRefusal.trust?.status, 'trusted')
        assert.include(
          afterRefusal.plugins.sources.map(source => source.name),
          'project',
          'the refused apply trusted the project and loaded its source',
        )
        yield* store.write({ scope: 'installation' }, {})
        yield* live.apply({ force: true })
        const after = yield* kernel.invoke(runtimeInfo, {})
        assert.strictEqual(after.trust?.status, 'untrusted')
        assert.notInclude(
          after.plugins.sources.map(source => source.name),
          'project',
        )
      }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'once' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
    }).pipe(Effect.provide(platform)),
  )

  it.effect('an apply after a refused trust policy change builds a generation, then live-only changes take the fast path again', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, { trust: { reaskOnChange: true }, plugins: { builtin: { 'fixture-live': { config: { limit: 1 } } } } })
      yield* dirs.writeJson(dirs.projectFile, { plugins: { builtin: { inbox: { enabled: false } } } })
      yield* Effect.gen(function* () {
        const store = yield* ConfigStore
        const live = yield* LiveConfig
        const kernel = yield* Kernel
        const runtime = yield* Runtime
        assert.strictEqual((yield* runtime.info).trust?.status, 'untrusted')
        yield* kernel.invoke(trustGrant, { confirm: true })
        assert.strictEqual((yield* runtime.info).trust?.status, 'trusted')
        assert.isFalse(yield* hasOperation('inbox.list'), 'the grant loaded the project config')
        // Moving the trust policy and refusing the apply leaves the policy unsettled.
        yield* store.write(
          { scope: 'installation' },
          { trust: { reaskOnChange: false }, plugins: { builtin: { budgets: { enabled: true, config: { budgets: [{ id: 'daily' }] } } } } },
        )
        const refused = yield* Effect.flip(live.apply())
        assert.strictEqual(refused._tag, 'PluginApplyFailed')
        assert.isTrue(refused.refused)
        // Restoring the policy and changing only a live setting re-decides trust but does not take the fast path while unsettled.
        yield* store.write({ scope: 'installation' }, { trust: { reaskOnChange: true }, plugins: { builtin: { 'fixture-live': { config: { limit: 7 } } } } })
        const applied = yield* live.apply()
        assert.isNotNull(applied.generation, 'the apply after the refused one built a generation')
        assert.strictEqual((yield* runtime.info).trust?.status, 'trusted')
        // The policy is settled now: another change of only the live setting takes the fast path.
        yield* store.write({ scope: 'installation' }, { trust: { reaskOnChange: true }, plugins: { builtin: { 'fixture-live': { config: { limit: 8 } } } } })
        const fast = yield* live.apply()
        assert.isNull(fast.generation, 'a further live-setting-only change takes the fast path again')
        // With trust settled, a force apply keeps the grant even after the project files changed.
        yield* dirs.writeText(`${dirs.project}/.notrecode/note.txt`, 'changed since the grant')
        yield* live.apply({ force: true })
        const after = yield* kernel.invoke(runtimeInfo, {})
        assert.strictEqual(after.trust?.status, 'trusted', 'the settled trust stays on the force apply')
        assert.isFalse(yield* hasOperation('inbox.list'), 'the project config stays loaded')
      }).pipe(
        Effect.provide(
          local({ project: dirs.project, builtins: distribution => [...distribution, liveFixture], pluginLoad: 'off' }).pipe(
            Layer.provide(environment({ NOTRECODE_HOME: dirs.home })),
          ),
        ),
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a live-setting change after a refused trust policy change does not report success while a plugin file is broken', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.projectFile, { plugins: { builtin: { inbox: { enabled: false } } } })
      yield* dirs.writeJson(dirs.installationFile, {
        trust: { default: 'ask', reaskOnChange: true },
        plugins: { builtin: { 'fixture-live': { config: { limit: 1 } } } },
      })
      yield* Effect.gen(function* () {
        const store = yield* ConfigStore
        const live = yield* LiveConfig
        // Moving the trust policy and refusing the apply leaves the policy unsettled.
        yield* store.write(
          { scope: 'installation' },
          {
            trust: { default: 'trusted' },
            plugins: { builtin: { budgets: { enabled: true, config: { budgets: [{ id: 'daily' }] } } } },
          },
        )
        const refused = yield* Effect.flip(live.apply())
        assert.strictEqual(refused._tag, 'PluginApplyFailed')
        assert.isTrue(refused.refused)
        yield* dirs.writeText(`${dirs.home}/plugins/broken.plugin.ts`, 'export default 1\n')
        // Restoring the policy and changing only a live setting still goes through the plugin host, which refuses the broken file.
        yield* store.write(
          { scope: 'installation' },
          { trust: { default: 'ask', reaskOnChange: true }, plugins: { builtin: { 'fixture-live': { config: { limit: 7 } } } } },
        )
        const failed = yield* Effect.flip(live.apply())
        assert.strictEqual(failed._tag, 'PluginApplyFailed')
        assert.include(failed.message, 'broken.plugin.ts')
      }).pipe(
        Effect.provide(
          local({ project: dirs.project, builtins: distribution => [...distribution, liveFixture], pluginLoad: 'once' }).pipe(
            Layer.provide(environment({ NOTRECODE_HOME: dirs.home })),
          ),
        ),
      )
    }).pipe(Effect.provide(platform)),
  )

  it.effect('the earlier trust policy back with a live-setting change unloads the plugin of a granted project whose files changed', () =>
    withProjectPlugin(dirs =>
      Effect.gen(function* () {
        const store = yield* ConfigStore
        const live = yield* LiveConfig
        const kernel = yield* Kernel
        const runtime = yield* Runtime
        yield* kernel.invoke(trustGrant, { confirm: true })
        assert.isTrue(yield* hasOperation('local.greet'), 'the grant loaded the project plugin')
        yield* refusedPolicy({ reaskOnChange: false })
        yield* dirs.writeText(`${dirs.project}/.notrecode/note.txt`, 'changed since the grant')
        yield* store.write({ scope: 'installation' }, liveLimit(7))
        yield* live.apply()
        assert.strictEqual((yield* runtime.info).trust?.status, 'changed')
        assert.isFalse(yield* hasOperation('local.greet'))
      }),
    ),
  )

  for (const { name, limit } of [
    { name: 'with a live-setting change', limit: 7 },
    { name: 'alone', limit: 1 },
  ])
    it.effect(`the earlier trust policy back ${name} reports a plugin reload that failed, and the next apply finishes it`, () =>
      withProjectPlugin(dirs =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const store = yield* ConfigStore
          const live = yield* LiveConfig
          const runtime = yield* Runtime
          const broken = `${dirs.home}/plugins/broken.plugin.ts`
          // From a configuration applied live, not the one of the boot, whose plugin sources read differently.
          yield* store.write({ scope: 'installation' }, liveLimit(2))
          yield* live.apply({ force: true })
          yield* store.write({ scope: 'installation' }, liveLimit(1))
          yield* live.apply()
          yield* refusedPolicy({ default: 'trusted' })
          assert.isTrue(yield* hasOperation('local.greet'), 'the refused apply loaded the project plugin')
          yield* dirs.writeText(broken, 'export default 1\n')
          yield* store.write({ scope: 'installation' }, liveLimit(limit))
          const first = yield* Effect.result(live.apply())
          // Once the file is repaired, an apply finishes the change although no setting moved since.
          yield* fs.remove(broken)
          yield* live.apply()
          assert.strictEqual((yield* runtime.info).trust?.status, 'untrusted')
          assert.isFalse(yield* hasOperation('local.greet'), 'the project plugin is unloaded')
          assert.strictEqual(first._tag, 'Failure', 'the apply that could not reload the plugins said so')
        }),
      ),
    )

  it.effect('a forced apply keeps a project trusted by a grant when its files changed since', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.projectFile, { plugins: { builtin: { inbox: { enabled: false } } } })
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const live = yield* LiveConfig
        const runtime = yield* Runtime
        assert.strictEqual((yield* runtime.info).trust?.status, 'untrusted')
        assert.strictEqual((yield* kernel.invoke(trustGrant, { confirm: true })).status, 'trusted')
        assert.isFalse(yield* hasOperation('inbox.list'), 'the grant loaded the project config')
        yield* dirs.writeText(`${dirs.project}/.notrecode/note.txt`, 'changed since the grant')
        yield* live.apply({ force: true })
        assert.strictEqual((yield* runtime.info).trust?.status, 'trusted')
        assert.isFalse(yield* hasOperation('inbox.list'), 'the project config stays loaded')
      }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
    }).pipe(Effect.provide(platform)),
  )

  it.effect('an unreadable config file is not a refused configuration; malformed JSON is', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, {})
      yield* Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const live = yield* LiveConfig
        yield* fs.chmod(dirs.installationFile, 0o000)
        const unreadable = yield* Effect.ensuring(Effect.flip(live.apply()), fs.chmod(dirs.installationFile, 0o600).pipe(Effect.orDie))
        assert.strictEqual(unreadable._tag, 'PluginApplyFailed')
        assert.isFalse(unreadable.refused, 'a store that could not be read does not refuse the configuration')
        yield* fs.writeFileString(dirs.installationFile, '{not json')
        const malformed = yield* Effect.flip(live.apply())
        assert.strictEqual(malformed._tag, 'PluginApplyFailed')
        assert.isTrue(malformed.refused, 'a malformed document is a refused configuration')
      }).pipe(Effect.provide(local({ project: null, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
    }).pipe(Effect.provide(platform)),
  )

  it.effect('planCacheCapacity sizes the kernel plan cache at boot; a later change waits for a restart', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, { planCacheCapacity: 7 })
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const store = yield* ConfigStore
        const live = yield* LiveConfig
        assert.strictEqual((yield* kernel.planCache).capacity, 7)
        yield* store.write({ scope: 'installation' }, { planCacheCapacity: 9 })
        const applied = yield* live.apply()
        assert.deepStrictEqual(
          applied.pendingRestart.map(each => each.key),
          ['planCacheCapacity'],
        )
        assert.strictEqual((yield* kernel.planCache).capacity, 7, 'the new generation keeps the running capacity')
      }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))
    }).pipe(Effect.provide(platform)),
  )

  it('every runtime setting declares how it applies; restart-only ones say why', () => {
    const restart = Object.entries(runtimeSettings).filter(([, setting]) => setting.apply === 'restart')
    assert.deepStrictEqual(restart.map(([key]) => key).sort(), [
      'cli.sharedServerIdleMinutes',
      'cli.sharedServerMaxProjects',
      'cli.sharedServerProjectIdleMinutes',
      'cli.terminalsJoinServer',
      'dataDir',
      'participant',
      'planCacheCapacity',
      'plugins.imports',
      'plugins.isolationNetwork',
      'plugins.load',
      'plugins.probation',
      'server.lan.enabled',
      'server.lan.host',
      'sqlite',
      'storage',
    ])
    for (const [key, setting] of restart) assert.isDefined(setting.restart, `${key} needs a reason and a hint`)
  })
})
