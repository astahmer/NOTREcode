import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Exit, Layer, Option } from 'effect'
import { InvalidConfig, loadConfig, local, mergeConfig, runtimeInfo, distributionBuiltins } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'
import { expand } from './distributed-operations.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const join = (...segments: ReadonlyArray<string>) => segments.join('/')
const resolve = (base: string, target: string) => (target.startsWith('/') ? target : `${base}/${target}`)

const failure = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a failure')
  const error = exit.cause.reasons.find(reason => reason._tag === 'Fail')
  return error?._tag === 'Fail' ? error.error : assert.fail(`expected a typed failure, got ${String(exit.cause)}`)
}

const expectInvalid = (error: unknown) => {
  assert.instanceOf(error, InvalidConfig)
  return error
}

describe('config merge', () => {
  it('the project overrides normal settings, cannot lower approvals and keeps the default plugin directories', () => {
    const merged = mergeConfig({
      home: '/h',
      project: '/p',
      join,
      resolve,
      installation: {
        participant: { id: 'me', kind: 'human' },
        dataDir: 'state',
        plugins: {
          load: 'watch',
          directories: ['/shared/plugins'],
          builtin: { tracing: { enabled: true }, budgets: { enabled: true, config: { operations: ['a'], budgets: [] } } },
        },
        approvals: { mode: 'auto-edit' },
        server: { port: 9000 },
      },
      projectFile: {
        plugins: {
          load: 'once',
          directories: ['tools/plugins'],
          builtin: { tracing: { enabled: false }, budgets: { config: { operations: ['b'], budgets: [] } } },
        },
        approvals: { mode: 'full-auto' },
      },
    })
    assert.strictEqual(merged.plugins.load, 'once')
    assert.deepStrictEqual(merged.plugins.builtin, {
      tracing: { enabled: false },
      budgets: { enabled: true, config: { operations: ['b'], budgets: [] } },
    })
    assert.deepStrictEqual(
      merged.plugins.sources.map(source => source.directory),
      ['/h/plugins', '/p/.notrecode/plugins', '/shared/plugins', '/p/tools/plugins'],
    )
    assert.strictEqual(merged.approvals.mode, 'auto-edit', 'a project cannot loosen approvals')
    assert.deepStrictEqual(merged.participant, { id: 'me', kind: 'human' }, 'the installation decides who local calls run as')
    assert.strictEqual(
      mergeConfig({ home: '/h', project: null, join, resolve, installation: { approvals: { mode: 'full-auto' } }, projectFile: { approvals: { mode: 'ask' } } })
        .approvals.mode,
      'ask',
    )
    assert.deepStrictEqual(
      [merged.dataDir, merged.sqlite, merged.server.port, merged.server.host],
      ['/h/state', '/h/state/notrecode.sqlite', 9000, '127.0.0.1'],
    )
  })

  it.effect('defaults with no files: home from NOTRECODE_HOME, else $HOME/.notrecode', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const explicit = yield* loadConfig({ project: dirs.project }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepInclude(explicit, { home: dirs.home, project: dirs.project, dataDir: `${dirs.home}/data`, sqlite: `${dirs.home}/data/notrecode.sqlite` })
      // `server.restartReadyMs` says how long `notre serve --restart` waits for the next server, `server.busyWaitMs` how
      // long a command waits for a busy one: 2 minutes each by default.
      assert.deepStrictEqual(explicit.server, {
        host: '127.0.0.1',
        port: 7340,
        lan: { enabled: false, host: '0.0.0.0' },
        tokens: [],
        expose: ['@default'],
        joinWindowMs: 30,
        restartReadyMs: 120_000,
        busyWaitMs: 120_000,
      })
      assert.deepStrictEqual(explicit.participant, { id: 'local', kind: 'human' }, 'the default identity of local calls')
      assert.deepStrictEqual([explicit.plugins.load, explicit.approvals.mode], ['watch', 'ask'])
      const fallback = yield* loadConfig({ project: null }).pipe(Effect.provide(environment({ HOME: dirs.project })))
      assert.strictEqual(fallback.home, `${dirs.project}/.notrecode`)
      const error = expectInvalid(failure(yield* Effect.exit(loadConfig({ project: null }).pipe(Effect.provide(environment({}))))))
      assert.include(error.message, 'Set NOTRECODE_HOME')
    }).pipe(Effect.provide(platform)),
  )

  it('LAN listening is off by default; on, it binds its own host unless server.host names one', () => {
    const merged = (server: NonNullable<Parameters<typeof mergeConfig>[0]['installation']['server']>) =>
      mergeConfig({ home: '/h', project: null, join, resolve, installation: { server }, projectFile: {} }).server
    assert.deepStrictEqual([merged({}).host, merged({}).lan], ['127.0.0.1', { enabled: false, host: '0.0.0.0' }])
    assert.strictEqual(merged({ lan: { enabled: true } }).host, '0.0.0.0')
    assert.strictEqual(merged({ lan: { enabled: true, host: '192.168.1.44' } }).host, '192.168.1.44')
    assert.strictEqual(merged({ host: '127.0.0.1', lan: { enabled: true } }).host, '127.0.0.1', 'an explicit server.host wins')
    assert.strictEqual(merged({ lan: { enabled: false, host: '0.0.0.0' } }).host, '127.0.0.1')
  })

  it.effect('decode errors name the file, the key and how to recover', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const env = environment({ NOTRECODE_HOME: dirs.home })
      const load = Effect.exit(loadConfig({ project: dirs.project }).pipe(Effect.provide(env)))

      yield* dirs.writeText(dirs.installationFile, '{ "server": ')
      const syntax = expectInvalid(failure(yield* load))
      assert.deepInclude(syntax, { file: dirs.installationFile, hint: 'Fix the JSON syntax, or move the file away to start from defaults.' })

      yield* dirs.writeJson(dirs.installationFile, { server: { port: 'eighty' }, colour: 'blue' })
      const shape = expectInvalid(failure(yield* load))
      assert.include(shape.message, 'port')
      assert.include(shape.message, 'colour', 'unknown keys are errors, not silently ignored')
      assert.include(shape.message, 'runtime README lists every setting')

      yield* dirs.writeJson(dirs.installationFile, { server: { tokens: [{ token: 'hunter2', participant: { id: 'me', kind: 'human' } }] } })
      assert.include(expectInvalid(failure(yield* load)).message, 'secret:CLI_TOKEN', 'a literal token is refused with the reference form to use')

      yield* dirs.writeJson(dirs.installationFile, {})
      yield* dirs.writeJson(dirs.projectFile, { participant: { id: 'me', kind: 'human' }, server: { port: 1 }, secrets: { X: 'Y' } })
      const misplaced = expectInvalid(failure(yield* load))
      assert.strictEqual(misplaced.file, dirs.projectFile)
      assert.include(misplaced.message, 'participant, server, secrets cannot be set by a project')
      assert.include(misplaced.hint, `Move them to ${dirs.installationFile}`)
    }).pipe(Effect.provide(platform)),
  )

  it.effect('trust is an installation setting: defaults, values and a project file that tries to set it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const load = loadConfig({ project: dirs.project }).pipe(Effect.provide(environment({ NOTRECODE_HOME: dirs.home })))
      assert.deepStrictEqual((yield* load).trust, { default: 'ask', reaskOnChange: true })

      yield* dirs.writeJson(dirs.installationFile, { trust: { default: 'trusted', reaskOnChange: false } })
      assert.deepStrictEqual((yield* load).trust, { default: 'trusted', reaskOnChange: false })

      yield* dirs.writeJson(dirs.projectFile, { trust: { default: 'ask' } })
      const misplaced = expectInvalid(failure(yield* Effect.exit(load)))
      assert.include(misplaced.message, 'trust cannot be set by a project')
      assert.include(misplaced.hint, `Move them to ${dirs.installationFile}`)
    }).pipe(Effect.provide(platform)),
  )

  it.effect('built-in plugin config is decoded at boot: unknown ids and invalid configs fail before anything opens', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const boot = Effect.exit(
        Effect.scoped(Layer.build(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home }))))),
      )

      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { telemetry: { enabled: true } } } })
      const unknown = expectInvalid(failure(yield* boot))
      assert.include(unknown.message, 'unknown plugins: telemetry')
      assert.include(unknown.hint, builtinPlugins.map(entry => entry.id).join(', '))

      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { budgets: { enabled: true, config: { budgets: [{ id: 'daily' }] } } } } })
      const invalid = expectInvalid(failure(yield* boot))
      assert.include(invalid.message, 'plugins.builtin.budgets.config is invalid')
      assert.include(invalid.message, 'scope')
      assert.include(invalid.hint, 'notre plugins configure budgets')
    }).pipe(Effect.provide(platform)),
  )

  // Two boots: each builds the local runtime on a scratch home (SQLite, the config stores, the migration sweep).
  it.live(
    'the landing queue is on by default: loaded and callable, and a profile that turns it off still boots everything else',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const boot = Effect.gen(function* () {
          const kernel = yield* Kernel

          return {
            info: yield* kernel.invoke(runtimeInfo, {}),
            listing: yield* Effect.option(kernel.operation('integrations.list')),
            landing: yield* Effect.option(kernel.operation('landing.enqueue')),
          }
        }).pipe(Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))))

        const on = yield* boot
        assert.include(on.info.plugins.builtin, 'integration-queue', 'a fresh installation loads the queue')
        assert.isTrue(Option.isSome(on.listing), 'its operations are registered, so a boot can queue a landing')
        assert.isTrue(Option.isSome(on.landing), 'the one landing operation every Land arrives through is registered')

        yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'integration-queue': { enabled: false } } } })
        const off = yield* boot
        // Golden rule 1: the entry off is a smaller runtime, never a broken one.
        assert.notInclude(off.info.plugins.builtin, 'integration-queue')
        assert.isTrue(Option.isNone(off.listing), 'its operations are unregistered while the entry is off')
        assert.isTrue(Option.isNone(off.landing), 'and with them the landing path it implemented')
        for (const id of ['threads', 'runs', 'inbox', 'plans', 'reviews']) assert.include(off.info.plugins.builtin, id, `${id} still loaded with the queue off`)
      }).pipe(Effect.provide(platform)),
    30_000,
  )
})

describe('exposure groups', () => {
  // The plugin manager's installs are pinned where the CLI adds that plugin: apps/cli/test/exposure-audiences.test.ts.
  it('a client token gets plugin reverts only through @admin', () => {
    const plain = expand(['@default'])
    assert.include(plain, 'plugins.list')
    assert.notInclude(plain, 'plugins.revert')
    assert.include(expand(['@default', '@admin']), 'plugins.revert')
  })

  it('@ui adds what a full client needs; @tools is resolved by the server, never an operation id', () => {
    const ui = expand(['@default', '@ui', '@tools'])
    assert.includeMembers(
      [...ui],
      ['agent.run', 'agent.steer', 'agent.interrupt', 'agent.events', 'agents.list', 'models.list', 'tools.list', 'threads.search'],
    )
    assert.notInclude(ui, '@ui')
    assert.notInclude(ui, '@tools')
    assert.notInclude(expand(['@default']), 'agent.run')
    assert.deepStrictEqual(expand(['@ui', 'agents.list']), expand(['@ui']))
  })

  it('@tools alone expands to nothing here: its ids are the generation’s, so the server and the relay resolve them', () => {
    // Static expansion cannot know what `tools.list` offers: the server profile resolves it through `tools.ids` and the
    // relay does the same for a device that asked for `@tools` (`plugins/relay/src/plugin.ts`). Elsewhere, nothing.
    assert.deepStrictEqual(expand(['@tools']), [])
    assert.deepStrictEqual(expand(['@tools', 'tools.list']), ['tools.list'])
  })

  it('models.catalog.refresh is admin-only: a @default or @ui client reads the catalog but never refreshes it', () => {
    // It fetches over the network and writes the rows every client then reads: the local owner (in-process CLI) and an
    // @admin token may run it; a @default token or a paired device asking for @default/@ui is refused.
    assert.notInclude(expand(['@default']), 'models.catalog.refresh')
    assert.notInclude(expand(['@default', '@ui']), 'models.catalog.refresh')
    assert.include(expand(['@admin']), 'models.catalog.refresh')
    assert.include(expand(['@default', '@ui']), 'models.limits')
  })
})
