import { assert, describe, it } from '@effect/vitest'
import { runsList } from '@notrecode/runs/contracts'
import { messagesList, threadsList } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Cause, Effect, FileSystem, Option, Path, Queue, Ref, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { sharedServerSlots } from '../src/shared-server/attach.ts'
import { scratch } from '@notrecode/cli-testing/scratch'
import { cli, daemonKnobs, eventually, killDaemons, platform, readServer, ws } from './shared-server.ts'

/**
 * The REPL as a thin client (plans/03-harness.md "Shared kernel for terminal sessions", chunk E6): real `notre repl`
 * processes, line mode over piped stdin, on one shared daemon. Every claim here is cross-process, which is why it is a
 * system test: one daemon for two projects, each turn in the terminal's own thread environment, `/project`, the session
 * that ends with a killed terminal interrupting only its own run, and a SIGKILLed daemon recovered by `reconnect()`.
 */

/** Waits a boot, a project runtime and a scripted turn out: the machine runs several suites at once during a batch. */
const patient = '60 seconds'

const spawn = (options: {
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly stdin: 'pipe' | 'ignore'
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const node = globalThis.process?.execPath ?? 'node'
    const handle = yield* spawner.spawn(
      ChildProcess.make(node, [cli, ...options.args], {
        cwd: options.cwd,
        // The real spawner applies the shared server's daemon allowlist; a terminal keeps its own environment.
        env: options.env,
        extendEnv: true,
        stdin: options.stdin,
        killSignal: 'SIGKILL',
      }),
    )

    return { handle, pid: Number(handle.pid) }
  })

/** One `notre repl` in line mode (piped stdin): a queue for the lines a person would type, and both output streams. */
const repl = (options: { readonly project: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    // Line mode (`notre repl`, piped stdin): the same command a person runs, with the terminal replaced by a pipe.
    const spawned = yield* spawn({ args: ['repl'], cwd: options.project, env: options.env, stdin: 'pipe' })
    const lines = yield* Queue.unbounded<string, Cause.Done>()
    const stdout = yield* Ref.make('')
    const stderr = yield* Ref.make('')
    yield* Stream.fromQueue(lines).pipe(Stream.encodeText, Stream.run(spawned.handle.stdin), Effect.forkScoped)
    yield* spawned.handle.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach(text => Ref.update(stdout, current => current + text)),
      Effect.forkScoped,
    )
    yield* spawned.handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach(text => Ref.update(stderr, current => current + text)),
      Effect.forkScoped,
    )

    const text = () => Effect.all({ stdout: Ref.get(stdout), stderr: Ref.get(stderr) })
    const type = (line: string) => Queue.offer(lines, `${line}\n`)
    const waitFor = (needle: string, message: string, timeout: `${number} seconds` = patient) =>
      eventually(
        Effect.map(text(), both => (both.stdout.includes(needle) || both.stderr.includes(needle) ? both : undefined)),
        message,
        timeout,
      )
    return { ...spawned, text, type, waitFor }
  })

/** Kills the daemons a REPL started (detached children), never another process: by the pid its slot file names. */
const killSlotDaemon = (home: string) =>
  Effect.gen(function* () {
    const slot = yield* readServer(home).pipe(Effect.orElseSucceed(() => undefined))
    if (slot === undefined) return
    yield* killDaemons([slot.file.pid])
  }).pipe(Effect.orElseSucceed(() => undefined))

/** Footprints of the processes this test left running: the numbers plans/03 §9 records, reported, never asserted. */
const reportFootprints = (options: { readonly repls: ReadonlyArray<number>; readonly daemon: number | undefined }) =>
  Effect.gen(function* () {
    if (globalThis.process?.platform !== 'darwin') return
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const footprint = (pid: number) =>
      Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(ChildProcess.make('footprint', ['-p', `${pid}`], { stdin: 'ignore' }))
          const [stdout] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 2 })

          // `footprint -p` prints a table: the one line plans/03 records is `phys_footprint:`.
          return /phys_footprint:\s*[\d.]+\s*[KMG]B/u.exec(stdout)?.[0] ?? '(no phys_footprint line)'
        }),
      ).pipe(Effect.orElseSucceed(() => '(footprint failed)'))
    for (const pid of options.repls) yield* Effect.logInfo(`thin REPL ${pid}: ${yield* footprint(pid)}`)
    if (options.daemon !== undefined) yield* Effect.logInfo(`shared daemon ${options.daemon} (2 projects): ${yield* footprint(options.daemon)}`)
  }).pipe(Effect.orElseSucceed(() => undefined))

describe('notre repl as a thin client', () => {
  it.live(
    'two terminals share one daemon: scripted turns, per-thread environments, /project, a killed terminal cancelling only its run, reconnect after SIGKILL',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        const pb = path.join(dirs.root, 'pb')
        yield* Effect.forEach([pa, pb], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true })
        const [paReal, pbReal] = yield* Effect.all([fs.realPath(pa), fs.realPath(pb)])
        // Tools run unasked, so a scripted turn reaches its shell command instead of parking on an approval.
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([
            // The scripted provider keys its queue by the conversation's first message, so one thread's turns are the
            // consecutive steps of one match: the first terminal's thread probes, answers, then sleeps, then answers.
            { match: 'probe-one', toolCalls: [{ name: 'shell_run', params: { command: 'printf %s "$NOTRE_PROBE"' } }] },
            { match: 'probe-one', text: ['one done'] },
            { match: 'probe-one', toolCalls: [{ name: 'shell_run', params: { command: 'sleep 5' } }] },
            { match: 'probe-one', text: ['slow done'] },
            { match: 'probe-two', toolCalls: [{ name: 'shell_run', params: { command: 'printf %s "$NOTRE_PROBE"' } }] },
            { match: 'probe-two', text: ['two done'] },
            { match: 'after the crash', text: ['back online'] },
          ]),
        )
        const common = { HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_SCRIPTED_MODEL: script, PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin' }

        // The daemon first, with the knobs only a test can set: the REPLs then attach to it under `auto`.
        const daemon = yield* spawn({
          args: ['server', 'run'],
          cwd: dirs.home,
          env: { NOTRECODE_HOME: dirs.home, NOTRECODE_SCRIPTED_MODEL: script, ...daemonKnobs },
          stdin: 'ignore',
        })
        yield* Effect.addFinalizer(() => daemon.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')))
        yield* Effect.addFinalizer(() => killSlotDaemon(dirs.home))
        const daemonLog = yield* Ref.make('')
        yield* daemon.handle.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach(text => Ref.update(daemonLog, current => current + text)),
          Effect.forkScoped,
        )
        const slot = yield* eventually(readServer(dirs.home), 'the shared server wrote no server.json').pipe(
          Effect.catchCause(() =>
            Effect.flatMap(Ref.get(daemonLog), log => Effect.fail(new Error(`the shared server wrote no server.json: ${log.slice(0, 1500)}`))),
          ),
        )
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const infoWith = (sessions: number, message: string) =>
          eventually(
            sharedServerSlots.daemonInfo({ url: slot.file.url, token }).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.map(found => (found !== undefined && found.sessions >= sessions ? found : undefined)),
            ),
            message,
            // A REPL boots every built-in plugin from sources before it attaches, as a one-shot does: the dial's 30 s.
            '30 seconds',
          )

        // One terminal at a time: the first attach boots pa in the daemon (1–2 s), and a second probe lands while that
        // boot holds the event loop. A person opens terminals one after another, so the test does too.
        const one = yield* repl({ project: pa, env: { ...common, NOTRE_PROBE: 'one' } })
        yield* Effect.addFinalizer(() => one.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')))
        yield* infoWith(1, 'the first REPL attached a session to the shared daemon')
        const two = yield* repl({ project: pb, env: { ...common, NOTRE_PROBE: 'two' } })
        yield* Effect.addFinalizer(() => two.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')))
        const info = yield* infoWith(2, 'the second REPL attached a session to the shared daemon')
        for (const terminal of [one, two]) {
          const both = yield* terminal.text()
          assert.notInclude(`${both.stdout}${both.stderr}`, 'in-process', 'a thin REPL never falls back to its own runtime')
        }
        assert.strictEqual(info.pid, daemon.pid, 'the daemon the test started is the one both terminals attached to')
        const slots = (yield* fs.readDirectory(path.join(dirs.home, 'servers'))).filter(name => name !== 'key')
        assert.strictEqual(slots.length, 1, 'two terminals of one build and secret set share one slot')

        // Each turn answers, and its shell ran in the environment of the terminal that bound the thread.
        yield* one.type('probe-one')
        yield* two.type('probe-two')
        yield* one.waitFor('one done', 'the first REPL rendered its scripted answer')
        yield* two.waitFor('two done', 'the second REPL rendered its scripted answer')
        const client = yield* connect(ws(slot.file, paReal), { token })
        const clientPb = yield* connect(ws(slot.file, pbReal), { token })
        const messagesOf = (connection: typeof client, project: string) =>
          Effect.gen(function* () {
            const page = yield* connection.invoke(threadsList, { project, limit: 5 })
            const all = yield* Effect.forEach(page.threads, thread => connection.invoke(messagesList, { thread: thread.id, limit: 50 }), {
              concurrency: 2,
            })

            return JSON.stringify(all)
          })
        const paMessages = yield* messagesOf(client, paReal)
        assert.include(paMessages, 'one', `the first terminal's thread ran its shell with its own environment: ${paMessages.slice(0, 800)}`)
        const pbMessages = yield* messagesOf(clientPb, pbReal)
        assert.include(pbMessages, 'two', `the second terminal's thread ran its shell with its own environment: ${pbMessages.slice(0, 800)}`)

        // `/project <path>` moves this session to another project; `/project` lists every hosted one.
        yield* two.type(`/project ${pa}`)
        yield* two.waitFor(paReal, 'the second REPL switched to the first project')
        yield* two.type('/project')
        const listed = yield* two.waitFor(pbReal, 'the second REPL lists every hosted project')
        assert.include(`${listed.stdout}${listed.stderr}`, paReal)

        // A terminal that dies mid-turn interrupts only the run it started: the other terminal's turn stays completed.
        const threadNamed = (connection: typeof client, project: string, title: string) =>
          eventually(
            connection.invoke(threadsList, { project, limit: 20 }).pipe(Effect.map(page => page.threads.find(thread => thread.title === title))),
            `no thread titled ${title}`,
          )
        const runOf = (connection: typeof client, threadId: string) =>
          connection.invoke(runsList, { threadId }).pipe(
            Effect.map(runs => runs[0]),
            Effect.orElseSucceed(() => undefined),
          )
        // The second message continues the first terminal's thread: one thread, then a second run that sleeps.
        const before = yield* one.text()
        yield* one.type('sleep five seconds')
        // The terminal binds its run to its session (`server.bind`) once `agent.run` answers, and only then reads the run's
        // events: the first tool line it prints is the sign the daemon knows the run is this terminal's. A run seen
        // `running` on the daemon may not be bound yet, and a terminal killed then has told nobody the run was its own.
        yield* eventually(
          Effect.map(one.text(), now =>
            `${now.stdout.slice(before.stdout.length)}${now.stderr.slice(before.stderr.length)}`.includes('[tool ') ? now : undefined,
          ),
          'the first terminal never printed its slow turn’s tool call',
          patient,
        )
        const slowThread = yield* threadNamed(client, paReal, 'probe-one')
        const slowRun = yield* eventually(
          runOf(client, slowThread.id).pipe(Effect.map(run => (run?.state === 'running' ? run : undefined))),
          "the first terminal's slow turn never started",
        )
        yield* one.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds'))
        const cancelled = yield* eventually(
          runOf(client, slowThread.id).pipe(Effect.map(run => (run?.runId === slowRun.runId && run.state === 'cancelled' ? run : undefined))),
          'killing the first terminal cancelled the run it started',
        )
        assert.strictEqual(cancelled.state, 'cancelled')
        const keptThread = yield* threadNamed(clientPb, pbReal, 'probe-two')
        const keptRun = yield* runOf(clientPb, keptThread.id)
        assert.strictEqual(keptRun?.state, 'completed', "the other terminal's completed run is untouched")

        // A SIGKILLed daemon: the next line makes `reconnect()` resolve the slot, start one, re-attach and re-bind.
        const oldPid = (yield* eventually(readServer(dirs.home), 'the slot file is still there')).file.pid
        yield* daemon.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds'))
        yield* two.type('after the crash')
        yield* two.waitFor('back online', 'the surviving terminal reconnected to a fresh daemon and ran its turn')
        const fresh = yield* eventually(
          readServer(dirs.home).pipe(Effect.map(latest => (latest !== undefined && latest.file.pid !== oldPid ? latest : undefined))),
          'a fresh daemon replaced the one that was killed',
        )
        assert.notStrictEqual(fresh.file.pid, oldPid)

        yield* reportFootprints({ repls: [two.pid], daemon: fresh.file.pid })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Four CLI spawns from sources, two project runtimes, a scripted turn with a 5 s tool call, a kill and a restart; the
    // batch runs several suites at once, so the budget is generous (measured 45–95 s alone).
    240_000,
  )
})
