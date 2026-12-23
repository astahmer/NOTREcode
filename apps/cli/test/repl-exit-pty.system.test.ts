import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Clock, Effect, FileSystem, Option, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { sharedServerSlots } from '../src/shared-server/attach.ts'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { spawnPty, type PtySession } from './pty.ts'
import { daemonKnobs, eventually, platform, readServer, spawnDaemon } from './shared-server.ts'

/**
 * Leaving the REPL as a thin client: `/exit`, Ctrl-D, Ctrl-C twice and SIGTERM each end the terminal within 2 s, and the
 * shared daemon stays up for the next one. The REPL hangs on the session it opened over the connection: before the
 * close, the process outlived every one of these four for minutes (QA 2026-11-26, item 1).
 */

const killPid = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make('kill', ['-KILL', `${pid}`], { stdin: 'ignore' }))
    yield* child.exitCode
  }).pipe(Effect.ignore)

/** The process a terminal's `script` wrapper starts: the only processes this test kills are the ones it spawned. */
const terminal = (options: { readonly home: string; readonly project: string; readonly pidFile: string; readonly args: ReadonlyArray<string> }) =>
  Effect.acquireRelease(
    spawnPty({
      args: options.args,
      cwd: options.project,
      env: { HOME: options.home, NOTRECODE_HOME: options.home, PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin' },
      pidFile: options.pidFile,
    }),
    session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
  )

/** How long the process took to be gone after the last thing typed or signalled, asserted at 2 s. */
const endedWithin = (session: PtySession, startedAt: number, what: string) =>
  Effect.gen(function* () {
    const exit = yield* session.exitWithin('3 seconds')
    const elapsed = (yield* Clock.currentTimeMillis) - startedAt
    assert.isTrue(Option.isSome(exit), `${what}: the REPL was still running ${elapsed} ms after ${what}`)
    assert.isAtMost(elapsed, 2_000, `${what}: the REPL took ${elapsed} ms to exit (limit 2000)`)
  })

describe('leaving the thin REPL', () => {
  it.live(
    'each exit path ends the terminal within 2 s and the shared daemon keeps serving',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const project = yield* fs.realPath(dirs.project)
        const daemon = yield* spawnDaemon({ home: dirs.home, env: daemonKnobs, stdin: 'ignore' })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')))
        const slot = yield* eventually(readServer(dirs.home), 'the shared server wrote no server.json', '60 seconds')
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const stillServing = Effect.gen(function* () {
          assert.isTrue(yield* host.isAlive(daemon.pid), 'the shared daemon outlives every terminal that leaves')
          // One probe gives up after 2 s, and a starved core can hold a live daemon's answer that long (the probe's own
          // cold fetch included): ask again until the deadline, so only a daemon that stopped answering fails here.
          const info = yield* eventually(
            sharedServerSlots.daemonInfo({ url: slot.file.url, token }).pipe(Effect.map(Option.getOrUndefined)),
            'the shared daemon answers server.info after a terminal left',
            '20 seconds',
          )
          assert.strictEqual(info.pid, daemon.pid, 'the daemon the terminals attached to is still the one serving')
        })
        let sequence = 0
        const open = Effect.gen(function* () {
          sequence += 1
          const session = yield* terminal({
            home: dirs.home,
            project,
            pidFile: path.join(dirs.root, `pty-${sequence}.pid`),
            args: ['repl'],
          })
          yield* session.waitFor('Ctrl-D to leave', 'the REPL printed its banner')

          return session
        })

        const byExit = yield* open
        const exitStarted = yield* Clock.currentTimeMillis
        yield* byExit.type('/exit\n')
        yield* endedWithin(byExit, exitStarted, '/exit')
        yield* stillServing

        const byCtrlD = yield* open
        const ctrlDStarted = yield* Clock.currentTimeMillis
        yield* byCtrlD.type('\u0004')
        yield* endedWithin(byCtrlD, ctrlDStarted, 'Ctrl-D')
        yield* stillServing

        const byCtrlC = yield* open
        yield* byCtrlC.type('\u0003')
        yield* byCtrlC.waitFor('Ctrl-C again to leave', 'the first Ctrl-C armed the exit')
        const ctrlCStarted = yield* Clock.currentTimeMillis
        yield* byCtrlC.type('\u0003')
        yield* endedWithin(byCtrlC, ctrlCStarted, 'Ctrl-C twice')
        yield* stillServing

        const bySignal = yield* open
        const pid = yield* bySignal.nodePid
        const signalStarted = yield* Clock.currentTimeMillis
        yield* killPid(pid)
        yield* endedWithin(bySignal, signalStarted, 'SIGTERM')
        yield* stillServing
      }).pipe(Effect.scoped, Effect.provide(platform)),
    180_000,
  )
})

/**
 * A turn on a real terminal. The model call prints nothing for as long as it runs, so a terminal gets one line naming
 * the phase; the first answer chunk erases it and goes straight through. The pty merges both streams, so the order a
 * person sees is exactly what this asserts — no timing, just the bytes the screen received.
 */
describe('a turn on a real terminal', () => {
  it.live(
    'the pending line is drawn once, erased once, and the answer arrives whole after it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scripted = yield* withScript(dirs, [{ text: ['A prose ', 'answer.'] }])
        const session = yield* Effect.acquireRelease(
          spawnPty({
            args: ['-p', 'hi'],
            cwd: dirs.project,
            env: {
              HOME: dirs.home,
              NOTRECODE_HOME: dirs.home,
              NOTRECODE_PROJECT: dirs.project,
              NOTRECODE_SHARED_SERVER: 'off',
              ...scripted,
              PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
              // A terminal that is not `dumb` and a person who did not set NO_COLOR: the CLI may redraw a line here.
              TERM: 'xterm-256color',
              NO_COLOR: '',
            },
            pidFile: dirs.file('turn.pid'),
          }),
          session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
        )
        const seen = yield* session.waitFor('A prose answer.', 'the terminal never printed the answer')
        const pending = '\r[step 1: waiting for the model]\u001b[K'
        const erase = '\r\u001b[K'
        assert.strictEqual(seen.split(pending).length - 1, 1, `one line for one model phase; the terminal received ${JSON.stringify(seen)}`)
        assert.strictEqual(seen.split(erase).length - 1, 1, `one erase takes it back; the terminal received ${JSON.stringify(seen)}`)
        assert.isBelow(seen.indexOf(pending), seen.indexOf('A prose answer.'), 'the line comes before the answer')
        assert.isBelow(seen.indexOf(erase), seen.indexOf('A prose answer.'), 'and it is erased before the answer, never over it')
        assert.isTrue(Option.isSome(yield* session.exitWithin('20 seconds')), 'the command exits once its turn is answered')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    90_000,
  )
})
