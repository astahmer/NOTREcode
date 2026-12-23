import { distributionBuiltins } from '@notrecode/runtime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { fixedClock } from '@notrecode/cli-testing/clock'
import { capabilities, cliBuiltins } from '../src/profile.ts'
import { notre, parityRecorder, remoteParity } from './parity.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * The plugin-manager batch of the remote-cmds plan (B4): every `notre plugins …` / `notre packs …` command that used to
 * call the kernel in this process. Their baselines were recorded from the hand-written commands with
 * `NOTRECODE_RENDER_BASELINE=1`; the generated commands that replace some of them, and the `--remote` paths of the rest,
 * must print the same text.
 */

/** A plugin source the CLI installs: `greet.say`, a config Schema and one onboarding step. */
const greeterFiles = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'greeter',
    name: 'Greeter',
    description: 'Greets people.',
    version: '1.0.0',
    entry: 'src/greeter.ts',
    config: 'configSchema',
    capabilities: { operations: ['greet.say'] },
    onboarding: [
      {
        id: 'greeting',
        title: 'Choose a greeting',
        hint: 'notre plugins configure greeter \'{"greeting":"hi"}\'',
        check: { operation: 'plugins.info', input: { id: 'greeter' }, path: 'config.greeting' },
      },
    ],
  }),
  'src/greeter.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect, Schema } from 'effect'
export const configSchema = Schema.Struct({ greeting: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))) })
const greet = defineOperation({ id: 'greet.say', kind: 'query', description: 'Greets.', input: Schema.Struct({ name: Schema.String }), output: Schema.String })
export default definePlugin({
  id: 'greeter',
  version: '1.0.0',
  operations: [greet],
  setup: Effect.gen(function* () {
    const config = Schema.decodeUnknownSync(configSchema)((yield* (yield* PluginControl).settingsOf('greeter')) ?? {})
    return [contribute(greet).impl({ name: 'hi', run: input => Effect.succeed(\`\${config.greeting ?? 'hello'} \${input.name}\`) })]
  }),
})
`,
}

/**
 * A scratch installation whose plugins can resolve `@notrecode/kernel`: the installed plugin files are copied under the
 * package, so they import this package's `node_modules` (a home in the OS temp directory would not).
 */
const packageScratch: Effect.Effect<Scratch, unknown, FileSystem.FileSystem | Path.Path | Scope.Scope> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(import.meta.dirname, '..', '.runtime', `remote-plugins-${WallClock.randomId()}`)
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(project, { recursive: true })

  return {
    root,
    home,
    project,
    file: (name: string) => path.join(project, name),
    write: (name: string, text: string) => fs.writeFileString(path.join(project, name), text),
    writeFile: (target: string, text: string) => fs.writeFileString(target, text),
    read: (name: string) => fs.readFileString(path.join(project, name)),
  }
})

/** Writes the greeter source under the package and returns the directory `plugins install` takes. */
const greeterSource = (dirs: Scratch) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const source = path.join(dirs.root, 'greeter')
    for (const [name, text] of Object.entries(greeterFiles)) {
      yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
      yield* fs.writeFileString(path.join(source, name), text)
    }

    return source
  })

/**
 * The newest history entry, as `notre plugins history` numbers it. The empty version a fresh home records before any
 * plugin file exists is not a revert target: `plugins.revert` refuses it, because restoring it deletes every plugin.
 */
const revertTarget = (history: string) => {
  const entries = [...history.matchAll(/^#(\d+)\t\S+\t(\S+)(.*)$/gmu)].map(match => ({
    id: Number(match[1]),
    changed: (match[3] ?? '').includes('(changed '),
  }))
  return String(entries.findLast(entry => entry.changed)?.id ?? 0)
}

const setState = (dirs: Scratch, args: ReadonlyArray<string>) => notre(dirs, args)

/**
 * The built-ins the plugin-manager baselines boot: one enabled built-in with a content-hashed version (`mcp`), one
 * disabled by default (`tracing`, the `○` glyph), the one that owns the commands under test, and `threads`/`runs` for
 * the runtime itself. The `config` entry comes last on its own, so the set is fixed: adding a built-in moves no
 * baseline. What the full profile lists instead is asserted below, never recorded.
 */
const baselineBuiltins = ['threads', 'runs', 'mcp', 'tracing', 'plugin-manager'] as const

describe('the plugin-manager batch prints what the hand-written commands printed', () => {
  it.live(
    'history, list, info, permissions, onboarding, sync, configure, remove, revert and the packs commands',
    () =>
      Effect.gen(function* () {
        const dirs = yield* packageScratch
        const source = yield* greeterSource(dirs)
        const parity = yield* parityRecorder(dirs, {}, { builtins: baselineBuiltins })
        const check = parity.check
        // A pack installs built-in switches by name (`plugins.builtin.checkpoints.enabled`), and its output lists packs,
        // not the plugin set: these cases keep the full profile, where a document naming any built-in still boots.
        const packs = yield* parityRecorder(dirs)

        // Before anything is installed: the plugin host loaded no file, the lockfile is empty and only built-in packs exist.
        yield* check('plugins-history-empty', ['plugins', 'history'])
        yield* check('plugins-sync', ['plugins', 'sync'])
        yield* check('plugins-list', ['plugins', 'list'])
        yield* check('plugins-permissions', ['plugins', 'permissions'])
        yield* check('plugins-onboarding-mcp', ['plugins', 'onboarding', 'mcp'])
        yield* packs.check('packs-list', ['packs', 'list'])
        yield* packs.check('packs-export', ['packs', 'export', 'parity', '--include', 'agents,skills'])

        // `trusted`: the greeter runs in-process, so a loaded machine cannot time its isolated setup out.
        const installed = yield* setState(dirs, ['plugins', 'install', source, '--grant', 'trusted'])
        assert.isTrue(installed.success, installed.output)
        const configured = yield* setState(dirs, ['plugins', 'configure', 'greeter', '{"greeting":"hey"}'])
        assert.isTrue(configured.success, configured.output)

        // With a plugin file loaded: its history entry, an installed row and its onboarding step.
        yield* check('plugins-history-installed', ['plugins', 'history'])
        yield* check('plugins-list-installed', ['plugins', 'list'])
        yield* check('plugins-info', ['plugins', 'info', 'greeter'])
        yield* check('plugins-permissions-installed', ['plugins', 'permissions'])
        yield* check('plugins-permissions-id', ['plugins', 'permissions', 'greeter'])
        yield* check('plugins-onboarding', ['plugins', 'onboarding', 'greeter'])
        yield* check('plugins-info-missing', ['plugins', 'info', 'nobody'])

        // Writes that show what changed on disk: configure is safe to repeat, remove and revert are not.
        yield* check('plugins-configure', ['plugins', 'configure', 'greeter', '{"greeting":"hey"}'])
        yield* check('plugins-remove-unconfirmed', ['plugins', 'remove', 'greeter'])
        yield* check('plugins-remove', ['plugins', 'remove', 'greeter', '--yes'])
        yield* check('plugins-remove-missing', ['plugins', 'remove', 'greeter', '--yes'])

        const packInstalled = yield* setState(dirs, ['packs', 'install', 'coding-default', '--yes']).pipe(
          Effect.provideService(Clock.Clock, fixedClock(Date.UTC(2026, 10, 26, 12))),
        )
        assert.isTrue(packInstalled.success, packInstalled.output)
        yield* packs.check('packs-list-installed', ['packs', 'list'])
        yield* packs.check('packs-remove', ['packs', 'remove', 'coding-default', '--yes'])
        yield* packs.check('packs-remove-missing', ['packs', 'remove', 'coding-default', '--yes'])
        assert.deepStrictEqual([...parity.mismatches, ...packs.mismatches], [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About twenty in-process boots of the full CLI profile, each importing the greeter module from disk.
    240_000,
  )

  it.live(
    'plugins revert serves an earlier version again and prints the outcome',
    () =>
      Effect.gen(function* () {
        const dirs = yield* packageScratch
        const source = yield* greeterSource(dirs)
        const parity = yield* parityRecorder(dirs)
        const check = parity.check
        // `trusted`: the greeter runs in-process, so a loaded machine cannot time its isolated setup out.
        const installed = yield* setState(dirs, ['plugins', 'install', source, '--grant', 'trusted'])
        assert.isTrue(installed.success, installed.output)
        const history = yield* setState(dirs, ['plugins', 'history'])
        assert.isTrue(history.success, history.output)
        const target = revertTarget(history.stdout)
        assert.notStrictEqual(target, '0')
        yield* check('plugins-revert-same', ['plugins', 'revert', target])
        yield* check('plugins-revert-missing', ['plugins', 'revert', '99'])
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two in-process boots of the full CLI profile plus the plugin host loading the greeter.
    120_000,
  )

  it.live(
    'every migrated command prints the same over --remote-url as it does here',
    () =>
      Effect.gen(function* () {
        const dirs = yield* packageScratch
        const source = yield* greeterSource(dirs)
        // The writes the plugin manager exposes live in `@admin` (a plugin runs with this installation's authority).
        // `remoteParity` resolves the token itself; the direct remote calls below pass the same environment.
        const remoteEnv = { NOTRECODE_SECRET_ME: 'me-token' }
        const remote = yield* remoteParity(dirs, { expose: ['@default', '@admin'], env: remoteEnv })
        // `trusted`: the greeter runs in-process, so a loaded machine cannot time its isolated setup out.
        const installed = yield* setState(dirs, ['plugins', 'install', source, '--grant', 'trusted'])
        assert.isTrue(installed.success, installed.output)
        const configured = yield* setState(dirs, ['plugins', 'configure', 'greeter', '{"greeting":"hey"}'])
        assert.isTrue(configured.success, configured.output)

        // Reads: generated commands (`plugins list`, `plugins info`, `packs list`) and hand-written ones with `--remote`.
        yield* remote.check('plugins-history', ['plugins', 'history'])
        yield* remote.check('plugins-list', ['plugins', 'list'])
        yield* remote.check('plugins-info', ['plugins', 'info', 'greeter'])
        // Not parity over `--remote-url`: a failing call renders through the wire error there (`plugins.info failed: …`),
        // while the local path keeps the command's own wording; that is the shared call path's decision (B0's `caller.ts`).
        yield* remote.check('plugins-permissions', ['plugins', 'permissions'])
        yield* remote.check('plugins-permissions-id', ['plugins', 'permissions', 'greeter'])
        yield* remote.check('plugins-onboarding', ['plugins', 'onboarding', 'greeter'])
        yield* remote.check('packs-list', ['packs', 'list'])
        yield* remote.check('packs-export', ['packs', 'export', 'parity', '--include', 'agents,skills'])
        // The document is what crosses the wire: `--save` still writes in this installation's home on both sides.
        yield* remote.check('packs-export-save', ['packs', 'export', 'parity-save', '--include', 'plugins', '--save'])
        // Not parity: the generation counter a write reports is the runtime's own (the server has swapped generations
        // since it booted), so the write is asserted on the server instead of compared.
        const onServer = yield* notre(dirs, ['plugins', 'configure', 'greeter', '{"greeting":"hey"}', '--remote-url', remote.url], remoteEnv)
        assert.isTrue(onServer.success, onServer.output)
        assert.include(onServer.stdout, 'configured greeter')
        // Asking first happens before the call, so the refusal reads the same on both sides.
        yield* remote.check('plugins-remove-unconfirmed', ['plugins', 'remove', 'greeter'])
        assert.deepStrictEqual(remote.mismatches, [])

        // A destructive call consumes the state its local twin would need, so the server's side is asserted instead of
        // compared: it answers here, the plugin unloads there, and the files it removed are this home's files.
        const removed = yield* notre(dirs, ['plugins', 'remove', 'greeter', '--yes', '--remote-url', remote.url], remoteEnv)
        assert.isTrue(removed.success, removed.output)
        assert.include(removed.stdout, 'removed greeter')
        assert.include(removed.stdout, '-greeter')
        assert.notInclude((yield* notre(dirs, ['plugins', 'list'])).stdout, 'greeter')

        const packInstalled = yield* setState(dirs, ['packs', 'install', 'coding-default', '--yes'])
        assert.isTrue(packInstalled.success, packInstalled.output)
        const packRemoved = yield* notre(dirs, ['packs', 'remove', 'coding-default', '--yes', '--remote-url', remote.url], remoteEnv)
        assert.isTrue(packRemoved.success, packRemoved.output)
        assert.include(packRemoved.stdout, 'removed pack coding-default')
        assert.include(packRemoved.stdout, 'restored plugin checkpoints')

        // Revert is a write too, and the serving host owns it: the version this installation's installer recorded holds
        // a file of a source that host never declared (it booted before the install), so it refuses rather than writing
        // a file it does not watch. The refusal crosses the wire as a sentence, with the command that lists what it can
        // restore, never as an encoding of its Schema.
        const history = yield* notre(dirs, ['plugins', 'history'])
        assert.isTrue(history.success, history.output)
        const target = revertTarget(history.stdout)
        assert.notStrictEqual(target, '0', history.stdout)
        const refused = yield* notre(dirs, ['plugins', 'revert', target, '--remote-url', remote.url], remoteEnv)
        assert.isFalse(refused.success, refused.output)
        assert.include(refused.failure?.message ?? '', 'come from sources this host does not watch')
        assert.include(refused.failure?.message ?? '', 'add the source or pick another version')
        assert.include(refused.failure?.hint ?? '', 'plugins.history')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // `notre serve` and two full CLI profiles boot in this process, then one serve-side call per command checked.
    240_000,
  )
})

/** `plugins list --json` / `config schema --json` rows of the full profile, decoded once at the boundary. */
const PluginRows = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String })))
const SchemaSections = Schema.fromJsonString(Schema.Struct({ plugins: Schema.Array(Schema.Struct({ id: Schema.String })) }))

/**
 * Not a baseline: what the full profile lists, compared to the registry instead of to recorded text.
 *
 * `plugins list` and `config schema` enumerate the installation, so their text moves with every built-in and every
 * setting added; recording it proved nothing about the command's rendering, only that the plugin set had not changed.
 * The baselines boot a fixed, minimal set instead (above); this is the assertion that a full boot still shows every
 * built-in the CLI registers, which is the part a pinned baseline cannot cover.
 */
describe('the full profile lists every built-in the CLI registers', () => {
  it.live(
    'plugins list and config schema cover the registry, and nothing else',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const withOutput = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args })

            assert.isTrue(result.success, result.output)
            return result.stdout
          })
        // Every entry a full boot composes: the runtime's own, the plugin manager, one per capability and `config` last.
        const registered = cliBuiltins({ enabled: new Set(capabilities), scripted: undefined, autoWorkspace: false })(builtinPlugins).map(entry => entry.id)
        assert.isAbove(registered.length, 1)

        const listed = Schema.decodeUnknownSync(PluginRows)(yield* withOutput(['plugins', 'list', '--json'])).map(row => row.id)
        assert.deepStrictEqual([...listed].sort(), [...registered].sort())

        // `config schema` adds the runtime's own settings section, which is not a plugin entry.
        const sections = Schema.decodeUnknownSync(SchemaSections)(yield* withOutput(['config', 'schema', '--json'])).plugins.map(section => section.id)
        assert.deepStrictEqual([...sections].sort(), ['runtime', ...registered].sort())
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two full-profile boots of the CLI in this process.
    120_000,
  )
})
