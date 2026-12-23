import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Path } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { spawnPty } from './pty.ts'
import { platform, stopDaemonOnClose } from './shared-server.ts'

/**
 * A bare `notre` on a real terminal follows `cli.defaultInterface` (EX3, `plans/17-verification-debt.md`): with the
 * installation set to `tui`, bare `notre` draws the full-screen UI and ctrl+q gives the shell its screen back, while `notre
 * -p` still answers in one shot and never takes the screen. The status lines are the signal: `no threads yet` is drawn
 * only once the TUI connected to its kernel and listed the project's threads, and the alternate screen sequence is a
 * frame no line-mode command ever writes.
 */

/** `CSI ? 1049 h`: the alternate screen the TUI paints on, and `… l`, the shell's screen it hands back. */
const alternateScreen = '\u001b[?1049h'
const shellScreen = '\u001b[?1049l'

describe('bare notre follows cli.defaultInterface', () => {
  it.live(
    'with cli.defaultInterface at tui, bare notre draws the TUI and leaves on ctrl+q, and notre -p still prints its answer',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* stopDaemonOnClose(dirs)
        const path = yield* Path.Path
        const project = dirs.project
        const environment = {
          HOME: dirs.home,
          NOTRECODE_HOME: dirs.home,
          PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
        }
        const set = yield* runCliIn({ home: dirs.home, project, args: ['config', 'set', 'cli.defaultInterface', 'tui'] })
        assert.isTrue(set.success, set.output)

        const open = (options: { readonly args: ReadonlyArray<string>; readonly name: string; readonly env?: Readonly<Record<string, string>> }) =>
          Effect.acquireRelease(
            spawnPty({
              args: options.args,
              cwd: project,
              env: { ...environment, ...options.env },
              pidFile: path.join(dirs.root, options.name),
            }),
            session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
          )

        const tui = yield* open({ args: [], name: 'default-interface.pid' })
        // `waitFor` returns the terminal as it stood when the line appeared; the alternate screen is painted before the
        // list, so that text carries both.
        const frame = yield* tui.waitFor('no threads yet', 'a bare `notre` with cli.defaultInterface: tui did not draw the TUI frame')
        assert.include(frame, alternateScreen, 'the TUI painted on the alternate screen')
        assert.notInclude(frame, 'Ctrl-D to leave', 'bare `notre` opened the REPL instead of the TUI')

        yield* tui.type('\u0011')
        // The restore is the last thing the TUI writes, and a kernel can report the exit before the reader drained those
        // bytes: wait for the sequence, then for the exit, rather than snapshot the buffer after one of them.
        yield* tui.waitFor(shellScreen, 'leaving the TUI did not hand the terminal its screen back', '10 seconds')
        const left = yield* tui.exitWithin('10 seconds')
        assert.isTrue(Option.isSome(left), 'the TUI was still running 10 s after ctrl+q')

        const script = yield* withScript(dirs, [{ text: ['answered in one shot'] }])
        const printed = yield* open({ args: ['-p', 'say hi'], name: 'print.pid', env: script })
        const answer = yield* printed.waitFor('answered in one shot', '`notre -p` printed no answer')
        assert.notInclude(answer, alternateScreen, '`notre -p` took the screen instead of printing its answer')
        const finished = yield* printed.exitWithin('30 seconds')
        assert.isTrue(Option.isSome(finished), '`notre -p` was still running 30 s after it printed its answer')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    180_000,
  )
})
