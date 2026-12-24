import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { runtimeInfo } from '@notrecode/runtime'
import { runsGet } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { makeNodeHttpServer } from '@notrecode/transport'
import { HealthProof } from '@notrecode/transport/health'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Ref, Schedule, Stream, type Scope } from 'effect'
import { type HttpClient, FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { Socket } from 'effect/socket'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type Output, bufferedOutput } from '../src/output.ts'
import { sharedServer, sharedServerSlots } from '../src/shared-server/attach.ts'
import { buildKey } from '../src/shared-server/build-id.ts'
import { envKey } from '../src/shared-server/environment.ts'
import { serverBind, serverDetach, serverSession } from '../src/shared-server/server-plugin.ts'
import { type ServerFile, homeKey, slotPaths } from '../src/shared-server/slot.ts'
import { scratch } from '@notrecode/cli-testing/scratch'
import { dial, eventually, killDaemons, platform as basePlatform } from './shared-server.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** The shared platform, plus the HTTP client the fake servers below answer through. */
const platform = Layer.mergeAll(basePlatform, FetchHttpClient.layer)

/** Long enough that a test's own daemon never exits under it. */
const longIdle = { NOTRECODE_SHARED_SERVER_IDLE_MS: '60000', NOTRECODE_SHARED_SERVER_PROJECT_IDLE_MS: '60000' } as const

/** The terminal's environment for a direct `sharedServer()` call: the home, a PATH, and whatever a test adds. */
const terminalEnv = (home: string, extra: Readonly<Record<string, string>> = {}) => ({
  HOME: home,
  NOTRECODE_HOME: home,
  PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
  ...extra,
})

/**
 * Runs a test with the platform services and a buffered `Output`: `sharedServer` prints its fallback warning to stderr, and
 * a test asserts on what a person would read there.
 */
const attachTest = (
  body: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Socket.WebSocketConstructor | HttpClient.HttpClient | Output | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const buffered = yield* bufferedOutput
    yield* body().pipe(Effect.scoped, Effect.provide(Layer.mergeAll(platform, buffered.layer)))

    return buffered
  })

/** A daemon that proves on `/health` that it holds `token` and answers everything else with `answer`, closed with the caller's scope. */
const fakeDaemon = (token: string, answer: Effect.Effect<HttpServerResponse.HttpServerResponse>) =>
  Effect.gen(function* () {
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1', websocket: { clientTracking: false } })
    yield* server.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        if (!request.url.startsWith('/health')) return yield* answer

        return HttpServerResponse.jsonUnsafe({ status: 'ok', proof: yield* HealthProof.answer(token, request.url) })
      }),
    )

    return HttpServer.formatAddress(server.address)
  })

/** Writes the slot a decodable `server.json` makes a terminal try to attach to. */
const writeSlot = (options: { readonly home: string; readonly build: string; readonly envName: string; readonly server: ServerFile; readonly token: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* slotPaths({ home: options.home, build: options.build, envKey: options.envName })
    yield* fs.makeDirectory(paths.directory, { recursive: true, mode: 0o700 })
    yield* fs.writeFileString(paths.token, options.token, { mode: 0o600 })
    yield* fs.writeFileString(paths.serverFile, JSON.stringify(options.server), { mode: 0o600 })

    return paths
  })

describe('the shared server a terminal attaches to', () => {
  it.live(
    'starts one daemon on demand for two terminals, writes its output to the slot log, and tells a different secret set apart',
    () =>
      attachTest(() =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const pa = path.join(dirs.root, 'pa')
          const pb = path.join(dirs.root, 'pb')
          yield* Effect.forEach([pa, pb], directory => fs.makeDirectory(directory, { recursive: true }), { discard: true })
          const [paReal, pbReal] = yield* Effect.all([fs.realPath(pa), fs.realPath(pb)])
          const env = terminalEnv(dirs.home)
          const pids = yield* Ref.make<ReadonlyArray<number>>([])
          const track = (pid: number) => Ref.update(pids, current => [...current, pid])
          yield* Effect.addFinalizer(() => Ref.get(pids).pipe(Effect.flatMap(killDaemons)))

          // Two terminals, two projects, at once: one daemon answers both, each attach carries its own project.
          const attached = yield* Effect.all(
            [sharedServer({ project: pa, mode: 'auto', env, daemonEnv: longIdle }), sharedServer({ project: pb, mode: 'auto', env, daemonEnv: longIdle })],
            { concurrency: 2 },
          )
          const one = Option.getOrThrow(attached[0]!)
          const two = Option.getOrThrow(attached[1]!)
          yield* Effect.forEach([one, two], handle => track(handle.server.pid), { discard: true })
          assert.strictEqual(one.server.pid, two.server.pid, 'two terminals share one daemon')
          assert.notStrictEqual(one.url, two.url, 'each attach names its own project')
          assert.include(one.url, `project=${encodeURIComponent(paReal)}`)

          // Two terminals that work: a project connection boots that project's runtime in the daemon.
          const projects = yield* Effect.scoped(
            Effect.forEach([one, two], handle =>
              dial(handle.url.replace(/^http/, 'ws'), handle.token).pipe(Effect.flatMap(client => client.invoke(runtimeInfo, {}))),
            ),
          )
          assert.deepStrictEqual(projects.map(booted => booted.project).sort(), [paReal, pbReal].sort())

          // The hint names `<slot>/server.log`: the daemon's own output has to be there, not on a terminal that exited.
          const log = yield* eventually(
            fs.readFileString(one.slot.log).pipe(Effect.map(text => (text.includes('booted') ? text : undefined))),
            'the daemon wrote its boot line to the slot log',
          )
          assert.include(log, 'shared server: booted', `the slot log holds the daemon output: ${log.slice(0, 400)}`)

          // The daemon-level server.info answers without a project: a status probe must not boot one.
          const info = yield* eventually(
            sharedServerSlots.daemonInfo({ url: one.server.url, token: one.token }).pipe(Effect.map(Option.getOrUndefined)),
            'the daemon answers server.info at its own address',
          )
          assert.strictEqual(info.pid, one.server.pid)
          assert.deepStrictEqual(info.projects.map(project => project.project).sort(), [paReal, pbReal].sort())

          // A terminal holding another secret set gets its own daemon instead of borrowing this one's environment.
          const third = Option.getOrThrow(
            yield* sharedServer({ project: pa, mode: 'auto', env: terminalEnv(dirs.home, { NOTRECODE_SECRET_X: 'another-secret' }), daemonEnv: longIdle }),
          )
          yield* track(third.server.pid)
          assert.notStrictEqual(third.server.pid, one.server.pid, 'another secret set never shares a daemon')
          assert.strictEqual((yield* sharedServerSlots.allSlots(dirs.home)).length, 2, 'one slot per secret set')
        }),
      ),
    // Spawns the CLI from sources twice (two secret sets), each boot ~1.5 s, and waits for two slot files.
    60_000,
  )

  it.live(
    'falls back in-process at once when the slot answers 5xx, removes that slot, and says where the log is',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pa = path.join(dirs.root, 'pa')
        yield* fs.makeDirectory(pa, { recursive: true })
        const env = terminalEnv(dirs.home)
        const build = yield* buildKey
        const environmentKey = yield* envKey({ key: yield* homeKey(dirs.home), env })
        // A daemon whose readiness answer is 5xx: its project runtime cannot boot, so no terminal may wait 15 s for it.
        const url = yield* fakeDaemon('ab'.repeat(32), Effect.succeed(HttpServerResponse.jsonUnsafe({ error: 'boot failed' }, { status: 503 })))
        const paths = yield* writeSlot({
          home: dirs.home,
          build,
          envName: environmentKey,
          token: 'ab'.repeat(32),
          server: { schema: 2, pid: globalThis.process?.pid ?? 1, url, build, builtAt: null, envKey: environmentKey, startedAt: WallClock.currentTimeMillis() },
        })
        const buffered = yield* bufferedOutput
        const result = yield* sharedServer({ project: pa, mode: 'attach', env, daemonEnv: longIdle }).pipe(Effect.provide(buffered.layer))
        assert.isTrue(Option.isNone(result), 'a 5xx slot is not used')
        assert.isFalse(yield* fs.exists(paths.directory), 'the slot that answered 5xx was removed')
        const stderr = yield* buffered.stderr
        assert.include(stderr, 'shared server unavailable', 'the fallback is explained on stderr')
        assert.include(stderr, paths.log, 'the hint names the slot log')
        assert.include(stderr, 'cli.sharedServer off', 'the hint names the setting that always runs in-process')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // No CLI boot: one in-process fake daemon and one HTTP round trip with its timeout.
    20_000,
  )

  it.live(
    'caps the slot log at 1 MiB before a start, keeping the tail the hint points at',
    () =>
      attachTest(() =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const pa = path.join(dirs.root, 'pa')
          yield* fs.makeDirectory(pa, { recursive: true })
          const env = terminalEnv(dirs.home)
          const paths = yield* slotPaths({ home: dirs.home, build: yield* buildKey, envKey: yield* envKey({ key: yield* homeKey(dirs.home), env }) })
          yield* fs.makeDirectory(paths.directory, { recursive: true, mode: 0o700 })
          // 2 MiB of history with a marker at its end: the cap keeps the last 1 MiB, which is the part a person reads.
          const marker = 'OLD-TAIL-MARKER'
          const history = new Uint8Array(2 * 1024 * 1024)
          history.fill(120)
          history.set(new TextEncoder().encode(marker), history.length - marker.length)
          yield* fs.writeFile(paths.log, history)
          const attached = Option.getOrThrow(yield* sharedServer({ project: pa, mode: 'auto', env, daemonEnv: longIdle }))
          yield* Effect.addFinalizer(() => killDaemons([attached.server.pid]))
          const size = Number((yield* fs.stat(paths.log)).size)
          assert.isAtMost(size, 1024 * 1024, `the log is capped at 1 MiB after a start, it is ${size} bytes`)
          const text = yield* fs.readFileString(paths.log)
          assert.include(text, marker, 'the cap keeps the tail of the previous log')
        }),
      ),
    // Spawns the CLI from sources once and writes a 2 MiB file: no other waiting.
    30_000,
  )

  it.live(
    'asks an older build to drain before it starts its own daemon',
    () =>
      attachTest(() =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const pa = path.join(dirs.root, 'pa')
          yield* fs.makeDirectory(pa, { recursive: true })
          const env = terminalEnv(dirs.home)
          const environmentKey = yield* envKey({ key: yield* homeKey(dirs.home), env })
          const drained = yield* Ref.make(false)
          // The old daemon: it records the drain it is sent, and its pid is alive, so the new build drains it instead of killing it.
          const url = yield* fakeDaemon(
            'cd'.repeat(32),
            Effect.andThen(Ref.set(drained, true), Effect.succeed(HttpServerResponse.jsonUnsafe({}, { status: 200 }))),
          )
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const idle = yield* spawner.spawn(
            ChildProcess.make(globalThis.process?.execPath ?? 'node', ['-e', 'setTimeout(() => {}, 60000)'], {
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
            }),
          )
          yield* Effect.addFinalizer(() => idle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
          yield* writeSlot({
            home: dirs.home,
            build: 'source-0011223344556677',
            envName: environmentKey,
            token: 'cd'.repeat(32),
            server: {
              schema: 2,
              pid: Number(idle.pid),
              url,
              build: 'source-0011223344556677',
              builtAt: null,
              envKey: environmentKey,
              startedAt: WallClock.currentTimeMillis(),
            },
          })
          const mine = Option.getOrThrow(yield* sharedServer({ project: pa, mode: 'auto', env, daemonEnv: longIdle }))
          yield* Effect.addFinalizer(() => killDaemons([mine.server.pid]))
          assert.isTrue(yield* Ref.get(drained), 'the older build was told to drain, not killed')
          assert.notStrictEqual(mine.server.build, 'source-0011223344556677', 'the terminal runs its own build')
          assert.strictEqual((yield* sharedServerSlots.allSlots(dirs.home)).length, 2, 'the old slot survives until its daemon exits')
        }),
      ),
    // Spawns a fake daemon and the CLI from sources once; waits on two signals, no fixed sleep.
    60_000,
  )

  it.live(
    'reconnects to a fresh daemon once the old one died',
    () =>
      attachTest(() =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const pa = path.join(dirs.root, 'pa')
          yield* fs.makeDirectory(pa, { recursive: true })
          const env = terminalEnv(dirs.home)
          const attached = Option.getOrThrow(yield* sharedServer({ project: pa, mode: 'auto', env, daemonEnv: longIdle }))
          yield* Effect.addFinalizer(() => killDaemons([attached.server.pid]))
          const firstPid = attached.server.pid
          // Kill it like a crash: the slot file is left behind, naming a pid that no longer answers.
          yield* killDaemons([firstPid])
          const gone = yield* sharedServerSlots
            .daemonInfo({ url: attached.server.url, token: attached.token })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: Option.isNone }), Effect.timeoutOption('5 seconds'))
          assert.isTrue(Option.isSome(gone), 'the old daemon stopped answering')
          const second = Option.getOrThrow(yield* attached.reconnect)
          yield* Effect.addFinalizer(() => killDaemons([second.server.pid]))
          assert.notStrictEqual(second.server.pid, firstPid, 'reconnect starts a new daemon under auto')
          assert.isTrue(Option.isSome(yield* sharedServerSlots.daemonInfo({ url: second.server.url, token: second.token })), 'the fresh daemon answers')
        }),
      ),
    // Spawns the CLI from sources twice: the daemon is killed, then started again by reconnect.
    60_000,
  )

  it.live(
    'closing one terminal interrupts only the runs it started, and server.detach keeps them',
    () =>
      attachTest(() =>
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const pa = path.join(dirs.root, 'pa')
          yield* fs.makeDirectory(path.join(pa, '.notrecode'), { recursive: true })
          // Tools run unasked, so the scripted turns reach their shell command instead of parking on an approval.
          yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
          const script = path.join(dirs.root, 'turns.json')
          // Three terminals, three runs: a scripted turn cannot be replayed, so the script holds three of them.
          const turn = [{ toolCalls: [{ name: 'shell_run', params: { command: 'sleep 2' } }] }, { text: ['done'] }]
          yield* fs.writeFileString(script, JSON.stringify([...turn, ...turn, ...turn]))
          const env = terminalEnv(dirs.home, { NOTRECODE_SCRIPTED_MODEL: script })
          const attached = Option.getOrThrow(
            yield* sharedServer({ project: pa, mode: 'auto', env, daemonEnv: { ...longIdle, NOTRECODE_SHARED_SERVER_GRACE_MS: '200' } }),
          )
          yield* Effect.addFinalizer(() => killDaemons([attached.server.pid]))
          const paReal = yield* fs.realPath(pa)
          const token = (yield* fs.readFileString(attached.slot.token)).trim()
          const ws = `${attached.server.url.replace(/^http/, 'ws')}?project=${encodeURIComponent(paReal)}`

          /** One terminal: a client, its session, a thread bound to it, and the run started on that thread. */
          const terminal = (title: string) =>
            Effect.gen(function* () {
              const client = yield* dial(ws, token)
              const attachedEvent = yield* Deferred.make<string>()
              yield* client.stream(serverSession, { cwd: paReal, project: paReal, env: { PATH: env.PATH }, client: { pid: 1, build: 'test' } }).pipe(
                Stream.tap(event => (event._tag === 'Attached' ? Deferred.succeed(attachedEvent, event.sessionId) : Effect.void)),
                Stream.runDrain,
                Effect.forkScoped,
              )
              const sessionId = yield* Deferred.await(attachedEvent)
              const thread = yield* client.invoke(threadsCreate, { title })
              yield* client.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'run the probe' }] })
              const run = yield* client.invoke(agentRun, { threadId: thread.id, wait: false })
              // The session records the run it starts: closing the terminal interrupts exactly those, and no other.
              yield* client.invoke(serverBind, { sessionId, thread: thread.id, runId: run.runId })

              return { client, sessionId, runId: run.runId }
            })

          // An observer keeps one connection open across the closings: a closed terminal cannot report on its own run.
          const observer = yield* dial(ws, token)
          // A run's journal row appears just after `agent.run` answers, so a poll treats "not yet" as "keep waiting".
          const state = (runId: string) =>
            observer.invoke(runsGet, { runId }).pipe(
              Effect.map(run => run.state),
              Effect.orElseSucceed(() => undefined),
            )

          // Terminal one closes while its run is in flight: only that run stops.
          const firstRun = yield* Effect.scoped(Effect.flatMap(terminal('first terminal'), opened => Effect.as(Effect.void, opened.runId)))
          const cancelled = yield* eventually(
            state(firstRun).pipe(Effect.map(current => (current === 'cancelled' ? current : undefined))),
            "the closed terminal's run was interrupted",
          )
          assert.strictEqual(cancelled, 'cancelled')

          // A second terminal, still open, runs to completion while the first is gone.
          const secondRun = yield* Effect.scoped(
            Effect.flatMap(terminal('second terminal'), opened =>
              eventually(
                state(opened.runId).pipe(Effect.map(current => (current === 'completed' ? current : undefined))),
                'the other terminal keeps its run',
                '20 seconds',
              ),
            ),
          )
          assert.strictEqual(secondRun, 'completed')

          // A third terminal detaches before it closes: its run keeps running after the connection is gone.
          const detachedRun = yield* Effect.scoped(
            Effect.flatMap(terminal('detached terminal'), opened => Effect.as(observer.invoke(serverDetach, { sessionId: opened.sessionId }), opened.runId)),
          )

          const kept = yield* eventually(
            state(detachedRun).pipe(Effect.map(current => (current === 'completed' ? current : undefined))),
            'a detached run outlives the terminal that started it',
            '20 seconds',
          )
          assert.strictEqual(kept, 'completed')
        }),
      ),
    // Spawns the CLI from sources, runs three scripted turns with a 2 s tool call, and waits for the interruption.
    90_000,
  )
})
