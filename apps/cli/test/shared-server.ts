import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { Host } from '@notrecode/host'
import { connect } from '@notrecode/transport/client'
import { Duration, Effect, FileSystem, Layer, Option, Path, Schedule, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ServerFile } from '../src/shared-server/slot.ts'
import { runCliIn } from '@notrecode/cli-testing'
import type { Scratch } from '@notrecode/cli-testing/scratch'

/**
 * What every test that drives a terminal against the shared server needs before its first line: the same platform
 * services `notre` boots with, the CLI from sources, the daemon's knobs, the slot a daemon publishes and the two ways
 * to talk to it (a dial, and a poll). The terminal itself is `pty.ts`; this module adds nothing about typing.
 */
export const platform = Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)

/** The CLI a test spawns: `main.ts` boots what an installed `notre` boots, so a test needs no build. */
export const cli = `${import.meta.dirname}/../src/main.ts`

/** The daemon's knobs for a test that stops it itself: long idle windows, and a 200 ms detach grace so a kill acts at once. */
export const daemonKnobs = {
  NOTRECODE_SHARED_SERVER_IDLE_MS: '120000',
  NOTRECODE_SHARED_SERVER_PROJECT_IDLE_MS: '120000',
  NOTRECODE_SHARED_SERVER_GRACE_MS: '200',
} as const

const decodeServerFile = Schema.decodeUnknownOption(Schema.fromJsonString(ServerFile))

/** Where a home's shared server published its `server.json`, and the slot directory holding the token next to it. */
export interface ServerSlot {
  readonly file: ServerFile
  readonly directory: string
}

/** The slot this home holds a decodable `server.json` in, once one exists. */
export const readServer = (home: string): Effect.Effect<ServerSlot | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(home, 'servers')
    const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
    const decoded = yield* Effect.forEach(
      names.filter(name => name !== 'key'),
      name =>
        fs.readFileString(path.join(directory, name, 'server.json')).pipe(
          Effect.map(text => decodeServerFile(text)),
          Effect.orElseSucceed(() => Option.none()),
        ),
      { concurrency: 'unbounded' },
    )

    const file = decoded.flatMap(Option.toArray)[0]
    return file === undefined ? undefined : { file, directory: path.join(directory, `${file.build}-${file.envKey}`) }
  })

/** Repeats a read until it answers, then fails the test with `message` if it never does: a signal, never a fixed sleep. */
export const eventually = <A, E, R>(
  read: Effect.Effect<A | undefined, E, R>,
  message: string,
  timeout: Duration.Input = '10 seconds',
): Effect.Effect<A, E | Error, R> =>
  Effect.gen(function* () {
    const found = yield* read.pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: (value): value is A => value !== undefined }),
      Effect.timeoutOption(timeout),
    )
    if (Option.isNone(found) || found.value === undefined) return yield* Effect.fail(new Error(message))

    return found.value
  })

/** A project's door on the shared daemon, as the WebSocket URL a terminal builds from `server.json`. */
export const ws = (file: ServerFile, project: string) => `${file.url.replace(/^http/, 'ws')}?project=${encodeURIComponent(project)}`

/**
 * A dial to a project's door: the daemon answers the WebSocket upgrade only once it booted that project's runtime
 * (every built-in plugin loads from sources), so a project's first attach waits for that whole boot: 2.7 s on an idle
 * machine, past the client's 10 s dial timeout on a loaded one. Each dial gets room under the test's own ceiling; a
 * refusal still fails at once, and nothing here is retried.
 */
export const dial = (url: string, token: string) => connect(url, { token, openTimeout: '30 seconds' })

/**
 * `notre server run` on one home: the daemon a terminal attaches to. `env` is the environment a test adds on top of
 * `NOTRECODE_HOME` (long idle windows pass `daemonKnobs`), and `stdin` stays at the spawner's default unless a test
 * closes it.
 */
export const spawnDaemon = (options: { readonly home: string; readonly env?: Readonly<Record<string, string>>; readonly stdin?: 'ignore' }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const node = globalThis.process?.execPath ?? 'node'
    return yield* spawner.spawn(
      ChildProcess.make(node, [cli, 'server', 'run'], {
        env: { NOTRECODE_HOME: options.home, ...options.env },
        extendEnv: true,
        stdin: options.stdin ?? 'pipe',
        killSignal: 'SIGKILL',
      }),
    )
  })

/** Kills the daemons a test started, never another process: a detached daemon's pid is its process group's. */
export const killDaemons = (pids: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    const host = yield* Host
    yield* Effect.forEach(pids, pid => host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore), { discard: true })
  })

/**
 * Stops the daemon a terminal started on its own (`cli.sharedServer: auto`) when the scope closes. That daemon is
 * detached: it outlives its terminal and keeps writing into the home while the scratch directory is removed (ENOTEMPTY).
 * Register it after the scratch and before the terminal, so it runs once the terminal left and before the removal.
 * `notre server stop --now` answers once the daemon's pid is gone.
 */
export const stopDaemonOnClose = (dirs: Pick<Scratch, 'home' | 'project'>) =>
  Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const slot = yield* readServer(dirs.home)
      if (slot === undefined) return
      const stopped = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['server', 'stop', '--now', '--yes'] })
      const host = yield* Host
      if (!stopped.success || (yield* host.isAlive(slot.file.pid)))
        return yield* Effect.die(new Error(`the shared server ${slot.file.pid} outlived its test: ${stopped.output}`))
    }).pipe(Effect.orDie),
  )
