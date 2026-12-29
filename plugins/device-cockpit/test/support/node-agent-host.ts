import {
  basename,
  chmodSync,
  dirname,
  existsSync,
  join,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  spawnSync,
  writeFileSync,
} from './node-sync.ts'
import { Effect } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { listenerIdentity } from '../../src/server/listener-identity.ts'
import { nodeFileSystem, makeNodeSpawner } from './node-platform.ts'
import type { AgentCommandHost, AgentProcessRequest, AgentProcessResult } from '../../src/server/agent-command-host.ts'
import type { AgentHttp, AgentHttpRequest } from '../../src/server/agent-commands-real.ts'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'

const errorCode = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined
  }
  return typeof error.code === 'string' ? error.code : undefined
}

export const makeNodeCommandHost = (options: {
  readonly pid?: number | undefined
  readonly nodePath?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly run?: ((request: AgentProcessRequest) => AgentProcessResult) | undefined
}): AgentCommandHost => ({
  pid: options.pid ?? process.pid,
  nodePath: options.nodePath ?? process.execPath,
  env: options.env ?? process.env,
  readFile: file =>
    Effect.sync(() => {
      try {
        return readFileSync(file, 'utf8')
      } catch {
        return null
      }
    }),
  writeFile: (file, content, mode) =>
    Effect.try({
      try: () => {
        writeFileSync(file, content, { mode })
        chmodSync(file, mode)
      },
      catch: error => new DeviceOperationFailed({ message: `Could not write ${file}: ${String(error)}` }),
    }),
  makeDirectory: (dir, mode) =>
    Effect.try({
      try: () => {
        mkdirSync(dir, { recursive: true, mode })
        chmodSync(dir, mode)
      },
      catch: error => new DeviceOperationFailed({ message: `Could not create ${dir}: ${String(error)}` }),
    }),
  chmod: (file, mode) =>
    Effect.sync(() => {
      try {
        chmodSync(file, mode)
      } catch {
        void 0
      }
    }),
  remove: (file, recursive) =>
    Effect.sync(() => {
      try {
        rmSync(file, { recursive, force: true })
      } catch {
        void 0
      }
    }),
  rename: (from, to) =>
    Effect.try({
      try: () => renameSync(from, to),
      catch: error => new DeviceOperationFailed({ message: `Could not move ${from}: ${String(error)}` }),
    }),
  listDirectory: dir =>
    Effect.sync(() => {
      try {
        return readdirSync(dir)
      } catch {
        return []
      }
    }),
  exists: file => Effect.sync(() => existsSync(file)),
  join: (...parts) => join(...parts),
  dirname: target => dirname(target),
  basename: target => basename(target),
  identity: listenerIdentity(nodeFileSystem, makeNodeSpawner()),
  isProcessAlive: pid => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return errorCode(error) === 'EPERM'
    }
  },
  run: request =>
    Effect.sync(() => {
      if (options.run !== undefined) {
        return options.run(request)
      }
      const result = spawnSync(request.command, [...request.args], {
        env: request.env,
        encoding: 'utf8',
        timeout: request.timeoutMs,
        killSignal: 'SIGTERM',
        stdio: 'ignore',
      })
      const timedOut = errorCode(result.error) === 'ETIMEDOUT'
      const spawnError = result.error !== undefined && !timedOut ? result.error.message : null
      return { exitCode: result.status, timedOut, spawnError }
    }),
  randomId: () => globalThis.crypto.randomUUID(),
  now: () => WallClock.currentTimeMillis(),
})

export const makeNodeAgentHttp = (): AgentHttp => (request: AgentHttpRequest) =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(request.url, {
        method: request.method,
        ...(request.headers === undefined ? null : { headers: { ...request.headers } }),
        ...(request.body === undefined ? null : { body: request.body }),
        signal: AbortSignal.timeout(Math.max(1, request.timeoutMs)),
      })
      const body = await response.text()
      return { status: response.status, body }
    },
    catch: error => new DeviceOperationFailed({ message: `HTTP failed: ${String(error)}` }),
  })
