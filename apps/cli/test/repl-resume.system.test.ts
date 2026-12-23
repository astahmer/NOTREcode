import { assert, describe, it } from '@effect/vitest'
import { messagesSend, threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Effect, FileSystem, Path } from 'effect'
import { scratch } from '@notrecode/cli-testing/scratch'
import { spawnPty } from './pty.ts'
import { daemonKnobs, eventually, platform, readServer, spawnDaemon, ws } from './shared-server.ts'

/**
 * `notre -c`, `notre -r <id>` and `notre -r` with no id on a terminal (QA 2026-11-26, item 2): `-c` opened a *new* thread, `-r`
 * showed no history, and `-r` alone was rejected for a missing flag value. Both now resolve the thread before the prompt
 * and print its last messages; no id opens a picker, and `notre repl -c` accepts the flag the root command has.
 */

/**
 * A shared server with two threads in its project, and a terminal opener bound to this scratch installation: the history
 * tests need a conversation, not a model turn, so every thread is seeded over the transport.
 */
const seededProject = () =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const project = yield* fs.realPath(dirs.project)
    const daemon = yield* spawnDaemon({ home: dirs.home, env: daemonKnobs, stdin: 'ignore' })
    yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')))
    const slot = yield* eventually(readServer(dirs.home), 'the shared server wrote no server.json', '60 seconds')
    const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()

    const seeded = yield* Effect.scoped(
      Effect.gen(function* () {
        const client = yield* connect(ws(slot.file, project), { token })
        const older = yield* client.invoke(threadsCreate, { title: 'older thread', project })
        yield* client.invoke(messagesSend, { thread: older.id, parts: [{ _tag: 'Text', text: 'older question' }] })
        const newest = yield* client.invoke(threadsCreate, { title: 'newest thread', project })
        yield* client.invoke(messagesSend, { thread: newest.id, parts: [{ _tag: 'Text', text: 'new question' }] })

        return { older, newest }
      }),
    )
    const threadsNow = Effect.gen(function* () {
      const client = yield* connect(ws(slot.file, project), { token })
      return yield* client.invoke(threadsList, { project, limit: 20 })
    }).pipe(Effect.scoped)

    const open = (args: ReadonlyArray<string>, pidName: string) =>
      Effect.acquireRelease(
        spawnPty({
          args,
          cwd: project,
          env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin' },
          pidFile: path.join(dirs.root, pidName),
        }),
        session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
      )
    return { dirs, seeded, open, threadsNow }
  })

const leave = (session: { readonly type: (input: string) => Effect.Effect<boolean> }) => session.type('/exit\n')

describe('resuming a thread from a terminal', () => {
  it.live(
    '-c continues the most recent thread of the project and -r opens the named one, both printing their history',
    () =>
      Effect.gen(function* () {
        const { seeded, open, threadsNow } = yield* seededProject()

        const continued = yield* open(['-c'], 'continue.pid')
        const continuedBanner = yield* continued.waitFor(`thread ${seeded.newest.id}`, '-c opened the most recent thread of the project')
        assert.notInclude(continuedBanner, 'new thread with your first message', '-c did not start a new thread')
        yield* continued.waitFor('new question', '-c printed the resumed thread history')
        assert.notInclude(continuedBanner, 'older question', '-c did not open the older thread')
        yield* leave(continued)
        yield* continued.exitWithin('3 seconds')

        const resumed = yield* open(['-r', seeded.older.id], 'resume.pid')
        const resumedBanner = yield* resumed.waitFor(`thread ${seeded.older.id}`, '-r opened the named thread')
        yield* resumed.waitFor('older question', '-r printed the resumed thread history')
        assert.notInclude(resumedBanner, 'new question', '-r did not open the other thread')
        yield* leave(resumed)
        yield* resumed.exitWithin('3 seconds')

        const threads = yield* threadsNow
        assert.strictEqual(threads.threads.length, 2, 'resuming creates no thread')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    180_000,
  )

  it.live(
    '-r with no id opens a picker of the project’s recent threads: arrows move, Enter resumes, and repl -c continues',
    () =>
      Effect.gen(function* () {
        const { seeded, open, threadsNow } = yield* seededProject()

        const picked = yield* open(['-r'], 'pick.pid')
        yield* picked.waitFor('resume a thread in', '-r with no id opened the picker')
        yield* picked.waitFor('newest thread', 'the picker lists the newest thread')
        yield* picked.waitFor('older thread', 'the picker lists the older thread')
        // The preview comes from the picker, before any history is printed.
        yield* picked.waitFor('older question', 'the picker shows the last message of each thread')
        yield* picked.type('\u001b[B')
        yield* picked.type('\r')
        yield* picked.waitFor(`thread ${seeded.older.id}`, 'Enter resumed the thread the arrow keys moved to')
        yield* leave(picked)
        yield* picked.exitWithin('3 seconds')

        const replContinued = yield* open(['repl', '-c'], 'repl-continue.pid')
        yield* replContinued.waitFor(`thread ${seeded.newest.id}`, 'notre repl -c continued the most recent thread')
        yield* leave(replContinued)
        yield* replContinued.exitWithin('3 seconds')

        const threads = yield* threadsNow
        assert.strictEqual(threads.threads.length, 2, 'picking a thread creates no thread')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    180_000,
  )
})
