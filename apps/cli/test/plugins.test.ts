import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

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

describe('notre plugins, packs and setup', () => {
  it.live(
    'install, configure (with validation errors), info, disable, enable, list, setup, packs and remove, each showing what changed',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Inside the package, so the installed plugin resolves @notrecode/kernel and effect from this package's node_modules.
        const root = path.join(import.meta.dirname, '..', '.runtime', `plugins-${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        const source = path.join(root, 'greeter')
        for (const [name, text] of Object.entries(greeterFiles)) {
          yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
          yield* fs.writeFileString(path.join(source, name), text)
        }
        yield* fs.makeDirectory(project, { recursive: true })
        const replace = [[root, '<tmp>'] as const]
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home, project, args })
        // A failure is rendered by `main` (error/hint on stderr, the exit code); the transcript shows it the same way.
        const record = (
          name: string,
          args: ReadonlyArray<string>,
          result: { readonly output: string; readonly failure: CliResult['failure']; readonly exitCode: number },
        ) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: `notre ${args.map(arg => (arg.includes(' ') || arg.includes('"') ? `'${arg}'` : arg)).join(' ')}`,
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace,
          })

        // Trusted: this transcript claims the command's output, and an isolated install is refused where no network
        // sandbox can run (the GitHub runner); the isolation tier has its own tests.
        const installArgs = ['plugins', 'install', source, '--grant', 'trusted']
        const installed = yield* notre(...installArgs)
        assert.isTrue(installed.success, installed.output)
        assert.match(installed.stdout, /^installed greeter 1\.0\.0 \(sha256-[0-9a-f]{12}…\)/u)
        assert.include(installed.stdout, 'plugins.installed.greeter.enabled = true')
        assert.include(installed.stdout, '+greeter')
        assert.include(installed.stdout, '◻ Choose a greeting')
        yield* record('plugins-install', installArgs, installed)

        const invalidArgs = ['plugins', 'configure', 'greeter', '{"greeting":"","colour":"red"}']
        const invalid = yield* notre(...invalidArgs)
        assert.strictEqual(invalid.exitCode, 1)
        assert.strictEqual(invalid.failure?.code, 'config_invalid')
        assert.include(invalid.failure?.message, 'greeting')
        assert.include(invalid.failure?.message, 'colour')
        assert.include(invalid.failure?.hint, 'notre plugins info greeter')
        yield* record('plugins-configure-invalid', invalidArgs, invalid)

        const configured = yield* notre('plugins', 'configure', 'greeter', '{"greeting":"hey"}')
        assert.isTrue(configured.success, configured.output)
        assert.include(configured.stdout, 'plugins.installed.greeter.config = {"greeting":"hey"}')
        assert.strictEqual(JSON.parse((yield* notre('--json', 'ops', 'run', 'greet.say', '{"name":"ada"}')).stdout), 'hey ada')

        const infoArgs = ['plugins', 'info', 'greeter']
        const info = yield* notre(...infoArgs)
        assert.include(info.stdout, 'exposes   greet.say')
        assert.include(info.stdout, '✓ Choose a greeting')
        yield* record('plugins-info', infoArgs, info)

        const disableArgs = ['plugins', 'disable', 'greeter']
        const disabled = yield* notre(...disableArgs)
        assert.include(disabled.stdout, '-greeter')
        yield* record('plugins-disable', disableArgs, disabled)
        const missing = yield* notre('ops', 'run', 'greet.say', '{"name":"ada"}')
        assert.strictEqual(missing.exitCode, 4, 'unloaded: the operation is gone')
        assert.include((yield* notre('plugins', 'enable', 'greeter')).stdout, '+greeter')

        // Budgets' defaults are a valid config (no budget yet), so it enables like any built-in; defining a budget would too.
        const enableArgs = ['plugins', 'enable', 'budgets']
        const budgets = yield* notre(...enableArgs)
        assert.isTrue(budgets.success, budgets.output)
        assert.include(budgets.stdout, 'plugins.builtin.budgets.enabled = true')
        yield* record('plugins-enable-budgets', enableArgs, budgets)

        const listArgs = ['plugins', 'list']
        const listed = yield* notre(...listArgs)
        assert.match(listed.stdout, /● greeter\s+installed\s+1\.0\.0\s+.*Greets people/u)
        assert.match(listed.stdout, /○ tracing\s+builtin\s+\S+\s+disabled(?: |$)/mu)
        // `web` holds settings only: a neutral row that says so in words, never a red failure.
        assert.match(listed.stdout, /· web\s+builtin\s+\S+\s+settings only(?: |$)/mu)
        assert.notMatch(listed.stdout, /✕ web\s+builtin/u)
        yield* record('plugins-list', listArgs, listed)
        const json = JSON.parse((yield* notre('--json', 'plugins', 'list', 'greet')).stdout)
        assert.deepStrictEqual(
          json.map((plugin: { readonly id: string }) => plugin.id),
          ['greeter'],
        )

        const setupArgs = ['setup']
        const setup = yield* notre(...setupArgs)
        // A pipe gets the state word, its one action and how many block after it — never the glyph-only row.
        assert.match(setup.stdout, /^blocking +harness\/model-source\b/mu, 'a pipe gets the step that blocks setup first')
        assert.include(setup.stdout, 'next: ')
        assert.notInclude(setup.stdout, 'operation: plugins.configure', 'the operations table is what --json prints')
        yield* record('setup', setupArgs, setup)
        const report = JSON.parse((yield* notre('--json', 'setup')).stdout)
        assert.isFalse(report.complete)

        const packsArgs = ['packs', 'list']
        const packs = yield* notre(...packsArgs)
        assert.include(packs.stdout, 'coding-default')
        assert.include(packs.stdout, 'multiplayer-server')
        yield* record('packs-list', packsArgs, packs)
        const packInstall = yield* notre('packs', 'install', 'coding-default')
        assert.strictEqual(packInstall.failure?.hint, 'Re-run `notre packs install coding-default --yes`.', 'a pipe cannot be asked')
        const packArgs = ['packs', 'install', 'coding-default', '--yes']
        const pack = yield* notre(...packArgs)
        assert.isTrue(pack.success, pack.output)
        assert.include(pack.stdout, 'configured checkpoints')
        yield* record('packs-install', packArgs, pack)

        const unconfirmed = yield* notre('plugins', 'remove', 'greeter')
        assert.include(unconfirmed.failure?.hint, '--yes')
        const removeArgs = ['plugins', 'remove', 'greeter', '--yes']
        const removed = yield* notre(...removeArgs)
        assert.include(removed.stdout, 'removed greeter')
        assert.include(removed.stdout, '-greeter')
        yield* record('plugins-remove', removeArgs, removed)
      }).pipe(Effect.provide(NodeServices.layer)),
    // About twenty full CLI boots (every capability plus the plugin host), each importing plugin modules from disk.
    120_000,
  )
})

describe('notre plugins list on a pipe', () => {
  /**
   * One row: the glyph, the id, where the plugin comes from, its version, the state in words and, when the frame leaves
   * room for it, what the plugin does.
   */
  const row = /^[●·○✕◌] (\S+) +(\S+) +(\S+) +(enabled|disabled|settings only|failed|pending)(?: .*)?$/u
  /** A continuation line belongs to the row above it: a requirement, a diagnostic or the setup step left to run. */
  const continuation = /^ {4}\S/u

  it.live(
    'every row fits 80 columns, says its state in words and keeps the plugin id whole, while --json keeps every field',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const listed = yield* notre('plugins', 'list')
        assert.isTrue(listed.success, listed.output)
        const lines = listed.stdout.split('\n').filter(line => line !== '')
        const rows = lines.filter(line => !continuation.test(line))
        assert.isAtLeast(rows.length, 10, `the built-ins list: ${listed.stdout}`)
        for (const line of rows) {
          assert.isAtMost(line.length, 80, `a row fits a pipe's 80 columns: ${line}`)
          assert.match(line, row, `a row names its state in words: ${line}`)
        }
        assert.match(listed.stdout, /^○ tracing +builtin +\S+ +disabled(?: |$)/mu, `tracing is off by default: ${listed.stdout}`)
        // The row says what the plugin does, cut to the room left and marked with `…`: the rest is `notre plugins info`.
        assert.match(listed.stdout, /enabled .+…$/mu, `a description wider than the row is cut: ${listed.stdout}`)

        // Nothing a row leaves out is lost to a script: the id is whole in both, and the description a row cuts is
        // whole in `--json`, which is the read the row came from.
        const json = JSON.parse((yield* notre('--json', 'plugins', 'list')).stdout)
        const byId = new Map(json.map((plugin: { readonly id: string; readonly description: string; readonly source: string }) => [plugin.id, plugin]))
        for (const line of rows) {
          const id = row.exec(line)?.[1] ?? ''
          assert.isTrue(byId.has(id), `the row names a plugin the JSON lists: ${line}`)
        }
        const longest = json.reduce((best: { readonly description: string }, plugin: { readonly description: string }) =>
          plugin.description.length > best.description.length ? plugin : best,
        )
        assert.isAbove(longest.description.length, 80, 'a description longer than a row stays whole in JSON')
        assert.match(longest.id, /^\S+$/u)

        // The state word is the switch, and a switch that changed nothing says so instead of reading like a change.
        const enabled = yield* notre('plugins', 'enable', 'tracing')
        assert.isTrue(enabled.success, enabled.output)
        assert.include(enabled.stdout, '+tracing')
        assert.match((yield* notre('plugins', 'list')).stdout, /^● tracing +builtin +\S+ +enabled(?: |$)/mu)

        const again = yield* notre('plugins', 'enable', 'tracing')
        assert.isTrue(again.success, again.output)
        assert.include(again.stdout, 'no plugin changed', 'a no-op reads as one')
        const againJson = JSON.parse((yield* notre('--json', 'plugins', 'enable', 'tracing')).stdout)
        assert.deepStrictEqual(againJson.generation.added, [], 'and reports an empty generation to a script')
        assert.deepStrictEqual(againJson.generation.removed, [])

        const disabled = yield* notre('plugins', 'disable', 'tracing')
        assert.isTrue(disabled.success, disabled.output)
        assert.include(disabled.stdout, '-tracing')
        assert.match((yield* notre('plugins', 'list')).stdout, /^○ tracing +builtin +\S+ +disabled(?: |$)/mu)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Seven in-process boots of the full CLI profile on one scratch home.
    120_000,
  )
})

describe('notre plugins enable agent-runtimes', () => {
  /**
   * The one step setup tells a subscription user to run: `notre plugins enable agent-runtimes`. It used to leave the
   * generation invalid for every command that boots plugins with a narrow capability list, so `notre status`,
   * `notre threads list` and `notre runs show` exited 5 with GenerationRejected and no cause printed.
   */
  it.live(
    'the commands that boot the plugin set keep working, and the agents the runtimes add are listed',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const enabled = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['plugins', 'enable', 'agent-runtimes'] })
        assert.isTrue(enabled.success, enabled.output)
        // The builtins are a count in the block a person reads: `--verbose` is where the names are.
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['status', '--verbose'] })
        assert.isTrue(status.success, status.output)
        assert.include(status.stdout, 'agent-runtimes')
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['agents', 'list'] })
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'codex')
        const threads = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })
        assert.isTrue(threads.success, threads.output)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // A fresh home boots SQLite and the capability set the runtimes imply.
    60_000,
  )
})
