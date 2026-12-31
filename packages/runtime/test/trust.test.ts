import { TrustError } from '@notrecode/runtime-contracts/services'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { local, type ProfileOptions, Runtime, runtimeInfo, trustGrant, trustRevoke, trustStatus } from '../src/index.ts'
import { onlyBuiltins } from '../src/testing.ts'
import { environment, platform } from './harness.ts'

/** The project lives inside this package so its plugin files resolve `@notrecode/kernel` from `node_modules`. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const runtimeDirectory = path.join(import.meta.dirname, '..', '.runtime')
  yield* fs.makeDirectory(runtimeDirectory, { recursive: true })
  const root = yield* fs.makeTempDirectoryScoped({ directory: runtimeDirectory })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const pluginDirectory = path.join(project, '.notrecode', 'plugins')
  const pluginFile = path.join(pluginDirectory, 'hello.plugin.ts')
  yield* fs.makeDirectory(pluginDirectory, { recursive: true })

  const writeJson = (file: string, value: Schema.Json) =>
    Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, JSON.stringify(value)))
  const plugin = (greeting: string) =>
    fs.writeFileString(
      pluginFile,
      `import { contribute } from '@notrecode/kernel/contribution'
      import { defineOperation } from '@notrecode/kernel/operation'
      import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
const say = defineOperation({ id: 'hello.say', kind: 'query', description: 'Says hello.', input: Schema.Struct({}), output: Schema.String })
export default definePlugin({ id: 'hello', version: '1.0.0', operations: [say], setup: Effect.succeed([contribute(say).impl({ name: 'hi', run: () => Effect.succeed('${greeting}') })]) })
`,
    )
  return {
    home,
    project,
    pluginDirectory,
    pluginFile,
    plugin,
    installation: (value: Schema.Json) => writeJson(path.join(home, 'config.json'), value),
    projectConfig: (value: Schema.Json) => writeJson(path.join(project, '.notrecode', 'config.json'), value),
  }
})

/** Trust itself is part of the runtime; `tracing` is the opt-in built-in the project configs turn on, so it keeps its own default. */
const booted = onlyBuiltins(['threads', 'runs'])
const builtins: NonNullable<ProfileOptions['builtins']> = distribution => [
  ...booted.entries(distribution),
  ...distribution.filter(entry => entry.id === 'tracing'),
]

/** One process lifetime on `home`, as an entry point runs it. */
const session = <A, E>(options: {
  readonly home: string
  readonly profile: ProfileOptions
  readonly variables?: Record<string, string>
  readonly use: Effect.Effect<A, E, Kernel | Runtime>
}) =>
  options.use.pipe(
    Effect.provide(local({ ...options.profile, builtins }).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home, ...options.variables })))),
    booted.named,
  )

const operationIds = Effect.map(
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.operations),
  operations => operations.map(operation => operation.id),
)

const agent = { participant: { id: 'helper', kind: 'agent' } as const, scope: {}, correlationId: 'trust-test' }

/**
 * The first local runtime boot in a worker loads the builtin plugin modules, the plugin host included, through Vite:
 * measured 444–1065 ms on a loaded machine against 44–113 ms for the boots after it. Pay it once here, so each test's
 * 2 s budget measures trust, not the module graph; the 30 s hook timeout is for this shared boot alone.
 */
beforeAll(
  () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* fixture
          yield* session({ home: dirs.home, profile: { project: dirs.project, pluginLoad: 'once' }, use: Effect.void })
        }).pipe(Effect.provide(platform)),
      ),
    ),
  30_000,
)

describe('project trust', () => {
  it.live('an untrusted project loads neither its plugins nor its config; a human grant loads them live and revoke drops them', () =>
    Effect.gen(function* () {
      const dirs = yield* fixture
      yield* dirs.plugin('hi')
      yield* dirs.projectConfig({ plugins: { builtin: { tracing: { enabled: true } } } })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'once' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const info = yield* kernel.invoke(runtimeInfo, {})
          assert.deepInclude(info.trust, { status: 'untrusted', source: 'none', hint: 'Run `notre trust` to load .notrecode/ from this project.' })
          assert.notInclude(yield* operationIds, 'hello.say')
          assert.notInclude(info.plugins.builtin, 'tracing', 'project config is skipped, not merged')
          assert.notInclude(
            info.plugins.sources.map(source => source.name),
            'project',
          )

          const status = yield* kernel.invoke(trustStatus, {})
          assert.deepInclude(status, { status: 'untrusted', trustedFingerprint: null, reaskOnChange: true })
          assert.deepStrictEqual(status.loads.config?.keys, ['plugins'])
          assert.deepStrictEqual(status.loads.files, ['config.json', 'plugins/hello.plugin.ts'])
          assert.deepStrictEqual(status.loads.plugins, [dirs.pluginFile])
          assert.deepStrictEqual(status.loads.directories, [{ name: 'project', directory: dirs.pluginDirectory, exists: true }])

          const unconfirmed = yield* Effect.flip(kernel.invoke(trustGrant, { confirm: false }))
          assert.instanceOf(unconfirmed, TrustError)
          assert.include(unconfirmed.reason, 'confirm: true')

          const agentGrant = yield* Effect.flip(withInvocation(agent)(kernel.invoke(trustGrant, { confirm: true })))
          assert.strictEqual(agentGrant._tag, 'OperationDenied')
          assert.include(JSON.stringify(agentGrant), 'Ask the person to run `notre trust`')
          assert.strictEqual((yield* kernel.invoke(trustStatus, {})).status, 'untrusted', 'an agent cannot grant trust')

          const granted = yield* kernel.invoke(trustGrant, { confirm: true })
          assert.strictEqual(granted.status, 'trusted')
          assert.isNotNull(granted.trustedFingerprint)
          assert.strictEqual(yield* kernel.invokeEncoded('hello.say', {}), 'hi', 'a grant loads the project plugin without a restart')
          const afterGrant = yield* kernel.invoke(runtimeInfo, {})
          assert.deepInclude(afterGrant.trust, { status: 'trusted', hint: null })
          assert.include(
            afterGrant.plugins.sources.map(source => source.name),
            'project',
          )

          yield* Effect.flip(kernel.invokeEncoded('trust.revoke', {}))
          assert.strictEqual((yield* kernel.invoke(trustStatus, {})).status, 'trusted', 'a revoke without confirm: true changes nothing')
          const revoked = yield* kernel.invoke(trustRevoke, { confirm: true })
          assert.strictEqual(revoked.status, 'untrusted')
          assert.notInclude(yield* operationIds, 'hello.say', 'a revoke unloads the project plugin without a restart')
          assert.strictEqual((yield* kernel.invoke(runtimeInfo, {})).trust?.status, 'untrusted')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a changed plugin file reports changed at the next boot and loads only after a new grant; with reaskOnChange off it keeps loading', () =>
    Effect.gen(function* () {
      const dirs = yield* fixture
      yield* dirs.plugin('v1')
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'once' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(trustGrant, { confirm: true })
          assert.strictEqual(yield* kernel.invokeEncoded('hello.say', {}), 'v1')
          assert.strictEqual((yield* kernel.invoke(runtimeInfo, {})).trust?.status, 'trusted')
        }),
      })

      yield* dirs.plugin('v2')
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'once' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const info = yield* kernel.invoke(runtimeInfo, {})
          assert.strictEqual(info.trust?.status, 'changed')
          assert.include(info.trust?.hint ?? '', 'notre trust')
          assert.notInclude(yield* operationIds, 'hello.say', 'a changed project does not load until it is trusted again')
          const regranted = yield* kernel.invoke(trustGrant, { confirm: true })
          assert.strictEqual(regranted.status, 'trusted')
          assert.strictEqual(yield* kernel.invokeEncoded('hello.say', {}), 'v2')
        }),
      })

      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'once' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.strictEqual(yield* kernel.invokeEncoded('hello.say', {}), 'v2', 'a regranted project loads at boot')
          assert.strictEqual((yield* kernel.invoke(runtimeInfo, {})).trust?.status, 'trusted')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a grant written by another boot applies at the next boot: two runtimes on one scratch home', () =>
    Effect.gen(function* () {
      const dirs = yield* fixture
      yield* dirs.plugin('next-boot')
      const profile: ProfileOptions = { project: dirs.project, pluginLoad: 'once' }
      // The first boot has no grant: the project's plugin is skipped.
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepInclude((yield* kernel.invoke(runtimeInfo, {})).trust, { status: 'untrusted' })
          assert.notInclude(yield* operationIds, 'hello.say')
        }),
      })
      // A one-shot `notre trust` is another boot on the same home: it only writes <home>/trust.json.
      yield* session({ home: dirs.home, profile, use: Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(trustGrant, { confirm: true })) })
      // The next boot reads that grant from disk, with no watch and no grant call in this process.
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepInclude((yield* kernel.invoke(runtimeInfo, {})).trust, { status: 'trusted', source: 'store' })
          assert.strictEqual(yield* kernel.invokeEncoded('hello.say', {}), 'next-boot', 'the next boot loads the project plugin')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('reaskOnChange: false keeps a trusted project trusted when its plugin files change', () =>
    Effect.gen(function* () {
      const dirs = yield* fixture
      yield* dirs.installation({ trust: { reaskOnChange: false } })
      yield* dirs.plugin('v1')
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'once' },
        use: Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(trustGrant, { confirm: true })),
      })
      yield* dirs.plugin('v2')
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'once' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.strictEqual((yield* kernel.invoke(runtimeInfo, {})).trust?.status, 'trusted')
          assert.strictEqual(yield* kernel.invokeEncoded('hello.say', {}), 'v2')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('NOTRECODE_TRUST_ALL=1 and trust.default: "trusted" load a project without a grant and say why', () =>
    Effect.gen(function* () {
      const byEnvironment = yield* fixture
      yield* byEnvironment.plugin('env')
      yield* session({
        home: byEnvironment.home,
        profile: { project: byEnvironment.project, pluginLoad: 'once' },
        variables: { NOTRECODE_TRUST_ALL: '1' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepInclude((yield* kernel.invoke(runtimeInfo, {})).trust, { status: 'trusted', source: 'environment' })
          assert.strictEqual(yield* kernel.invokeEncoded('hello.say', {}), 'env')
        }),
      })

      const bySetting = yield* fixture
      yield* bySetting.installation({ trust: { default: 'trusted' } })
      yield* bySetting.plugin('setting')
      yield* session({
        home: bySetting.home,
        profile: { project: bySetting.project, pluginLoad: 'once' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepInclude((yield* kernel.invoke(runtimeInfo, {})).trust, { status: 'trusted', source: 'default' })
          assert.strictEqual(yield* kernel.invokeEncoded('hello.say', {}), 'setting')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a trusted project’s config applies at boot', () =>
    Effect.gen(function* () {
      const dirs = yield* fixture
      yield* dirs.plugin('config')
      yield* dirs.projectConfig({ plugins: { builtin: { tracing: { enabled: true } } } })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'once' },
        use: Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(trustGrant, { confirm: true })),
      })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'once' },
        use: Effect.flatMap(Effect.service(Kernel), kernel =>
          Effect.map(kernel.invoke(runtimeInfo, {}), info => assert.include(info.plugins.builtin, 'tracing')),
        ),
      })
    }).pipe(Effect.provide(platform)),
  )

  // `notre` run in `$HOME`: `~/.notrecode` is the installation home, with its database, caches and CLI profiles, and is not a
  // project. Reading all of it to fingerprint it exhausted the heap (6 symlinks to a 240 MB codex binary, 2026-11-26);
  // and on 2026-12-02 `ssh build-box '~/fleet/bin/notre-live web login --remote-url …'` ran from `~` and died on the
  // 513-file trust limit, for a command that needs no project at all. Discovery stops at the installation home.
  it.live('a .notrecode/ that is the installation home is never the project, so a command run from HOME has none', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* fixture
      const userHome = path.join(dirs.project, 'astahmer')
      const home = path.join(userHome, '.notrecode')
      const cache = path.join(home, 'cache')
      yield* fs.makeDirectory(cache, { recursive: true })
      yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ server: { port: 0 } }))
      yield* Effect.forEach(
        Array.from({ length: 513 }, (_, index) => index),
        index => fs.writeFileString(path.join(cache, `state-${index}.json`), '{}'),
        { concurrency: 1 },
      )
      // `HOME` alone, no `NOTRECODE_HOME`: the default installation home, as the failed command had it.
      yield* Effect.gen(function* () {
        const kernel = yield* Kernel
        const info = yield* kernel.invoke(runtimeInfo, {})
        assert.strictEqual(info.project, null, 'the installation home is not a project')
        assert.strictEqual(info.trust, null)
        assert.notInclude(
          info.plugins.sources.map(source => source.name),
          'project',
          'the installation config is not read again as a project config',
        )
        // What needs a project refuses with the existing hint, never with the home's file count.
        const refused = yield* kernel.invoke(trustStatus, {}).pipe(
          Effect.flip,
          Effect.flatMap(error => (error._tag === 'TrustError' ? Effect.succeed(error) : Effect.die(error))),
        )
        assert.match(refused.reason, /no project/u)
      }).pipe(Effect.provide(local({ project: userHome, builtins, pluginLoad: 'once' }).pipe(Layer.provide(environment({ HOME: userHome })))))
    }).pipe(Effect.provide(platform)),
  )

  // QA 2026-12-11 codex-b row F: with a scratch NOTRECODE_HOME, `notre accounts quota` run from `~` fingerprinted the default
  // installation `~/.notrecode` as a project and died on the 513-file trust limit.
  it.live('HOME is never the project, even when NOTRECODE_HOME names another installation', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* fixture
      const userHome = path.join(dirs.project, 'astahmer')
      const cache = path.join(userHome, '.notrecode', 'cache')
      yield* fs.makeDirectory(cache, { recursive: true })
      yield* Effect.forEach(
        Array.from({ length: 513 }, (_, index) => index),
        index => fs.writeFileString(path.join(cache, `state-${index}.json`), '{}'),
        { concurrency: 1 },
      )
      yield* session({
        home: dirs.home,
        profile: { project: userHome, pluginLoad: 'once' },
        variables: { HOME: userHome },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const info = yield* kernel.invoke(runtimeInfo, {})
          assert.strictEqual(info.project, null, 'the default installation home is not a project')
          assert.strictEqual(info.trust, null)
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a project whose .claude/ or .codex/ holds hooks needs trust; settings without hooks do not; an edited hook asks again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* fixture
      const claude = path.join(dirs.project, '.claude', 'settings.json')
      const codex = path.join(dirs.project, '.codex', 'hooks.json')
      const hooks = (command: string) => ({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } })
      const write = (file: string, value: Schema.Json) =>
        Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, JSON.stringify(value)))
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'once' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* write(claude, { permissions: { allow: ['Bash(ls)'] } })
          assert.deepInclude(yield* kernel.invoke(trustStatus, {}), { status: 'trusted', source: 'nothing-to-load' }, 'settings without hooks load nothing')

          yield* write(claude, { permissions: { allow: [] }, ...hooks('/bin/true') })
          const claudeHooks = yield* kernel.invoke(trustStatus, {})
          assert.deepInclude(claudeHooks, { status: 'untrusted', source: 'none' })
          assert.deepStrictEqual(claudeHooks.loads.hooks, [claude])

          yield* fs.remove(claude)
          yield* write(codex, hooks('/bin/true'))
          assert.deepInclude(yield* kernel.invoke(trustStatus, {}), { status: 'untrusted' }, '.codex/hooks.json needs trust too')

          assert.strictEqual((yield* kernel.invoke(trustGrant, { confirm: true })).status, 'trusted')
          yield* write(codex, hooks('/bin/false'))
          assert.strictEqual((yield* kernel.invoke(trustStatus, {})).status, 'changed', 'an edited hook command asks for trust again')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )
})
