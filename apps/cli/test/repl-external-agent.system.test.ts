import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { runsList } from '@notrecode/runs/contracts'
import { Cause, Effect, FileSystem, Option, Path, Queue, Ref, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { serverInfo } from '../src/shared-server/server-plugin.ts'
import { scratch } from '@notrecode/cli-testing/scratch'
import { cli, daemonKnobs, dial, eventually, killDaemons, platform, readServer, spawnDaemon, ws } from './shared-server.ts'

/**
 * The REPL's first message on a subscription CLI agent answers, over the shared server a terminal attaches to.
 *
 * `notre` on a terminal is the REPL as a thin client (`cli.sharedServer` defaults to `auto`), so the turn runs in the
 * daemon's project runtime, not in the terminal's process. That credential is the person at this keyboard: a token the
 * daemon mints for itself into the home's slot (mode 0600). When the project app handed the kernel an ordinary session
 * instead of the owner's own, `callerRootedAtOwner` was false for every call a terminal made, and `runs.start` refused
 * the external-agent kind (owner-only) that a turn on a subscription CLI starts. `agent.run` had already answered with
 * its run id, the refusal was only a daemon warning, and the REPL waited for a run that never got a journal: `[thread …]`,
 * no run row, no error, forever (qa 2026-12-09 finding 1). `--model offline/default` looked fine only because `agent.turn`
 * is not owner-only. `notre chat` looked fine because it runs the turn in its own process, as the local owner.
 *
 * A second terminal, attached once the first one left, must answer too (qa 2026-12-11 finding 1): the daemon boots a
 * project inside the first terminal's connection, and the CLI profile handed the built-ins that whole fiber context as
 * their "platform", its `Scope` included. The external runtimes forked their `runs.start` into that scope, so once the
 * first terminal closed every later terminal printed `[thread …]` and nothing else, with no run row and no error.
 *
 * A fake `claude` first on PATH stands in for the official CLI (`plugins/agent-runtimes/test/fixtures/fake-cli.mjs`), so
 * the test spends no subscription and needs no login.
 */

/** The prompt a subscription CLI turn sends: the stub answers it with `done` on its own line. */
const sayHi = 'say hi to the stub'

/** A scratch home whose `notre` runs subscription CLI agents, with a fake `claude` first on PATH. */
const scratchWithFakeCli = (dirs: { readonly root: string; readonly home: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const bin = path.join(dirs.root, 'bin')
    yield* fs.makeDirectory(bin, { recursive: true })
    const fake = yield* path.fromFileUrl(new URL('../../../plugins/agent-runtimes/test/fixtures/fake-cli.mjs', import.meta.url))
    const shim = path.join(bin, 'claude')
    yield* fs.writeFileString(shim, `#!/bin/sh\nexec '${host.execPath}' '${fake}' "$@"\n`)
    yield* fs.chmod(shim, 0o755)
    // A stub CLI needs no notrecode MCP server beside it, and this test reads only its answer.
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify({
        approvals: { mode: 'full-access' },
        // The turn's warm session stops once idle (10 min by default): short here, so the case sees its CLI and keeper go.
        plugins: { builtin: { 'agent-runtimes': { enabled: true, config: { mcpGateway: false, claudeIdleMs: 1_000 } } } },
      }),
    )

    return { bin, env: { PATH: `${bin}:${globalThis.process?.env.PATH ?? ''}` } }
  })

/** One `notre repl` in line mode (piped stdin): a queue for the lines a person would type, and one text of both streams. */
const repl = (options: { readonly project: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const node = globalThis.process?.execPath ?? 'node'
    const handle = yield* spawner.spawn(
      // `--agent`: the turn that hangs is a subscription CLI's, and the default agent in a scratch home is the native one.
      ChildProcess.make(node, [cli, 'repl', '--agent', 'claude-code'], {
        cwd: options.project,
        env: options.env,
        extendEnv: true,
        stdin: 'pipe',
        killSignal: 'SIGKILL',
      }),
    )
    const lines = yield* Queue.unbounded<string, Cause.Done>()
    const output = yield* Ref.make('')
    const append = (text: string) => Ref.update(output, current => current + text)
    yield* Stream.fromQueue(lines).pipe(Stream.encodeText, Stream.run(handle.stdin), Effect.forkScoped)
    yield* handle.stdout.pipe(Stream.decodeText(), Stream.runForEach(append), Effect.forkScoped)
    yield* handle.stderr.pipe(Stream.decodeText(), Stream.runForEach(append), Effect.forkScoped)

    return { handle, lines, text: () => Ref.get(output) }
  })

describe('notre repl, first message, subscription CLI agent', () => {
  it.live(
    'the answer streams back through the shared server the terminal attaches to',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const fake = yield* scratchWithFakeCli(dirs)
        const env = { NOTRECODE_HOME: dirs.home, HOME: dirs.home, ...daemonKnobs, ...fake.env }
        // The daemon first, and its project booted before the terminal dials it: a first attach that outran the client's
        // dial timeout would run the REPL in-process, which answers without ever reaching the credential this test is about.
        const daemon = yield* spawnDaemon({ home: dirs.home, env, stdin: 'ignore' })
        const daemonLog = yield* Ref.make('')
        const keep = (text: string) => Ref.update(daemonLog, current => (current + text).slice(-8_000))
        yield* daemon.stdout.pipe(Stream.decodeText(), Stream.runForEach(keep), Effect.forkScoped)
        yield* daemon.stderr.pipe(Stream.decodeText(), Stream.runForEach(keep), Effect.forkScoped)
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const slot = yield* readServer(dirs.home).pipe(Effect.orElseSucceed(() => undefined))
            // The daemon this test started, by the pid its own slot names: never another process.
            if (slot !== undefined) yield* killDaemons([slot.file.pid])
            yield* daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds'))
          }).pipe(Effect.orElseSucceed(() => undefined)),
        )
        const slot = yield* eventually(readServer(dirs.home), 'the daemon to publish its slot', '60 seconds')
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()

        const listRuns = Effect.scoped(
          Effect.gen(function* () {
            const client = yield* dial(ws(slot.file, dirs.project), token)
            return yield* client.invoke(runsList, { limit: 5 })
          }),
        )

        const stalled = (label: string, screen: string) =>
          Effect.gen(function* () {
            const log = yield* fs.readFileString(path.join(slot.directory, 'server.log')).pipe(Effect.orElseSucceed(() => '(no server.log)'))
            const runs = yield* listRuns.pipe(Effect.orElseSucceed(() => []))
            return yield* Effect.die(
              new Error(
                [
                  `the ${label} REPL never answered its first message on the external agent`,
                  `terminal:\n${screen}`,
                  `daemon log:\n${log}`,
                  `daemon output:\n${yield* Ref.get(daemonLog)}`,
                  `runs: ${JSON.stringify(runs.map(run => [run.kind, run.state]))}`,
                  `keepers: ${JSON.stringify(yield* fs.readDirectory(path.join(dirs.home, 'agent-runtimes', 'keepers')).pipe(Effect.orElseSucceed(() => [])))}`,
                ].join('\n'),
              ),
            )
          })

        /** One terminal's first message, answered: the screen up to its id-prefixed prompt, or a failure with what the daemon saw. */
        const firstMessage = (label: string) =>
          Effect.gen(function* () {
            const terminal = yield* repl({ project: dirs.project, env: { ...env, NOTRECODE_SHARED_SERVER: 'auto' } })
            yield* Effect.addFinalizer(() =>
              Effect.gen(function* () {
                yield* Queue.end(terminal.lines).pipe(Effect.ignore)
                yield* terminal.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds'))
              }).pipe(Effect.orElseSucceed(() => undefined)),
            )
            yield* Queue.offer(terminal.lines, `${sayHi}\n`)
            // The id-prefixed prompt is the turn's end: line mode draws it again only once `turns.run` returned, so this
            // waits for the answer instead of for the thread the REPL prints first.
            const answered = yield* Effect.map(terminal.text(), text => (/notre [0-9a-f]{8} › /u.test(text) ? text : undefined)).pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: (text): text is string => text !== undefined }),
              Effect.timeoutOption('120 seconds'),
            )
            if (Option.isSome(answered) && answered.value !== undefined) return { terminal, screen: answered.value }
            return yield* stalled(label, yield* terminal.text())
          })

        // Answered only once the daemon booted this project: the terminal's own dial then finds it up, also on a loaded host.
        yield* listRuns

        const first = yield* firstMessage('first')
        const screen = first.screen
        assert.match(screen, /\[thread [0-9a-f]{8}-/u, 'the first message opens a thread')
        assert.notInclude(screen, 'shared server unavailable', 'the turn ran on the shared server, not in a fallback process')
        assert.include(screen, 'done', 'the stub CLI answered the turn')
        assert.notInclude(screen, 'the turn failed', 'the turn started and completed')

        // The run the turn started is the external CLI's, and it completed: what a refused `runs.start` never records.
        const runs = yield* listRuns
        const run = runs.find(candidate => candidate.kind === 'agent.external.claude-code')
        assert.strictEqual(run?.kind, 'agent.external.claude-code', 'a subscription CLI turn ran')
        assert.strictEqual(run?.state, 'completed', 'the turn completed')

        // Nothing outlives its owner: once the warm session is idle, its CLI stops and the keeper removes its record and exits.
        // Its end log (`.end.jsonl`) stays a week on purpose, so the directory itself is not empty.
        const keepers = path.join(dirs.home, 'agent-runtimes', 'keepers')
        yield* eventually(
          Effect.map(fs.readDirectory(keepers).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])), names =>
            names.some(name => name.endsWith('.json')) ? undefined : names,
          ),
          'the keeper of a finished turn to exit',
          '30 seconds',
        )

        // The first terminal leaves (end of input, as Ctrl-D does), and the daemon sees its connection and session end:
        // what used to close the scope the external runtimes start their runs in.
        yield* Queue.end(first.terminal.lines)
        yield* first.terminal.handle.exitCode.pipe(Effect.timeoutOption('30 seconds'))
        yield* eventually(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* dial(ws(slot.file, dirs.project), token)
              const info = yield* client.invoke(serverInfo, {})

              return info.sessions === 0 ? info : undefined
            }),
          ).pipe(Effect.orElseSucceed(() => undefined)),
          'the first terminal to detach',
          '30 seconds',
        )

        const second = yield* firstMessage('second')
        assert.include(second.screen, 'done', 'a terminal attached after another one left still runs its turn')
        assert.notInclude(second.screen, 'never started')
        const external = (yield* listRuns).filter(candidate => candidate.kind === 'agent.external.claude-code')
        assert.deepStrictEqual(
          external.map(candidate => candidate.state),
          ['completed', 'completed'],
          'each terminal journaled and completed its own CLI turn',
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Three process boots (a daemon and two terminals) plus two CLI turns, on a host a batch shares.
    300_000,
  )
})
