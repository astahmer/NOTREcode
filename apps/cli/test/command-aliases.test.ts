import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { aliasTableOf, commandAliases } from '../src/command-aliases.ts'
import { helpTiers } from '../src/help-tiers.ts'
import { builtinOperations } from '../src/exposed/builtin-operations.gen.ts'
import type { ExposedOperation } from '../src/exposed/manifest.ts'
import { manifestFile } from '../src/exposed/manifest-file.ts'
import { locate } from '../src/exposed/plugin-state.ts'
import { exposedPlan } from '../src/exposed/plan.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * jj-style shorthands: `notre t l` is `notre threads list`. Every alias is declared beside its command (the table for a
 * hand-written one, the manifest row for a plugin's, the group's own declaration for a generated command's verb) and the
 * table refuses a contradiction instead of picking a winner, so adding a sibling can never repoint an existing letter.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// A first call in a fresh home boots the runtime to build the exposed manifest: 5-6 s on an idle M4, more under load.
const bootsRuntime = 60_000

/** The watch cursor names the process that minted it; two CLI calls get two generations and print the same list. */
const withoutCursor = (text: string) => text.replace(/"since": "[^"]+"/gu, '"since": "<cursor>"')

const exposed = (operation: string): ExposedOperation => ({
  operation,
  kind: 'query',
  description: `${operation} does one thing. It reads only.`,
  readOnly: true,
  destructive: false,
  inputSchema: { type: 'object', properties: {} },
})

/** The `cli` block a fixture declares: its letters, and optionally the path and default its exposure asks for. */
interface ClaimedCli {
  aliases: ReadonlyArray<string>
  path?: Readonly<[string, ...string[]]>
  default?: boolean
}

/** One exposed operation with the `cli` block its plugin declared, and the origin that says who serves it. */
const claimed = (options: {
  readonly operation: string
  readonly path?: Readonly<[string, ...string[]]>
  readonly letters: ReadonlyArray<string>
  readonly default?: boolean
  readonly plugin?: string
  readonly kind?: 'builtin' | 'installed' | 'hot'
}): ExposedOperation => {
  const operation = exposed(options.operation)
  const cli: ClaimedCli = { aliases: options.letters.map(letter => letter) }
  if (options.path !== undefined) cli.path = options.path
  if (options.default !== undefined) cli.default = options.default
  if (options.plugin === undefined) return { ...operation, cli }
  return { ...operation, cli, origin: { plugin: options.plugin, kind: options.kind ?? 'installed' } }
}

const notre = (dirs: Scratch, args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

const complete = (dirs: Scratch, words: ReadonlyArray<string>) =>
  Effect.map(notre(dirs, ['__complete', '--', ...words]), result => result.stdout.split('\n').filter(line => line.length > 0))

describe('one alias table, built from declarations', () => {
  it('a letter two words at one level claim fails the build', () => {
    assert.throws(
      () =>
        aliasTableOf({
          paths: [['threads'], ['triggers']],
          declared: [
            { path: 'threads', alias: 't' },
            { path: 'triggers', alias: 't' },
          ],
          derived: [],
        }),
      /notre t would mean both notre (threads|triggers) and notre (threads|triggers)/u,
    )
  })

  it('a letter that spells a sibling command fails the build', () => {
    assert.throws(
      () => aliasTableOf({ paths: [['threads'], ['threads', 'l']], declared: [{ path: 'threads list', alias: 'l' }], derived: [] }),
      /a command of its own/u,
    )
  })

  it('a generated verb that would take a declared letter fails the build, so no letter silently changes meaning', () => {
    assert.throws(
      () =>
        aliasTableOf({
          paths: [['threads'], ['threads', 'list'], ['threads', 'show']],
          declared: [{ path: 'threads show', alias: 'l' }],
          derived: [{ path: 'threads list', alias: 'l' }],
        }),
      /would mean both/u,
    )
  })

  it('a generated verb takes its own first letter, and loses it when a sibling shares it', () => {
    const alone = exposedPlan.commands({ operations: [exposed('threads.list')] })
    assert.strictEqual(alone[0]?.alias, 'l')
    // `list` and `lint` both start with `l`: neither gets the letter, and the plan says so instead of picking one.
    const shared = [exposed('threads.list'), exposed('threads.lint')]
    assert.deepStrictEqual(
      exposedPlan.commands({ operations: shared }).map(command => command.alias),
      [undefined, undefined],
    )
    const withheld = exposedPlan.withheld({ operations: shared })
    assert.deepStrictEqual(
      withheld.map(each => [each.path, each.alias]),
      [
        ['threads list', 'l'],
        ['threads lint', 'l'],
      ],
    )
    assert.include(withheld[0]?.reason ?? '', 'first letter "l"')
  })

  it('the shipped table has no conflict: threads list is t l, and an argument is never expanded', () => {
    const commands = exposedPlan.commands({ operations: builtinOperations })
    const table = commandAliases.table({ generated: { commands } })
    for (const alias of commandAliases.declared) assert.match(alias.alias, /^[a-z]$/u)
    assert.strictEqual(table.of('threads'), 't')
    assert.strictEqual(table.of('threads list'), 'l')
    assert.strictEqual(table.shorthand('threads list'), 't l')
    assert.strictEqual(table.shorthand('threads remote list'), undefined)
    assert.deepStrictEqual(table.expand(['t', 'l']), ['threads', 'list'])
    assert.deepStrictEqual(table.expand(['t', 'l', '--limit', '3']), ['threads', 'list', '--limit', '3'])
    // A group word its default command's exposure claims (`inbox.list` declares `i`): `notre i` is `notre inbox`, which the
    // bare word already runs, and the claim rides with the manifest like any other letter.
    assert.strictEqual(table.of('inbox'), 'i')
    assert.deepStrictEqual(table.expand(['i']), ['inbox'])
    assert.deepStrictEqual(table.expand(['i', '--status', 'all']), ['inbox', '--status', 'all'])
    // A word that is no command word at its position ends the walk: it is that command's own argument.
    assert.deepStrictEqual(table.expand(['tool', 'threads.list']), ['tool', 'threads.list'])
  })
})

/**
 * The levels every start reads are a file, not a derivation: `node --run regen` resolves them once
 * (`tooling/regen/alias-levels.ts` → `command-aliases.gen.ts`) and a boot reads the table. The declarations stay the one
 * source — what they build and what the file holds are the same levels — and a plugin that adds a command or a letter
 * without regenerating is a red `regen --check`, never a table that quietly differs from the build.
 */
describe('the alias levels are written at build time, read at boot', () => {
  // Read while this module is evaluated, before any test in this file builds a table of its own.
  const derivationsAtImport = commandAliases.derivations.count

  it('the generated levels are exactly what the declarations build', async () => {
    const { declaredLevels } = await import('../src/command-aliases.gen.ts')
    assert.deepStrictEqual(declaredLevels, commandAliases.levelsOf({ paths: commandAliases.declaredPaths, declared: commandAliases.declaredAliases({}) }))
  })

  it('a command and its letter added without regenerating are a stale table: the check has something to fail on', async () => {
    const { declaredLevels } = await import('../src/command-aliases.gen.ts')
    const grown = commandAliases.levelsOf({
      paths: [...commandAliases.declaredPaths, ['toolbox', 'list']],
      declared: [...commandAliases.declaredAliases({}), { path: 'toolbox list', alias: 'l' }],
    })
    // A plugin's new group and its letter are in the declarations and not in the file: `regen --check` is red until the
    // table holds them, and green again once the generator has rewritten it.
    assert.isUndefined(declaredLevels.find(level => level.prefix === '')?.words.find(([word]) => word === 'toolbox'))
    assert.isUndefined(declaredLevels.find(level => level.prefix === 'toolbox'))
    assert.isTrue(grown.find(level => level.prefix === '')?.words.some(([word]) => word === 'toolbox'))
    assert.deepStrictEqual(grown.find(level => level.prefix === 'toolbox')?.words, [['list', 'l']])
    // The letters the file already held are unchanged: an added level never repoints a sibling's.
    assert.deepStrictEqual(
      grown.find(level => level.prefix === '')?.words.filter(([, alias]) => alias !== undefined),
      declaredLevels.find(level => level.prefix === '')?.words.filter(([, alias]) => alias !== undefined),
    )
  })

  it('importing the module derives no level: boot reads the table instead of building it', () => {
    assert.strictEqual(derivationsAtImport, 0)
    assert.isTrue(commandAliases.declared.length > 0)
    assert.isTrue(commandAliases.declaredOnly.children('').length > 0)
  })
})

describe('the shorthand a person types', () => {
  live(
    'notre t --help is notre threads --help, and shows the letter',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const aliased = yield* notre(dirs, ['t', '--help'])
        const spelled = yield* notre(dirs, ['threads', '--help'])
        assert.isTrue(aliased.success, aliased.output)
        assert.strictEqual(aliased.stdout, spelled.stdout)
        assert.include(aliased.stdout, 'list, l')
        assert.include(aliased.stdout, 'show, s')
        assert.notInclude(aliased.stderr, 'not loaded', 'an alias boots nothing')
      }),
    bootsRuntime,
  )

  live(
    'notre --help names each group’s letter beside its name',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const help = yield* notre(dirs, ['--help'])
        assert.isTrue(help.success, help.output)
        assert.include(help.stdout, 'threads (t)')
        assert.include(help.stdout, 'plugins (p)')
        assert.include(help.stdout, 'notre t l')
      }),
    bootsRuntime,
  )

  live(
    'completion offers the letters beside the words they abbreviate',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const top = yield* complete(dirs, [''])
        assert.include(top, 'threads')
        assert.include(top, 't')
        const threads = yield* complete(dirs, ['threads', ''])
        assert.include(threads, 'list')
        assert.include(threads, 'l')
      }),
    bootsRuntime,
  )

  live(
    'notre t l runs notre threads list',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const created = yield* notre(dirs, ['threads', 'new', 'aliased thread', '--json'])
        assert.isTrue(created.success, created.output)
        const listed = yield* notre(dirs, ['t', 'l', '--json'])
        assert.isTrue(listed.success, listed.output)
        assert.include(listed.stdout, 'aliased thread')
        const spelled = yield* notre(dirs, ['threads', 'list', '--json'])
        assert.strictEqual(withoutCursor(listed.stdout), withoutCursor(spelled.stdout))
        // A declared row's letter too: `notre t n` creates a thread, `notre t s` shows it.
        const another = yield* notre(dirs, ['t', 'n', 'second', '--json'])
        assert.isTrue(another.success, another.output)
        assert.include(another.stdout, 'second')
      }),
    bootsRuntime,
  )
})

/** `<home>/config.json` with just a `cli` section: what an installation writes by hand or with `notre config set`. */
const withCli = (dirs: Scratch, cli: { readonly aliases?: Readonly<Record<string, string | null | number>> }) =>
  Effect.gen(function* () {
    const { FileSystem, Path } = yield* Effect.promise(() => import('effect'))
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ cli }))
  })

describe('cli.aliases: this installation’s own letters', () => {
  it('repoints a letter, adds one, and reaches a verb inside a group', () => {
    const table = commandAliases.build({
      derived: [],
      config: { configured: { s: 'inbox', z: 'usage', 'threads.z': 'threads new' }, problem: undefined, barePrompt: 'explicit' },
    })
    // A repoint replaces the declared letter instead of adding a second one for that command.
    assert.deepStrictEqual(table.expand(['s']), ['inbox'])
    assert.strictEqual(table.of('status'), undefined)
    assert.deepStrictEqual(table.expand(['z']), ['usage'])
    // A scoped key answers only inside its group: `notre t z`, never `notre z`.
    assert.deepStrictEqual(table.expand(['t', 'z']), ['threads', 'new'])
    assert.deepStrictEqual(table.refused, [])
  })

  it('refuses what it cannot apply, in the words of the fix, instead of throwing', () => {
    const table = commandAliases.build({
      derived: [],
      config: {
        configured: { l: null, ops: 'status', z: 'threads list', 'nope.y': 'threads new', t: 'threads list' },
        problem: undefined,
        barePrompt: 'explicit',
      },
    })
    const refused = new Map(table.refused.map(each => [each.key, each.reason]))
    assert.match(refused.get('l') ?? '', /repointed, not removed/u)
    assert.match(refused.get('ops') ?? '', /one lower-case letter/u)
    assert.match(refused.get('z') ?? '', /answers under `threads`, so write this key as `threads\.z`/u)
    assert.match(refused.get('nope.y') ?? '', /not a command group/u)
    // Nothing was applied: the declared letters still mean what they meant.
    assert.strictEqual(table.of('status'), 's')
    assert.deepStrictEqual(table.expand(['t']), ['threads'])
  })

  live(
    'a running installation keeps the real names and honours the letters it configured',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* withCli(dirs, { aliases: { s: 'inbox' } })
        // `notre s` now reads the inbox…
        const repointed = yield* notre(dirs, ['s'])
        assert.include(repointed.stdout, 'unread')
        // …while `notre --help` still names the real commands, and says which letter now spells what.
        const help = yield* notre(dirs, ['--help'])
        assert.include(help.stdout, 'status')
        assert.include(help.stdout, 'threads (t)')
        assert.include(help.stdout, 'inbox (s)')
      }),
    bootsRuntime,
  )

  live(
    'a key that does not fit is reported on stderr and changes nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* withCli(dirs, { aliases: { ops: 'status' } })
        const result = yield* notre(dirs, ['status'])
        assert.isTrue(result.success, result.output)
        assert.include(result.stderr, 'the alias "ops" is ignored')
        const hinted = /Fix it with `notre ([^`]+)`/u.exec(result.stderr)?.[1]
        if (hinted === undefined) return assert.fail(`the warning names a command: ${result.stderr}`)
        const fixed = yield* notre(dirs, hinted.split(' '))
        assert.isTrue(fixed.success, `the hinted command runs: ${fixed.output}`)
      }),
    bootsRuntime,
  )

  live(
    'completion and `guide commands` list the configured letters beside the real names',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* withCli(dirs, { aliases: { 'threads.z': 'threads new' } })
        assert.include(yield* complete(dirs, ['t', '']), 'z')
        assert.include(yield* complete(dirs, ['t', '']), 'list')
        const guide = yield* notre(dirs, ['guide', 'commands', 'threads', '--json'])
        assert.include(guide.stdout, '"shorthand": "t z"')
      }),
    bootsRuntime,
  )

  live(
    '`config set` writes a key the alias table will refuse, instead of failing on it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // The table owns the rule (one letter, or a group and one), so a key that breaks it is refused by the table, in
        // the words that fix it. Refusing it here would give the same table two rules, and every command decodes this
        // section at boot: one typo in a key would stop `notre` from running at all.
        const written = yield* notre(dirs, ['config', 'set', 'cli.aliases', '{"tlxyz":"inbox"}'])
        assert.isTrue(written.success, written.output)
        const read = yield* notre(dirs, ['config', 'get', 'cli.aliases'])
        assert.isTrue(read.success, read.output)
        assert.include(read.stdout, 'tlxyz')
        // The key that fits is written as it always was: a group and one letter.
        const scoped = yield* notre(dirs, ['config', 'set', 'cli.aliases', '{"threads.z":"threads new"}'])
        assert.isTrue(scoped.success, scoped.output)
      }),
    bootsRuntime,
  )

  live(
    'one wrong key is said out loud and never costs the table its other letters',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* withCli(dirs, { aliases: { tlxyz: 'inbox', s: 'usage' } })
        // Read before any runtime boots (`--help`, completion, argv expansion): the letter that fits still works, and the
        // one the table cannot apply is named with its fix instead of being dropped without a word.
        const help = yield* notre(dirs, ['--help'])
        assert.isTrue(help.success, help.output)
        assert.include(help.stdout, 'usage (s)')
        assert.include(help.stderr, 'the alias "tlxyz" is ignored')
        assert.notInclude(help.stderr, 'not a table')
        // Completion reads the same table, so the letter that fits is offered beside the real name.
        assert.include(yield* complete(dirs, ['']), 's')
        // And a command that boots the runtime runs: a key the table refuses is a warning, never a config that stops `notre`.
        const ran = yield* notre(dirs, ['s'])
        assert.isTrue(ran.success, ran.output)
        assert.include(ran.stdout, 'no usage recorded yet')
        assert.include(ran.stderr, 'the alias "tlxyz" is ignored')
      }),
    bootsRuntime,
  )

  live(
    'a config.json whose cli.aliases is not a table runs the declared letters and says what to fix',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* withCli(dirs, { aliases: { s: 5 } })
        const result = yield* notre(dirs, ['--help'])
        assert.isTrue(result.success, result.output)
        assert.include(result.stderr, 'has a cli setting of the wrong shape')
        assert.include(result.stdout, 'threads (t)')
      }),
    bootsRuntime,
  )
})

describe('a plugin declares the letters its commands answer to', () => {
  // A third-party plugin's own group, two of them claiming the same letter: what `cli.aliases` settles.
  const notes = claimed({ operation: 'notes.list', path: ['notes', 'list'], letters: ['n'], default: true, plugin: 'notes' })
  const nectar = claimed({ operation: 'nectar.list', path: ['nectar', 'list'], letters: ['n'], default: true, plugin: 'nectar' })
  const clashing = [notes, nectar]

  live('an installed manifest claims its group without a default, until a second plugin claims the letter', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const config = ConfigProvider.layer(ConfigProvider.fromUnknown({ NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project }))
      const where = yield* locate.pipe(Effect.provide(config))
      assert.strictEqual(where.home, dirs.home)
      assert.strictEqual(where.project, dirs.project)
      yield* fs.makeDirectory(path.dirname(where.file), { recursive: true })
      const key = yield* manifestFile.signature(where).pipe(Effect.provide(config))
      const origin = { plugin: 'notes', kind: 'installed', cliGroupAliases: { notes: 'n', unrelated: 'z' } } as const
      const show = { ...claimed({ operation: 'notes.show', path: ['notes', 'show'], letters: ['v'] }), origin }
      const edit = { ...exposed('notes.edit'), origin }
      const cached = (operations: ReadonlyArray<ExposedOperation>) =>
        Effect.gen(function* () {
          const text = Schema.encodeSync(manifestFile.ManifestJson)({
            format: 13,
            project: dirs.project,
            key,
            generation: 'fixture',
            operations,
            contributors: {},
          })
          yield* fs.writeFileString(where.file, text)
          const read = yield* manifestFile.inspect.pipe(Effect.provide(config))
          assert.isTrue(read.fresh)
          assert.isFalse(read.fromSnapshot)
          const generated = { commands: exposedPlan.commands({ operations: read.operations }) }
          const aliases = commandAliases.table({ generated })
          const clashes = exposedPlan.aliasClashes({ operations: read.operations })

          return { aliases, help: helpTiers.render({ generated, aliases, clashes }), all: helpTiers.all({ entries: [], generated, gated: [] }) }
        })

      const single = yield* cached([show, edit])
      assert.deepStrictEqual(single.aliases.expand(['n']), ['notes'])
      assert.strictEqual(single.aliases.of('unrelated'), undefined)
      assert.deepStrictEqual(single.aliases.expand(['n', 'v', 'n', '--label', 'v']), ['notes', 'show', 'n', '--label', 'v'])
      assert.include(single.help, 'notes (n)')
      assert.include(single.all, '  notes show\n')
      assert.notInclude(single.all, '  n v\n')

      const both = yield* cached([show, edit, nectar])
      assert.deepStrictEqual(both.aliases.expand(['n', 'v']), ['n', 'v'])
      assert.deepStrictEqual(both.aliases.expand(['notes', 'v', '--help']), ['notes', 'show', '--help'])
      assert.include(both.help, '"n" is claimed by notes.show and nectar.list: neither runs it.')
      assert.notInclude(both.help, 'notes (n)')
    }),
  )

  live(
    'an installed plugin declares its group letter beside the group, independently of its child command',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The installed copy resolves the plugin API from this package's dependencies.
        const directory = path.join(import.meta.dirname, '..', '.runtime')
        yield* fs.makeDirectory(directory, { recursive: true })
        const root = yield* fs.makeTempDirectoryScoped({ directory, prefix: 'alias-' })
        const source = path.join(root, 'notes')
        const project = path.join(root, 'project')
        const home = path.join(root, 'home')
        yield* fs.makeDirectory(source)
        yield* fs.makeDirectory(project)
        yield* fs.writeFileString(
          path.join(source, 'notrecode.plugin.json'),
          JSON.stringify({
            id: 'notes',
            version: '1.0.0',
            entry: 'notes.ts',
            capabilities: { operations: ['notes.show'] },
            cliGroups: [{ path: ['notes'], summary: 'Read notes.', alias: 'n' }],
          }),
        )
        yield* fs.writeFileString(
          path.join(source, 'notes.ts'),
          `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'
const show = defineOperation({ id: 'notes.show', kind: 'query', description: 'Read a note.', input: Schema.Struct({ id: Schema.String }), output: Schema.String })
export default definePlugin({
  id: 'notes',
  version: '1.0.0',
  operations: [show],
  setup: Effect.succeed([
    contribute(show).impl({ name: 'show', run: input => Effect.succeed(input.id) }),
    exposeTools({ name: 'notes', entries: [{ _tag: 'Tool', operation: show.id, cli: { aliases: ['v'], positional: ['id'] } }] }),
  ]),
})
`,
        )
        const run = (...args: string[]) => runCliIn({ home, project, args })
        const installed = yield* run('plugins', 'install', source, '--grant', 'trusted')
        assert.isTrue(installed.success, installed.output)
        const refreshed = yield* run('ops', 'exposed', '--refresh')
        assert.isTrue(refreshed.success, refreshed.output)
        const help = yield* run('n', '--help')
        assert.isTrue(help.success, help.output)
        assert.include(help.stdout, 'notes')
        assert.include(help.stdout, 'show')
        const result = yield* run('n', 'v', 'n', '--json')
        assert.isTrue(result.success, result.output)
        assert.strictEqual(result.stdout.trim(), '"n"')
      }),
    bootsRuntime,
  )

  it('`notre i` runs inbox.list: the letter is declared on the exposure, not guessed from its word', () => {
    const inbox = claimed({ operation: 'inbox.list', path: ['inbox', 'list'], letters: ['i'], default: true, plugin: 'inbox', kind: 'builtin' })
    const [command] = exposedPlan.commands({ operations: [inbox] })
    assert.deepStrictEqual(command?.declared, [{ letter: 'i', at: ['inbox'] }])
    const table = commandAliases.build({ derived: exposedPlan.aliases({ operations: [inbox] }), paths: exposedPlan.paths([inbox]) })
    assert.strictEqual(table.of('inbox'), 'i')
    assert.deepStrictEqual(table.expand(['i', '--status', 'all']), ['inbox', '--status', 'all'])
    // The verb keeps the letter its own word derives too: `notre inbox l` is still `notre inbox list`.
    assert.strictEqual(command?.alias, 'l')
  })

  it('a plugin alias never shadows a built-in command', () => {
    // `s` is `notre status`: the built-in keeps it and the plugin's claim is reported, in the words of the fix.
    const shadowing = claimed({ operation: 'notes.list', path: ['notes', 'list'], letters: ['s'], default: true, plugin: 'notes' })
    const [command] = exposedPlan.commands({ operations: [shadowing] })
    assert.deepStrictEqual(command?.declared, [])
    assert.notStrictEqual(command?.alias, 's')
    const reported = exposedPlan.dropped({ operations: [shadowing] }).find(each => each.alias)
    assert.match(reported?.reason ?? '', /built-in command answers to "s"/u)
    assert.deepStrictEqual(
      exposedPlan.aliases({ operations: [shadowing] }).filter(each => each.alias === 's'),
      [],
    )
  })

  it('two plugins claiming one letter: neither gets it, and the clash names both operations', () => {
    assert.deepStrictEqual(
      exposedPlan.commands({ operations: clashing }).map(command => command.declared),
      [[], []],
    )
    assert.deepStrictEqual(
      exposedPlan.aliasClashes({ operations: clashing }).map(clash => [clash.letter, clash.claims.map(claim => claim.operation)]),
      [['n', ['notes.list', 'nectar.list']]],
    )
    assert.deepStrictEqual(
      exposedPlan.aliases({ operations: clashing }).filter(each => each.alias === 'n'),
      [],
    )
    // The verbs' own derived letters are unaffected: only the claim the two share is dropped.
    assert.isTrue(exposedPlan.commands({ operations: clashing }).some(command => command.alias === 'l'))
  })

  it('the user settles it with `cli.aliases`, naming the operation the letter runs', () => {
    const table = commandAliases.build({
      derived: exposedPlan.aliases({ operations: clashing }),
      paths: exposedPlan.paths(clashing),
      targets: exposedPlan.aliasTargets({ operations: clashing }),
      config: { configured: { n: 'notes.list' }, problem: undefined, barePrompt: 'explicit' },
    })
    assert.strictEqual(table.of('notes'), 'n')
    assert.deepStrictEqual(table.expand(['n']), ['notes'])
    assert.deepStrictEqual(table.refused, [])
  })

  it('help names the clash and the one command that settles it', () => {
    const rendered = helpTiers.render({
      generated: { commands: exposedPlan.commands({ operations: clashing }) },
      clashes: exposedPlan.aliasClashes({ operations: clashing }),
    })
    assert.include(rendered, 'ALIASES')
    assert.include(rendered, '"n" is claimed by notes.list and nectar.list: neither runs it.')
    assert.include(rendered, `notre config set cli.aliases '{"n":"notes.list"}'`)
  })

  it('an unknown operation in `cli.aliases` is refused in the words of the fix, not applied', () => {
    const table = commandAliases.build({
      derived: exposedPlan.aliases({ operations: clashing }),
      paths: exposedPlan.paths(clashing),
      targets: exposedPlan.aliasTargets({ operations: clashing }),
      config: { configured: { n: 'notes.missing' }, problem: undefined, barePrompt: 'explicit' },
    })
    assert.match(table.refused[0]?.reason ?? '', /is no command this installation exposes/u)
    assert.deepStrictEqual(table.expand(['n']), ['n'])
  })

  live(
    'notre i is notre inbox on a real installation, and the help names the letter',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const shortcut = yield* notre(dirs, ['i', '--json'])
        assert.isTrue(shortcut.success, shortcut.output)
        const spelled = yield* notre(dirs, ['inbox', '--json'])
        assert.isTrue(spelled.success, spelled.output)
        assert.strictEqual(shortcut.stdout, spelled.stdout)
        const help = yield* notre(dirs, ['--help'])
        assert.isTrue(help.success, help.output)
        assert.include(help.stdout, 'inbox (i)')
      }),
    bootsRuntime,
  )

  live(
    'a configured letter may name an operation: cli.aliases {"q": "inbox.list"} makes notre q the inbox',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* withCli(dirs, { aliases: { q: 'inbox.list' } })
        const configured = yield* notre(dirs, ['q', '--json'])
        assert.isTrue(configured.success, configured.output)
        const spelled = yield* notre(dirs, ['inbox', '--json'])
        assert.isTrue(spelled.success, spelled.output)
        assert.strictEqual(configured.stdout, spelled.stdout)
      }),
    bootsRuntime,
  )
})
