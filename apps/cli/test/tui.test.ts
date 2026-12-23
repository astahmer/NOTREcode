import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

describe('notre tui and cli.defaultInterface', () => {
  it.live(
    '`notre tui` is a command with the TUI flags, and cli.defaultInterface is a validated setting',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const help = yield* notre('tui', '--help')
        assert.isTrue(help.success, help.output)
        for (const flag of ['--url', '--token-env', '--color', '--mouse', '--hot']) assert.include(help.stdout, flag)

        // `--hot` swaps this checkout's modules, which a server's own build cannot: the pair is refused, not half-honoured.
        const both = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['tui', '--hot', '--url', 'http://127.0.0.1:7340'],
          env: { NOTRECODE_TOKEN: 'test-token' },
        })
        assert.isFalse(both.success, '--hot with --url is refused')
        assert.include(both.failure?.message ?? '', '--hot', 'the refusal names the flag it cannot honour')
        assert.include(both.failure?.hint ?? '', '--url', 'the hint names the flag to drop')

        const set = yield* notre('config', 'set', 'cli.defaultInterface', 'tui')
        assert.isTrue(set.success, set.output)
        const read = yield* notre('config', 'get', 'cli.defaultInterface', '--json')
        assert.include(read.stdout, '"tui"')
        const invalid = yield* notre('config', 'set', 'cli.defaultInterface', 'gui')
        assert.isFalse(invalid.success)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Five in-process `notre` commands, each reading and writing the installation config.
    10_000,
  )

  it.live(
    'tui.mouse is on by default, a validated boolean, and `--no-mouse` overrides it per run',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const help = yield* notre('tui', '--help')
        assert.include(help.stdout, '--no-mouse')
        const mouseDefault = yield* notre('config', 'get', 'tui.mouse', '--json')
        assert.include(mouseDefault.stdout, 'true')
        const mouseOff = yield* notre('config', 'set', 'tui.mouse', 'false')
        assert.isTrue(mouseOff.success, mouseOff.output)
        const mouseRead = yield* notre('config', 'get', 'tui.mouse', '--json')
        assert.include(mouseRead.stdout, 'false')
        const mouseInvalid = yield* notre('config', 'set', 'tui.mouse', 'sometimes')
        assert.isFalse(mouseInvalid.success)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Five in-process `notre` commands, each reading and writing the installation config.
    10_000,
  )
})
