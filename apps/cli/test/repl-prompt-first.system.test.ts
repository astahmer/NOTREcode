import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schedule } from 'effect'
import { scratch } from '@notrecode/cli-testing/scratch'
import { spawnPty } from './pty.ts'
import { platform } from './shared-server.ts'

/**
 * The prompt is the first thing a person needs: a REPL that prints nothing until the whole runtime is up looks like a
 * command that did nothing for a second. The prompt is now drawn before the boot reaches the database, and the boot
 * finishes behind it, so `notre` and `notre repl` answer at once and their plugins set up while the terminal waits for a key.
 *
 * The check is the order of two facts and no wall clock: the database the boot opens on this installation must not exist
 * yet when the prompt is read, and it must appear while the same REPL is still waiting for a key (the boot was not
 * abandoned behind the prompt, it completed).
 */
describe('the REPL prompt', () => {
  it.live(
    'is drawn before the boot opens the database it runs on, and the boot still completes behind it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const session = yield* Effect.acquireRelease(
          spawnPty({
            args: ['repl'],
            cwd: dirs.project,
            env: {
              HOME: dirs.home,
              NOTRECODE_HOME: dirs.home,
              NOTRECODE_PROJECT: dirs.project,
              NOTRECODE_SHARED_SERVER: 'off',
              PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
            },
            pidFile: path.join(dirs.root, 'repl-prompt.pid'),
          }),
          open => open.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
        )
        yield* session.waitFor('notre › ', 'the REPL never drew its prompt, so there is no prompt to order')
        const database = path.join(dirs.home, 'data', 'notrecode.sqlite')
        assert.isFalse(
          yield* fs.exists(database),
          'the prompt waited for the boot: the database it opens on this installation was already there when the prompt was drawn',
        )
        // The boot behind the prompt reaches its database, and the loop has drawn nothing else since: the same REPL is
        // still on the same prompt line, waiting for the key typed below.
        const opened = yield* fs
          .exists(database)
          .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: exists => exists }), Effect.timeoutOption('60 seconds'))
        assert.isTrue(
          Option.getOrElse(opened, () => false),
          'the boot behind the prompt never opened the database',
        )
        yield* session.type('\u0004')
        const left = yield* session.exitWithin('30 seconds')
        assert.isTrue(Option.isSome(left), 'the REPL was still running 30 s after ctrl-d')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    120_000,
  )
})
