import { assert, describe, it } from '@effect/vitest'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Option, Path, Schedule } from 'effect'
import { scratch } from '@notrecode/cli-testing/scratch'
import { spawnPty, type PtySession } from './pty.ts'
import { daemonKnobs, dial, eventually, platform, readServer, spawnDaemon, ws } from './shared-server.ts'

/** How often a needle appears in what the terminal printed: a line the REPL ran twice printed its output twice. */
const occurrences = (text: string, needle: string) => text.split(needle).length - 1

/** Waits until the terminal printed `needle` at least `count` times, then fails the test naming what it printed. */
const waitForCount = (session: PtySession, needle: string, count: number, what: string) =>
  Effect.gen(function* () {
    const seen = yield* session
      .text()
      .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => occurrences(text, needle) >= count }), Effect.timeoutOption('30 seconds'))
    if (Option.isNone(seen)) {
      const text = yield* session.text()
      return yield* Effect.fail(new Error(`${what}: expected ${count} × ${JSON.stringify(needle)}; saw: ${text.slice(-2000)}`))
    }

    return seen.value
  })

/**
 * The REPL's line editing in a real terminal (T4): Tab completes the `/` command under the cursor, Up recalls the line
 * just run, and Tab completes an `@` mention to the token a composer inserts — the same tokens the web and TUI post.
 * Nothing here runs a turn: no model, no tokens.
 */
describe('line editing in a terminal', () => {
  it.live(
    'tab completes /he to /help, Up recalls the line just run, and tab completes @wor to the thread’s token',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const project = yield* fs.realPath(dirs.project)
        const daemon = yield* spawnDaemon({ home: dirs.home, env: daemonKnobs, stdin: 'ignore' })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')))
        const slot = yield* eventually(readServer(dirs.home), 'the shared server wrote no server.json', '60 seconds')
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const audit = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* dial(ws(slot.file, project), token)
            const thread = yield* client.invoke(threadsCreate, { title: 'workspace audit', project })
            yield* client.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'audit the workspace' }] })

            return thread
          }),
        )

        const session = yield* Effect.acquireRelease(
          spawnPty({
            args: ['-r', audit.id],
            cwd: project,
            env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin' },
            pidFile: path.join(dirs.root, 'complete.pid'),
          }),
          typed => typed.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
        )
        yield* session.waitFor('Ctrl-D to leave', 'the REPL printed its banner')
        // This line is the help screen's own `!<command>` row: every run of /help prints it once.
        const shellHelp = 'Run a shell command in the project'

        // Tab: `/he` becomes `/help `, a unique command with the space that ends it.
        yield* session.type('/he\t')
        yield* session.waitFor('› /help ', 'tab completed /he to /help')
        yield* session.type('\r')
        yield* waitForCount(session, shellHelp, 1, 'Enter ran the completed /help')

        // Up recalls the line just run; Enter runs it again.
        yield* session.type('\u001b[A')
        yield* waitForCount(session, '› /help', 2, 'Up recalled /help on the edited line')
        yield* session.type('\r')
        yield* waitForCount(session, shellHelp, 2, 'Enter ran the recalled /help a second time')

        // Tab after `@`: the thread titled `workspace audit` completes to the token a composer inserts.
        yield* session.type('look at @wor\t')
        yield* session.waitFor(`look at @thread:${audit.id} `, 'tab completed the mention to the thread token')

        yield* session.type('\u0015')
        yield* session.type('/exit\n')
        const exit = yield* session.exitWithin('10 seconds')
        assert.isTrue(Option.isSome(exit), `the REPL left on /exit; saw: ${(yield* session.text()).slice(-800)}`)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    180_000,
  )
})
