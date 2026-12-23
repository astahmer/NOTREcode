import { assert, describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'
import { spawnPty, type PtySession } from './pty.ts'
import { platform } from './shared-server.ts'

/**
 * A bare `notre` follows `cli.defaultInterface` (EX3, `plans/17-verification-debt.md`) and nothing else: on a terminal the
 * installation set to `tui` draws the full-screen UI, an installation that says nothing draws the REPL, and a bare `notre`
 * whose stdin is a pipe prints the help instead of taking a screen it was never given. `NOTRECODE_SHARED_SERVER: off` keeps
 * each branch to the interface it opens: the daemon attach has its own tests, and an interface chosen wrongly would still
 * look right over a shared server.
 */

/** `CSI ? 1049 h`: the alternate screen, which only a full-screen UI takes, and `… l`, the screen it gives back. */
const alternateScreenOn = '\u001b[?1049h'
const alternateScreenOff = '\u001b[?1049l'

/** The REPL's own banner: the line a line-mode session prints and a full-screen UI never does. */
const replBanner = 'Ctrl-D to leave'

/** The first line of the everyday help screen: what a bare `notre` in a pipe prints (golden rule 11). */
const helpHeading = 'notre: NOTREcode, one harness for people and agents'

/** Ctrl+Q leaves the TUI; Ctrl+D leaves the REPL. */
const ctrlQ = '\u0011'
const ctrlD = '\u0004'

/** `cli.defaultInterface` in this home's config.json: the setting the two terminal branches differ by. */
const setInterface = (dirs: Scratch) =>
  Effect.gen(function* () {
    const set = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'set', 'cli.defaultInterface', 'tui'] })
    assert.isTrue(set.success, `cli.defaultInterface did not take: ${set.output}`)
  })

/** One bare `notre` in a pty on `dirs`, killed with its wrapper if the test ends before it quits. */
const terminal = (options: { readonly dirs: Scratch; readonly name: string }) =>
  Effect.acquireRelease(
    spawnPty({
      args: [],
      cwd: options.dirs.project,
      env: {
        HOME: options.dirs.home,
        NOTRECODE_HOME: options.dirs.home,
        NOTRECODE_SHARED_SERVER: 'off',
        PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
        TERM: 'xterm-256color',
        NO_COLOR: '1',
      },
      pidFile: options.dirs.file(options.name),
    }),
    session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
  )

/** The terminal came back: the process is gone, so no interface was left holding the screen. */
const left = (session: PtySession) =>
  Effect.gen(function* () {
    const exit = yield* session.exitWithin('20 seconds')
    assert.isTrue(Option.isSome(exit), 'the terminal was still running 20 s after the key that leaves it')
  })

describe('a bare notre on a terminal, by cli.defaultInterface', () => {
  it.live(
    'draws the TUI when the installation sets it to tui, and leaves on ctrl+q',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* setInterface(dirs)
        const session = yield* terminal({ dirs, name: 'tui.pid' })
        const taken = yield* session.waitFor(alternateScreenOn, 'a bare `notre` with cli.defaultInterface: tui never took the full screen')
        assert.notInclude(taken, replBanner, 'bare `notre` opened the REPL instead of the TUI')
        // A frame, not only the screen swap: the status line is drawn once the TUI listed this project's threads.
        yield* session.waitFor('no threads yet', 'the TUI took the screen but never drew its first frame')
        yield* session.type(ctrlQ)
        yield* session.waitFor(alternateScreenOff, 'quitting never gave the terminal its screen back', '20 seconds')
        yield* left(session)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // One CLI booting its own kernel, then a full-screen frame: the same 2.7 s project boot as every terminal test here.
    120_000,
  )

  it.live(
    'draws the REPL when the installation says nothing, and leaves on ctrl+d',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const session = yield* terminal({ dirs, name: 'repl.pid' })
        const banner = yield* session.waitFor(replBanner, 'a bare `notre` with no cli.defaultInterface set never printed the REPL banner')
        assert.notInclude(banner, alternateScreenOn, 'bare `notre` took the full screen with no cli.defaultInterface set')
        yield* session.type(ctrlD)
        yield* left(session)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    120_000,
  )

  it.live(
    'prints the help instead of taking a screen when its stdin is a pipe, even with the setting at tui',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* setInterface(dirs)
        // The harness's stdin is a stream and its stdout is not a terminal: what `notre | cat` is on both ends.
        const piped = yield* runCliIn({ home: dirs.home, project: dirs.project, args: [] })
        assert.isTrue(piped.success, `a bare \`notre\` in a pipe failed: ${piped.output}`)
        assert.include(piped.output, helpHeading, 'a bare `notre` in a pipe printed no help screen')
        assert.notInclude(piped.output, alternateScreenOn, 'a bare `notre` whose stdin is a pipe took the full screen')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    30_000,
  )
})
