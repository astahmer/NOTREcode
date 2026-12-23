import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { scratch } from '@notrecode/cli-testing/scratch'
import { spawnPty } from './pty.ts'
import { daemonKnobs, eventually, killDaemons, platform, readServer } from './shared-server.ts'

/**
 * Under `cli.sharedServer: auto` (the default) bare `notre` used to draw nothing until the shared server had spawned,
 * booted this project and attached the terminal: ~2.5 s on the first `notre` of a home, and the 10 s attach timeout when
 * the daemon never answered, after which the in-process fallback printed its warning and only then the prompt. The loop
 * now draws its prompt first and attaches (or falls back) behind it.
 *
 * A plugin file whose import never settles holds the daemon's project boot, so the attach cannot finish: the prompt on
 * screen before any fallback warning is the order this pins, not a time.
 */
const hold = 'await new Promise(() => {})\nexport default {}\n'

describe('the REPL prompt under a shared server', () => {
  it.live(
    'is drawn before the shared server attaches the terminal',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(path.join(dirs.home, 'plugins'), { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'plugins', 'hold.plugin.ts'), hold)
        // The daemon this start spawns outlives the terminal: stop it by the pid its own server.json names, red run or green.
        yield* Effect.addFinalizer(() =>
          eventually(readServer(dirs.home), 'no server.json', '10 seconds').pipe(
            Effect.flatMap(slot => killDaemons([slot.file.pid])),
            Effect.ignore,
          ),
        )
        const session = yield* Effect.acquireRelease(
          spawnPty({
            args: [],
            cwd: dirs.project,
            env: {
              HOME: dirs.home,
              NOTRECODE_HOME: dirs.home,
              NOTRECODE_PROJECT: dirs.project,
              NOTRECODE_SHARED_SERVER: 'auto',
              ...daemonKnobs,
              PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
            },
            pidFile: path.join(dirs.root, 'repl-attach.pid'),
          }),
          open => open.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
        )
        const drawn = yield* session.waitFor('notre › ', 'bare `notre` never drew its prompt', '30 seconds')
        assert.notInclude(drawn, 'running in-process', 'the prompt waited for the shared server to attach or give up')
        // The attach gives up behind the prompt (the held boot never answers): its warning lands above the line being
        // edited, and the line is drawn again with what was typed.
        yield* session.type('half typed')
        const warned = yield* session.waitFor('running in-process', 'the attach never gave up on the held daemon', '60 seconds')
        assert.include(warned, 'warning:')
        yield* eventually(
          Effect.map(session.text(), text => (text.slice(text.lastIndexOf('running in-process')).includes('notre › half typed') ? true : undefined)),
          'the fallback warning was printed over the line being edited, which was not drawn again',
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // One PTY `notre` and the daemon it spawns, whose project boot is held open.
    120_000,
  )
})
