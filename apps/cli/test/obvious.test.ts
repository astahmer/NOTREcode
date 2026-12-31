import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CommandSpec } from 'effect/cli'
import { ConfigProvider, Effect, FileSystem, Option, Schema, type Scope } from 'effect'
import { cliTree } from '../src/cli.ts'
import { commandGroups, commandTable } from '../src/command-table.ts'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { exposedPlan } from '../src/exposed/plan.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { type Scratch, scratch, sharingScratch } from '@notrecode/cli-testing/scratch'

/**
 * The obvious-or-guided rule (AGENTS.md 11) for the `notre` command line: every command group answers when run bare, a
 * command that needs an argument shows what to pass, and a typo of a subcommand, a global flag or an operation id names
 * the command that was meant instead of a dead end.
 *
 * The cases of a block run side by side, so each one's time holds the others': up to 3 s each, 3 s for the whole file (M1, 2026-12-31).
 */

/** The eight commands a fuzz run must not execute: stdin servers, the REPL and the full-screen UI, and pairing helpers. */
const skipped = new Set(['acp', 'serve', 'repl', 'tui', 'worker', 'get-help', 'assist', 'join'])

/** The bare commands whose required arguments made them dead ends before the help fallback (audit F10). */
const needAnArgument = ['chat', 'wake', 'share', 'accept', 'tool', 'completions', 'context', 'mode', 'handoff', 'members', 'instructions']

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout = 60_000) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** What the binary prints: stdout and stderr, then the failure and hint `main` renders for it. */
const run = (dirs: Scratch, args: ReadonlyArray<string>) =>
  Effect.map(runCliIn({ home: dirs.home, project: dirs.project, args }), result => ({
    ...result,
    text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n`}`,
  }))

/** The command names under one help heading (`SUBCOMMANDS`, `GENERATED (exposed operations)`), in printed order. */
const section = (help: string, heading: string): ReadonlyArray<string> => {
  const lines = help.split('\n')
  const start = lines.findIndex(line => line.trim() === heading || line.trim() === `${heading}:`)
  if (start === -1) return []
  const names: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') continue
    const name = /^ {2}([a-z0-9][a-z0-9-]*)/u.exec(line)?.[1]
    if (name === undefined) break
    names.push(name)
  }
  return names
}

/** The generated commands from the manifest `--help` reads, so the positional rule is checked without running them all. */
const generatedPlan = (dirs: Scratch) =>
  Effect.gen(function* () {
    const operations = yield* exposedManifest.load({ mode: 'cached', boot: () => Effect.succeed([]) })

    return exposedPlan.commands({ operations })
  }).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project } }))),
  )

/** The input shape of one exposed operation: its required field names and the primitive type each declares. */
const InputShape = Schema.Struct({
  required: Schema.optionalKey(Schema.Array(Schema.String)),
  properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({ type: Schema.optionalKey(Schema.String) }))),
})

/** The one required string field that names what a command acts on: `id`, `thread`, `account`, `runId`, … */
const identifierOf = (input: Schema.Json): string | undefined => {
  const shape = Option.getOrUndefined(Schema.decodeUnknownOption(InputShape)(input))
  if (shape === undefined) return undefined
  const properties = shape.properties ?? {}
  const identifiers = (shape.required ?? []).filter(name => /^(?:id|thread|account|[a-z][A-Za-z]*Id)$/u.test(name) && properties[name]?.type === 'string')
  return identifiers.length === 1 ? identifiers[0] : undefined
}

interface HandWrittenTree {
  readonly names: ReadonlySet<string>
  readonly groups: ReadonlyArray<string>
}

/** One generated command boots once and writes the manifest; every later `--help` reads it without a boot. */
const warmManifest = (dirs: Scratch) => run(dirs, ['health', 'list', '--json'])

/** The hand-written tree as the parser sees it: its top-level names, and those with subcommands (the groups). */
const handWritten = (): HandWrittenTree => {
  const tree = cliTree.handWritten()
  const subcommands = Option.getOrUndefined(CommandSpec.resolve(tree, ['notre']))?.subcommands ?? []
  const isGroup = (name: string) => (Option.getOrUndefined(CommandSpec.resolve(tree, ['notre', name]))?.subcommands.length ?? 0) > 0
  return {
    names: new Set(subcommands.map(sub => sub.name)),
    groups: subcommands.map(sub => sub.name).filter(isGroup),
  }
}

/** The groups only exposure fills: `commandGroups` names no hand-written command claims, each listed under GENERATED. */
const generatedGroups = (hand: { readonly names: ReadonlySet<string> }) =>
  [...new Set(Object.keys(commandGroups).map(path => path.split(' ')[0] ?? ''))].filter(name => name.length > 0 && !hand.names.has(name) && !skipped.has(name))

describe.concurrent('a bare command group answers', () => {
  live('every group listed in --help answers, never with "unknown command"', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // A fresh home has no manifest: one generated command writes it, then `--help --all` lists it without booting.
      yield* warmManifest(dirs)
      const help = yield* run(dirs, ['--help', '--all'])
      assert.strictEqual(help.exitCode, 0, help.text)
      const hand = handWritten()
      const listed = section(help.stdout, 'GENERATED (exposed operations)')
      // A description-only group whose plugin is off on a fresh home (`layout`, `hooks`) is not listed yet: run the
      // ones help names, which is what a first-time reader tries.
      const exposed = generatedGroups(hand).filter(group => listed.includes(group))
      assert.isAbove(exposed.length, 5, 'the generated groups are still listed in --help')
      const groups = [...hand.groups, ...exposed].filter(group => !skipped.has(group))
      assert.isAbove(groups.length, 20, 'the group list covers the hand-written tree and the exposed one')
      for (const group of groups) {
        const bare = yield* run(dirs, [group])
        assert.isAbove(bare.text.trim().length, 0, `notre ${group} printed nothing`)
        assert.notInclude(bare.text, 'unknown command', `notre ${group} bare: ${bare.text}`)
        if (bare.failure?.code === 'missing_required') assert.include(bare.text, 'USAGE', `notre ${group} bare prints its help: ${bare.text}`)
      }
    }),
  )

  live('a bare command whose required argument is missing prints its help and exits 2', () =>
    Effect.gen(function* () {
      // `notre members` is one of them: a home that shares serves it.
      const dirs = yield* sharingScratch
      for (const command of needAnArgument) {
        const bare = yield* run(dirs, [command])
        assert.strictEqual(bare.exitCode, 2, `notre ${command} bare exits 2: ${bare.text}`)
        assert.include(bare.text, 'USAGE', `notre ${command} bare prints its help: ${bare.text}`)
      }
    }),
  )
})

describe.concurrent('a typo names what was meant', () => {
  // A home whose config names a plugin waits for its own table, and this is its first command: `mode` is one keystroke from
  // `models`, and only the shipped snapshot knows it is a command.
  live('a generated command is no typo in a home that never listed its commands', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(`${dirs.home}/config.json`, JSON.stringify({ plugins: { builtin: { presence: { enabled: true } } } }))
      const bare = yield* run(dirs, ['mode'])
      assert.notInclude(bare.text, 'unknown command')
      assert.include(bare.text, 'USAGE', bare.text)
    }),
  )

  live('a near-miss subcommand lists the subcommand it meant', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const hand = handWritten()
      const groups = [...hand.groups, ...generatedGroups(hand)].filter(group => !skipped.has(group))
      let checked = 0
      for (const group of groups) {
        const groupHelp = yield* run(dirs, [group, '--help'])
        if (!section(groupHelp.stdout, 'SUBCOMMANDS').includes('list')) continue
        const typo = yield* run(dirs, [group, 'lsit'])
        assert.include(typo.text, 'Did you mean', `notre ${group} lsit suggests one: ${typo.text}`)
        assert.include(typo.text, 'list', `notre ${group} lsit lists the word it meant: ${typo.text}`)
        checked += 1
      }
      assert.isAbove(checked, 3, 'some group has a `list` subcommand to mistype')
    }),
  )

  live('a mistyped global flag names the flag it meant', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const typo = yield* run(dirs, ['status', '--jsno'])
      assert.strictEqual(typo.exitCode, 2, typo.text)
      assert.include(typo.text, 'Did you mean --json?', `notre status --jsno: ${typo.text}`)
    }),
  )

  live('an unknown subcommand answers the same with --help and without it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // `agents add` names no verb under `agents`: the line without the flag names the word, its group and the exit code.
      const without = yield* run(dirs, ['agents', 'add'])
      const withHelp = yield* run(dirs, ['agents', 'add', '--help'])
      assert.isAbove(without.exitCode, 0, `notre agents add: ${without.text}`)
      assert.include(without.failure?.message ?? '', 'add', `notre agents add: ${without.text}`)
      // `--help` was answered before the parser reported the word, so the group's help printed and the exit code was 0.
      assert.strictEqual(withHelp.stdout.trim(), '', `notre agents add --help printed help: ${withHelp.text}`)
      assert.strictEqual(withHelp.exitCode, without.exitCode, `notre agents add --help: ${withHelp.text}`)
      assert.strictEqual(withHelp.failure?.message, without.failure?.message)
      assert.strictEqual(withHelp.failure?.hint, without.failure?.hint)
      // A near-miss keeps the did-you-mean list the parser builds from the group's real subcommands.
      const nearMiss = yield* run(dirs, ['agents', 'lst'])
      const nearMissHelp = yield* run(dirs, ['agents', 'lst', '--help'])
      assert.include(nearMissHelp.text, 'Did you mean', `notre agents lst --help: ${nearMissHelp.text}`)
      assert.strictEqual(nearMissHelp.failure?.message, nearMiss.failure?.message, `notre agents lst --help: ${nearMissHelp.text}`)
      assert.strictEqual(nearMissHelp.exitCode, nearMiss.exitCode, `notre agents lst --help: ${nearMissHelp.text}`)
    }),
  )

  // `--help` is dropped for a mistyped subcommand, so the parser reports the word. A command no help lists (`server run`)
  // and an argument in the place of a subcommand (`context <thread-id>`) are no typo: without the flag the command ran.
  live('--help never runs a hidden command or a group that takes an argument', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const tree = cliTree.make({ commands: yield* generatedPlan(dirs) })
      const takingArgument = (path: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => {
        const spec = Option.getOrUndefined(CommandSpec.resolve(tree, ['notre', ...path]))
        if (spec === undefined) return []
        const here = path.length > 0 && spec.subcommands.length > 0 && spec.arguments.length > 0 ? [path] : []
        return [...here, ...spec.subcommands.flatMap(sub => takingArgument([...path, sub.name]))]
      }
      const groups = takingArgument([])
      assert.includeDeepMembers([...groups], [['context'], ['agent', 'steer']])
      const hidden = commandTable.filter(entry => entry.hidden === true && entry.path !== '__complete').map(entry => entry.path.split(' '))
      assert.deepInclude(hidden, ['server', 'run'])
      for (const args of [...groups.map(path => [...path, 'no-such-thing']), ...hidden]) {
        const helped = yield* run(dirs, [...args, '--help'])
        assert.strictEqual(helped.exitCode, 0, `notre ${args.join(' ')} --help: ${helped.text}`)
        assert.include(helped.stdout, 'USAGE', `notre ${args.join(' ')} --help: ${helped.text}`)
      }
    }),
  )

  // A fresh home has no cached manifest, so help reads the shipped snapshot: a generated verb only the snapshot lists
  // (`threads list`) must still be recognized as a real subcommand and keep its `--help`, or the flag is stripped and
  // the command runs. A warm home hid this, because the cached table held the verb.
  live('a generated subcommand of a hand-written group keeps its --help on a fresh home', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const helped = yield* run(dirs, ['threads', 'list', '--help'])
      assert.strictEqual(helped.exitCode, 0, helped.text)
      assert.include(helped.stdout, 'USAGE', `notre threads list --help: ${helped.text}`)
      assert.include(helped.stdout, 'notre threads list', `notre threads list --help: ${helped.text}`)
      // The regression: the flag was stripped and the command ran, printing its output instead of its help.
      assert.notInclude(helped.stdout, '"next"', `notre threads list --help ran the command: ${helped.text}`)
      // A word that really names no subcommand is still judged below the same generated path: `--help` never prints the
      // group's help for it, and the parser names the word and suggests the verb (no boot, so not the pre-boot guard's
      // wording, which a run without the flag reaches).
      const unknown = yield* run(dirs, ['threads', 'lst', '--help'])
      assert.isAbove(unknown.exitCode, 0, `notre threads lst --help: ${unknown.text}`)
      assert.include(unknown.text, 'lst', `notre threads lst --help: ${unknown.text}`)
      assert.include(unknown.text, 'list', `notre threads lst --help: ${unknown.text}`)
      assert.notInclude(unknown.stdout, 'USAGE', `notre threads lst --help printed help: ${unknown.text}`)
      assert.strictEqual(helped.stderr.trim(), '', `notre threads list --help warned: ${helped.text}`)
    }),
  )

  live('an unknown operation names the operation it meant, from ops run and from notre tool', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fromOps = yield* run(dirs, ['ops', 'run', 'threads.lst'])
      assert.include(fromOps.text, 'threads.list', `notre ops run threads.lst: ${fromOps.text}`)
      const fromTool = yield* run(dirs, ['tool', 'threads.lst'])
      assert.include(fromTool.text, 'threads.list', `notre tool threads.lst: ${fromTool.text}`)
    }),
  )
})

describe.concurrent('a generated command takes the id it acts on as an argument', () => {
  live('the one required identifier a command acts on is also its positional argument', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* warmManifest(dirs)
      const help = yield* run(dirs, ['--help'])
      assert.strictEqual(help.exitCode, 0, help.text)
      const commands = yield* generatedPlan(dirs)
      assert.isAbove(commands.length, 100, 'the manifest lists the generated commands')
      let checked = 0
      for (const command of commands) {
        // An exposure that declares its own positionals keeps them: `envelopes create` takes the thread as a flag.
        if (command.exposed.cli?.positional !== undefined) continue
        const identifier = identifierOf(command.exposed.inputSchema)
        if (identifier === undefined) continue
        assert.deepStrictEqual(
          command.positionals.map(positional => positional.field.key.join('.')),
          [identifier],
          `notre ${command.path.join(' ')} takes <${identifier}>`,
        )
        checked += 1
      }
      assert.isAbove(checked, 20, 'the manifest exposes commands that act on one id')
    }),
  )

  live('notre accounts quota <account> reads the account positionally, and --account still works', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const positional = yield* run(dirs, ['accounts', 'quota', 'codex-default'])
      assert.notInclude(positional.text, 'Unexpected positional argument', positional.text)
      assert.include(positional.text, 'AccountNotFound', `notre accounts quota codex-default: ${positional.text}`)
      const flagged = yield* run(dirs, ['accounts', 'quota', '--account', 'codex-default'])
      assert.include(flagged.text, 'AccountNotFound', `notre accounts quota --account codex-default: ${flagged.text}`)
    }),
  )
})
