import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { runChild } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path } from 'effect'

/**
 * `NOTRECODE_BOOT_TRACE=1` is the only thing that makes a boot write its phase table, and it goes to stderr so a command's
 * stdout stays what it was. On a command that boots no runtime (`--help`) the table holds the boundaries and no plugin
 * row: the trace measures the boot, it does not add one.
 */
describe('the opt-in boot phase table', () => {
  it.live(
    'appears on stderr only with NOTRECODE_BOOT_TRACE=1',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-boot-trace-' })
          const dist = yield* cliBundle

          const home = path.join(scratch, 'home')
          const work = path.join(scratch, 'project')
          yield* fs.makeDirectory(home)
          yield* fs.makeDirectory(work)
          const notre = (args: ReadonlyArray<string>, extra: Record<string, string> = {}) =>
            runChild({
              command: 'node',
              args: [path.join(dist, 'notre.mjs'), ...args],
              cwd: work,
              env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: work, NOTRECODE_SHARED_SERVER: 'off', ...extra },
            })

          const quiet = yield* notre(['status'])
          assert.strictEqual(quiet.exitCode, 0, quiet.stderr)
          assert.notInclude(quiet.stderr, 'notre boot phases', 'without the variable, a boot writes no table')
          assert.notInclude(quiet.stdout, 'notre boot phases', 'the table never reaches stdout')

          const traced = yield* notre(['status'], { NOTRECODE_BOOT_TRACE: '1' })
          assert.strictEqual(traced.exitCode, 0, traced.stderr)
          assert.include(traced.stderr, 'notre boot phases (ms) · NOTRECODE_BOOT_TRACE=1')
          for (const phase of [
            'pre-runtime',
            'cli boot',
            'config decode',
            'plugin resolution',
            'registry build',
            'DB open/migrate',
            'command dispatch',
            'total',
          ])
            assert.include(traced.stderr, phase, `${phase} is a row of the table`)
          // Each plugin's setup is its own row, named by the plugin.
          assert.match(traced.stderr, / {2}plugin setup +\d+\.\d {2}threads\b/u)
          // So is each built-in entry's resolve (config decode and import), named by the entry.
          assert.match(traced.stderr, / {2}plugin resolve +\d+\.\d {2}threads\b/u)

          const help = yield* notre(['--help'], { NOTRECODE_BOOT_TRACE: '1' })
          assert.strictEqual(help.exitCode, 0, help.stderr)
          assert.include(help.stderr, 'pre-runtime')
          assert.notInclude(help.stderr, 'plugin setup', 'help boots no runtime, so no plugin set up')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // One CLI build and three bundle runs.
    120_000,
  )
})
