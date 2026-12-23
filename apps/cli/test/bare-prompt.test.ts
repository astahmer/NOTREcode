import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { runCliIn, runMainIn, startCli } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

/**
 * A word after `notre` is not a command (owner decision 2026-12-01): `notre "<prompt>"` started a turn, so a command an agent
 * guessed, or a person mistyped, created a thread and spent tokens. `cli.barePrompt` names the two behaviours — `explicit`
 * (the default) refuses the words and names the forms that do start a turn, `chat` is the old one — and a bare `notre` with
 * no words still opens the REPL/TUI this installation configured.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * The installation home as bytes: sorted `relative:hex`. A refusal that skipped the boot leaves it identical, which is what
 * "no runtime for a word that is not a command" means; the table a previous command wrote is what makes that judgment
 * possible, so a test warms it first.
 */
const snapshot = (directory: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const walk = (current: string): Effect.Effect<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> =>
      Effect.gen(function* () {
        const entries = (yield* fs.readDirectory(current)).sort()
        const parts = yield* Effect.forEach(
          entries,
          name => {
            const file = path.join(current, name)
            return Effect.flatMap(fs.stat(file), info =>
              info.type === 'Directory'
                ? walk(file)
                : Effect.map(fs.readFile(file), bytes => [
                    `${path.relative(directory, file)}:${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`,
                  ]),
            )
          },
          { concurrency: 'unbounded' },
        )

        return parts.flat()
      })
    return yield* walk(directory)
  })

/** The threads one home holds, as `notre threads list --json` prints them: the proof no turn started. */
const threadsOf = (options: { readonly home: string; readonly project: string }) =>
  Effect.gen(function* () {
    const listed = yield* runCliIn({ ...options, args: ['threads', 'list', '--json'], terminal: true })

    assert.isTrue(listed.success, listed.output)
    return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Unknown) })))(listed.stdout).threads
  })

describe('a bare prompt is not a command', () => {
  live(
    'refuses `notre some words` with the hint and the explicit forms, and starts no thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['fix', 'the', 'tests'], terminal: true })
        assert.strictEqual(result.exitCode, 2, `notre fix the tests is a usage error: ${result.output}`)
        assert.include(result.stderr, 'unknown command "fix"')
        assert.include(result.stderr, 'notre -p "fix the tests"', 'the hint names the headless form')
        assert.include(result.stderr, 'notre chat "fix the tests"', 'the hint names the thread form')
        assert.include(result.stderr, 'notre repl', 'the hint names the session form')
        assert.notInclude(result.stderr, 'notre -- fix the tests', 'the refused spelling is not offered back')
        assert.deepStrictEqual(yield* threadsOf(dirs), [], 'no thread was created')
      }),
    30_000,
  )

  live(
    'refuses a quoted prompt (`notre "…"`) on a terminal as in a pipe, booting nothing on a home whose table is current',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // One ordinary command first: it writes this project's command table, which is what judges a word before a boot.
        assert.isTrue((yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list'] })).success)
        const before = yield* snapshot(dirs.home)
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['fix the tests'], terminal: true })
        assert.strictEqual(result.exitCode, 2, `notre "fix the tests" is a usage error: ${result.output}`)
        assert.include(result.stderr, 'unknown command "fix the tests"')
        assert.include(result.stderr, 'notre chat "fix the tests"')
        assert.deepStrictEqual(yield* snapshot(dirs.home), before, 'the refusal booted no runtime')
        assert.deepStrictEqual(yield* threadsOf(dirs), [], 'no thread was created')
      }),
    30_000,
  )

  live(
    'with cli.barePrompt chat, a quoted prompt opens the REPL with it as the first message, as before',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scripted = yield* withScript(dirs, [{ text: ['Fixed the tests.'] }])
        const set = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', 'cli.barePrompt', 'chat'] })
        assert.isTrue(set.success, `notre config set cli.barePrompt chat: ${set.output}`)
        // The REPL keeps the terminal until Ctrl-D, so the turn is awaited by its first printed line and the session stopped.
        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['fix the tests'], env: scripted, terminal: true })
        const answer = yield* cli.nextLine
        assert.strictEqual(answer, 'Fixed the tests.')
        yield* cli.stop
        assert.strictEqual((yield* threadsOf(dirs)).length, 1, 'the turn created its thread')
      }),
    30_000,
  )
})

describe('notre --help names the explicit forms', () => {
  live(
    'prints `notre chat "<prompt>"`, `notre -p "<prompt>"` and `notre repl` instead of `notre "<prompt>"`',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const helped = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['--help'], terminal: true })
        assert.isTrue(helped.success, helped.output)
        assert.include(helped.stdout, 'notre -p "<prompt>"')
        assert.include(helped.stdout, 'notre chat "<prompt>"')
        assert.include(helped.stdout, 'notre repl')
        assert.notInclude(helped.stdout, 'notre "<prompt>"', 'the advertising of a bare prompt is gone')
      }),
    20_000,
  )
})

/** `cli.barePrompt` is a Schema-described setting, so `notre config` shows it with its two values and its default. */
describe('cli.barePrompt is a setting', () => {
  live(
    'reports explicit by default, refuses a third value, and reads back what it was set to',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const read = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'get', 'cli.barePrompt', '--json'] })
        assert.isTrue(read.success, read.output)
        assert.include(read.output, 'explicit', 'the default is explicit')
        const refused = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', 'cli.barePrompt', 'always'] })
        assert.strictEqual(refused.exitCode, 1, `a third value is refused: ${refused.output}`)
        assert.include(refused.stderr, '"explicit" | "chat"', 'the refusal names the two values it accepts')
        const set = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', 'cli.barePrompt', 'chat', '--json'] })
        assert.isTrue(set.success, set.output)
        const after = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'get', 'cli.barePrompt', '--json'] })
        assert.include(after.output, 'chat')
      }),
    30_000,
  )
})
