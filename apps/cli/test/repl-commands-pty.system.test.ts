import { assert, describe, it } from '@effect/vitest'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Effect, FileSystem, Option, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { scratch } from '@notrecode/cli-testing/scratch'
import { spawnPty } from './pty.ts'
import { cli, daemonKnobs, eventually, platform, readServer, spawnDaemon, ws } from './shared-server.ts'

/**
 * Project-scoped reads from the thin REPL (QA 2026-11-26, item 3): `/context` and `/tree` sent their generated command to
 * the daemon address without `?project=`, so the server answered `HTTP 400: missing ?project=<absolute path>`. `/inbox`
 * and `/usage` said they were unavailable on the shared server. All four now run over the terminal's project-scoped
 * connection.
 */

describe('project-scoped commands in the thin REPL', () => {
  it.live(
    '/context, /tree, /inbox and /usage run over the project connection instead of failing with missing ?project',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const project = yield* fs.realPath(dirs.project)
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const node = globalThis.process?.execPath ?? 'node'
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(script, JSON.stringify([]))
        const environment = {
          HOME: dirs.home,
          NOTRECODE_HOME: dirs.home,
          NOTRECODE_SCRIPTED_MODEL: script,
          PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
        }
        const daemon = yield* spawnDaemon({ home: dirs.home, env: { NOTRECODE_SCRIPTED_MODEL: script, ...daemonKnobs }, stdin: 'ignore' })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')))
        const slot = yield* eventually(readServer(dirs.home), 'the shared server wrote no server.json', '60 seconds')
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()

        const thread = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(ws(slot.file, project), { token })
            const created = yield* client.invoke(threadsCreate, { title: 'context thread', project })
            yield* client.invoke(messagesSend, { thread: created.id, parts: [{ _tag: 'Text', text: 'what is in my context?' }] })

            return created
          }),
        )

        // The thin client never boots a runtime, so it reads the generated-command cache an in-process command writes.
        // This is also what an installed CLI has after `--help` or any generated command (QA ran with one).
        const primed = yield* spawner.spawn(
          ChildProcess.make(node, [cli, 'ops', 'exposed', '--refresh'], {
            cwd: project,
            env: environment,
            extendEnv: true,
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
            killSignal: 'SIGKILL',
          }),
        )
        const primedExit = yield* primed.exitCode.pipe(Effect.timeoutOption('60 seconds'))
        assert.isTrue(Option.isSome(primedExit), 'the manifest refresh finished')

        const terminal = yield* Effect.acquireRelease(
          spawnPty({ args: ['-r', thread.id, '--model', 'scripted/default'], cwd: project, env: environment, pidFile: path.join(dirs.root, 'commands.pid') }),
          session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
        )
        yield* terminal.waitFor(`thread ${thread.id}`, 'the REPL opened the seeded thread')

        yield* terminal.type('/context\n')
        const context = yield* terminal.waitFor('compacts at', '/context printed the prompt report')
        assert.notInclude(context, 'missing ?project', '/context reached the project-scoped runtime')
        assert.notInclude(context, 'is not available on the shared server', '/context ran on the shared server')

        yield* terminal.type('/tree\n')
        const tree = yield* terminal.waitFor('1 msg', '/tree printed the thread tree')
        assert.notInclude(tree, 'missing ?project', '/tree reached the project-scoped runtime')

        yield* terminal.type('/inbox\n')
        const inbox = yield* terminal.waitFor('nothing unread', '/inbox printed the inbox')
        assert.notInclude(inbox, 'is not available on the shared server', '/inbox ran on the shared server')

        yield* terminal.type('/usage\n')
        const usage = yield* terminal.waitFor('no usage recorded yet', '/usage printed the report')
        assert.notInclude(usage, 'is not available on the shared server', '/usage ran on the shared server')

        yield* terminal.type('/exit\n')
        const exit = yield* terminal.exitWithin('3 seconds')
        assert.isTrue(Option.isSome(exit), 'the REPL left after the commands')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    180_000,
  )
})
