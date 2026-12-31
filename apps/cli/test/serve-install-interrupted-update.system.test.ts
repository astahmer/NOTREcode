import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { scratch } from '@notrecode/cli-testing/scratch'
import { SourcePin } from '@notrecode/host/source-revision'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { serveUnit } from '../src/commands/serve-install.ts'

// SourcePin.start cannot help if Node cannot parse main.ts. Exercise the service's
// actual command from a different working directory, without installing a unit.
it.live('the installed source command finishes a cut update before Node loads main.ts', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const dirs = yield* scratch
    const root = path.join(dirs.root, 'source checkout')
    const src = path.join(root, 'apps', 'cli', 'src')
    yield* fs.makeDirectory(src, { recursive: true })
    const env = {
      HOME: dirs.home,
      NOTRECODE_HOME: dirs.home,
      PATH: globalThis.process.env['PATH'] ?? '/usr/bin:/bin',
      NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '',
    }
    const processInProject = (binary: string, args: ReadonlyArray<string>) => ChildProcess.make(binary, args, { cwd: dirs.project, env, extendEnv: false })
    assert.strictEqual(Number(yield* spawner.exitCode(processInProject('git', ['init', '--quiet', root]))), 0)
    const script = path.join(src, 'main.ts')
    const marker = path.join(root, '.git', SourcePin.cutMoveFile)
    yield* fs.writeFileString(script, 'const unfinished =')
    const args = ['serve', '--port', '0', '--profile', 'scratch profile']
    const command = serveUnit.commandFor({ execPath: globalThis.process.execPath, script }, args)
    const launch = processInProject(command.executable, command.args)

    // A failed repair must leave the marker for the next service start.
    const attempted = path.join(root, 'attempted')
    yield* fs.writeFileString(marker, 'set -eu\ncd "$(dirname "$0")/.."\n: > attempted\nexit 1\n')
    assert.notStrictEqual(Number(yield* spawner.exitCode(launch)), 0)
    assert.isTrue(yield* fs.exists(attempted))
    assert.isTrue(yield* fs.exists(marker))

    yield* fs.writeFileString(path.join(root, 'repaired.ts'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    yield* fs.writeFileString(marker, 'set -eu\ncd "$(dirname "$0")/.."\nmv repaired.ts apps/cli/src/main.ts\nrm "$0"\n')
    assert.strictEqual(yield* spawner.string(launch), JSON.stringify(args))
    assert.isFalse(yield* fs.exists(marker))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)
