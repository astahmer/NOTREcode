import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Schema, type Scope } from 'effect'
import { mistypedCommand } from '../src/obvious-command.ts'
import { runMainIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const paths = [['serve'], ['server'], ['setup'], ['threads'], ['threads', 'list'], ['threads', 'create']] as const

describe('a mistyped command', () => {
  it('is the word closest to a command path, at any depth', () => {
    assert.deepInclude(mistypedCommand({ words: ['seerve'], paths }), { word: 'seerve', suggestion: 'serve' })
    assert.deepInclude(mistypedCommand({ words: ['threds', 'list'], paths }), { word: 'threds', suggestion: 'threads' })
    assert.deepInclude(mistypedCommand({ words: ['threads', 'lst'], paths }), { word: 'lst', suggestion: 'threads list' })
  })

  it('is not a known command, a quoted prompt, or an operation id after a verb', () => {
    assert.isUndefined(mistypedCommand({ words: ['threads', 'list'], paths }))
    // A two-letter word may be a generated alias (`ps`) the hand-written table cannot know.
    assert.isUndefined(mistypedCommand({ words: ['ps'], paths: [['ops']] }))
    // A quoted sentence is one positional with spaces: a prompt, never a command.
    assert.isUndefined(mistypedCommand({ words: ['fix the test'], paths }))
    // `threads.list` is a positional after `ops run`: nothing is a command word below that path.
    assert.isUndefined(mistypedCommand({ words: ['ops', 'run', 'threads.list'], paths }))
  })

  it('suggests a unique prefix, and falls back to edit distance when a prefix is shared', () => {
    assert.deepInclude(mistypedCommand({ words: ['serv'], paths: [['serve'], ['server'], ['setup']] }), { suggestion: 'serve' })
    assert.deepInclude(mistypedCommand({ words: ['setu'], paths: [['serve'], ['server'], ['setup']] }), { suggestion: 'setup' })
    assert.deepInclude(mistypedCommand({ words: ['threads', 'lst'], paths: [['threads'], ['threads', 'list'], ['threads', 'create']] }), {
      suggestion: 'threads list',
    })
    assert.isUndefined(mistypedCommand({ words: ['zzz'], paths: [['list']] }))
  })
})

describe('notre refuses an obvious command typo before booting', () => {
  live(
    'prints the suggestion and exits 2, writing neither a thread nor anything into the home',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const before = yield* fs.readDirectory(dirs.home)
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['seerve'], terminal: true })
        assert.strictEqual(result.exitCode, 2)
        assert.include(result.stderr, 'unknown command "seerve"')
        assert.include(result.stderr, 'Did you mean notre serve?')
        assert.include(result.stderr, 'notre -p "seerve"', 'the hint names the headless form')
        assert.include(result.stderr, 'notre chat "seerve"', 'the hint names the thread form')
        // Booted no runtime: no manifest cache, SQLite, plugin directory or thread was written.
        assert.deepStrictEqual(yield* fs.readDirectory(dirs.home), before)
        yield* recordOutput({ directory: 'apps/cli/artifacts', name: 'unknown-command', command: 'notre seerve', text: result.output, replace: [] })
      }),
    10_000,
  )

  live(
    'refuses a mistyped group subcommand the same way',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threds', 'list'], terminal: true })
        assert.strictEqual(result.exitCode, 2)
        assert.include(result.stderr, 'unknown command "threds"')
        assert.include(result.stderr, 'Did you mean notre threads?')
      }),
    10_000,
  )

  live(
    'refuses a word no command has when more words follow or --help asks for that command, instead of parsing a turn',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // A plugin command nobody installed: the words after it are not positionals of the root command, and its second
        // word is not a subcommand of anything.
        const words = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['hello', 'greet', 'Ada'], terminal: true })
        assert.strictEqual(words.exitCode, 2)
        assert.include(words.stderr, 'unknown command "hello"')
        assert.include(words.stderr, 'notre plugins list', 'the hint says how a plugin command appears')
        // --help asks for that command's help: the root's help is not an answer.
        const help = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['hello', '--help'], terminal: true })
        assert.strictEqual(help.exitCode, 2)
        assert.include(help.stderr, 'unknown command "hello"')
        assert.notInclude(help.stdout, 'USAGE', 'the root help never stands in for a missing command')
        // Neither refusal started a turn: a word nobody answers with stays a usage error, never a thread, and a group's
        // own verbs keep working in the same home.
        const threads = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '--json'], terminal: true })
        assert.strictEqual(threads.exitCode, 0, threads.output)
        assert.deepStrictEqual(
          Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Unknown) })))(threads.stdout).threads,
          [],
        )
      }),
    20_000,
  )

  live(
    'runs a known command with its argument, instead of naming that argument an unknown command',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // `notre context <threadId>`: the root word names the command, so the word after it is that command's argument.
        const result = yield* runMainIn({
          home: dirs.home,
          project: dirs.project,
          args: ['context', '00000000-0000-4000-8000-000000000000'],
          terminal: true,
        })
        assert.notInclude(result.stderr, 'unknown command')
      }),
    20_000,
  )
})
