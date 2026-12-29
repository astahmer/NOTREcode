import { Host } from '@notrecode/host'
import type { HostShape } from '@notrecode/host'
import { ChildProcess } from 'effect/process'
import type { ChildProcessSpawner } from 'effect/process'
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Queue, Ref, Schema, Scope, Semaphore, Stream, SubscriptionRef } from 'effect'
import type { Cause, FileSystem, Path } from 'effect'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import { DeviceOperationFailed } from '../domain/device-errors.ts'
import type { ServiceStatus } from '../domain/device-state.ts'
import {
  androidHubEnvironment,
  commandEnvironmentOf,
  discoverAndroidSdk,
  findAndroidFfmpegPath,
  fsExecutableFile,
  fsPathExists,
  prepareAndroidHubSdkRoot,
} from './android-sdk.ts'
import { makeSpawnCommandRunner } from './command-runner.ts'
import { isOurHelperProcess, isOurHubProcess, parseProcessTable } from './device-processes.ts'
import type { ProcessRow } from './device-processes.ts'
import type { DeviceHubShape, HubRequest, HubResponse, HubSocket, HubSocketRequest, HubStreamResponse } from './device-hub.ts'
import type { DeviceToolsShape } from './device-tools.ts'

export interface HttpResponseLike {
  readonly status: number
  readonly contentType: string | null
  readonly body: Uint8Array
}

export interface HttpRequestLike {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: string
  readonly signal?: AbortSignal
}

export interface HttpStreamLike {
  readonly status: number
  readonly contentType: string | null
  readonly body: AsyncIterable<Uint8Array>
}

export interface RealDeviceHubOptions {
  readonly tools: DeviceToolsShape
  readonly dataDir: string
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly nodePath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly httpRequest?: (request: HttpRequestLike) => Promise<HttpResponseLike>
  readonly httpStreamRequest?: (request: HttpRequestLike, signal: AbortSignal) => Promise<HttpStreamLike>
  readonly listProcesses?: () => Effect.Effect<string>
  readonly readEnvironment?: (pid: number) => Effect.Effect<string>
  readonly killProcessGroup?: (pgid: number, signal: 'SIGTERM' | 'SIGKILL') => Effect.Effect<void>
  readonly readyTimeoutMs?: number
  readonly pollIntervalMs?: number
  readonly restartBaseDelayMs?: number
  readonly restartMaxDelayMs?: number
  readonly maxRestarts?: number
  readonly socketConnectTimeoutMs?: number
}

interface HubProcessState {
  readonly pid: number
  readonly started: string
  readonly entryPath: string
  readonly hubRoot: string
  readonly hubStateDir: string
  readonly serveSimStateDir: string
}

interface RunningHub {
  readonly runId: number
  readonly handle: ChildProcessSpawner.ChildProcessHandle
  readonly childScope: Scope.Closeable
  readonly token: string
  readonly port: number
  readonly watcher: Fiber.Fiber<void, never>
  readonly pid: number
  readonly started: string
}

const defaultHttpRequest = async (request: HttpRequestLike): Promise<HttpResponseLike> => {
  const response = await globalThis.fetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(request.signal === undefined ? null : { signal: request.signal }),
    ...(request.body === undefined ? null : { body: request.body }),
  })
  const body = new Uint8Array(await response.arrayBuffer())
  return { status: response.status, contentType: response.headers.get('content-type'), body }
}

const emptyAsyncIterable: AsyncIterable<Uint8Array> = {
  async *[Symbol.asyncIterator]() {},
}

const defaultHttpStreamRequest = async (request: HttpRequestLike, signal: AbortSignal): Promise<HttpStreamLike> => {
  const response = await globalThis.fetch(request.url, {
    method: request.method,
    headers: request.headers,
    signal,
    ...(request.body === undefined ? null : { body: request.body }),
  })
  const body: AsyncIterable<Uint8Array> = response.body === null ? emptyAsyncIterable : response.body
  return { status: response.status, contentType: response.headers.get('content-type'), body }
}

const defaultKillProcessGroup = (host: HostShape) => (pgid: number, signal: 'SIGTERM' | 'SIGKILL') =>
  host.signalGroup({ pid: pgid, signal }).pipe(
    Effect.catch(() => host.signal({ pid: pgid, signal })),
    Effect.ignore,
  )

const parseTokenLine = (text: string): { readonly port: number; readonly token: string } | null => {
  const match = /Local:\s+http:\/\/[^/\s:]+:(\d+)\/\?token=([A-Za-z0-9_-]+)/u.exec(text)
  if (match === null) {
    return null
  }
  const port = Number(match[1])
  if (!Number.isInteger(port) || port <= 0) {
    return null
  }
  return { port, token: match[2] ?? '' }
}

const crashDelayMs = (base: number, max: number, crashes: number): number => Math.min(base * 2 ** Math.max(0, crashes - 1), max)

const isArrayBuffer = (value: unknown): value is ArrayBuffer => Object.prototype.toString.call(value) === '[object ArrayBuffer]'

const hasArrayBuffer = (value: unknown): value is { readonly arrayBuffer: () => Promise<ArrayBuffer> } =>
  typeof value === 'object' && value !== null && 'arrayBuffer' in value && typeof value.arrayBuffer === 'function'

const ProcessStateJson = Schema.Struct({
  pid: Schema.Finite,
  started: Schema.String,
  entryPath: Schema.String,
  hubRoot: Schema.String,
  hubStateDir: Schema.String,
  serveSimStateDir: Schema.String,
})
const decodeProcessState = Schema.decodeUnknownOption(Schema.fromJsonString(ProcessStateJson))

const readProcessState = (text: string): HubProcessState | null => {
  const decoded = decodeProcessState(text)
  return Option.isSome(decoded) ? decoded.value : null
}

const causeText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

export const makeRealDeviceHub = Effect.fn('real device hub make')(function* (
  options: RealDeviceHubOptions,
): Effect.fn.Return<DeviceHubShape, DeviceOperationFailed> {
  const { tools, dataDir, fs, path, spawner } = options
  const host = yield* Host
  const hostEnv = yield* host.env
  // SAFETY: Host.platform returns Node's platform name, which is one of NodeJS.Platform's values.
  const platform = host.platform as NodeJS.Platform
  const nodePath = options.nodePath ?? host.execPath
  const baseEnv = options.env ?? hostEnv
  const httpRequest = options.httpRequest ?? defaultHttpRequest
  const httpStreamRequest = options.httpStreamRequest ?? defaultHttpStreamRequest
  const readyTimeoutMs = options.readyTimeoutMs ?? 30_000
  const pollIntervalMs = options.pollIntervalMs ?? 40
  const restartBaseDelayMs = options.restartBaseDelayMs ?? 1000
  const restartMaxDelayMs = options.restartMaxDelayMs ?? 30_000
  const maxRestarts = options.maxRestarts ?? 5
  const socketConnectTimeoutMs = options.socketConnectTimeoutMs ?? 10_000

  const hubDir = path.join(dataDir, 'hub')
  const hubStateDir = path.join(hubDir, 'state')
  const serveSimStateDir = path.join(hubDir, 'serve-sim')
  const argentLogPath = path.join(hubDir, 'argent-empty.log')
  const processStatePath = path.join(hubDir, 'process.json')

  const statusRef = yield* SubscriptionRef.make<ServiceStatus>({ state: 'disabled', detail: null })
  const runningRef = yield* Ref.make<RunningHub | null>(null)
  const runIdRef = yield* Ref.make(0)
  const crashesRef = yield* Ref.make(0)
  const lock = yield* Semaphore.make(1)

  const startCancelRef = yield* Ref.make<Deferred.Deferred<void> | null>(null)
  const stopRequestedRef = yield* Ref.make(false)

  const publish = (status: ServiceStatus) =>
    Effect.gen(function* () {
      const current = yield* SubscriptionRef.get(statusRef)
      if (current.state === status.state && current.detail === status.detail) {
        return
      }
      yield* SubscriptionRef.set(statusRef, status)
    })

  const freshDirs = Effect.gen(function* () {
    for (const dir of [hubDir, hubStateDir, serveSimStateDir]) {
      yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore)
      yield* fs.chmod(dir, 0o700).pipe(Effect.ignore)
    }
    if (!(yield* fs.exists(argentLogPath).pipe(Effect.orElseSucceed(() => false)))) {
      yield* fs.writeFileString(argentLogPath, '', { mode: 0o600 }).pipe(Effect.ignore)
    }
  })

  const defaultListProcesses = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner
        .spawn(
          ChildProcess.make('/bin/ps', ['-ww', '-axo', 'pid=,ppid=,pgid=,lstart=,command='], {
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            extendEnv: false,
            env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
          }),
        )
        .pipe(Effect.catch(() => Effect.succeed(null)))
      if (handle === null) {
        return ''
      }
      const chunks = yield* Stream.runCollect(handle.stdout).pipe(Effect.catchCause(() => Effect.succeed<ReadonlyArray<Uint8Array>>([])))

      const decoder = new TextDecoder()
      return chunks.map(chunk => decoder.decode(chunk, { stream: false })).join('')
    }),
  )

  const listProcesses = options.listProcesses ?? (() => defaultListProcesses)

  const defaultReadEnvironment = (pid: number): Effect.Effect<string> =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner
          .spawn(
            ChildProcess.make('/bin/ps', ['eww', '-p', String(pid)], {
              stdin: 'ignore',
              stdout: 'pipe',
              stderr: 'pipe',
              extendEnv: false,
              env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
            }),
          )
          .pipe(Effect.catch(() => Effect.succeed(null)))
        if (handle === null) {
          return ''
        }
        const out = yield* Stream.runCollect(handle.stdout).pipe(Effect.catchCause(() => Effect.succeed<ReadonlyArray<Uint8Array>>([])))

        const decoder = new TextDecoder()
        return out.map(chunk => decoder.decode(chunk, { stream: false })).join('')
      }),
    )
  const readEnvironment = options.readEnvironment ?? defaultReadEnvironment

  const killProcessGroup = options.killProcessGroup ?? defaultKillProcessGroup(host)

  const readRows = () =>
    listProcesses().pipe(
      Effect.map(parseProcessTable),
      Effect.orElseSucceed(() => []),
    )

  const killVerifiedHelper = (
    row: ProcessRow,
    envLine: string,
    helpers: { readonly hubRoot: string; readonly hubStateDir: string; readonly serveSimStateDir: string },
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (!isOurHelperProcess(row, envLine, helpers)) {
        return false
      }
      if (row.pgid <= 1) {
        return false
      }
      yield* killProcessGroup(row.pgid, 'SIGTERM')

      return true
    })

  const sweepHelpers = (hubRoot: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const realHubRoot = yield* fs.realPath(hubRoot).pipe(Effect.orElseSucceed(() => hubRoot))
      const helpers = { hubRoot, realHubRoot, hubStateDir, serveSimStateDir }
      const rows = yield* readRows()
      const killed = yield* Effect.forEach(rows, row => {
        if (!row.command.includes('/vendor/serve-sim/dist/serve-sim.js')) {
          return Effect.succeed(null)
        }
        return Effect.gen(function* () {
          const envLine = yield* readEnvironment(row.pid).pipe(Effect.orElseSucceed(() => ''))

          return (yield* killVerifiedHelper(row, envLine, helpers)) ? row : null
        })
      })
      const killedRows = killed.filter((row): row is ProcessRow => row !== null)
      if (killedRows.length === 0) {
        return
      }
      yield* Effect.sleep(Duration.millis(300))
      const remaining = yield* readRows()
      for (const row of remaining) {
        if (!killedRows.some(previous => previous.pid === row.pid)) {
          continue
        }
        const envLine = yield* readEnvironment(row.pid).pipe(Effect.orElseSucceed(() => ''))
        if (isOurHelperProcess(row, envLine, helpers)) {
          yield* killProcessGroup(row.pgid, 'SIGKILL')
        }
      }
    })

  const removeProcessState = fs.remove(processStatePath, { force: true }).pipe(Effect.ignore)

  const removeProcessStateFor = (identity: { readonly pid: number; readonly started: string }): Effect.Effect<void> =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(processStatePath).pipe(Effect.option)
      if (text._tag === 'None') {
        return
      }
      const parsed = readProcessState(text.value)
      if (parsed === null || parsed.pid !== identity.pid || parsed.started !== identity.started) {
        return
      }
      yield* removeProcessState
    }).pipe(Effect.ignore)

  const writeProcessState = (state: HubProcessState) =>
    Effect.gen(function* () {
      const random = globalThis.crypto.randomUUID().replaceAll('-', '')
      const temp = path.join(hubDir, `.process-${random}.tmp`)
      yield* fs.writeFileString(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
      yield* fs.chmod(temp, 0o600).pipe(Effect.ignore)
      yield* fs.rename(temp, processStatePath)
    }).pipe(Effect.ignore)

  const reapLeftover = Effect.gen(function* () {
    const text = yield* fs.readFileString(processStatePath).pipe(Effect.option)
    if (text._tag === 'None') {
      return
    }
    const parsed = readProcessState(text.value)
    if (parsed === null) {
      yield* removeProcessState
      return
    }
    {
      const parsedPid = parsed.pid
      const parsedStarted = parsed.started
      const parsedEntryPath = parsed.entryPath
      const parsedHubRoot = parsed.hubRoot
      const parsedHubStateDir = parsed.hubStateDir
      const rows = yield* readRows()
      const row = rows.find(candidate => candidate.pid === parsedPid)
      if (row !== undefined) {
        const envLine = yield* readEnvironment(row.pid).pipe(Effect.orElseSucceed(() => ''))
        const identity = {
          pid: parsedPid,
          started: parsedStarted,
          entryPath: parsedEntryPath,
          stateMarker: parsedHubStateDir,
        }
        if (isOurHubProcess(row, envLine, identity)) {
          yield* killProcessGroup(row.pgid, 'SIGTERM')
          yield* Effect.sleep(Duration.millis(350))
          const after = yield* readRows()
          const again = after.find(candidate => candidate.pid === parsedPid)
          if (again !== undefined) {
            const againEnv = yield* readEnvironment(row.pid).pipe(Effect.orElseSucceed(() => ''))
            if (isOurHubProcess(again, againEnv, identity)) {
              yield* killProcessGroup(again.pgid, 'SIGKILL')
            }
          }
        }
      }
      yield* sweepHelpers(parsedHubRoot)
    }
    yield* removeProcessStateFor({ pid: parsed.pid, started: parsed.started })
  }).pipe(Effect.ignore)

  const buildEnv = (): Effect.Effect<Record<string, string>> =>
    Effect.gen(function* () {
      const segments: Array<string> = []
      const pushPath = (dir: string | undefined) => {
        if (dir === undefined || dir === '' || segments.includes(dir)) {
          return
        }
        segments.push(dir)
      }
      for (const dir of '/usr/bin:/bin:/usr/sbin:/sbin'.split(':')) {
        pushPath(dir)
      }
      for (const dir of String(baseEnv['PATH'] ?? '').split(':')) {
        pushPath(dir)
      }
      const home = baseEnv['HOME'] ?? ''
      const sdk = yield* discoverAndroidSdk({
        env: baseEnv,
        platform,
        homeDir: home,
        exists: fsPathExists(fs),
      })
      if (sdk.root !== null) {
        if (sdk.hasAdb) {
          pushPath(path.join(sdk.root, 'platform-tools'))
        }
        if (sdk.hasEmulator) {
          pushPath(path.join(sdk.root, 'emulator'))
        }
      }
      if (platform === 'darwin') {
        pushPath('/opt/homebrew/bin')
        pushPath('/usr/local/bin')
      }
      const env: Record<string, string> = {}
      env['HOME'] = home
      env['PATH'] = segments.join(':')
      env['NO_COLOR'] = '1'
      env['FORCE_COLOR'] = '0'
      env['EXPO_DEVICE_HUB_STATE_DIR'] = hubStateDir
      env['SERVE_SIM_STATE_DIR'] = serveSimStateDir
      env['ARGENT_MCP_LOG'] = argentLogPath
      if (baseEnv['TMPDIR'] !== undefined) {
        env['TMPDIR'] = baseEnv['TMPDIR']
      }
      if (baseEnv['LANG'] !== undefined) {
        env['LANG'] = baseEnv['LANG']
      }
      const developerDir = baseEnv['DEVELOPER_DIR']
      if (developerDir !== undefined && developerDir !== '') {
        env['DEVELOPER_DIR'] = developerDir
      }
      const ffmpegPath = yield* findAndroidFfmpegPath({ env: baseEnv, platform, isExecutableFile: fsExecutableFile(fs, platform) })
      const hubSdkRoot = yield* prepareAndroidHubSdkRoot({
        fs,
        path,
        runner: makeSpawnCommandRunner(commandEnvironmentOf(baseEnv), spawner),
        platform,
        sdk,
        hubDir,
      })
      Object.assign(env, androidHubEnvironment({ sdk: { ...sdk, root: hubSdkRoot }, ffmpegPath, env: baseEnv }))
      if (hubSdkRoot !== null && hubSdkRoot !== sdk.root) {
        const cameraBlocker = path.join(hubDir, 'legacy-emulator-camera-disabled')
        yield* fs.writeFileString(cameraBlocker, '', { mode: 0o600 }).pipe(Effect.ignore)
        env['SERVE_EMU_CAMERA_DIR'] = cameraBlocker
      }

      return env
    })

  const probeReady = (port: number, token: string, deadline: number): Effect.Effect<'ready' | 'waiting' | 'insecure' | 'failed'> =>
    Effect.gen(function* () {
      const url = `http://127.0.0.1:${port}/api/devices`
      const request = (headers: Readonly<Record<string, string>>) =>
        Effect.gen(function* () {
          const remaining = deadline - (yield* Clock.currentTimeMillis)
          if (remaining <= 0) {
            return null
          }
          const controller = new AbortController()
          const outcome = yield* Effect.timeoutOption(
            Effect.tryPromise(() => httpRequest({ url, method: 'GET', headers, signal: controller.signal })).pipe(Effect.catch(() => Effect.succeed(null))),
            Duration.millis(remaining),
          ).pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))

          if (Option.isNone(outcome)) {
            controller.abort()
            return null
          }
          return outcome.value
        })
      const authorised = yield* request({ Authorization: `Bearer ${token}` })
      if (authorised === null) {
        return 'waiting' as const
      }
      if (authorised.status < 200 || authorised.status >= 300) {
        return 'waiting' as const
      }
      const unauthorised = yield* request({})

      if (unauthorised === null) {
        return 'waiting' as const
      }
      if (unauthorised.status >= 200 && unauthorised.status < 300) {
        return 'insecure' as const
      }
      if (unauthorised.status === 401 || unauthorised.status === 403) {
        return 'ready' as const
      }
      return 'waiting' as const
    })

  const findStartTime = (pid: number): Effect.Effect<string> =>
    Effect.gen(function* () {
      const rows = yield* readRows()

      return rows.find(row => row.pid === pid)?.started ?? ''
    })

  const stopRunningInternal = (running: RunningHub): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* running.watcher.pipe(Fiber.interrupt, Effect.ignore)
      yield* running.handle.kill({ killSignal: 'SIGTERM', forceKillAfter: '1 second' }).pipe(Effect.ignore)
      yield* Effect.race(running.handle.exitStatus.pipe(Effect.ignore), Effect.sleep(Duration.millis(1500)).pipe(Effect.ignore)).pipe(Effect.ignore)
      yield* Scope.close(running.childScope, Exit.void).pipe(Effect.ignore)
    })

  const startCore: Effect.Effect<ServiceStatus, DeviceCockpitOperationError> = Effect.gen(function* () {
    const existing = yield* Ref.get(runningRef)
    if (existing !== null) {
      return yield* SubscriptionRef.get(statusRef)
    }
    const entryPath = yield* tools.entryPath('hub')
    if (entryPath === null) {
      const failed: ServiceStatus = {
        state: 'failed',
        detail: 'The device hub is not installed. Install it in Device setup first.',
      }
      yield* publish(failed)
      return failed
    }
    yield* freshDirs
    yield* reapLeftover
    yield* publish({ state: 'starting', detail: 'Starting the device hub…' })
    const runId = yield* Ref.updateAndGet(runIdRef, value => value + 1)
    const env = yield* buildEnv()
    return yield* Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        const childScope = yield* Scope.make()
        const args = [entryPath, '--port', '0', '--host', '127.0.0.1', '--require-token', '--hide-sidebar', '--hide-boot-device']
        const spawnEffect = spawner.spawn(
          ChildProcess.make(nodePath, args, {
            env,
            extendEnv: false,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            forceKillAfter: '1 second',
          }),
        )
        const handle = yield* Effect.provideService(spawnEffect, Scope.Scope, childScope).pipe(
          Effect.catch(error => Effect.succeed({ spawnError: error } as const)),
        )
        if ('spawnError' in handle) {
          yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore)
          const failed: ServiceStatus = {
            state: 'failed',
            detail: `The device hub could not be started: ${handle.spawnError.message}`,
          }
          yield* publish(failed)
          return failed
        }
        let committed = false
        let startedState: { readonly pid: number; readonly started: string } | null = null
        const cleanup = Effect.gen(function* () {
          if (!committed) {
            yield* handle.kill({ killSignal: 'SIGTERM', forceKillAfter: '1 second' }).pipe(Effect.ignore)
            yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore)
            if (startedState !== null) {
              yield* removeProcessStateFor(startedState)
            }
          }
        }).pipe(Effect.ignore)
        const core = Effect.gen(function* () {
          const pid = Number(handle.pid)
          const started = yield* findStartTime(pid)
          startedState = { pid, started }
          const hubRoot = path.dirname(path.dirname(path.dirname(entryPath)))
          yield* writeProcessState({
            pid,
            started,
            entryPath,
            hubRoot,
            hubStateDir,
            serveSimStateDir,
          })
          const parsedRef = yield* Ref.make<{ port: number; token: string } | null>(null)
          const lineBufferRef = yield* Ref.make('')
          const scanStdout = handle.stdout.pipe(
            Stream.decodeText(),
            Stream.runForEach(chunk =>
              Effect.gen(function* () {
                const combined = (yield* Ref.get(lineBufferRef)) + chunk
                const lines = combined.split(/\r?\n/u)
                const rest = lines.pop() ?? ''
                yield* Ref.set(lineBufferRef, rest)
                for (const line of lines) {
                  const found = parseTokenLine(line)
                  if (found !== null) {
                    yield* Ref.set(parsedRef, found)
                  }
                }
                const partial = parseTokenLine(rest)
                if (partial !== null) {
                  yield* Ref.set(parsedRef, partial)
                }
              }),
            ),
            Effect.catchCause(() => Effect.void),
          )
          const drainStderr = handle.stderr.pipe(
            Stream.runDrain,
            Effect.catchCause(() => Effect.void),
          )
          yield* Effect.forkIn(scanStdout, childScope)
          yield* Effect.forkIn(drainStderr, childScope)

          const startedAt = yield* Clock.currentTimeMillis
          const deadline = startedAt + readyTimeoutMs
          let ready: { port: number; token: string } | null = null
          let failureDetail: string | null = null
          let stoppedDuringStart = false
          while (ready === null && failureDetail === null) {
            if (yield* Ref.get(stopRequestedRef)) {
              stoppedDuringStart = true
              break
            }
            const parsed = yield* Ref.get(parsedRef)
            if (parsed !== null) {
              const probe = yield* probeReady(parsed.port, parsed.token, deadline)
              if (probe === 'ready') {
                ready = parsed
                break
              }
              if (probe === 'insecure') {
                failureDetail = 'The device hub answered without its token, so it was stopped.'
                break
              }
            }
            const alive = yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false))
            if (!alive) {
              failureDetail = 'The device hub stopped before it was ready.'
              break
            }
            const now = yield* Clock.currentTimeMillis
            if (now >= deadline) {
              failureDetail = `The device hub did not become ready within ${Math.round(readyTimeoutMs / 1000)} seconds.`
              break
            }
            yield* Effect.sleep(Duration.millis(pollIntervalMs))
          }

          if (stoppedDuringStart) {
            const stopped: ServiceStatus = { state: 'disabled', detail: null }
            return { status: stopped, committed: false }
          }
          if (ready === null || failureDetail !== null) {
            const failed: ServiceStatus = { state: 'failed', detail: failureDetail ?? 'The device hub failed to start.' }
            yield* publish(failed)
            return { status: failed, committed: false }
          }

          type CrashOutcome = { readonly _tag: 'skip' } | { readonly _tag: 'failed' } | { readonly _tag: 'restart'; readonly delay: number }
          const watcherEffect: Effect.Effect<void> = Effect.gen(function* () {
            yield* handle.exitStatus.pipe(Effect.ignore)
            const outcome: CrashOutcome = yield* Semaphore.withPermit(lock)(
              Effect.gen(function* () {
                const currentId = yield* Ref.get(runIdRef)
                if (currentId !== runId) {
                  return { _tag: 'skip' } as const
                }
                yield* Ref.set(runningRef, null)
                yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore)
                yield* removeProcessStateFor({ pid, started })
                yield* sweepHelpers(hubRoot).pipe(Effect.ignore)
                const uptime = (yield* Clock.currentTimeMillis) - startedAt
                const crashes = yield* Ref.updateAndGet(crashesRef, value => (uptime >= 60_000 ? 1 : value + 1))
                if (crashes > maxRestarts) {
                  yield* publish({
                    state: 'failed',
                    detail: `The device hub stopped ${maxRestarts} times in a row. Check the device tools and try again.`,
                  })
                  return { _tag: 'failed' } as const
                }
                const delay = crashDelayMs(restartBaseDelayMs, restartMaxDelayMs, crashes)
                yield* publish({
                  state: 'starting',
                  detail: `The device hub stopped unexpectedly. Restarting in ${Math.round(delay / 1000)} seconds…`,
                })

                return { _tag: 'restart', delay } as const
              }),
            )
            if (outcome._tag !== 'restart') {
              return
            }
            yield* Effect.sleep(Duration.millis(outcome.delay))
            yield* Semaphore.withPermit(lock)(
              Effect.gen(function* () {
                const stillCurrent = yield* Ref.get(runIdRef)
                if (stillCurrent !== runId) {
                  return
                }
                yield* startWithCancellation.pipe(Effect.ignore)
              }),
            )
          })
          const watcher = yield* Effect.forkDetach(watcherEffect)
          yield* Ref.set(runningRef, {
            runId,
            handle,
            childScope,
            token: ready.token,
            port: ready.port,
            watcher,
            pid,
            started,
          })
          committed = true
          const status: ServiceStatus = { state: 'ready', detail: null }
          yield* publish(status)

          return { status, committed: true }
        })
        const outcome = yield* restore(core).pipe(Effect.ensuring(cleanup))

        return outcome.status
      }),
    )
  })

  const startWithCancellation: Effect.Effect<ServiceStatus, DeviceCockpitOperationError> = Effect.gen(function* () {
    if (yield* Ref.get(stopRequestedRef)) {
      return { state: 'disabled' as const, detail: null }
    }
    const cancel = yield* Deferred.make<void>()
    yield* Ref.set(startCancelRef, cancel)
    const raceEffect = Effect.race(
      startCore.pipe(Effect.map(status => ({ _tag: 'done' as const, status }))),
      Deferred.await(cancel).pipe(Effect.map(() => ({ _tag: 'cancelled' as const }))),
    )
    const raced = yield* raceEffect.pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const current = yield* Ref.get(startCancelRef)
          if (current === cancel) {
            yield* Ref.set(startCancelRef, null)
          }
        }),
      ),
    )

    if (raced._tag === 'cancelled') {
      return { state: 'disabled' as const, detail: null }
    }
    return raced.status
  })

  const ensureReady: Effect.Effect<ServiceStatus, DeviceCockpitOperationError> = Semaphore.withPermit(lock)(
    Effect.gen(function* () {
      const current = yield* Ref.get(runningRef)
      if (current !== null) {
        const alive = yield* current.handle.isRunning.pipe(Effect.orElseSucceed(() => false))
        if (alive) {
          return yield* SubscriptionRef.get(statusRef)
        }
        yield* Ref.update(runIdRef, value => value + 1)
        yield* Ref.set(runningRef, null)
        yield* stopRunningInternal(current)
        yield* tools.entryPath('hub').pipe(
          Effect.flatMap(entryPath => {
            if (entryPath === null) {
              return Effect.void
            }
            const hubRoot = path.dirname(path.dirname(path.dirname(entryPath)))
            return sweepHelpers(hubRoot)
          }),
          Effect.ignore,
        )
        yield* removeProcessStateFor(current)
      }
      const status = yield* SubscriptionRef.get(statusRef)
      if (status.state === 'failed') {
        yield* Ref.set(crashesRef, 0)
      }
      return yield* startWithCancellation
    }),
  )

  const stop: Effect.Effect<void> = Effect.gen(function* () {
    yield* Ref.set(stopRequestedRef, true)
    const cancel = yield* Ref.get(startCancelRef)
    if (cancel !== null) {
      yield* Deferred.succeed(cancel, undefined).pipe(Effect.ignore)
    }
    yield* Semaphore.withPermit(lock)(
      Effect.gen(function* () {
        const current = yield* Ref.get(runningRef)
        yield* Ref.update(runIdRef, value => value + 1)
        yield* Ref.set(runningRef, null)
        if (current !== null) {
          yield* stopRunningInternal(current)
          yield* removeProcessStateFor(current)
          yield* tools.entryPath('hub').pipe(
            Effect.flatMap(entryPath => {
              if (entryPath === null) {
                return Effect.void
              }
              const hubRoot = path.dirname(path.dirname(path.dirname(entryPath)))
              return sweepHelpers(hubRoot)
            }),
            Effect.ignore,
          )
        }
        yield* Ref.set(crashesRef, 0)
        yield* publish({ state: 'disabled', detail: null })
      }),
    ).pipe(Effect.ensuring(Ref.set(stopRequestedRef, false)))
  })

  const requireRunning = (): Effect.Effect<RunningHub, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const current = yield* Ref.get(runningRef)
      if (current === null) {
        return yield* new DeviceOperationFailed({
          message: 'The device hub is not running. Refresh devices to start it.',
        })
      }

      return current
    })

  const call = (request: HubRequest): Effect.Effect<HubResponse, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const running = yield* requireRunning()
      const pathWithSlash = request.path.startsWith('/') ? request.path : `/${request.path}`
      const headers: Record<string, string> = {}
      if (request.headers !== undefined) {
        for (const [key, value] of Object.entries(request.headers)) {
          headers[key] = value
        }
      }
      headers['authorization'] = `Bearer ${running.token}`
      const body = request.body === undefined ? undefined : JSON.stringify(request.body)
      if (body !== undefined && headers['content-type'] === undefined && headers['Content-Type'] === undefined) {
        headers['content-type'] = 'application/json'
      }
      const controller = new AbortController()
      const response = yield* Effect.tryPromise({
        try: () =>
          httpRequest({
            url: `http://127.0.0.1:${running.port}${pathWithSlash}`,
            method: request.method,
            headers,
            signal: controller.signal,
            ...(body === undefined ? null : { body }),
          }),
        catch: cause =>
          new DeviceOperationFailed({
            message: 'Could not communicate with the device hub. Try refreshing devices.',
            cause: causeText(cause),
          }),
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))

      return { status: response.status, contentType: response.contentType, body: response.body }
    })

  const openStream = (request: HubRequest): Effect.Effect<HubStreamResponse, DeviceCockpitOperationError, Scope.Scope> =>
    Effect.gen(function* () {
      const running = yield* requireRunning()
      const scope = yield* Effect.scope
      const pathWithSlash = request.path.startsWith('/') ? request.path : `/${request.path}`
      const headers: Record<string, string> = {}
      if (request.headers !== undefined) {
        for (const [key, value] of Object.entries(request.headers)) {
          headers[key] = value
        }
      }
      headers['authorization'] = `Bearer ${running.token}`
      const body = request.body === undefined ? undefined : JSON.stringify(request.body)
      if (body !== undefined && headers['content-type'] === undefined && headers['Content-Type'] === undefined) {
        headers['content-type'] = 'application/json'
      }
      const controller = new AbortController()
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => controller.abort()),
      )
      const response = yield* Effect.tryPromise({
        try: () =>
          httpStreamRequest(
            {
              url: `http://127.0.0.1:${running.port}${pathWithSlash}`,
              method: request.method,
              headers,
              ...(body === undefined ? null : { body }),
            },
            controller.signal,
          ),
        catch: cause =>
          new DeviceOperationFailed({
            message: 'Could not communicate with the device hub. Try refreshing devices.',
            cause: causeText(cause),
          }),
      })

      const chunks = Stream.fromAsyncIterable(
        response.body,
        () => new DeviceOperationFailed({ message: 'The device hub stream ended unexpectedly. Try reconnecting.' }),
      )
      return { status: response.status, contentType: response.contentType, chunks }
    })

  const openSocket = (request: HubSocketRequest): Effect.Effect<HubSocket, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const running = yield* requireRunning()
      const pathWithSlash = request.path.startsWith('/') ? request.path : `/${request.path}`
      const isVendorSim = pathWithSlash.startsWith('/vendor/serve-sim')
      const isVendorEmu = pathWithSlash.startsWith('/vendor/serve-emu')
      const separator = pathWithSlash.includes('?') ? '&' : '?'
      const url =
        isVendorSim || isVendorEmu
          ? `ws://127.0.0.1:${running.port}${pathWithSlash}`
          : `ws://127.0.0.1:${running.port}${pathWithSlash}${separator}token=${running.token}`
      const protocol = isVendorSim ? `serve-sim.token.${running.token}` : isVendorEmu ? `serve-emu.token.${running.token}` : undefined
      const queue = yield* Queue.unbounded<Uint8Array | string, Cause.Done>()
      const socketScope = yield* Scope.make()
      const closeSocketScope = Scope.close(socketScope, Exit.void).pipe(Effect.ignore)
      let pendingSocket: WebSocket | null = null
      const closePending = Effect.sync(() => {
        try {
          pendingSocket?.close()
        } catch {
          return
        }
      })
      const attachMessages = (ws: WebSocket) => {
        ws.addEventListener('message', event => {
          const data: unknown = event.data
          if (typeof data === 'string') {
            Queue.offerUnsafe(queue, data)
            return
          }
          if (isArrayBuffer(data)) {
            Queue.offerUnsafe(queue, new Uint8Array(data))
            return
          }
          if (ArrayBuffer.isView(data)) {
            Queue.offerUnsafe(queue, new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
            return
          }
          if (hasArrayBuffer(data)) {
            Effect.runFork(
              Effect.forkIn(
                Effect.tryPromise(() => data.arrayBuffer()).pipe(
                  Effect.flatMap(buffer =>
                    Effect.sync(() => {
                      Queue.offerUnsafe(queue, new Uint8Array(buffer))
                    }),
                  ),
                  Effect.ignore,
                ),
                socketScope,
              ),
            )
          }
        })
        ws.addEventListener('close', () => {
          Queue.endUnsafe(queue)
          Effect.runFork(closeSocketScope)
        })
      }
      const connected = yield* Effect.tryPromise({
        try: () =>
          new Promise<WebSocket>((resolve, reject) => {
            const ws = protocol === undefined ? new WebSocket(url) : new WebSocket(url, [protocol])
            pendingSocket = ws
            ws.binaryType = 'arraybuffer'
            attachMessages(ws)
            const onOpen = () => {
              ws.removeEventListener('error', onError)
              resolve(ws)
            }
            const onError = () => {
              ws.removeEventListener('open', onOpen)
              reject(new Error('The device hub socket could not be opened.'))
            }
            ws.addEventListener('open', onOpen, { once: true })
            ws.addEventListener('error', onError, { once: true })
          }),
        catch: cause =>
          new DeviceOperationFailed({
            message: 'The device hub socket could not be opened.',
            cause: causeText(cause),
          }),
      }).pipe(
        Effect.timeoutOption(Duration.millis(socketConnectTimeoutMs)),
        Effect.onInterrupt(() => closePending),
        Effect.onError(() => closeSocketScope),
      )
      if (connected._tag === 'None') {
        yield* closePending
        yield* closeSocketScope
        return yield* new DeviceOperationFailed({ message: 'The device hub socket did not open in time.' })
      }

      const socket = connected.value
      return {
        send: (message: Uint8Array | string) =>
          Effect.gen(function* () {
            if (socket.readyState !== 1) {
              return yield* new DeviceOperationFailed({ message: 'The device hub socket is closed.' })
            }
            yield* Effect.try({
              try: () => {
                if (typeof message === 'string') {
                  socket.send(message)
                } else {
                  const copy = new Uint8Array(message.byteLength)
                  copy.set(message)
                  socket.send(copy.buffer)
                }
              },
              catch: cause =>
                new DeviceOperationFailed({
                  message: 'Could not send to the device hub socket.',
                  cause: causeText(cause),
                }),
            })
          }),
        messages: Stream.fromQueue(queue),
        close: Effect.sync(() => {
          try {
            socket.close()
          } catch {
            return
          }
        }).pipe(Effect.ensuring(closeSocketScope)),
      }
    })

  return {
    ensureReady,
    stop,
    statusChanges: SubscriptionRef.changes(statusRef),
    call,
    openStream,
    openSocket,
  }
})
