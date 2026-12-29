import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { runChild } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path } from 'effect'

/**
 * IBC1: on an installed CLI, `codemode.run` failed with `SandboxCrashed` because the bundle did not hold the sandbox
 * runner it spawns. The real `--no-web` bundle is built (no binary: the compiled CLI's own executable is Bun, which has
 * no `--permission`), then a scratch home enables codemode and runs one program through `notre ops run`.
 */
describe('a code program on a built CLI', () => {
  it.live(
    'a program runs through the bundle and returns its value',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-codemode-bundle-' })
        const home = path.join(scratch, 'home')
        const work = path.join(scratch, 'work')
        yield* fs.makeDirectory(home)
        yield* fs.makeDirectory(work)
        const env = { HOME: home, NOTRECODE_HOME: home, NOTRECODE_PROJECT: work, NOTRECODE_SHARED_SERVER: 'off' }
        const bundle = yield* cliBundle
        const notre = (args: ReadonlyArray<string>) => runChild({ command: process.execPath, args: [path.join(bundle, 'notre.mjs'), ...args], cwd: work, env })

        const enabled = yield* notre(['plugins', 'enable', 'codemode'])
        assert.strictEqual(enabled.exitCode, 0, `plugins enable: ${enabled.stderr}`)

        const ran = yield* notre(['ops', 'run', 'codemode.run', '{"code":"return 1+1"}', '--json'])
        assert.strictEqual(ran.exitCode, 0, `ops run: ${ran.stderr}`)
        // SAFETY: `--json` prints the one JSON object `codemode.run` returns; the asserts below check the fields this reads.
        const output = JSON.parse(ran.stdout) as { ok: boolean; value: unknown; error: unknown }
        assert.isTrue(output.ok, `program failed: ${JSON.stringify(output.error)}`)
        assert.strictEqual(output.value, 2)
      }).pipe(Effect.provide(NodeServices.layer)),
    // Builds the CLI bundle once for the run, then boots it twice.
    120_000,
  )
})
