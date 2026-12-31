import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { runCliIn, runMainIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * QA 2026-11-28, M4: `notre hello greet Ada` on a disabled plugin answered `unknown command "hello"` with a line about
 * plugin commands in general, and a plugin whose file failed to load answered `hello.greet: UnknownOperation` with
 * `Run notre ops`. Neither named the plugin, and neither said how to get it back.
 */

const manifest = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'greeter',
    name: 'Greeter',
    description: 'Greets people.',
    version: '1.0.0',
    entry: 'src/greeter.ts',
    capabilities: { operations: ['greeter.greet'] },
  }),
  'src/greeter.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'

const greet = defineOperation({
  id: 'greeter.greet',
  kind: 'query',
  description: 'Greets someone.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ text: Schema.String }),
})

export default definePlugin({
  id: 'greeter',
  version: '1.0.0',
  operations: [greet],
  setup: Effect.succeed([
    contribute(greet).impl({ name: 'greeter', run: input => Effect.succeed({ text: \`Hello \${input.name}\` }) }),
    exposeTools({ name: 'greeter', entries: [{ _tag: 'Tool', operation: 'greeter.greet', cli: { positional: ['name'] }, render: { _tag: 'Text', lines: ['{text}'] } }] }),
  ]),
})
`,
} as const

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

/** A plugin source directory inside this package, so its imports resolve the way an installed one's do. */
const writeSource = (source: string, overrides: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const [name, text] of Object.entries({ ...manifest, ...overrides })) {
      yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
      yield* fs.writeFileString(path.join(source, name), text)
    }
  })

describe('a plugin command whose plugin is not serving', () => {
  live(
    'a disabled plugin names itself and the command that enables it, instead of "unknown command"',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'greeter-source')
        yield* writeSource(source)
        const installed = yield* notre(dirs, ['plugins', 'install', source, '--disabled', '--grant', 'trusted', '--yes'])
        assert.isTrue(installed.success, installed.output)

        const refused = yield* notre(dirs, ['greeter', 'greet', 'Ada'])
        assert.isFalse(refused.success, refused.output)
        assert.strictEqual(refused.exitCode, 2, 'a usage failure, as every unknown command is')
        assert.include(refused.failure?.message ?? '', 'greeter plugin is disabled')
        assert.include(refused.failure?.hint ?? '', 'notre plugins enable greeter')
        assert.include(refused.failure?.hint ?? '', 'notre plugins update greeter', 'and how to reinstall it when enabling does not help')
        assert.notInclude(refused.failure?.message ?? '', 'Unexpected positional arguments')
      }),
    120_000,
  )

  live(
    'a plugin whose file fails to load points at plugins history and plugins update',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'greeter-source')
        yield* writeSource(source)
        const installed = yield* notre(dirs, ['plugins', 'install', source, '--grant', 'trusted', '--yes'])
        assert.isTrue(installed.success, installed.output)

        // The installed entry throws on import: the next generation cannot serve greeter.greet, and the command table
        // still lists it (the cached manifest), so the call reaches the kernel and resolves nothing.
        const fs = yield* FileSystem.FileSystem
        yield* fs.writeFileString(path.join(dirs.home, 'plugins', 'greeter', 'greeter.plugin.ts'), 'throw new Error("broken on purpose")\n')

        const refused = yield* notre(dirs, ['greeter', 'greet', 'Ada'])
        assert.isFalse(refused.success, refused.output)
        assert.include(refused.failure?.message ?? '', 'greeter.greet: UnknownOperation')
        assert.include(refused.failure?.hint ?? '', 'notre plugins history')
        assert.include(refused.failure?.hint ?? '', 'notre plugins update greeter')
      }),
    120_000,
  )
})

/**
 * QA M4, the same dead end for the built-ins this build ships off (`tracing`, `codemode`, `spaces`…) and for a switch a
 * config records (`plugins disable ai-accounts`). None of these words is a misspelling: each is a command a person
 * expected, whose plugin this installation has off. The refusal names the plugin, says it is off and gives the one
 * command that turns it on — before the typo guess, the parser's `UnknownSubcommand` or an operation's near-miss list.
 */
describe('a built-in plugin that is off', () => {
  live(
    'a config switch that turned a built-in off answers as that plugin, not as a phantom group (M4)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const disabled = yield* notre(dirs, ['plugins', 'disable', 'ai-accounts'])
        assert.isTrue(disabled.success, disabled.output)

        // `accounts` is not a plugin id: `ai-accounts` is. The word is the group its operations are exposed under.
        const refused = yield* notre(dirs, ['accounts', 'list'])
        assert.isFalse(refused.success, refused.output)
        assert.strictEqual(refused.exitCode, 2, 'a usage failure, as every unknown command is')
        assert.strictEqual(refused.failure?.code, 'unknown_command')
        assert.include(refused.failure?.message ?? '', 'the ai-accounts plugin is built in and disabled')
        assert.include(refused.failure?.message ?? '', 'notre accounts list is not a command')
        assert.include(refused.failure?.hint ?? '', 'notre plugins enable ai-accounts')
        assert.notInclude(refused.failure?.message ?? '', 'Did you mean', 'a command a person turned off is not a typo')
      }),
    120_000,
  )

  live(
    'a built-in left out because a plugin it requires is off names that plugin (q7m2xk4d)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Turned off by hand, as an import or an edit does: `plugins disable threads` would refuse while inbox needs it.
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { threads: { enabled: false } } } }))
        const refused = yield* notre(dirs, ['inbox', 'list'])
        assert.isFalse(refused.success, refused.output)
        assert.strictEqual(refused.exitCode, 2, 'a usage failure, as every unknown command is')
        assert.strictEqual(refused.failure?.code, 'unknown_command')
        assert.include(refused.failure?.message ?? '', 'the inbox plugin is built in and off because the threads plugin it requires is disabled')
        assert.include(refused.failure?.message ?? '', 'notre inbox list is not a command')
        assert.include(refused.failure?.hint ?? '', 'notre plugins enable threads')
        assert.notInclude(refused.failure?.message ?? '', 'unknown command "inbox"')
      }),
    120_000,
  )

  live(
    'a group whose plugin ships off names it, and `notre help <group>` answers the same way (M4)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // `traces` is a declared group summary whose commands belong to the `tracing` plugin, off by default.
        for (const args of [
          ['traces', 'list'],
          ['help', 'traces'],
        ]) {
          const refused = yield* notre(dirs, args)
          assert.isFalse(refused.success, refused.output)
          assert.strictEqual(refused.exitCode, 2, `notre ${args.join(' ')} is a usage failure`)
          assert.strictEqual(refused.failure?.code, 'unknown_command')
          assert.include(refused.failure?.message ?? '', 'the tracing plugin is built in and disabled')
          assert.include(refused.failure?.message ?? '', 'notre traces is not a command')
          assert.include(refused.failure?.hint ?? '', 'notre plugins enable tracing')
          assert.notInclude(refused.stderr, 'USAGE', 'the root help is not an answer about a group')
        }
      }),
    120_000,
  )

  live(
    "an off built-in's command names the plugin that serves it, beside another plugin's group (M4)",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // `code` is code-intel's group and stays a real command; `notre traces` is tracing's, off by default.
        const served = yield* notre(dirs, ['code', '--help'])
        assert.isTrue(served.success, served.output)
        assert.include(served.stdout, 'notre code', 'the group another plugin serves keeps its help')

        const refused = yield* notre(dirs, ['traces', 'list'])
        assert.isFalse(refused.success, refused.output)
        assert.strictEqual(refused.exitCode, 2, 'a usage failure, as every unknown command is')
        assert.strictEqual(refused.failure?.code, 'unknown_command')
        assert.include(refused.failure?.message ?? '', 'the tracing plugin is built in and disabled')
        assert.include(refused.failure?.message ?? '', 'notre traces is not a command')
        assert.include(refused.failure?.hint ?? '', 'notre plugins enable tracing')
        assert.notInclude(refused.failure?.message ?? '', 'Unknown subcommand')
      }),
    120_000,
  )

  live(
    'a hand-written command group whose plugin is off names the plugin, not the operation id it calls',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // `notre drop`, `notre drop list`, `notre drop targets` and `notre drop send <target>` are hand-written commands in
        // `cli.ts` whose handlers call `drop.*`: the table lists them whatever this installation enabled, so the guard
        // answered nothing and the boot reported `drop.list: UnknownOperation — drop.list is not registered in this
        // generation`. A misspelt verb below the group (`notre drop lsit`) stays the parser's, which names the verb meant.
        for (const args of [['drop'], ['drop', 'list'], ['drop', 'targets'], ['drop', 'send', 'someone']]) {
          const refused = yield* notre(dirs, args)
          assert.isFalse(refused.success, refused.output)
          assert.strictEqual(refused.exitCode, 2, `notre ${args.join(' ')} is a usage failure, as every off plugin's is`)
          assert.strictEqual(refused.failure?.code, 'unknown_command')
          assert.include(refused.failure?.message ?? '', 'the drop plugin is built in and disabled')
          assert.include(refused.failure?.message ?? '', 'notre drop is not a command')
          assert.include(refused.failure?.hint ?? '', 'notre plugins enable drop')
          assert.include(refused.failure?.hint ?? '', 'notre plugins info drop')
          assert.notInclude(refused.failure?.message ?? '', 'UnknownOperation', 'the kernel kind is not a person’s answer')
          assert.notInclude(refused.failure?.message ?? '', 'generation')
        }
        // Each answer came from the config files and this build's declarations: nothing booted, so no database exists.
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'data')), 'a command of a plugin that is off boots nothing')
        // The same for every plugin a default installation leaves off, whichever command of it was typed. A contributed
        // command's own module still answers, with nothing booted: the relay says what pairing needs in its own words, a
        // module with nothing of its own to say gets the refusal above.
        for (const [args, plugin, said] of [
          [['devices', 'list'], 'relay', 'the relay is not enabled in this installation'],
          [['relay', 'status'], 'relay', 'the relay is not enabled in this installation'],
          [['portals', 'attach', 'notre-portal:x'], 'portals', 'the portals plugin is built in and disabled'],
        ] as const) {
          const refused = yield* notre(dirs, args)
          assert.isFalse(refused.success, `notre ${args.join(' ')}: ${refused.output}`)
          assert.include(refused.failure?.message ?? '', said, `notre ${args.join(' ')}: ${refused.output}`)
          assert.include(refused.failure?.hint ?? '', `notre plugins enable ${plugin}`)
        }
        assert.isFalse(yield* fs.exists(path.join(dirs.home, 'data')), 'still nothing booted')

        // The `--json` envelope keeps its shape, with the same code, message and hint.
        const json = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['drop', 'list', '--json'] })
        assert.strictEqual(json.exitCode, 2)
        const envelope = Schema.decodeUnknownSync(
          Schema.Struct({
            schemaVersion: Schema.Number,
            ok: Schema.Boolean,
            error: Schema.Struct({ code: Schema.String, message: Schema.String, hint: Schema.String }),
          }),
        )(JSON.parse(json.stderr))
        assert.strictEqual(envelope.schemaVersion, 1)
        assert.strictEqual(envelope.ok, false)
        assert.strictEqual(envelope.error.code, 'unknown_command')
        assert.include(envelope.error.message, 'the drop plugin is built in and disabled')
        assert.include(envelope.error.hint, 'notre plugins enable drop')

        // A command the plugin's own package contributes keeps its own answer (`notre budgets` explains how to define one).
        const budgets = yield* notre(dirs, ['budgets'])
        assert.include(budgets.failure?.hint ?? '', 'notre budgets set')
      }),
    120_000,
  )

  live(
    'a generated verb below a hand-written group names the plugin that is off, and a misspelt one stays a typo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeFile(`${dirs.home}/config.json`, JSON.stringify({ plugins: { builtin: { threads: { enabled: false } } } }))
        // `threads show` is written by hand, `threads list` comes from the operation: with the plugin off the second was
        // in no table and the group's parser answered `Unknown subcommand "list"`.
        const refused = yield* notre(dirs, ['threads', 'list'])
        assert.isFalse(refused.success, refused.output)
        assert.strictEqual(refused.exitCode, 2)
        assert.include(refused.failure?.message ?? '', 'the threads plugin is built in and disabled', refused.output)
        assert.include(refused.failure?.message ?? '', 'notre threads list is not a command')
        assert.include(refused.failure?.hint ?? '', 'notre plugins enable threads')

        const typo = yield* notre(dirs, ['threads', 'lsit'])
        assert.isFalse(typo.success, typo.output)
        assert.include(typo.failure?.message ?? '', 'lsit')
        assert.notInclude(typo.failure?.message ?? '', 'is built in and disabled')
      }),
    120_000,
  )

  live(
    'an off plugin operation is described as that plugin, not only as a near-miss id (M4)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const refused = yield* notre(dirs, ['ops', 'describe', 'traces.list'])
        assert.isFalse(refused.success, refused.output)
        assert.strictEqual(refused.exitCode, 4, 'a missing operation, as every unknown target is')
        assert.strictEqual(refused.failure?.code, 'not_found')
        const said = `${refused.failure?.message ?? ''}\n${refused.failure?.hint ?? ''}`
        assert.include(said, 'tracing')
        assert.include(said, 'notre plugins enable tracing')
        assert.include(said, 'notre ops list', 'and where to read the operations this installation does provide')
      }),
    120_000,
  )

  live(
    'a group word nothing serves names the next step, never the root help (M4)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // `layout` is a declared group summary with no operation behind it: no plugin owns the word, so no plugin is named.
        const refused = yield* notre(dirs, ['layout'])
        assert.isFalse(refused.success, refused.output)
        assert.strictEqual(refused.exitCode, 2)
        assert.include(refused.failure?.message ?? '', 'nothing in this build serves the layout group')
        assert.include(refused.failure?.hint ?? '', 'notre --help --all')
        assert.notInclude(refused.failure?.hint ?? '', 'notre plugins enable', 'no plugin claims the word, so none is named')
        assert.notInclude(refused.stderr, 'USAGE', 'the root help is not an answer about a group')
      }),
    120_000,
  )

  live(
    'a served command and a misspelt one keep what they say (M4)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const typo = yield* notre(dirs, ['thraeds'])
        assert.isFalse(typo.success, typo.output)
        assert.strictEqual(typo.exitCode, 2)
        // The typo guard refuses a swapped pair from the tables alone, so the hint is its own wording (`notre threads`),
        // the same one `notre seerve` gets; no runtime boots to answer a word one keystroke from a command.
        assert.include(typo.failure?.hint ?? '', 'Did you mean notre threads?')
        const grouped = yield* notre(dirs, ['runs', 'inspect', 'x'])
        assert.isFalse(grouped.success, grouped.output)
        assert.include(
          `${grouped.failure?.message ?? ''} ${grouped.failure?.hint ?? ''}`,
          'inspect',
          "a verb below a hand-written group stays that group's own answer",
        )
      }),
    120_000,
  )

  /**
   * QA K21, finding 2: a plugin whose file stopped loading answered `✕ greeter` and, two lines below,
   * `greeter is enabled but not serving` — then summed the list up as `0 of 1 enabled`, while `plugins info` read
   * `installation config: enabled true`. The count said the opposite of the config it was counting.
   */
  live(
    'a plugin configured on but not serving counts as enabled, and the summary names it (K21)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const source = path.join(dirs.root, 'greeter-source')
        yield* writeSource(source)
        const installed = yield* notre(dirs, ['plugins', 'install', source, '--grant', 'trusted', '--yes'])
        assert.isTrue(installed.success, installed.output)

        const fs = yield* FileSystem.FileSystem
        yield* fs.writeFileString(path.join(dirs.home, 'plugins', 'greeter', 'greeter.plugin.ts'), 'throw new Error("broken on purpose")\n')

        const listed = yield* notre(dirs, ['plugins', 'list', 'greeter'])
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.output, 'greeter is enabled but not serving', 'the row already said it is configured on')
        assert.include(listed.output, '1 of 1 enabled', 'a configured-on plugin is enabled even when its file does not load')
        assert.include(listed.output, '1 not serving', 'and the summary names the one that is not')
      }),
    120_000,
  )
})

describe('switches for commands', () => {
  for (const [id, args] of [
    ['acp', ['acp']],
    ['cli-chat', ['chat', 'hello']],
    ['cli-headless', ['-p', 'hello']],
    ['threads', ['threads', 'list']],
  ] as const)
    live(
      `turns off ${id} without losing status and names the way back`,
      () =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          yield* fs.writeFileString(`${dirs.home}/config.json`, JSON.stringify({ plugins: { builtin: { [id]: { enabled: false } } } }))
          const status = yield* notre(dirs, ['status', '--json'])
          assert.isTrue(status.success, status.failure?.message)
          const refused = yield* notre(dirs, args)
          assert.include(refused.failure?.hint ?? '', `notre plugins enable ${id}`)
          const back = yield* notre(dirs, ['plugins', 'enable', id])
          assert.isTrue(back.success, back.failure?.message)
        }),
      30_000,
    )

  live(
    'a misspelled switch cannot block status or become a plugin',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        yield* fs.writeFileString(`${dirs.home}/config.json`, JSON.stringify({ plugins: { builtin: { typoentry: { enabled: false } } } }))
        const status = yield* notre(dirs, ['status', '--json'])
        assert.isTrue(status.success, status.failure?.message)
        assert.isFalse((yield* notre(dirs, ['plugins', 'enable', 'typoentry'])).success)
      }),
    30_000,
  )
})
