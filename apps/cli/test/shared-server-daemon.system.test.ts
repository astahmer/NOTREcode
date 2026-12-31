import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { configGet } from '@notrecode/config/contracts'
import { runsCancel, runsDriving, runsGet } from '@notrecode/runs/contracts'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { runtimeInfo, trustGrant } from '@notrecode/runtime'
import { Deferred, Effect, Exit, Fiber, FileSystem, Option, Path, Ref, Schedule, Scope, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { serverBind, serverInfo, serverSession } from '../src/shared-server/server-plugin.ts'
import { scratch } from '@notrecode/cli-testing/scratch'
import { type ServerSlot, dial, eventually, platform, readServer, spawnDaemon, ws } from './shared-server.ts'

/** The knobs the daemon reads at start: a short project idle window, and whatever idle window a test needs. */
const knobs = (idleMs: number) => ({
  NOTRECODE_SHARED_SERVER_IDLE_MS: `${idleMs}`,
  NOTRECODE_SHARED_SERVER_PROJECT_IDLE_MS: '800',
  NOTRECODE_SHARED_SERVER_GRACE_MS: '200',
})

/** The daemon's stderr, line by line: a case waits on a `booted` line, and a start failure names what the daemon said. */
const daemonLog = (daemon: ChildProcessSpawner.ChildProcessHandle) =>
  Effect.gen(function* () {
    const log = yield* Ref.make<ReadonlyArray<string>>([])
    yield* daemon.stderr.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach(line => Ref.update(log, lines => [...lines, line])),
      Effect.forkScoped,
    )

    return log
  })

/**
 * The daemon's ready signal: `server.json`, which it publishes once its router listens and the token is on disk. A
 * `server run` imports the whole CLI from sources before that (3 s on an idle machine, over the 10 s clock the wait
 * this replaces put on the file when the suite loads the machine), so it follows the daemon rather than a clock: it
 * answers when the file lands, fails at once with what the daemon printed when the process exits first, and is
 * otherwise bounded by the case's own ceiling.
 */
const readySlot = (options: { readonly home: string; readonly daemon: ChildProcessSpawner.ChildProcessHandle; readonly log: Ref.Ref<ReadonlyArray<string>> }) =>
  Effect.gen(function* () {
    const ready = readServer(options.home).pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: (slot): slot is ServerSlot => slot !== undefined }),
    )
    const exited = Effect.gen(function* () {
      const code = yield* options.daemon.exitCode
      const lines = yield* Ref.get(options.log)
      const printed = lines.length === 0 ? '' : `:\n${lines.slice(-10).join('\n')}`
      return yield* Effect.fail(new Error(`the daemon exited ${code} before it published server.json${printed}`))
    })
    // `repeat` keeps the `undefined` its predicate narrows away, so this branch is the type's way out, not a runtime one.
    const slot = yield* Effect.raceFirst(ready, exited)
    if (slot === undefined) return yield* Effect.fail(new Error('server.json did not appear'))

    return slot
  })

const exitWithin = (child: ChildProcessSpawner.ChildProcessHandle, duration: `${number} seconds`) =>
  Effect.gen(function* () {
    const exit = yield* child.exitCode.pipe(Effect.timeoutOption(duration))

    return Option.getOrUndefined(Option.map(exit, code => Number(code)))
  })

describe('notre server run: one daemon, one runtime per project', () => {
  it.live(
    'SIGTERM shuts down the daemon cleanly and releases its slot',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const daemon = yield* spawnDaemon({ home: dirs.home, env: knobs(600_000) })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        const log = yield* daemonLog(daemon)
        yield* readySlot({ home: dirs.home, daemon, log })
        yield* daemon.kill({ killSignal: 'SIGTERM' })
        assert.strictEqual(yield* exitWithin(daemon, '20 seconds'), 0)
        assert.isUndefined(yield* readServer(dirs.home))
      }).pipe(Effect.scoped, Effect.provide(platform)),
    120_000,
  )

  it.live(
    'SIGTERM does not wait out the grace of a terminal that just left',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A grace past the exit bound below: a stop that waits it out fails this case, however fast the machine is.
        const daemon = yield* spawnDaemon({ home: dirs.home, env: { ...knobs(600_000), NOTRECODE_SHARED_SERVER_GRACE_MS: '600000' } })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        const log = yield* daemonLog(daemon)
        const slot = yield* readySlot({ home: dirs.home, daemon, log })
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const project = yield* fs.realPath(dirs.project)
        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* dial(ws(slot.file, project), token)
            const attached = yield* client
              .stream(serverSession, { cwd: project, project, env: { PATH: '/usr/bin' }, client: { pid: 1, build: 'test' } })
              .pipe(Stream.take(1), Stream.runCollect)
            assert.deepStrictEqual(
              [...attached].map(event => event._tag),
              ['Attached'],
            )
          }),
        )
        // `kill` answers once the process is gone, so the bound goes on it.
        const stopped = yield* daemon.kill({ killSignal: 'SIGTERM' }).pipe(Effect.timeoutOption('15 seconds'))
        assert.isTrue(Option.isSome(stopped), 'the daemon was still running 15 s after SIGTERM')
        assert.strictEqual(yield* exitWithin(daemon, '1 seconds'), 0)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    120_000,
  )

  it.live(
    'boots a project per attach (once under concurrent asks), isolates trust and config, unloads an idle project, refuses no-project requests, and exits when its last terminal leaves',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        const pb = path.join(dirs.root, 'pb')
        yield* fs.makeDirectory(pa, { recursive: true })
        yield* fs.makeDirectory(pb, { recursive: true })
        // Both project configs exist before the daemon boots them: a `.notrecode` directory created later is not watched.
        yield* fs.makeDirectory(path.join(pa, '.notrecode'), { recursive: true })
        yield* fs.writeFileString(path.join(pa, '.notrecode', 'config.json'), JSON.stringify({ approvals: { mode: 'auto-edit' } }))
        // pb has a project config to load, so it is genuinely untrusted (a project with nothing to load reports trusted).
        yield* fs.makeDirectory(path.join(pb, '.notrecode'), { recursive: true })
        yield* fs.writeFileString(path.join(pb, '.notrecode', 'config.json'), JSON.stringify({ approvals: { mode: 'ask' } }))
        const paReal = yield* fs.realPath(pa)
        const pbReal = yield* fs.realPath(pb)
        // A grant survives an edit of the trusted project's config, so the live-apply path is what this test observes
        // (the default reasks after every edit, which would flip the project back to untrusted instead).
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ trust: { reaskOnChange: false } }))
        // A long daemon idle window: this test checks per-project unloading, not the daemon's own exit.
        const daemon = yield* spawnDaemon({ home: dirs.home, env: knobs(60_000) })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        // The daemon's diagnostics: one `booted` line per runtime boot is the observable single-flight proof.
        const log = yield* daemonLog(daemon)
        const boots = () => Ref.get(log).pipe(Effect.map(lines => lines.filter(line => line.includes('booted')).length))
        const someBoots = (atLeast: number) =>
          eventually(boots().pipe(Effect.map(count => (count >= atLeast ? count : undefined))), `the daemon logged ${atLeast} project boot(s)`)

        const slot = yield* readySlot({ home: dirs.home, daemon, log })
        const info = yield* fs.stat(path.join(slot.directory, 'server.json'))
        assert.strictEqual(info.mode & 0o777, 0o600, 'server.json is 0600')
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        assert.strictEqual(token.length, 64, 'the token is 32 bytes hex')
        // The slot token is the only credential: a terminal that does not hold it reaches no project runtime.
        const refused = yield* Effect.flip(Effect.scoped(dial(ws(slot.file, paReal), `${token}00`)))
        assert.strictEqual(refused._tag, 'Unauthenticated', 'an unknown token is refused before any operation runs')

        yield* Effect.scoped(
          Effect.gen(function* () {
            const pbScope = yield* Scope.make()
            const [paClient, pbClient] = yield* Effect.all([dial(ws(slot.file, paReal), token), Scope.provide(pbScope)(dial(ws(slot.file, pbReal), token))], {
              concurrency: 2,
            })
            assert.strictEqual((yield* paClient.invoke(runtimeInfo, {})).project, paReal, 'each connection gets its own project runtime')
            assert.strictEqual((yield* pbClient.invoke(runtimeInfo, {})).project, pbReal)
            const hosted = yield* paClient.invoke(serverInfo, {})
            assert.deepStrictEqual(hosted.projects.map(project => project.project).sort(), [paReal, pbReal].sort(), 'both projects are hosted in one process')
            assert.strictEqual(hosted.pid, Number(daemon.pid), 'server.info reports the daemon pid')
            assert.strictEqual(yield* someBoots(2), 2, 'two projects, two boots in one daemon')

            // Two more terminals attach to pa at once: they share its boot instead of starting another runtime.
            yield* Effect.scoped(
              Effect.all([dial(ws(slot.file, paReal), token), dial(ws(slot.file, paReal), token)], {
                concurrency: 2,
              }),
            )
            // One round trip first, so a boot line the daemon logged during the attaches has been read before asserting.
            assert.strictEqual((yield* paClient.invoke(serverInfo, {})).projects.length, 2)
            assert.strictEqual(yield* boots(), 2, 'concurrent asks for one project boot it once')

            // Isolation: a trust grant and the project's config apply to pa's runtime only.
            const grant = yield* paClient.invoke(trustGrant, { project: paReal, confirm: true })
            assert.strictEqual(grant.status, 'trusted')
            assert.strictEqual((yield* paClient.invoke(runtimeInfo, {})).trust?.status, 'trusted')
            assert.strictEqual((yield* pbClient.invoke(runtimeInfo, {})).trust?.status, 'untrusted', 'pb stays untrusted')
            // The project layer is what carries the grant: untrusted, its value is read but inactive; granted, it applies to
            // that runtime only. `approvals` itself keeps the stricter installation value (a project cannot loosen it).
            const projectLayer = (settings: typeof configGet.output.Type) => settings.settings[0]?.layers.find(layer => layer.source === 'project')
            assert.strictEqual(projectLayer(yield* pbClient.invoke(configGet, { key: 'approvals.mode' }))?.active, false, 'pb project config stays inert')
            yield* fs.writeFileString(path.join(pa, '.notrecode', 'config.json'), JSON.stringify({ approvals: { mode: 'full-auto' } }))
            yield* eventually(
              paClient.invoke(configGet, { key: 'approvals.mode' }).pipe(
                Effect.map(settings => {
                  const layer = projectLayer(settings)
                  return layer?.active === true && layer.value === 'full-auto' ? settings : undefined
                }),
                Effect.orElseSucceed(() => undefined),
              ),
              'the project config edit never applied to pa',
            )
            assert.strictEqual(projectLayer(yield* pbClient.invoke(configGet, { key: 'approvals.mode' }))?.active, false, 'pb keeps its own config')

            // A terminal's session keeps its project loaded: the daemon only unloads a project with no sessions.
            const attached = yield* Deferred.make<void>()
            const session = yield* paClient
              .stream(serverSession, { cwd: paReal, project: paReal, env: { PATH: '/usr/bin' }, client: { pid: 1, build: 'test' } })
              .pipe(
                Stream.tap(event => (event._tag === 'Attached' ? Deferred.succeed(attached, undefined) : Effect.void)),
                Stream.runDrain,
                Effect.forkScoped,
              )
            yield* Deferred.await(attached)
            const withSession = yield* paClient.invoke(serverInfo, {})
            assert.strictEqual(withSession.sessions, 1, 'one session is attached')
            assert.strictEqual(withSession.projects.find(project => project.project === paReal)?.sessions, 1)

            // Closing pb's last connection unloads pb within an idle window; pa keeps running for its session.
            yield* Scope.close(pbScope, Exit.void)
            const unloaded = yield* paClient
              .invoke(serverInfo, {})
              .pipe(
                Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: current => !current.projects.some(project => project.project === pbReal) }),
                Effect.timeoutOption('3 seconds'),
              )
            assert.isTrue(Option.isSome(unloaded), 'pb was unloaded within 3 s of its last connection closing')
            assert.isTrue(
              Option.getOrThrow(unloaded).projects.some(project => project.project === paReal),
              'pa stays loaded while its session is attached',
            )
            assert.strictEqual((yield* paClient.invoke(serverInfo, {})).sessions, 1, 'its session survived the unload of the other project')
            yield* Fiber.interrupt(session)
          }),
        )

        // A request that names no project reaches only the daemon-level routes: the token is checked there, and an
        // operation the daemon does not answer itself is still refused for want of a project.
        const response = yield* Effect.promise(() => fetch(`${slot.file.url}/invoke/server.info`, { method: 'POST', body: '{}' }))
        assert.strictEqual(response.status, 401, 'the daemon-level routes need the slot token')
        const withoutProject = yield* Effect.promise(() => fetch(`${slot.file.url}/invoke/threads.list`, { method: 'POST', body: '{}' }))
        assert.strictEqual(withoutProject.status, 400)

        // A second daemon in the same slot loses the lock and exits 0 without disturbing the first.
        const second = yield* spawnDaemon({ home: dirs.home })
        yield* Effect.addFinalizer(() => second.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        assert.strictEqual(yield* exitWithin(second, '20 seconds'), 0, 'the second daemon exits 0')

        // Its idle window is long, so the daemon that hosted both projects is still up for the next terminal.
        assert.isTrue(yield* daemon.isRunning)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI twice from sources (~1.5 s boot each), waits two idle windows and one exit.
    45_000,
  )

  it.live(
    'keeps a project loaded while a run waits for an approval, then unloads it once the run ends',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        yield* fs.makeDirectory(pa, { recursive: true })
        // One scripted turn calls a shell command; the default `ask` approval mode parks the run on its approval.
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([{ toolCalls: [{ name: 'shell_run', params: { command: 'printf approval-probe' } }] }, { text: ['done'] }]),
        )
        const daemon = yield* spawnDaemon({ home: dirs.home, env: { ...knobs(60_000), NOTRECODE_SCRIPTED_MODEL: script } })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        const log = yield* daemonLog(daemon)
        const boots = () => Ref.get(log).pipe(Effect.map(lines => lines.filter(line => line.includes('booted')).length))
        const slot = yield* readySlot({ home: dirs.home, daemon, log })
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const paReal = yield* fs.realPath(pa)
        const attach = () => dial(ws(slot.file, paReal), token)

        // Start a turn and let it park: the run holds no lease while it waits, and no terminal stays attached.
        const runId = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* attach()
            const thread = yield* client.invoke(threadsCreate, { title: 'approval wait' })
            yield* client.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'run the probe' }] })
            const started = yield* client.invoke(agentRun, { threadId: thread.id, wait: false })
            yield* eventually(
              client.invoke(runsGet, { runId: started.runId }).pipe(
                Effect.map(run => (run.state === 'waitingApproval' ? run : undefined)),
                Effect.orElseSucceed(() => undefined),
              ),
              'the scripted turn never parked on its approval',
            )
            assert.deepStrictEqual((yield* client.invoke(runsDriving, {})).runIds, [], 'a parked run holds no lease')

            return started.runId
          }),
        )

        // Two idle windows later, without any connection, the project must still be loaded: reconnecting boots nothing.
        // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- proves a non-event (no unload) across the daemon's real idle window; no signal exists for it
        yield* Effect.sleep('2500 millis')
        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* attach()
            assert.strictEqual((yield* client.invoke(runsGet, { runId })).state, 'waitingApproval', 'the run still waits')
          }),
        )
        assert.strictEqual(yield* boots(), 1, 'the project stayed loaded while its run waited for an approval')

        // Cancel the run: nothing holds the project now, so it unloads and the next attach boots it again.
        yield* Effect.scoped(attach().pipe(Effect.flatMap(client => client.invoke(runsCancel, { runId }))))
        // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the unload has no signal a client can watch: polling would attach and reload the only project
        yield* Effect.sleep('2500 millis')
        yield* Effect.scoped(attach())
        assert.strictEqual(yield* boots(), 2, 'the project unloaded once its waiting run ended')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources, runs one scripted turn that parks, and waits two project idle windows.
    60_000,
  )

  it.live(
    "runs a thread's tools in the environment of the terminal that bound it",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        yield* fs.makeDirectory(pa, { recursive: true })
        // The scripted turn prints the probe variable from its shell: only the bound terminal's env carries it.
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([{ toolCalls: [{ name: 'shell_run', params: { command: 'printf %s "$NOTRE_PROBE"' } }] }, { text: ['done'] }]),
        )
        // Tools run unasked, so the turn reaches its shell rather than parking on an approval.
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
        const daemon = yield* spawnDaemon({ home: dirs.home, env: { ...knobs(60_000), NOTRECODE_SCRIPTED_MODEL: script } })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        const log = yield* daemonLog(daemon)
        const slot = yield* readySlot({ home: dirs.home, daemon, log })
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const paReal = yield* fs.realPath(pa)
        const probe = 'from-the-terminal-9f2'
        const pathEnv = globalThis.process?.env?.PATH ?? '/usr/bin'
        const messages = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* dial(ws(slot.file, paReal), token)
            // The session must outlive the turn: interrupting its stream starts the detach grace and drops the binding.
            const attached = yield* Deferred.make<string>()
            const session = yield* client
              .stream(serverSession, { cwd: paReal, project: paReal, env: { PATH: pathEnv, NOTRE_PROBE: probe }, client: { pid: 1, build: 'test' } })
              .pipe(
                Stream.tap(event => (event._tag === 'Attached' ? Deferred.succeed(attached, event.sessionId) : Effect.void)),
                Stream.runDrain,
                Effect.forkScoped,
              )
            const sessionId = yield* Deferred.await(attached)
            const thread = yield* client.invoke(threadsCreate, { title: 'thread env' })
            yield* client.invoke(serverBind, { sessionId, thread: thread.id })
            yield* client.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'print the probe' }] })
            yield* client.invoke(agentRun, { threadId: thread.id, wait: true })
            const messages = (yield* client.invoke(messagesList, { thread: thread.id })).messages
            yield* Fiber.interrupt(session)

            return messages
          }),
        )
        assert.include(
          JSON.stringify(messages),
          probe,
          `the turn's shell ran with the terminal that bound the thread: ${JSON.stringify(messages).slice(0, 1200)}`,
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources, then runs one scripted model turn with a tool call.
    60_000,
  )

  it.live(
    'exits once its last terminal leaves, and removes its slot files',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        yield* fs.makeDirectory(pa, { recursive: true })
        const daemon = yield* spawnDaemon({ home: dirs.home, env: knobs(4_000) })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        const log = yield* daemonLog(daemon)
        const slot = yield* readySlot({ home: dirs.home, daemon, log })
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const paReal = yield* fs.realPath(pa)
        // A terminal attaches, works, then closes: the daemon exits on its idle window.
        yield* Effect.scoped(dial(ws(slot.file, paReal), token).pipe(Effect.flatMap(client => client.invoke(runtimeInfo, {}))))
        assert.strictEqual(yield* exitWithin(daemon, '15 seconds'), 0, 'the daemon exits once idle')
        assert.isFalse(yield* fs.exists(path.join(slot.directory, 'server.json')), 'the daemon removed its slot files')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources, boots one project and waits one idle window plus the exit.
    45_000,
  )

  it.live(
    'stays up while it boots the project an attach asked for, whatever its idle window',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        yield* fs.makeDirectory(pa, { recursive: true })
        // A window shorter than a project boot on a loaded machine: the boot registers the project only once it succeeds,
        // so before the fix the daemon read itself as empty mid-boot and exited under the attach that started it (the
        // terminal saw `Disconnected: 1001`). 800 millis stays above the attach this test makes from the slot files.
        const daemon = yield* spawnDaemon({ home: dirs.home, env: knobs(800) })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        const log = yield* daemonLog(daemon)
        const slot = yield* readySlot({ home: dirs.home, daemon, log })
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const paReal = yield* fs.realPath(pa)
        const info = yield* Effect.scoped(dial(ws(slot.file, paReal), token).pipe(Effect.flatMap(client => client.invoke(runtimeInfo, {}))))
        assert.strictEqual(info.project, paReal, 'the attach that outlasted the idle window reached its project')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources, boots one project and reads it back.
    45_000,
  )

  it.live(
    'exits after losing its slot while a terminal still holds a loaded project',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const project = path.join(dirs.root, 'attached')
        yield* fs.makeDirectory(project)
        const real = yield* fs.realPath(project)
        const daemon = yield* spawnDaemon({ home: dirs.home, env: knobs(60_000) })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        const log = yield* daemonLog(daemon)
        const slot = yield* readySlot({ home: dirs.home, daemon, log })
        const token = (yield* fs.readFileString(path.join(slot.directory, 'token'))).trim()
        const client = yield* dial(ws(slot.file, real), token)
        assert.strictEqual((yield* client.invoke(runtimeInfo, {})).project, real)

        // dmnq7xht: losing discovery alone says nothing about process exit. Keep the client scope open through exit.
        yield* fs.rename(slot.directory, path.join(dirs.root, 'displaced-slot'))
        assert.strictEqual(yield* exitWithin(daemon, '10 seconds'), 0, 'slot loss must end the process even with an attached terminal')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Starts a source daemon and boots a project before the shutdown tick.
    60_000,
  )

  it.live(
    'exits when its installation home is gone',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        // A long daemon idle window: this test checks per-project unloading, not the daemon's own exit.
        const daemon = yield* spawnDaemon({ home: dirs.home, env: knobs(60_000) })
        yield* Effect.addFinalizer(() => daemon.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
        const log = yield* daemonLog(daemon)
        yield* readySlot({ home: dirs.home, daemon, log })
        yield* fs.remove(dirs.home, { recursive: true })
        assert.strictEqual(yield* exitWithin(daemon, '10 seconds'), 0, 'the daemon exits once its home is gone')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Spawns the CLI from sources and gives it one idle tick to notice the home is gone.
    45_000,
  )
})
