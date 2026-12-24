import { ConfigStore, LiveConfig, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Context, Effect, Fiber, FileSystem, Layer, Option, Path, Ref, Schema, Stream } from 'effect'
import { configResolve, local, Runtime, runtimeInfo, runtimeSettings, sqliteConfigStore } from '../src/index.ts'
import { onlyBuiltins } from '../src/testing.ts'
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

// Each case boots only the built-ins it switches or calls: the catalog, the configuration and the database stay the real ones.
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
          local({ project: dirs.project, pluginLoad: 'off', onlyBuiltins: ['inbox'], plugins: [recorder(seen)] }).pipe(
            Layer.provide(environment({ NOTRECODE_HOME: dirs.home })),
          ),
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
            local({ project: dirs.project, pluginLoad: 'off', onlyBuiltins: ['inbox'], watchConfig: true }).pipe(
              Layer.provide(environment({ NOTRECODE_HOME: dirs.home })),
            ),
          ),
        )
      }).pipe(Effect.provide(platform)),
    // Boots a local runtime and waits on a real file-system event: over 2 s when the full suite saturates the CPU.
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
          local({ project: dirs.project, pluginLoad: 'once', builtins: onlyBuiltins(['inbox']).entries, plugins: [echoFixture] }).pipe(
            Layer.provide(environment({ NOTRECODE_HOME: dirs.home })),
          ),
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
      }).pipe(
        Effect.provide(
          local({ project: dirs.project, pluginLoad: 'off', onlyBuiltins: ['inbox', 'budgets'] }).pipe(
            Layer.provide(environment({ NOTRECODE_HOME: dirs.home })),
          ),
        ),
      )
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
      }).pipe(
        Effect.provide(local({ project: dirs.project, pluginLoad: 'off', onlyBuiltins: [] }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))),
      )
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
          local({ project: dirs.project, pluginLoad: 'off', onlyBuiltins: ['inbox'], watchConfig: true, configStore }).pipe(
            Layer.provide(environment({ NOTRECODE_HOME: dirs.home })),
          ),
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
      }).pipe(
        Effect.provide(
          local({ project: dirs.project, pluginLoad: 'off', onlyBuiltins: ['inbox'] }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))),
        ),
      )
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
      }).pipe(
        Effect.provide(local({ project: dirs.project, pluginLoad: 'off', onlyBuiltins: [] }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))),
      )
    }).pipe(Effect.provide(platform)),
  )

  it('every runtime setting declares how it applies; restart-only ones say why', () => {
    const restart = Object.entries(runtimeSettings).filter(([, setting]) => setting.apply === 'restart')
    assert.deepStrictEqual(restart.map(([key]) => key).sort(), [
      'cli.sharedServerIdleMinutes',
      'cli.sharedServerMaxProjects',
      'cli.sharedServerProjectIdleMinutes',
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
