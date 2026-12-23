import { notConfigured, registerAdapter, type ComputeAdapter } from '@notrecode/compute/adapter'
import { ComputeFailure, type ComputeSpec, type ProviderInfo } from '@notrecode/compute/contracts'
import { Shell } from '@notrecode/compute/shell'
import { runWorker } from '@notrecode/fleet'
import { Host, OwnEntry } from '@notrecode/host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Config, Effect, Exit, FileSystem, Option, Path, Redacted, Scope, Stream } from 'effect'
import type { PlatformError } from 'effect/PlatformError'
import type { Digest } from 'effect/crypto'
import type { Socket } from 'effect/socket'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'

export interface LocalComputeOptions {
  /** Absolute Node executable that runs the worker. Default: the one running notrecode. */
  readonly nodePath?: string | undefined
  /** The worker entry (`@notrecode/fleet/worker-main`). Default: resolved from the installed fleet package. */
  readonly workerMain?: string | undefined
  /** Where each machine gets its directory (blob cache, snapshots, worker.log). Default `$TMPDIR/notrecode-compute`. */
  readonly homeRoot?: string | undefined
  /** What a local machine is billed at, for budgets (micro-dollars per hour). Default 0. */
  readonly costMicrosPerHour?: number | undefined
  /** Tools the worker advertises. Default `node`. */
  readonly tools?: ReadonlyArray<string> | undefined
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))
const failed = (machineId: string, what: string) => (error: unknown) =>
  new ComputeFailure({
    message: `local machine ${machineId}: ${what}: ${describe(error)}`,
    hint: 'Check that the machine directory (homeRoot) is writable and nodePath/workerMain point at a Node and a fleet checkout, then provision again.',
  })

const info = (costMicrosPerHour: number): ProviderInfo => ({
  provider: 'local',
  description: 'A fleet worker process on this machine, one directory per machine. Free capacity for tests and for a single-machine setup.',
  configured: true,
  hint: null,
  costMicrosPerHour,
  supports: ['cpu', 'labels', 'idleTtlMs'],
})

type Services = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/** Shared by both modes: a directory per machine under `homeRoot`, and a running worker per machine closed by its scope. */
const makeLocal = Effect.fn('compute-local setup')(function* (
  options: LocalComputeOptions,
  launch: (input: {
    readonly machineId: string
    readonly home: string
    readonly spec: ComputeSpec
    readonly url: string
    readonly token: Redacted.Redacted<string>
  }) => Effect.Effect<void, PlatformError, Scope.Scope>,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const temporary = yield* Config.String('TMPDIR').pipe(Config.withDefault('/tmp'))
  const homeRoot = options.homeRoot ?? path.join(temporary, 'notrecode-compute')
  const pluginScope = yield* Effect.scope
  // One scope per running worker: closing it stops the worker (fiber interrupted, or process group killed).
  const running = new Map<string, Scope.Closeable>()
  const stop = (machineId: string) =>
    Effect.suspend(() => {
      const scope = running.get(machineId)
      running.delete(machineId)
      return scope === undefined ? Effect.void : Scope.close(scope, Exit.void)
    })
  yield* Effect.addFinalizer(() => Effect.forEach([...running.keys()], stop, { discard: true }))

  const adapter: ComputeAdapter = {
    info: info(options.costMicrosPerHour ?? 0),
    create: input =>
      Effect.gen(function* () {
        const home = path.join(homeRoot, input.machineId)
        yield* fs.makeDirectory(home, { recursive: true })

        return home
      }).pipe(Effect.mapError(failed(input.machineId, 'create its directory'))),
    start: input =>
      Effect.gen(function* () {
        yield* stop(input.machineId)
        const scope = yield* Scope.fork(pluginScope)
        running.set(input.machineId, scope)
        yield* launch({ machineId: input.machineId, home: input.handle, spec: input.spec, url: input.coordinatorUrl, token: input.token }).pipe(
          Scope.provide(scope),
        )
      }).pipe(Effect.mapError(failed(input.machineId, 'start the worker'))),
    destroy: input =>
      Effect.gen(function* () {
        yield* stop(input.machineId)
        if (input.handle !== null) yield* fs.remove(input.handle, { recursive: true, force: true })
      }).pipe(Effect.mapError(failed(input.machineId, 'remove its directory'))),
  }
  return adapter
})

/**
 * How this build starts a worker, before its flags; `{url}` becomes the coordinator URL. A checkout runs the fleet package's
 * entry; a bundle or a compiled binary has no such file, so it runs its own `notre worker join`, the command the other
 * adapters run on their machines. `undefined` when it can do neither.
 */
const workerCommand = Effect.fn('compute-local worker command')(function* (input: { readonly nodePath: string; readonly workerMain: string | undefined }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const installed = Effect.try(() => new URL(import.meta.resolve('@notrecode/fleet/worker-main'))).pipe(Effect.flatMap(path.fromFileUrl), Effect.option)
  const source = input.workerMain === undefined ? yield* installed : Option.some(input.workerMain)
  if (Option.isSome(source) && (yield* fs.exists(source.value).pipe(Effect.orElseSucceed(() => false))))
    return [input.nodePath, source.value, '--url', '{url}'] as const
  if (input.workerMain !== undefined) return undefined
  const script = yield* OwnEntry.of(host.script)

  // A compiled binary is its own runtime, so `nodePath` names the Node of a bundle only.
  return OwnEntry.reenter({ execPath: script?.endsWith('.mjs') === true ? input.nodePath : host.execPath, script, args: ['worker', 'join', '{url}'] })
})

/**
 * Provider `local`: each machine is a worker process (`workerCommand`) on this machine with its own directory, started with
 * the one-time enrollment token in its environment (`NOTRECODE_ENROLLMENT_TOKEN`), never on its command line. Its
 * stderr goes to `<machine>/worker.log`. Destroying the machine kills the process group and removes the directory.
 */
export const localComputePlugin = (options: LocalComputeOptions = {}) =>
  definePlugin({
    id: 'compute-local',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const services = yield* Effect.context<Services>()
      const nodePath = options.nodePath ?? host.execPath
      const unavailable = (hint: string) => registerAdapter(notConfigured({ ...info(options.costMicrosPerHour ?? 0), configured: false, hint }))
      if (!path.isAbsolute(nodePath)) return unavailable(`nodePath must be an absolute path, got ${nodePath}; set compute-local.nodePath (notre config edit).`)
      const command = yield* workerCommand({ nodePath, workerMain: options.workerMain })
      if (command === undefined) return unavailable('This installation has no fleet worker to start: run `notre upgrade`, then restart the server.')
      const tools = options.tools ?? ['node']
      const adapter = yield* makeLocal(options, input =>
        Effect.gen(function* () {
          const handle = yield* ChildProcess.make(
            command[0],
            [
              ...Shell.withUrl(command.slice(1), input.url),
              ...Shell.workerFlags({ machineId: input.machineId, home: input.home, slots: input.spec.cpu ?? 1, tools, labels: input.spec.labels }),
            ],
            {
              env: { NOTRECODE_ENROLLMENT_TOKEN: input.token },
              extendEnv: true,
              detached: true,
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'pipe',
            },
          )
          yield* Effect.forkScoped(Stream.run(handle.stderr, fs.sink(path.join(input.home, 'worker.log'))).pipe(Effect.ignore))
        }).pipe(Effect.provideContext(services)),
      )

      return registerAdapter(adapter)
    }),
  })

/**
 * The same provider, with the worker as a fiber in this process instead of a child process: no Node boot per machine,
 * so tests and a single-process setup provision in milliseconds. It needs the services `runWorker` does (Digest,
 * WebSocketConstructor); the token never leaves memory.
 */
export const inProcessComputePlugin = (options: Omit<LocalComputeOptions, 'nodePath' | 'workerMain'> = {}) =>
  definePlugin({
    id: 'compute-local',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      const context = yield* Effect.context<Services | Digest.Digest | Socket.WebSocketConstructor>()
      const tools = options.tools ?? ['node']
      const adapter = yield* makeLocal(options, input =>
        Effect.asVoid(
          Effect.forkScoped(
            Effect.scoped(
              runWorker({
                url: input.url,
                token: Redacted.value(input.token),
                workerId: input.machineId,
                homeDirectory: input.home,
                slots: input.spec.cpu ?? 1,
                tools,
                labels: input.spec.labels,
              }),
            ).pipe(Effect.provideContext(context), Effect.ignore),
          ),
        ),
      )

      return registerAdapter(adapter)
    }),
  })
