import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { processWorkspace as workspace, spawnNotre as notre } from '@notrecode/cli-testing/process'

describe('notre as a process', () => {
  it.live(
    'notre repl with piped stdin: /new, a message, /approve, /exit; the run is completed and listed by another process',
    () =>
      Effect.gen(function* () {
        const dirs = yield* workspace
        yield* dirs.write('notes.txt', 'hello world\n')
        const script = yield* dirs.script('edit.json', [
          { text: ['Reading.'], toolCalls: [{ name: 'fs_read', params: { path: 'notes.txt' } }] },
          { toolCalls: [{ name: 'fs_edit', params: { path: 'notes.txt', edits: [{ old: 'hello', new: 'goodbye' }] } }] },
          { text: ['Edited.'] },
        ])
        // In-process: the default starts a daemon for this fresh home, a second cold boot the REPL waits for, and the daemon
        // outlives the test. `thin-repl.system.test.ts` covers the piped REPL on the daemon.
        const env = {
          NOTRECODE_HOME: dirs.home,
          NOTRECODE_PROJECT: dirs.project,
          NOTRECODE_SCRIPTED_MODEL: script,
          NOTRECODE_SHARED_SERVER: 'off',
        }
        const ran = yield* notre({ args: ['repl'], env, stdin: '/new\nChange hello to goodbye in notes.txt\n/approve\n/exit\n' })
        assert.strictEqual(ran.exitCode, 0, ran.stderr)
        assert.include(ran.stdout, 'Edited.')
        assert.include(ran.stderr, '⏸ approval needed')
        const runs = yield* notre({ args: ['runs', 'list', '--json'], env })
        assert.include(runs.stdout, '"state": "completed"')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two whole CLI starts: about 5 s on a quiet host, but up to 30 s with a cold compile cache at twice the load a host has CPUs for.
    60_000,
  )

  it.live(
    'completion scripts parse in their shells, and usage errors exit 2',
    () =>
      Effect.gen(function* () {
        const dirs = yield* workspace
        const env = { NOTRECODE_HOME: dirs.home, NOTRECODE_PROJECT: dirs.project }
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        for (const shell of ['bash', 'zsh'] as const) {
          const script = yield* notre({ args: ['completions', shell], env })
          assert.strictEqual(script.exitCode, 0)
          const file = path.join(dirs.home, `notre.${shell}`)
          yield* fs.writeFileString(file, script.stdout)
          const checked = yield* Effect.scoped(Effect.flatMap(spawner.spawn(ChildProcess.make(shell, ['-n', file])), child => child.exitCode))
          assert.strictEqual(Number(checked), 0, `${shell} -n accepts the script`)
        }
        const bogus = yield* notre({ args: ['--bogus', '--json'], env })
        assert.strictEqual(bogus.exitCode, 2)
        assert.strictEqual(bogus.stdout, '')
        assert.include(bogus.stderr, '"code":"unknown_option"')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
