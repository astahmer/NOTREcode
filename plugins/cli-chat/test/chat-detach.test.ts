import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runMainIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre chat --detach "hello"` answered "Unrecognized flag: --detach in command notre chat … Did you mean this? --attach"
 * (CLI dogfood 2026-12-01, finding 4): the one-shot sentence existed only on the root command, so the subcommand sent
 * the reader to a flag that does something else.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

// The first in-process CLI boot in a worker loads the whole plugin graph through Vite (measured 4.3–8.5 s on a loaded
// machine); a parse error returns before any turn, so this covers a cold worker and leaves the command itself cheap.
const cold = 60_000

describe('chat --detach', () => {
  live(
    'answers with the one-shot form, not with --attach',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['chat', '--detach', 'hello'] })
        assert.strictEqual(result.exitCode, 2, result.output)
        assert.include(result.stderr, '--detach only applies to a one-shot prompt')
        assert.include(result.stderr, 'notre -p "<prompt>" --detach')
        assert.notInclude(result.stderr, '--attach')
        assert.include(result.stderr, 'error: ')
        // A turn `notre chat` starts goes to this home's serve when one runs (M47), so the hint no longer says it runs here.
        assert.notInclude(result.stderr, 'runs the turn in this process')
        assert.include(result.stderr, "`notre chat` has no --detach: a turn it starts goes to this home's `notre serve` when the owner runs one")
      }),
    cold,
  )

  live(
    'a mistyped flag still suggests the flag this command has',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['chat', '--atach', 'hello'] })
        assert.strictEqual(result.exitCode, 2, result.output)
        assert.include(result.stderr, '--attach')
      }),
    cold,
  )
})
