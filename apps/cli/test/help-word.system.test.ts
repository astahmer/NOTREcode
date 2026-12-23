import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ServerFile } from '../src/shared-server/slot.ts'
import { scratch } from '@notrecode/cli-testing/scratch'
import { spawnPty } from './pty.ts'

/**
 * `notre help`, the word, on a terminal (QA 2026-11-26): it opened the REPL, created a thread titled "help" and failed on
 * the missing model. It is the global --help flag, prints the help and exits.
 */

const platform = NodeServices.layer
const decodeServerFile = Schema.decodeUnknownOption(Schema.fromJsonString(ServerFile))

/** A daemon the pre-fix REPL would have started (`auto`): killed by pid, never by pattern. */
const killSlotDaemon = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const directory = path.join(home, 'servers')
    const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
    const decoded = yield* Effect.forEach(
      names.filter(name => name !== 'key'),
      name =>
        fs.readFileString(path.join(directory, name, 'server.json')).pipe(
          Effect.map(text => decodeServerFile(text)),
          Effect.orElseSucceed(() => Option.none()),
        ),
      { concurrency: 'unbounded' },
    )
    for (const file of decoded.flatMap(Option.toArray)) {
      const child = yield* spawner.spawn(ChildProcess.make('kill', ['-KILL', `${file.pid}`], { stdin: 'ignore' }))
      yield* child.exitCode
    }
  }).pipe(Effect.ignore)

describe('notre help', () => {
  it.live(
    'prints the help and exits instead of starting a thread',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        yield* Effect.addFinalizer(() => killSlotDaemon(dirs.home))
        const terminal = yield* Effect.acquireRelease(
          spawnPty({
            args: ['help'],
            cwd: dirs.project,
            env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin' },
            pidFile: path.join(dirs.root, 'help.pid'),
          }),
          session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
        )
        const help = yield* terminal.waitFor('USAGE', 'notre help printed the help')
        assert.notInclude(help, 'NOTREcode REPL', 'notre help did not open the REPL')
        assert.notInclude(help, 'new thread with your first message', 'notre help did not offer to start a thread')
        // The help itself is the command that exits; a cold source checkout boots the runtime for its generated groups once.
        const exit = yield* terminal.exitWithin('90 seconds')
        assert.isTrue(Option.isSome(exit), 'notre help exited after printing the help')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    150_000,
  )
})
