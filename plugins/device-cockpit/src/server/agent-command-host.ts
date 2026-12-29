import { Duration, Effect, Option } from 'effect'
import { listenerIdentity } from './listener-identity.ts'
import type { FileSystem, Path } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { ChildProcess } from 'effect/process'
import type { ChildProcessSpawner } from 'effect/process'
import { DeviceOperationFailed } from '../domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'

export interface AgentProcessRequest {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
  readonly timeoutMs: number
}

export interface AgentProcessResult {
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly spawnError: string | null
}

export interface AgentCommandHost {
  readonly pid: number
  readonly nodePath: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly readFile: (path: string) => Effect.Effect<string | null>
  readonly writeFile: (path: string, content: string, mode: number) => Effect.Effect<void, DeviceCockpitOperationError>
  readonly makeDirectory: (path: string, mode: number) => Effect.Effect<void, DeviceCockpitOperationError>
  readonly chmod: (path: string, mode: number) => Effect.Effect<void>
  readonly remove: (path: string, recursive: boolean) => Effect.Effect<void>
  readonly rename: (from: string, to: string) => Effect.Effect<void, DeviceCockpitOperationError>
  readonly listDirectory: (path: string) => Effect.Effect<ReadonlyArray<string>>
  readonly exists: (path: string) => Effect.Effect<boolean>
  readonly join: (...parts: ReadonlyArray<string>) => string
  readonly dirname: (path: string) => string
  readonly basename: (path: string) => string
  readonly identity: (pid: number, port: number) => Effect.Effect<string | null>
  readonly isProcessAlive: (pid: number) => boolean
  readonly run: (request: AgentProcessRequest) => Effect.Effect<AgentProcessResult>
  readonly randomId: () => string
  readonly now: () => number
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const errorCode = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined
  }
  return typeof error.code === 'string' ? error.code : undefined
}

const operationError = (action: string, path: string, error: unknown): DeviceCockpitOperationError =>
  new DeviceOperationFailed({
    message: `Could not ${action} ${path}: ${errorMessage(error)}`,
  })

export const allowedHostEnvironment = (source: Readonly<Record<string, string | undefined>>) => {
  const keys = [
    'PATH',
    'HOME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TZ',
    'USER',
    'LOGNAME',
    'SHELL',
    'ANDROID_HOME',
    'ANDROID_SDK_ROOT',
    'JAVA_HOME',
    'DEVELOPER_DIR',
    'SDKROOT',
    'NODE_OPTIONS',
  ]
  const allowed: Record<string, string> = {}
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value !== '') {
      allowed[key] = value
    }
  }
  return allowed
}

export const makeEffectCommandHost = (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly pid?: number | undefined
  readonly nodePath?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}): AgentCommandHost => {
  const { fs, path, spawner } = options
  // SAFETY: Node provides the process global; the cast only declares the fields this host adapter reads.
  const proc = (
    globalThis as {
      process?: { pid?: number; execPath?: string; env?: Record<string, string | undefined>; kill?: (pid: number, signal: number) => boolean }
    }
  ).process
  const pid = options.pid ?? proc?.pid ?? 0
  const nodePath = options.nodePath ?? proc?.execPath ?? 'node'
  const env = options.env ?? allowedHostEnvironment(proc?.env ?? {})

  const run = (request: AgentProcessRequest): Effect.Effect<AgentProcessResult> =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(request.command, [...request.args], {
            env: request.env,
            extendEnv: false,
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
            forceKillAfter: '1 second',
          }),
        )
        const exit = yield* handle.exitCode.pipe(
          Effect.map(code => ({ timedOut: false as const, exitCode: Number(code) })),
          Effect.timeoutOption(Duration.millis(Math.max(1, request.timeoutMs))),
        )
        if (Option.isNone(exit)) {
          yield* handle.kill({ killSignal: 'SIGTERM', forceKillAfter: '1 second' }).pipe(Effect.ignore)
          return { timedOut: true, exitCode: null, spawnError: null }
        }

        return { timedOut: false, exitCode: exit.value.exitCode, spawnError: null }
      }),
    ).pipe(
      Effect.catch(error =>
        Effect.succeed({
          timedOut: false,
          exitCode: null,
          spawnError: errorMessage(error),
        }),
      ),
    )

  return {
    pid,
    nodePath,
    env,
    readFile: file => fs.readFileString(file).pipe(Effect.orElseSucceed(() => null)),
    writeFile: (file, content, mode) =>
      fs.writeFileString(file, content, { mode }).pipe(
        Effect.mapError(error => operationError('write', file, error)),
        Effect.andThen(fs.chmod(file, mode).pipe(Effect.mapError(error => operationError('set permissions on', file, error)))),
      ),
    makeDirectory: (dir, mode) =>
      fs.makeDirectory(dir, { recursive: true, mode }).pipe(
        Effect.mapError(error => operationError('create folder', dir, error)),
        Effect.andThen(fs.chmod(dir, mode).pipe(Effect.mapError(error => operationError('set permissions on', dir, error)))),
      ),
    chmod: (file, mode) => fs.chmod(file, mode).pipe(Effect.ignore),
    remove: (file, recursive) => fs.remove(file, { recursive, force: true }).pipe(Effect.ignore),
    rename: (from, to) => fs.rename(from, to).pipe(Effect.mapError(error => operationError('move', from, error))),
    listDirectory: dir => fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [])),
    exists: file => fs.exists(file).pipe(Effect.orElseSucceed(() => false)),
    join: (...parts) => path.join(...parts),
    dirname: target => path.dirname(target),
    basename: target => path.basename(target),
    identity: listenerIdentity(fs, spawner),
    isProcessAlive: pid => {
      if (!Number.isInteger(pid) || pid <= 0) {
        return false
      }
      try {
        proc?.kill?.(pid, 0)
        return true
      } catch (error) {
        return errorCode(error) === 'EPERM'
      }
    },
    run,
    randomId: () => globalThis.crypto.randomUUID(),
    now: () => WallClock.currentTimeMillis(),
  }
}
