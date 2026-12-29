import { spawn, spawnSync } from '../support/node-sync.ts'
import { createHash } from '../support/node-sync.ts'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from '../support/node-sync.ts'
import { tmpdir } from '../support/node-sync.ts'
import { dirname, join } from '../support/node-sync.ts'
import { fileURLToPath } from '../support/node-sync.ts'
import { describe, expect, it } from '@effect/vitest'
import { startLoopbackServer } from '../support/fake-hub.ts'
import { Deferred, Effect, Fiber, Option, Ref, Schema } from 'effect'
import { agentDeviceVersion, agentSessionName } from '../../src/domain/agent-launch.ts'
import { agentIosHelperArtifact } from '../../src/domain/agent-ios-helper.ts'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import { agentIosHelperRetryAdvice, generateAgentIosHelperGuard, nodeOptionsWithIosHelperGuard } from '../../src/server/agent-ios-helper-guard.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { loadAgentGuardModule } from '../support/agent-runtime-modules.ts'
import { makeNodeAgentHttp, makeNodeCommandHost } from '../support/node-agent-host.ts'
import type { AgentProcessResult } from '../../src/server/agent-command-host.ts'
import type { AgentCommandsOptions, AgentHttp } from '../../src/server/agent-commands-real.ts'
import { defaultAgentHttp, makeAgentCommands } from '../../src/server/agent-commands-real.ts'

const fixture = fileURLToPath(new URL('../support/fixtures/fake-agent-device.mjs', import.meta.url))
const fixtureSha256 = createHash('sha256').update(readFileSync(fixture)).digest('hex')

interface DaemonCall {
  readonly method: string
  readonly url: string
  readonly body: string
  readonly authorization: string | null
}

interface FakeDaemon {
  readonly port: number
  readonly calls: ReadonlyArray<DaemonCall>
  readonly close: () => Promise<void>
}

const startFakeDaemon = async (): Promise<FakeDaemon> => {
  const calls: Array<DaemonCall> = []
  const server = await startLoopbackServer({
    handler: async (request, response) => {
      let body = ''
      request.setEncoding('utf8')
      await new Promise<void>(resolve => {
        request.on('data', chunk => {
          body += String(chunk)
        })
        request.on('end', () => resolve())
      })
      calls.push({
        method: request.method ?? '',
        url: request.url ?? '',
        body,
        authorization: typeof request.headers.authorization === 'string' ? request.headers.authorization : null,
      })
      if (request.url === '/health') {
        response.statusCode = 200
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ service: 'agent-device-daemon', version: '0.22.0' }))
        return
      }
      if (request.url === '/rpc') {
        response.statusCode = 200
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ jsonrpc: '2.0', id: null, result: { ok: true, data: {} } }))
        return
      }
      response.statusCode = 404
      response.end('not found')
    },
  })
  let closed = false
  return {
    port: server.port,
    calls,
    close: async () => {
      if (closed) {
        return
      }
      closed = true
      await server.close()
    },
  }
}

const FakeLogEntrySchema = Schema.Struct({
  argv: Schema.Array(Schema.String),
  env: Schema.Record(Schema.String, Schema.String),
  kind: Schema.String,
})
type FakeLogEntry = typeof FakeLogEntrySchema.Type
const decodeLogEntry = Schema.decodeUnknownSync(Schema.fromJsonString(FakeLogEntrySchema))

const readLog = (logPath: string): ReadonlyArray<FakeLogEntry> => {
  if (!existsSync(logPath)) {
    return []
  }
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(line => line !== '')
    .map(line => decodeLogEntry(line))
}

const commandLogs = (logPath: string): ReadonlyArray<FakeLogEntry> => readLog(logPath).filter(entry => entry.kind === 'command')

const runWithSignal = (
  command: string,
  env: Record<string, string>,
  logPath: string,
  signal: NodeJS.Signals,
  expectedCommands: number,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, ['snapshot'], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', chunk => {
      stderr += String(chunk)
    })
    let ticks = 0
    const poll = setInterval(() => {
      ticks += 1
      if (commandLogs(logPath).length >= expectedCommands) {
        clearInterval(poll)
        child.kill(signal)
      } else if (ticks >= 1000) {
        clearInterval(poll)
        child.kill('SIGKILL')
        reject(new Error(`command did not stop after ${signal}: ${stderr}`))
      }
    }, 5)
    child.once('error', error => {
      clearInterval(poll)
      reject(error)
    })
    child.once('exit', (code, exitSignal) => {
      clearInterval(poll)
      resolve({ code, signal: exitSignal })
    })
  })

const modeOf = (path: string): number => statSync(path).mode & 0o777

const scriptEnv = (logPath: string, extra: Record<string, string> = {}) => ({
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: process.env['HOME'] ?? '/tmp',
  TMPDIR: process.env['TMPDIR'] ?? '/tmp',
  FAKE_AGENT_DEVICE_LOG: logPath,
  ...extra,
})

const optionsFor = (input: {
  readonly dir: string
  readonly logPath: string
  readonly daemon: FakeDaemon
  readonly overrides?: Readonly<Record<string, string>>
  readonly recordedIosHelperSha256?: string
  readonly entryPath?: string | null
  readonly timeouts?: AgentCommandsOptions['timeouts']
  readonly env?: Readonly<Record<string, string | undefined>>
}): AgentCommandsOptions => ({
  dataDir: input.dir,
  agentEntryPath: Effect.succeed(input.entryPath === undefined ? join(input.dir, 'fake-agent-device.mjs') : input.entryPath),
  env: {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: process.env['HOME'] ?? '/tmp',
    TMPDIR: process.env['TMPDIR'] ?? '/tmp',
    FAKE_AGENT_DEVICE_LOG: input.logPath,
    FAKE_AGENT_DAEMON_PORT: String(input.daemon.port),
    FAKE_AGENT_DAEMON_TOKEN: 'secret-token-123',
    FAKE_AGENT_DAEMON_PID: String(process.pid),
    ...input.env,
    ...input.overrides,
  },
  http: makeNodeAgentHttp(),
  recordedIosHelperSha256: input.recordedIosHelperSha256 ?? fixtureSha256,
  timeouts: {
    daemonStartMs: 3000,
    pollMs: 5,
    healthMs: 500,
    rpcMs: 1000,
    daemonStopMs: 2000,
    startupCloseMs: 500,
    ...input.timeouts,
  },
})

const withDir = <A, E>(body: (dir: string, logPath: string, daemon: FakeDaemon) => Effect.Effect<A, E>): Effect.Effect<A, E> => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-commands-'))
  const logPath = join(dir, 'fake-agent.jsonl')
  copyFileSync(fixture, join(dir, 'fake-agent-device.mjs'))
  let daemon: FakeDaemon | null = null
  return Effect.gen(function* () {
    daemon = yield* Effect.promise(() => startFakeDaemon())
    return yield* body(dir, logPath, daemon)
  }).pipe(
    Effect.ensuring(
      Effect.promise(async () => {
        if (daemon !== null) {
          await daemon.close()
        }
        rmSync(dir, { recursive: true, force: true })
      }),
    ),
  )
}

describe('real AgentCommands', () => {
  it.effect('reuses a healthy existing binding unchanged without closing its session or starting the daemon again', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const first = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const marker = join(dirname(first.command), 'marker.txt')
        writeFileSync(marker, 'keep')
        const rpcBefore = daemon.calls.filter(call => call.url === '/rpc').length
        const again = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(again).toEqual(first)
        expect(existsSync(marker)).toBe(true)
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(1)
        expect(daemon.calls.filter(call => call.url === '/rpc')).toHaveLength(rpcBefore)
      }),
    ),
  )

  it.effect('replaces a binding when the daemon on disk is dead or has the wrong version', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const first = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const marker = join(dirname(first.command), 'marker.txt')
        const daemonJson = join(dir, 'agent', 'agent-device', 'daemon.json')
        writeFileSync(marker, 'old')
        writeFileSync(
          daemonJson,
          JSON.stringify({ pid: process.pid, httpPort: daemon.port, port: 0, transport: 'http', token: 'secret-token-123', version: '0.21.0' }),
        )
        yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(existsSync(marker)).toBe(false)
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(2)

        writeFileSync(marker, 'old')
        writeFileSync(daemonJson, JSON.stringify({ pid: 999_999, httpPort: 9, port: 0, transport: 'http', token: 'secret-token-123', version: '0.22.0' }))
        yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(existsSync(marker)).toBe(false)
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(3)
      }),
    ),
  )

  it.effect('replaces a binding when the refusal file exists, the entry path changed, or its script or config is missing', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const entries = yield* Ref.make(join(dir, 'fake-agent-device.mjs'))
        const options: AgentCommandsOptions = {
          ...optionsFor({ dir, logPath, daemon }),
          agentEntryPath: Effect.map(Ref.get(entries), path => path),
        }
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const first = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const marker = join(dirname(first.command), 'marker.txt')
        const refusalPath = join(dir, 'agent', 'ios-helper-refused.txt')

        writeFileSync(marker, 'old')
        writeFileSync(refusalPath, 'refused')
        const rpcBefore = daemon.calls.filter(call => call.url === '/rpc').length
        yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(existsSync(refusalPath)).toBe(false)
        expect(existsSync(marker)).toBe(false)
        expect(daemon.calls.filter(call => call.url === '/rpc').length).toBeGreaterThan(rpcBefore)

        const movedEntry = join(dir, 'second-agent-device.mjs')
        copyFileSync(join(dir, 'fake-agent-device.mjs'), movedEntry)
        writeFileSync(marker, 'old')
        yield* Ref.set(entries, movedEntry)
        const moved = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(existsSync(marker)).toBe(false)
        const launcher = readFileSync(join(dirname(moved.command), 'agent-device-launcher.mjs'), 'utf8')
        expect(launcher).toContain(`const ENTRY_PATH = ${JSON.stringify(movedEntry)}`)
        expect(launcher).not.toContain(`const ENTRY_PATH = ${JSON.stringify(join(dir, 'fake-agent-device.mjs'))}`)

        writeFileSync(marker, 'old')
        rmSync(first.command)
        const scriptReplaced = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(existsSync(scriptReplaced.command)).toBe(true)
        expect(existsSync(marker)).toBe(false)

        writeFileSync(marker, 'old')
        rmSync(join(dirname(first.command), 'config.json'))
        const configReplaced = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(existsSync(join(dirname(configReplaced.command), 'config.json'))).toBe(true)
        expect(existsSync(marker)).toBe(false)
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(1)
      }),
    ),
  )

  it.effect('rewrites the config of a reused binding from the checked daemon', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const first = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const configPath = join(dirname(first.command), 'config.json')
        writeFileSync(configPath, JSON.stringify({ daemonBaseUrl: 'http://127.0.0.1:9', daemonAuthToken: 'stale-token', stateDir: '/old/state' }), {
          mode: 0o600,
        })
        const rpcBefore = daemon.calls.filter(call => call.url === '/rpc').length
        const again = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(again).toEqual(first)
        const ConfigSchema = Schema.Struct({
          daemonBaseUrl: Schema.String,
          daemonAuthToken: Schema.String,
          stateDir: Schema.String,
        })
        const config = Schema.decodeUnknownSync(Schema.fromJsonString(ConfigSchema))(readFileSync(configPath, 'utf8'))
        expect(config.daemonBaseUrl).toBe(`http://127.0.0.1:${daemon.port}`)
        expect(config.daemonAuthToken).toBe('secret-token-123')
        expect(config.stateDir).toBe(join(dir, 'agent', 'agent-device'))
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(1)
        expect(daemon.calls.filter(call => call.url === '/rpc')).toHaveLength(rpcBefore)
      }),
    ),
  )

  it.effect('keeps the previous binding and its files when a reopen fails to prepare a daemon', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const baseHost = makeNodeCommandHost({ env: options.env })
        let failStart = false
        const host = {
          ...baseHost,
          run: (request: Parameters<typeof baseHost.run>[0]) =>
            failStart ? Effect.succeed({ exitCode: null, timedOut: true, spawnError: null } as const) : baseHost.run(request),
        }
        const commands = yield* makeAgentCommands(host, options)
        const first = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const marker = join(dirname(first.command), 'marker.txt')
        writeFileSync(marker, 'keep')
        const configPath = join(dirname(first.command), 'config.json')
        const configBefore = readFileSync(configPath, 'utf8')
        writeFileSync(join(dir, 'agent', 'agent-device', 'daemon.json'), JSON.stringify({ pid: 999_999, httpPort: 9, token: 'x', version: '0.21.0' }))
        failStart = true
        const error = yield* Effect.flip(commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' }))
        expect(error.message).toContain('did not start in time')
        expect(yield* commands.active).toEqual([first])
        expect(existsSync(first.command)).toBe(true)
        expect(existsSync(marker)).toBe(true)
        expect(readFileSync(configPath, 'utf8')).toBe(configBefore)
      }),
    ),
  )

  it.effect('accepts a daemon whose registration has no version when its health answer has the right one', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const first = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const daemonJson = join(dir, 'agent', 'agent-device', 'daemon.json')
        writeFileSync(daemonJson, JSON.stringify({ pid: process.pid, httpPort: daemon.port, token: 'secret-token-123' }))
        const marker = join(dirname(first.command), 'marker.txt')
        writeFileSync(marker, 'keep')
        const rpcBefore = daemon.calls.filter(call => call.url === '/rpc').length
        const again = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(again).toEqual(first)
        expect(existsSync(marker)).toBe(true)
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(1)
        expect(daemon.calls.filter(call => call.url === '/rpc')).toHaveLength(rpcBefore)
        const second = yield* commands.create({ threadId: 'thread-b', deviceId: asDeviceId('sim-2'), platform: 'ios' })
        expect(existsSync(second.command)).toBe(true)
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(1)
      }),
    ),
  )

  it.effect('rejects a daemon whose health answer reports another version even when its registration matches', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const baseHttp = makeNodeAgentHttp()
        let wrongHealth = false
        const http: AgentHttp = request => {
          if (request.url.endsWith('/health') && wrongHealth) {
            wrongHealth = false
            return Effect.succeed({
              status: 200,
              body: JSON.stringify({ ok: true, service: 'agent-device-daemon', version: '0.21.0' }),
            })
          }
          return baseHttp(request)
        }
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), { ...options, http })
        const first = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const devicesBefore = readLog(logPath).filter(entry => entry.kind === 'devices').length
        wrongHealth = true
        const second = yield* commands.create({ threadId: 'thread-b', deviceId: asDeviceId('sim-2'), platform: 'ios' })
        expect(existsSync(first.command)).toBe(true)
        expect(existsSync(second.command)).toBe(true)
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(devicesBefore + 1)
      }),
    ),
  )

  it.effect('evaluates an end condition inside the command lock and keeps the binding when it turns false while waiting', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const baseHost = makeNodeCommandHost({ env: options.env })
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let blockDevices = false
        const host = {
          ...baseHost,
          run: (request: Parameters<typeof baseHost.run>[0]) =>
            Effect.gen(function* () {
              if (blockDevices && request.args[1] === 'devices') {
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(release)
              }
              return yield* baseHost.run(request)
            }),
        }
        const commands = yield* makeAgentCommands(host, options)
        const binding = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        writeFileSync(join(dir, 'agent', 'ios-helper-refused.txt'), 'refused')
        writeFileSync(join(dir, 'agent', 'agent-device', 'daemon.json'), JSON.stringify({ pid: 999_999, httpPort: 9, token: 'x', version: '0.21.0' }))
        blockDevices = true
        const createFiber = yield* Effect.forkChild(commands.create({ threadId: 'thread-b', deviceId: asDeviceId('sim-2'), platform: 'ios' }))
        yield* Deferred.await(started)
        const allow = yield* Ref.make(true)
        const endFiber = yield* Effect.forkChild(commands.endForSession('thread-a', asDeviceId('sim-1'), Ref.get(allow)))
        for (let index = 0; index < 5; index += 1) {
          yield* Effect.yieldNow
        }
        yield* Ref.set(allow, false)
        yield* Deferred.succeed(release, undefined)
        const created = yield* Fiber.join(createFiber)
        const ended = yield* Fiber.join(endFiber)
        expect(ended).toEqual([])
        expect((yield* commands.active).map(entry => entry.command).toSorted()).toEqual([binding.command, created.command].toSorted())
        expect(existsSync(binding.command)).toBe(true)
      }),
    ),
  )

  it.effect('ends by the forwarded signal instead of success when a running command is interrupted', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const binding = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        for (const [signal, expectedCommands, code] of [
          ['SIGTERM', 1, 143],
          ['SIGINT', 2, 130],
        ] as const) {
          const result = yield* Effect.promise(() =>
            runWithSignal(binding.command, scriptEnv(logPath, { FAKE_AGENT_HANG_MS: '5000' }), logPath, signal, expectedCommands),
          )
          expect(result.signal === signal || result.code === code).toBe(true)
          expect(result.code).not.toBe(0)
        }
      }),
    ),
  )

  it.effect('starts agent-device with our state folders, writes private files and runs the bound command without secrets in argv', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const binding = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const session = yield* Effect.promise(() => agentSessionName('thread-a', 'sim-1'))

        const devices = readLog(logPath).filter(entry => entry.kind === 'devices')
        expect(devices).toHaveLength(1)
        expect(devices[0]?.argv).toEqual(['devices', '--json'])
        expect(devices[0]?.env['AGENT_DEVICE_STATE_DIR']).toBe(join(dir, 'agent', 'agent-device'))
        expect(devices[0]?.env['AGENT_DEVICE_CLAIMS_DIR']).toBe(join(dir, 'agent', 'claims'))
        expect(devices[0]?.env['AGENT_DEVICE_DAEMON_SERVER_MODE']).toBe('http')
        expect(devices[0]?.env['AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS']).toBe('0')
        expect(devices[0]?.env['AGENT_DEVICE_NO_UPDATE_NOTIFIER']).toBe('1')
        expect(devices[0]?.env['AGENT_DEVICE_DAEMON_AUTH_TOKEN']).toBeUndefined()
        expect(devices[0]?.env['AGENT_DEVICE_DAEMON_BASE_URL']).toBeUndefined()
        expect(devices[0]?.env['NODE_OPTIONS']).toContain(join(dir, 'agent', 'ios-helper-guard.mjs'))
        expect(daemon.calls.some(call => call.url === '/health')).toBe(true)

        expect(binding.threadId).toBe('thread-a')
        expect(binding.deviceId).toBe('sim-1')
        expect(binding.platform).toBe('ios')
        expect(binding.command).toBe(join(dir, 'agent', 'targets', session, 'agent-device'))
        expect(modeOf(join(dir, 'agent'))).toBe(0o700)
        expect(modeOf(join(dir, 'agent', 'agent-device'))).toBe(0o700)
        expect(modeOf(join(dir, 'agent', 'claims'))).toBe(0o700)
        expect(modeOf(join(dir, 'agent', 'targets'))).toBe(0o700)
        expect(modeOf(dirname(binding.command))).toBe(0o700)
        expect(modeOf(binding.command)).toBe(0o700)
        expect(modeOf(join(dirname(binding.command), 'agent-device-launcher.mjs'))).toBe(0o700)
        expect(modeOf(join(dirname(binding.command), 'agent-device-decision.mjs'))).toBe(0o700)
        expect(modeOf(join(dirname(binding.command), 'config.json'))).toBe(0o600)
        expect(modeOf(join(dir, 'agent', 'ios-helper-guard.mjs'))).toBe(0o600)

        const ConfigSchema = Schema.Struct({
          daemonBaseUrl: Schema.String,
          daemonAuthToken: Schema.String,
          stateDir: Schema.String,
        })
        const config = Schema.decodeUnknownSync(Schema.fromJsonString(ConfigSchema))(readFileSync(join(dirname(binding.command), 'config.json'), 'utf8'))
        expect(config.daemonBaseUrl).toBe(`http://127.0.0.1:${daemon.port}`)
        expect(config.daemonAuthToken).toBe('secret-token-123')
        expect(config.stateDir).toBe(join(dir, 'agent', 'agent-device'))
        expect(readFileSync(binding.command, 'utf8')).not.toContain('secret-token-123')
        expect(readFileSync(join(dirname(binding.command), 'agent-device-launcher.mjs'), 'utf8')).not.toContain('secret-token-123')
        expect(binding.command).not.toContain('secret-token-123')

        const run = spawnSync(binding.command, ['snapshot', '-i'], {
          encoding: 'utf8',
          env: scriptEnv(logPath, {
            AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'inherited-token',
            AGENT_DEVICE_DAEMON_BASE_URL: 'http://127.0.0.1:1',
            AGENT_DEVICE_CONFIG: '/nonexistent-config.json',
            AGENT_DEVICE_NO_UPDATE_NOTIFIER: '0',
          }),
        })
        expect(run.status).toBe(0)
        const commandsLog = commandLogs(logPath)
        expect(commandsLog).toHaveLength(1)
        expect(commandsLog[0]?.argv).toEqual([
          'snapshot',
          '-i',
          '--platform',
          'ios',
          '--udid',
          'sim-1',
          '--config',
          join(dirname(binding.command), 'config.json'),
          '--session',
          session,
        ])
        expect(commandsLog[0]?.argv.join(' ')).not.toContain('secret-token-123')
        expect(commandsLog[0]?.env['AGENT_DEVICE_DAEMON_AUTH_TOKEN']).toBeUndefined()
        expect(commandsLog[0]?.env['AGENT_DEVICE_DAEMON_BASE_URL']).toBeUndefined()
        expect(commandsLog[0]?.env['AGENT_DEVICE_CONFIG']).toBeUndefined()
        expect(commandsLog[0]?.env['AGENT_DEVICE_NO_UPDATE_NOTIFIER']).toBe('1')
        expect(commandsLog[0]?.env['AGENT_DEVICE_STATE_DIR']).toBe(join(dir, 'agent', 'agent-device'))
        expect(commandsLog[0]?.env['AGENT_DEVICE_CLAIMS_DIR']).toBe(join(dir, 'agent', 'claims'))
        expect(commandsLog[0]?.env['NODE_OPTIONS']).toContain(join(dir, 'agent', 'ios-helper-guard.mjs'))
      }),
    ),
  )

  it.effect('lets informational calls through, refuses managed commands, strips overrides and explains stale or ended commands', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const binding = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('android-1'), platform: 'android' })
        const iosBinding = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-ios'), platform: 'ios' })
        const iosSession = yield* Effect.promise(() => agentSessionName('thread-a', 'sim-ios'))

        const help = spawnSync(binding.command, ['--help'], { encoding: 'utf8', env: scriptEnv(logPath) })
        expect(help.status).toBe(0)
        expect(commandLogs(logPath).at(-1)?.argv).toEqual(['--help'])

        const refusalPath = join(dir, 'agent', 'ios-helper-refused.txt')
        writeFileSync(refusalPath, `Device Cockpit stopped the agent-device iOS helper download: its checksum changed. ${agentIosHelperRetryAdvice}\n`, {
          mode: 0o600,
        })
        const refusedByGuard = spawnSync(binding.command, ['snapshot'], { encoding: 'utf8', env: scriptEnv(logPath) })
        expect(refusedByGuard.status).toBe(1)
        expect(refusedByGuard.stderr).toContain('checksum changed')
        expect(existsSync(refusalPath)).toBe(true)
        expect(commandLogs(logPath)).toHaveLength(1)

        const renewed = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('android-1'), platform: 'android' })
        expect(existsSync(refusalPath)).toBe(false)
        const afterRenew = spawnSync(renewed.command, ['snapshot'], { encoding: 'utf8', env: scriptEnv(logPath) })
        expect(afterRenew.status).toBe(0)
        const afterRenewCount = commandLogs(logPath).length
        expect(afterRenewCount).toBe(2)

        const managed = spawnSync(binding.command, ['daemon', 'stop'], { encoding: 'utf8', env: scriptEnv(logPath) })
        expect(managed.status).toBe(1)
        expect(managed.stderr).toContain('manages this command')
        expect(managed.stderr).toContain('`daemon`')
        expect(commandLogs(logPath)).toHaveLength(afterRenewCount)

        const device = spawnSync(binding.command, ['device', 'status'], { encoding: 'utf8', env: scriptEnv(logPath) })
        expect(device.status).toBe(1)
        expect(device.stderr).toContain('DEVICE_IN_USE')
        expect(device.stderr).toContain('local')
        expect(commandLogs(logPath)).toHaveLength(afterRenewCount)

        const cdp = spawnSync(binding.command, ['cdp', 'list'], { encoding: 'utf8', env: scriptEnv(logPath) })
        expect(cdp.status).toBe(1)
        expect(cdp.stderr).toContain('Call device_open first')

        const connection = spawnSync(iosBinding.command, ['connection', 'status'], { encoding: 'utf8', env: scriptEnv(logPath) })
        expect(connection.status).toBe(0)
        expect(commandLogs(logPath).at(-1)?.argv).toEqual([
          'connection',
          'status',
          '--config',
          join(dirname(iosBinding.command), 'config.json'),
          '--session',
          iosSession,
        ])

        const failing = spawnSync(binding.command, ['snapshot'], {
          encoding: 'utf8',
          env: scriptEnv(logPath, { FAKE_AGENT_EXIT: '7' }),
        })
        expect(failing.status).toBe(7)

        const androidOverride = spawnSync(binding.command, ['open', 'com.example.app', '--platform', 'android', '--serial', 'other-serial', '--', '--settle'], {
          encoding: 'utf8',
          env: scriptEnv(logPath),
        })
        expect(androidOverride.status).toBe(0)
        const overridden = commandLogs(logPath).at(-1)?.argv ?? []
        expect(overridden.filter(token => token === '--platform')).toHaveLength(1)
        expect(overridden.filter(token => token === '--serial')).toHaveLength(1)
        expect(overridden).toContain('other-serial')
        expect(overridden.indexOf('--')).toBeGreaterThan(overridden.indexOf('--session'))

        const fixtureCopy = join(dir, 'fake-agent-device.mjs')
        const renamed = `${fixtureCopy}.bak`
        renameSync(fixtureCopy, renamed)
        try {
          const stale = spawnSync(binding.command, ['snapshot'], { encoding: 'utf8', env: scriptEnv(logPath) })
          expect(stale.status).toBe(1)
          expect(stale.stderr).toContain('out of date')
          expect(stale.stderr).toContain('device_open again')
        } finally {
          renameSync(renamed, fixtureCopy)
        }

        const beforeCount = commandLogs(logPath).length
        const launcherPath = join(dirname(binding.command), 'agent-device-launcher.mjs')
        const launcherSource = readFileSync(launcherPath, 'utf8')
        rmSync(launcherPath)
        const ended = spawnSync(binding.command, ['snapshot'], { encoding: 'utf8', env: scriptEnv(logPath) })
        expect(ended.status).toBe(1)
        expect(ended.stderr).toContain('ended because its device session is over')
        expect(commandLogs(logPath)).toHaveLength(beforeCount)
        writeFileSync(launcherPath, launcherSource, { mode: 0o700 })

        yield* Effect.promise(() => daemon.close())
        const unreachable = spawnSync(binding.command, ['snapshot'], { encoding: 'utf8', env: scriptEnv(logPath) })
        expect(unreachable.status).toBe(1)
        expect(unreachable.stderr).toContain('could not reach the local device daemon')
      }),
    ),
  )

  it.effect('ends one session, a thread, a device and all twice without harm, closing sessions and stopping the daemon once', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const a1 = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const a2 = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-2'), platform: 'ios' })
        const b1 = yield* commands.create({ threadId: 'thread-b', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(1)

        const RpcCallSchema = Schema.Struct({
          params: Schema.Struct({ session: Schema.String, command: Schema.String }),
        })
        const decodeRpcCall = Schema.decodeUnknownSync(Schema.fromJsonString(RpcCallSchema))
        const ends = () => daemon.calls.filter(call => call.url === '/rpc').map(call => decodeRpcCall(call.body))

        const askedSession = yield* Effect.promise(() => agentSessionName('thread-a', 'sim-1'))
        const endedSession = yield* commands.endForSession('thread-a', asDeviceId('sim-1'))
        expect(endedSession.map(binding => binding.command)).toEqual([a1.command])
        expect(existsSync(a1.command)).toBe(false)
        expect(existsSync(a2.command)).toBe(true)
        expect(existsSync(b1.command)).toBe(true)
        expect(ends().at(-1)?.params.session).toBe(askedSession)
        expect(ends().at(-1)?.params.command).toBe('close')
        expect(daemon.calls.at(-1)?.authorization).toBe('Bearer secret-token-123')
        expect(yield* commands.endForSession('thread-a', asDeviceId('sim-1'))).toEqual([])

        expect((yield* commands.endForThread('thread-a')).map(binding => binding.command)).toEqual([a2.command])
        expect(existsSync(a2.command)).toBe(false)
        expect(existsSync(b1.command)).toBe(true)
        expect(yield* commands.endForThread('thread-a')).toEqual([])

        const a3 = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const endedDevice = yield* commands.endForDevice(asDeviceId('sim-1'))
        expect(endedDevice.map(binding => binding.command).toSorted()).toEqual([a3.command, b1.command].toSorted())
        expect(yield* commands.endForDevice(asDeviceId('sim-1'))).toEqual([])

        const c1 = yield* commands.create({ threadId: 'thread-c', deviceId: asDeviceId('sim-3'), platform: 'ios' })
        const d1 = yield* commands.create({ threadId: 'thread-d', deviceId: asDeviceId('sim-4'), platform: 'ios' })
        const endedAll = yield* commands.endAll
        expect(endedAll.map(binding => binding.command).toSorted()).toEqual([c1.command, d1.command].toSorted())
        expect(existsSync(dirname(c1.command))).toBe(false)
        expect(existsSync(dirname(d1.command))).toBe(false)
        expect(existsSync(join(dir, 'agent', 'agent-device', 'daemon.json'))).toBe(false)
        const stops = readLog(logPath).filter(entry => entry.kind === 'daemon-stop')
        expect(stops).toHaveLength(1)
        expect(stops[0]?.argv).toEqual(['daemon', 'stop', '--state-dir', join(dir, 'agent', 'agent-device')])
        expect(stops[0]?.env['AGENT_DEVICE_NO_UPDATE_NOTIFIER']).toBe('1')
        expect(stops[0]?.env['AGENT_DEVICE_STATE_DIR']).toBe(join(dir, 'agent', 'agent-device'))
        expect(yield* commands.endAll).toEqual([])
        expect(readLog(logPath).filter(entry => entry.kind === 'daemon-stop')).toHaveLength(1)
      }),
    ),
  )

  it.effect('leaves another live process agent owner, targets and daemon untouched', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const firstHost = makeNodeCommandHost({ env: options.env })
        const first = yield* makeAgentCommands(firstHost, options)
        const binding = yield* first.create({ threadId: 'thread-live', deviceId: asDeviceId('sim-live'), platform: 'ios' })
        const ownerPath = join(dir, 'agent', 'owner.json')
        const ownerBefore = readFileSync(ownerPath, 'utf8')
        const secondHost = makeNodeCommandHost({ env: options.env, pid: firstHost.pid + 1 })
        const second = yield* makeAgentCommands(secondHost, options)
        expect(existsSync(dirname(binding.command))).toBe(true)
        expect(readFileSync(ownerPath, 'utf8')).toBe(ownerBefore)
        expect(yield* second.endAll).toEqual([])
        expect(existsSync(dirname(binding.command))).toBe(true)
        expect(existsSync(join(dir, 'agent', 'agent-device', 'daemon.json'))).toBe(true)
        expect(readFileSync(ownerPath, 'utf8')).toBe(ownerBefore)
        expect(readLog(logPath).filter(entry => entry.kind === 'daemon-stop')).toHaveLength(0)
        yield* first.endAll
      }),
    ),
  )

  it.effect('closes previous sessions on the first authorized device request', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const firstOptions = optionsFor({ dir, logPath, daemon })
        const first = yield* makeAgentCommands(makeNodeCommandHost({ env: firstOptions.env }), firstOptions)
        const oldBinding = yield* first.create({ threadId: 'thread-old', deviceId: asDeviceId('sim-old'), platform: 'ios' })
        const oldSession = yield* Effect.promise(() => agentSessionName('thread-old', 'sim-old'))
        writeFileSync(join(dirname(oldBinding.command), 'leftover.txt'), 'left behind')
        const rpcBefore = daemon.calls.filter(call => call.url === '/rpc').length

        const secondOptions = optionsFor({ dir, logPath, daemon })
        const second = yield* makeAgentCommands(makeNodeCommandHost({ env: secondOptions.env }), secondOptions)
        expect(daemon.calls.filter(call => call.url === '/rpc')).toHaveLength(rpcBefore)
        const newBinding = yield* second.create({ threadId: 'thread-new', deviceId: asDeviceId('sim-new'), platform: 'ios' })
        expect(existsSync(dirname(oldBinding.command))).toBe(false)
        const rpcAfterStart = daemon.calls.filter(call => call.url === '/rpc')
        expect(rpcAfterStart.length).toBeGreaterThan(rpcBefore)
        const SessionParams = Schema.Struct({ params: Schema.Struct({ session: Schema.String }) })
        const lastRpc = Schema.decodeUnknownSync(Schema.fromJsonString(SessionParams))(rpcAfterStart.at(-1)?.body ?? '{}')
        expect(lastRpc.params.session).toBe(oldSession)

        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(1)

        const oldEnded = yield* first.endAll
        expect(oldEnded.map(binding => binding.command)).toEqual([oldBinding.command])
        expect(existsSync(newBinding.command)).toBe(true)
        expect(readLog(logPath).filter(entry => entry.kind === 'daemon-stop')).toHaveLength(0)

        yield* second.endAll
        expect(readLog(logPath).filter(entry => entry.kind === 'daemon-stop')).toHaveLength(1)
        expect(existsSync(newBinding.command)).toBe(false)

        writeFileSync(join(dir, 'agent', 'agent-device', 'daemon.json'), JSON.stringify({ pid: 999_999, httpPort: 9, token: 'x' }))
        const third = yield* makeAgentCommands(makeNodeCommandHost({ env: secondOptions.env }), secondOptions)
        expect(existsSync(join(dir, 'agent', 'agent-device', 'daemon.json'))).toBe(false)
        yield* third.endAll
      }),
    ),
  )

  it.effect('retires unclaimed targets on shutdown without opening a session', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const first = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const binding = yield* first.create({ threadId: 'old', deviceId: asDeviceId('sim'), platform: 'ios' })
        const before = daemon.calls.length
        const second = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const denied = Effect.fail(new DeviceOperationFailed({ message: 'Access is off.' }))
        yield* Effect.flip(second.create({ threadId: 'new', deviceId: asDeviceId('sim'), platform: 'ios' }, denied))
        yield* second.endAll
        expect(daemon.calls).toHaveLength(before)
        expect(existsSync(binding.command)).toBe(false)
        expect(readLog(logPath).filter(entry => entry.kind === 'daemon-stop')).toHaveLength(1)
      }),
    ),
  )

  it.live('gives a recovery step without contacting a listener whose identity cannot be read', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({
          dir,
          logPath,
          daemon,
          overrides: { FAKE_AGENT_DAEMON_PID: 'unknown' },
          timeouts: { daemonStartMs: 1000 },
        })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const error = yield* Effect.flip(commands.create({ threadId: 'check', deviceId: asDeviceId('sim'), platform: 'ios' }))
        expect(error.message).toContain('Check the agent-device installation in the Device panel, then call device_open again')
        expect(daemon.calls).toHaveLength(0)
      }),
    ),
  )

  it.effect('keeps a replacement listener separate from a previous session', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const options = optionsFor({ dir, logPath, daemon })
        const first = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        yield* first.create({ threadId: 'old', deviceId: asDeviceId('sim'), platform: 'ios' })
        const file = join(dir, 'agent', 'agent-device', 'daemon.json')
        writeFileSync(file, JSON.stringify({ pid: process.ppid, httpPort: daemon.port, token: 'previous' }))
        const before = daemon.calls.length
        const second = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        expect(daemon.calls).toHaveLength(before)
        yield* second.create({ threadId: 'new', deviceId: asDeviceId('sim'), platform: 'ios' })
        expect(daemon.calls.slice(before).filter(call => call.url === '/rpc')).toHaveLength(0)
        expect(readLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(2)
        yield* second.endAll
      }),
    ),
  )

  it.effect('fails clearly when agent-device is missing, exits nonzero, times out or already has a dead registration', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const missing = optionsFor({ dir: join(dir, 'missing'), logPath, daemon, entryPath: null })
        const missingCommands = yield* makeAgentCommands(makeNodeCommandHost({ env: missing.env }), missing)
        const missingError = yield* Effect.flip(missingCommands.create({ threadId: 't', deviceId: asDeviceId('d'), platform: 'ios' }))
        expect(missingError._tag).toBe('DeviceOperationFailed')
        expect(missingError.message).toContain('agent-device is not installed')

        const failing = optionsFor({
          dir: join(dir, 'failing'),
          logPath,
          daemon,
          entryPath: join(dir, 'fake-agent-device.mjs'),
          overrides: { FAKE_AGENT_DEVICES_EXIT: '3' },
        })
        const failingCommands = yield* makeAgentCommands(makeNodeCommandHost({ env: failing.env }), failing)
        const failingError = yield* Effect.flip(failingCommands.create({ threadId: 't', deviceId: asDeviceId('d'), platform: 'ios' }))
        expect(failingError._tag).toBe('DeviceOperationFailed')
        expect(failingError.message).toContain('exit code 3')
        expect(existsSync(join(dir, 'failing', 'agent', 'agent-device', 'daemon.json'))).toBe(false)

        const timeoutOptions = optionsFor({ dir: join(dir, 'timeout'), logPath, daemon, entryPath: join(dir, 'fake-agent-device.mjs') })
        const timeoutHost = makeNodeCommandHost({
          env: timeoutOptions.env,
          run: (): AgentProcessResult => ({ exitCode: null, timedOut: true, spawnError: null }),
        })
        const timeoutCommands = yield* makeAgentCommands(timeoutHost, timeoutOptions)
        const timeoutError = yield* Effect.flip(timeoutCommands.create({ threadId: 't', deviceId: asDeviceId('d'), platform: 'ios' }))
        expect(timeoutError._tag).toBe('DeviceOperationFailed')
        expect(timeoutError.message).toContain('did not start in time')

        const deadOptions = optionsFor({ dir: join(dir, 'dead'), logPath, daemon, entryPath: join(dir, 'fake-agent-device.mjs') })
        yield* makeAgentCommands(makeNodeCommandHost({ env: deadOptions.env }), deadOptions)
        writeFileSync(join(dir, 'dead', 'agent', 'agent-device', 'daemon.json'), JSON.stringify({ pid: 999_999, httpPort: 9, token: 'x' }))
        yield* makeAgentCommands(makeNodeCommandHost({ env: deadOptions.env }), deadOptions)
        expect(existsSync(join(dir, 'dead', 'agent', 'agent-device', 'daemon.json'))).toBe(false)
      }),
    ),
  )

  it.effect('points commands at a temporary copy of the fake agent-device program, not the tracked fixture', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const before = readFileSync(fixture)
        const beforeMtime = statSync(fixture, { bigint: true }).mtimeNs
        const options = optionsFor({ dir, logPath, daemon })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: options.env }), options)
        const binding = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-1'), platform: 'ios' })
        const launcher = readFileSync(join(dirname(binding.command), 'agent-device-launcher.mjs'), 'utf8')
        const copyPath = join(dir, 'fake-agent-device.mjs')
        expect(launcher).toContain(JSON.stringify(copyPath))
        expect(launcher).not.toContain(JSON.stringify(fixture))
        const renamed = `${copyPath}.bak`
        renameSync(copyPath, renamed)
        try {
          const stale = spawnSync(binding.command, ['snapshot'], { encoding: 'utf8', env: scriptEnv(logPath) })
          expect(stale.status).toBe(1)
          expect(stale.stderr).toContain('out of date')
        } finally {
          renameSync(renamed, copyPath)
        }
        expect(readFileSync(fixture)).toEqual(before)
        expect(statSync(fixture, { bigint: true }).mtimeNs).toBe(beforeMtime)
      }),
    ),
  )

  it.effect('closes several sessions and leftover launchers at the same time when the daemon does not answer', () =>
    withDir((dir, logPath, daemon) =>
      Effect.gen(function* () {
        const inFlight = yield* Ref.make(0)
        const peak = yield* Ref.make(0)
        const nonAnsweringHttp = (): AgentHttp => request => {
          if (request.url.endsWith('/health')) {
            return Effect.succeed({ status: 200, body: JSON.stringify({ service: 'agent-device-daemon', version: agentDeviceVersion }) })
          }
          return Effect.gen(function* () {
            const current = yield* Ref.updateAndGet(inFlight, count => count + 1)
            yield* Ref.update(peak, max => Math.max(max, current))
            yield* Effect.yieldNow
            yield* Effect.yieldNow
            const later = yield* Ref.get(inFlight)
            yield* Ref.update(peak, max => Math.max(max, later))
            yield* Ref.update(inFlight, count => count - 1)
            return yield* Effect.fail(new DeviceOperationFailed({ message: 'daemon did not answer' }))
          })
        }
        const baseOptions = optionsFor({ dir, logPath, daemon, timeouts: { rpcMs: 1000, startupCloseMs: 1000 } })
        const commands = yield* makeAgentCommands(makeNodeCommandHost({ env: baseOptions.env }), {
          ...baseOptions,
          http: nonAnsweringHttp(),
        })
        const first = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-a'), platform: 'ios' })
        const second = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-b'), platform: 'ios' })
        const third = yield* commands.create({ threadId: 'thread-a', deviceId: asDeviceId('sim-c'), platform: 'ios' })
        const ended = yield* commands.endForThread('thread-a')
        expect(ended).toHaveLength(3)
        expect(yield* Ref.get(peak)).toBe(3)
        for (const binding of [first, second, third]) {
          expect(existsSync(binding.command)).toBe(false)
        }

        const leftOne = yield* commands.create({ threadId: 'thread-b', deviceId: asDeviceId('sim-d'), platform: 'ios' })
        const leftTwo = yield* commands.create({ threadId: 'thread-b', deviceId: asDeviceId('sim-e'), platform: 'ios' })
        yield* Ref.set(inFlight, 0)
        yield* Ref.set(peak, 0)
        const next = yield* makeAgentCommands(makeNodeCommandHost({ env: baseOptions.env }), {
          ...baseOptions,
          http: nonAnsweringHttp(),
        })
        expect(yield* Ref.get(peak)).toBe(0)
        yield* next.create({ threadId: 'thread-c', deviceId: asDeviceId('sim-f'), platform: 'ios' })
        expect(yield* Ref.get(peak)).toBe(2)
        expect(existsSync(leftOne.command)).toBe(false)
        expect(existsSync(leftTwo.command)).toBe(false)
        yield* next.endAll
      }),
    ),
  )

  it('matches the recorded checksum and stops a change clearly', async () => {
    const guard = await loadAgentGuardModule(
      generateAgentIosHelperGuard({ recordedSha256: fixtureSha256, receiptPath: '/tmp/received.json', refusalPath: '/tmp/refused.txt' }),
    )
    expect(agentIosHelperArtifact).toBe('agent-device-ios-local-runner-0.22.0.tar.gz')
    expect(guard.decideAgentIosHelperChecksum(fixtureSha256, fixtureSha256)).toEqual({ kind: 'match' })
    const changed = guard.decideAgentIosHelperChecksum('b'.repeat(64), fixtureSha256)
    expect(changed.kind).toBe('changed')
    if (changed.kind === 'changed') {
      expect(changed.message).toContain(fixtureSha256)
      expect(changed.message).toContain('b'.repeat(64))
      expect(changed.message).toContain('checksum changed')
      expect(changed.message).toContain('Nothing from the changed download was used')
      expect(changed.message?.endsWith(agentIosHelperRetryAdvice)).toBe(true)
    }
    const invalid = guard.decideAgentIosHelperChecksum('not-a-sha', fixtureSha256)
    expect(invalid.kind).toBe('changed')
    if (invalid.kind === 'changed') {
      expect(invalid.message?.endsWith(agentIosHelperRetryAdvice)).toBe(true)
    }
  })

  it('builds a preload guard for the exact version URL and appends it to NODE_OPTIONS', () => {
    const guard = generateAgentIosHelperGuard({
      recordedSha256: fixtureSha256,
      receiptPath: '/tmp/received.json',
      refusalPath: '/tmp/refused.txt',
    })
    expect(guard).toContain('agent-device-ios-local-runner-0.22.0.tar.gz')
    expect(guard).toContain(fixtureSha256)
    expect(guard).toContain('/tmp/received.json')
    expect(guard).toContain('/tmp/refused.txt')
    expect(guard).toContain('createHash')
    expect(nodeOptionsWithIosHelperGuard(undefined, '/tmp/guard.mjs')).toBe('--import="/tmp/guard.mjs"')
    expect(nodeOptionsWithIosHelperGuard('--trace-warnings', '/tmp/guard.mjs')).toBe('--trace-warnings --import="/tmp/guard.mjs"')
    expect(nodeOptionsWithIosHelperGuard('--import="/tmp/guard.mjs"', '/tmp/guard.mjs')).toBe('--import="/tmp/guard.mjs"')
  })

  it.effect('writes the iOS helper receipt and only accepts the recorded checksum', () =>
    withDir((dir, _logPath, _daemon) =>
      Effect.sync(() => {
        const body = 'fake-agent-device-ios-helper-tarball'
        const received = createHash('sha256').update(body).digest('hex')
        const other = '9'.repeat(64)
        const receiptPath = join(dir, 'received.json')
        const refusalPath = join(dir, 'refused.txt')
        const guardPath = join(dir, 'guard.mjs')
        const shimPath = join(dir, 'shim.mjs')
        const runnerPath = join(dir, 'runner.mjs')
        writeFileSync(
          shimPath,
          [
            "const bytes = Buffer.from(process.env.FAKE_HELPER_BODY ?? '')",
            'globalThis.fetch = async (input) => {',
            "  const url = typeof input === 'string' ? input : input.url",
            "  if (url.endsWith('agent-device-ios-local-runner-0.22.0.tar.gz')) return new Response(bytes, { status: 200 })",
            "  return new Response('not found', { status: 404 })",
            '}',
            '',
          ].join('\n'),
        )
        writeFileSync(
          runnerPath,
          [
            "const response = await fetch('https://github.com/callstack/agent-device/releases/download/v0.22.0/agent-device-ios-local-runner-0.22.0.tar.gz')",
            'process.stdout.write(`${response.status}:${Buffer.from(await response.arrayBuffer()).toString()}`)',
            '',
          ].join('\n'),
        )
        const runGuard = (recorded: string) => {
          writeFileSync(guardPath, generateAgentIosHelperGuard({ recordedSha256: recorded, receiptPath, refusalPath }))
          return spawnSync(process.execPath, ['--import', shimPath, '--import', guardPath, runnerPath], {
            encoding: 'utf8',
            env: { ...process.env, FAKE_HELPER_BODY: body },
          })
        }

        const matched = runGuard(received)
        expect(matched.status).toBe(0)
        expect(matched.stdout).toBe(`200:${body}`)
        const ReceiptSchema = Schema.Struct({ sha256: Schema.String })
        const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(ReceiptSchema))(readFileSync(receiptPath, 'utf8'))
        expect(receipt.sha256).toBe(received)
        expect(modeOf(receiptPath)).toBe(0o600)

        const shim = readFileSync(shimPath, 'utf8')
        writeFileSync(shimPath, shim + "\nResponse.prototype.clone = () => ({ arrayBuffer: async () => { throw new Error('read failed') } })")
        const unreadable = runGuard(received)
        expect(unreadable.status).toBe(1)
        expect(unreadable.stdout).toBe('')
        expect(unreadable.stderr).toContain(agentIosHelperRetryAdvice)
        writeFileSync(shimPath, shim)
        const changed = runGuard(other)
        expect(changed.status).toBe(1)
        expect(changed.stdout).toBe('')
        expect(changed.stderr).toContain('checksum changed')
        expect(changed.stderr).toContain(other)
        expect(changed.stderr).toContain(received)
        expect(changed.stderr).toContain('Nothing from the changed download was used')
        expect(changed.stderr.trim().endsWith(agentIosHelperRetryAdvice)).toBe(true)
        const refusal = Schema.decodeUnknownSync(Schema.String)(readFileSync(refusalPath, 'utf8'))
        expect(refusal).toContain('checksum changed')
        expect(modeOf(refusalPath)).toBe(0o600)
        const cleared = runGuard(received)
        expect(cleared.status).toBe(0)
        expect(existsSync(refusalPath)).toBe(false)
      }),
    ),
  )
})

describe('default agent HTTP', () => {
  it.live('aborts the request when the effect is interrupted', () =>
    Effect.gen(function* () {
      let markReceived = () => {}
      const received = new Promise<void>(resolve => {
        markReceived = resolve
      })
      let markClosed = () => {}
      const closed = new Promise<void>(resolve => {
        markClosed = resolve
      })
      const server = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startLoopbackServer({
            handler: async (_request, response) => {
              markReceived()
              response.on('close', () => {
                markClosed()
              })
            },
          }),
        ),
        server => Effect.promise(() => server.close()),
      )
      const fiber = yield* Effect.forkChild(
        defaultAgentHttp({
          url: `http://127.0.0.1:${server.port}/slow`,
          method: 'GET',
          timeoutMs: 60_000,
        }),
      )
      expect(
        Option.isSome(
          yield* Effect.timeoutOption(
            Effect.promise(() => received),
            '1 second',
          ),
        ),
      ).toBe(true)
      const before = yield* Effect.timeoutOption(
        Effect.promise(() => closed),
        '100 millis',
      )
      expect(Option.isNone(before)).toBe(true)
      yield* Fiber.interrupt(fiber)
      expect(
        Option.isSome(
          yield* Effect.timeoutOption(
            Effect.promise(() => closed),
            '300 millis',
          ),
        ),
      ).toBe(true)
    }),
  )
})
