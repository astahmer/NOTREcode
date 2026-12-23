import { assert, describe, it } from '@effect/vitest'
import { runsList } from '@notrecode/runs/contracts'
import { messagesList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Effect, FileSystem, Option, Path, Ref, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { scratch } from '@notrecode/cli-testing/scratch'
import { cli, daemonKnobs, eventually, killDaemons, platform, readServer, spawnDaemon, ws } from './shared-server.ts'

/**
 * `notre -p "<prompt>" --detach` (plans/03-harness.md, VISION 6.10): a one-shot turn submitted to the running shared server
 * instead of run in the command's own process. The claim is cross-process — the CLI exits (here: is SIGKILLed) the moment
 * it printed the thread id, and the turn it started still reaches `completed` on the daemon — so it is a system test.
 */

/** A CLI one-shot: `notre <args>` in the scratch project, with both streams collected. */
const oneShot = (options: { readonly args: ReadonlyArray<string>; readonly project: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const node = globalThis.process?.execPath ?? 'node'
    const handle = yield* spawner.spawn(
      ChildProcess.make(node, [cli, ...options.args], {
        cwd: options.project,
        env: options.env,
        extendEnv: true,
        stdin: 'ignore',
        killSignal: 'SIGKILL',
      }),
    )
    const stdout = yield* Ref.make('')
    const stderr = yield* Ref.make('')
    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach(text => Ref.update(stdout, current => current + text)),
      Effect.forkScoped,
    )
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach(text => Ref.update(stderr, current => current + text)),
      Effect.forkScoped,
    )

    return {
      handle,
      pid: Number(handle.pid),
      text: () => Effect.all({ stdout: Ref.get(stdout), stderr: Ref.get(stderr) }),
    }
  })

describe('notre -p --detach', () => {
  it.live(
    'submits the turn to the shared server, and the run outlives the one-shot CLI',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Tools run unasked, so the scripted turn reaches its shell command instead of parking on an approval.
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([
            // Slow enough that the turn is still running when the CLI is killed: the point of the test.
            { match: 'detach-me', toolCalls: [{ name: 'shell_run', params: { command: 'sleep 2' } }] },
            { match: 'detach-me', text: ['detached answer'] },
          ]),
        )
        const daemon = yield* spawnDaemon({ home: dirs.home, env: { NOTRECODE_SCRIPTED_MODEL: script, ...daemonKnobs }, stdin: 'ignore' })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')))
        const slot = yield* eventually(readServer(dirs.home), 'the shared server wrote no server.json')
        yield* Effect.addFinalizer(() => killDaemons([slot.file.pid]))
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const project = yield* fs.realPath(dirs.project)

        const env = {
          HOME: dirs.home,
          NOTRECODE_HOME: dirs.home,
          NOTRECODE_SCRIPTED_MODEL: script,
          PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
        }
        const command = yield* oneShot({ args: ['-p', 'detach-me', '--detach'], project: dirs.project, env })
        // The pattern the CLI prints, per the one-shot contract. The one-shot boots every built-in plugin from sources before
        // it prints: 20 s on a loaded fleet host when nothing in this process loaded the CLI first, so it gets the dial's 30 s.
        const threadId = yield* eventually(
          Effect.map(command.text(), both => /^thread (\S+)$/mu.exec(`${both.stdout}${both.stderr}`)?.[1]),
          'the one-shot command printed no thread id',
          '30 seconds',
        )
        // Killed the moment it printed: a turn the command itself ran would die here, wired to its session.
        yield* command.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds'))
        yield* command.handle.exitCode.pipe(Effect.ignore, Effect.timeoutOption('10 seconds'))

        // The daemon still finishes the turn it accepted from the CLI that is now gone.
        const client = yield* connect(ws(slot.file, project), { token })
        const runOf = client.invoke(runsList, { threadId }).pipe(
          Effect.map(runs => runs[0]),
          Effect.orElseSucceed(() => undefined),
        )
        const completed = yield* eventually(
          runOf.pipe(Effect.map(run => (run?.state === 'completed' ? run : undefined))),
          'the detached run never reached completed after the CLI that started it exited',
          '60 seconds',
        )
        assert.strictEqual(completed.state, 'completed')
        const answered = yield* eventually(
          client.invoke(messagesList, { thread: threadId, limit: 50 }).pipe(
            Effect.map(page => (JSON.stringify(page.messages).includes('detached answer') ? page : undefined)),
            Effect.orElseSucceed(() => undefined),
          ),
          'the detached turn never posted its answer to the thread',
          '30 seconds',
        )
        assert.strictEqual(answered.messages.length > 0, true)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // A daemon and a project runtime boot from sources, a scripted turn with a 2 s tool call, then a poll once the CLI is
    // killed: measured well under a minute alone, and the batch runs several suites at once.
    120_000,
  )

  it.live(
    'refuses --detach when no shared server answers, naming `notre server restart` and starting none',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const command = yield* oneShot({
          args: ['-p', 'detach-me', '--detach'],
          project: dirs.project,
          env: { HOME: dirs.home, NOTRECODE_HOME: dirs.home, PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin' },
        })
        const code = yield* command.handle.exitCode.pipe(Effect.timeoutOption('30 seconds'))
        const both = yield* command.text()
        const output = `${both.stdout}${both.stderr}`
        assert.isTrue(Option.isSome(code), `the one-shot command never exited: ${output.slice(0, 800)}`)
        assert.notStrictEqual(Option.isSome(code) ? Number(code.value) : undefined, 0, `--detach without a server must fail: ${output.slice(0, 800)}`)
        // `notre serve` serves the web transport and writes `servers/served.json`; the daemon `--detach` submits to is the one
        // at `servers/<build>-<envKey>/server.json`, which `notre server restart` (or a `notre` in a project) publishes. The
        // refusal used to name `notre serve`, so a reader who took it landed on the same sentence again.
        assert.include(output, 'notre server restart', `the refusal names the command that starts a shared server: ${output.slice(0, 800)}`)
        // A refusal, not a fallback: attaching nowhere must not leave a daemon behind.
        const slot = yield* readServer(dirs.home)
        assert.isUndefined(slot, '--detach started a shared server instead of refusing')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    60_000,
  )
})
