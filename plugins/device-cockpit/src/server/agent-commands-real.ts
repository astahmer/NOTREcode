import { Host } from '@notrecode/host'
import { Clock, Duration, Effect, Option, Ref, Schema, Semaphore } from 'effect'
import type { AgentCommandBinding } from '../domain/device-agent.ts'
import { DeviceOperationFailed } from '../domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import { recordedAgentIosHelperSha256 } from '../domain/agent-ios-helper.ts'
import { generateAgentIosHelperGuard, nodeOptionsWithIosHelperGuard } from './agent-ios-helper-guard.ts'
import { agentBoundArguments, agentDeviceNoUpdateNotifier, agentDeviceVersion, agentSessionName } from '../domain/agent-launch.ts'
import type { DeviceId } from '../domain/device-values.ts'
import type { AgentCommandHost } from './agent-command-host.ts'
import { renderAgentDecisionModule, renderAgentLauncherModule, renderAgentShellScript } from './agent-launcher-script.ts'
import type { AgentCommandsShape, AgentCommandTarget } from './agent-commands.ts'

interface AgentCommandTimeouts {
  readonly daemonStartMs: number
  readonly pollMs: number
  readonly healthMs: number
  readonly rpcMs: number
  readonly daemonStopMs: number
  readonly startupCloseMs: number
}

const defaultAgentCommandTimeouts: AgentCommandTimeouts = {
  daemonStartMs: 30_000,
  pollMs: 100,
  healthMs: 2000,
  rpcMs: 15_000,
  daemonStopMs: 10_000,
  startupCloseMs: 2000,
}

export interface AgentHttpRequest {
  readonly url: string
  readonly method: 'GET' | 'POST'
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly timeoutMs: number
}

interface AgentHttpResponse {
  readonly status: number
  readonly body: string
}

export type AgentHttp = (request: AgentHttpRequest) => Effect.Effect<AgentHttpResponse, DeviceCockpitOperationError>

export interface AgentCommandsOptions {
  readonly dataDir: string
  readonly agentEntryPath: Effect.Effect<string | null, DeviceCockpitOperationError>
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly http?: AgentHttp
  readonly recordedIosHelperSha256?: string
  readonly timeouts?: Partial<AgentCommandTimeouts>
}

export const defaultAgentHttp: AgentHttp = request =>
  Effect.scoped(
    Effect.gen(function* () {
      const controller = new AbortController()
      yield* Effect.acquireRelease(
        Effect.sync(() => setTimeout(() => controller.abort(), Math.max(1, request.timeoutMs))),
        timer => Effect.sync(() => clearTimeout(timer)),
      )
      return yield* Effect.tryPromise({
        try: async signal => {
          const init: RequestInit = { method: request.method, redirect: 'error', signal: AbortSignal.any([controller.signal, signal]) }
          if (request.headers !== undefined) {
            init.headers = { ...request.headers }
          }
          if (request.body !== undefined) {
            init.body = request.body
          }
          const response = await globalThis.fetch(request.url, init)
          return { status: response.status, body: await response.text() }
        },
        catch: error =>
          new DeviceOperationFailed({
            message: `Could not reach agent-device: ${error instanceof Error ? error.message : String(error)}`,
          }),
      })
    }),
  )

interface DaemonInfo {
  readonly httpPort: number
  readonly token: string
  readonly version: string | null
  readonly pid: number | null
  readonly baseUrl: string
}

interface ActiveBinding {
  readonly binding: AgentCommandBinding
  readonly session: string
  readonly targetDir: string
  readonly configPath: string
  readonly launcherPath: string
}

const DaemonRegistration = Schema.Struct({
  httpPort: Schema.Finite,
  token: Schema.NonEmptyString,
  version: Schema.optionalKey(Schema.String),
  pid: Schema.optionalKey(Schema.Finite),
})

const OwnerRegistration = Schema.Struct({ generationId: Schema.String, pid: Schema.optionalKey(Schema.Finite) })
const ClaimRegistration = Schema.Struct({ pid: Schema.Finite })

const HealthAnswer = Schema.Struct({ version: Schema.String })
const decodeHealthAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(HealthAnswer))
const decodeDaemonRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(DaemonRegistration))
const decodeOwnerRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(OwnerRegistration))
const decodeClaimRegistration = Schema.decodeUnknownOption(Schema.fromJsonString(ClaimRegistration))

const parseDaemon = (text: string | null): DaemonInfo | null => {
  if (text === null) {
    return null
  }
  const decoded = decodeDaemonRegistration(text)
  if (Option.isNone(decoded)) {
    return null
  }
  const record = decoded.value
  if (!Number.isInteger(record.httpPort) || record.httpPort <= 0) {
    return null
  }
  return {
    httpPort: record.httpPort,
    token: record.token,
    version: record.version ?? null,
    pid: record.pid !== undefined && Number.isInteger(record.pid) ? record.pid : null,
    baseUrl: `http://127.0.0.1:${record.httpPort}`,
  }
}

const parseOwner = (text: string | null): { readonly generationId: string; readonly pid: number | null } | null => {
  if (text === null) {
    return null
  }
  const decoded = decodeOwnerRegistration(text)
  if (Option.isNone(decoded)) {
    return null
  }
  return {
    generationId: decoded.value.generationId,
    pid: decoded.value.pid === undefined ? null : decoded.value.pid,
  }
}

const parseClaimPid = (text: string | null): number | null => {
  if (text === null) {
    return null
  }
  const decoded = decodeClaimRegistration(text)
  if (Option.isNone(decoded)) {
    return null
  }
  const pid = decoded.value.pid
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

export const makeAgentCommands = Effect.fn('agent commands make')(function* (
  host: AgentCommandHost,
  options: AgentCommandsOptions,
): Effect.fn.Return<AgentCommandsShape, DeviceCockpitOperationError> {
  const timeouts: AgentCommandTimeouts = { ...defaultAgentCommandTimeouts, ...options.timeouts }
  const http = options.http ?? defaultAgentHttp
  const agentRoot = host.join(options.dataDir, 'agent')
  const stateDir = host.join(agentRoot, 'agent-device')
  const claimsDir = host.join(agentRoot, 'claims')
  const targetsDir = host.join(agentRoot, 'targets')
  const guardPath = host.join(agentRoot, 'ios-helper-guard.mjs')
  const receiptPath = host.join(agentRoot, 'ios-helper-received.json')
  const refusalPath = host.join(agentRoot, 'ios-helper-refused.txt')
  const ownerPath = host.join(agentRoot, 'owner.json')
  const claimPath = host.join(agentRoot, 'owner.claim')
  const daemonJsonPath = host.join(stateDir, 'daemon.json')
  const identityPath = host.join(agentRoot, 'listener.sha256')
  const generationId = host.randomId()
  const lock = yield* Semaphore.make(1)
  const activeRef = yield* Ref.make<ReadonlyArray<ActiveBinding>>([])
  const processes = yield* Host

  const baseEnvironment = () => {
    const source = options.env ?? host.env
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === 'string' && value !== '') {
        env[key] = value
      }
    }
    delete env['AGENT_DEVICE_DAEMON_BASE_URL']
    delete env['AGENT_DEVICE_DAEMON_AUTH_TOKEN']
    delete env['AGENT_DEVICE_CONFIG']
    return env
  }

  const commandEnvironment = (): Record<string, string> => {
    const env = baseEnvironment()
    env['AGENT_DEVICE_STATE_DIR'] = stateDir
    env['AGENT_DEVICE_CLAIMS_DIR'] = claimsDir
    env['AGENT_DEVICE_DAEMON_SERVER_MODE'] = 'http'
    env['AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS'] = '0'
    env['AGENT_DEVICE_NO_UPDATE_NOTIFIER'] = agentDeviceNoUpdateNotifier
    env['FORCE_COLOR'] = '0'
    env['NO_COLOR'] = '1'
    env['NODE_OPTIONS'] = nodeOptionsWithIosHelperGuard(env['NODE_OPTIONS'], guardPath)
    return env
  }

  const ensureDirectory = (dir: string): Effect.Effect<void, DeviceCockpitOperationError> =>
    host.makeDirectory(dir, 0o700).pipe(Effect.andThen(host.chmod(dir, 0o700)))

  const atomicWrite = (file: string, content: string, mode: number): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const temp = `${file}.tmp-${host.randomId()}`
      yield* host.writeFile(temp, content, mode).pipe(Effect.tapError(() => host.remove(temp, false)))
      yield* host.rename(temp, file).pipe(Effect.tapError(() => host.remove(temp, false)))
      yield* host.chmod(file, mode)
    })

  const configContent = (daemon: DaemonInfo): string =>
    `${JSON.stringify({ daemonBaseUrl: daemon.baseUrl, daemonAuthToken: daemon.token, stateDir }, null, 2)}\n`

  const writeConfig = (configPath: string, daemon: DaemonInfo): Effect.Effect<void, DeviceCockpitOperationError> =>
    atomicWrite(configPath, configContent(daemon), 0o600)

  const readDaemonFromDisk: Effect.Effect<DaemonInfo | null> = Effect.gen(function* () {
    return parseDaemon(yield* host.readFile(daemonJsonPath))
  })

  const verifiedDaemon = (fresh = false) =>
    Effect.gen(function* () {
      const daemon = yield* readDaemonFromDisk
      if (daemon === null || daemon.pid === null || !host.isProcessAlive(daemon.pid)) return null
      const identity = yield* host.identity(daemon.pid, daemon.httpPort)
      if (identity === null) return null
      if (fresh) {
        const saved = yield* Effect.result(atomicWrite(identityPath, identity, 0o600))
        if (saved._tag === 'Failure') return null
      } else if ((yield* host.readFile(identityPath)) !== identity) return null

      return daemon
    })

  const forgetDaemon = Effect.gen(function* () {
    yield* host.remove(daemonJsonPath, false)
    yield* host.remove(identityPath, false)
  })

  const closeSessionRpc = (daemon: DaemonInfo, session: string, timeoutMs: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      const id = host.randomId()
      const result = yield* http({
        url: `${daemon.baseUrl}/rpc`,
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'agent_device.command',
          params: {
            token: daemon.token,
            session,
            command: 'close',
            positionals: [],
            flags: {},
            meta: { requestId: id },
          },
        }),
        timeoutMs,
      }).pipe(
        Effect.map(response => ({ ok: true as const, response })),
        Effect.catch(error => Effect.succeed({ ok: false as const, error })),
      )
      if (!result.ok) {
        return
      }
      const { status, body } = result.response
      if ((status >= 200 && status < 300) || status === 404 || body.includes('SESSION_NOT_FOUND')) {
        return
      }
      yield* Effect.logWarning(`agent-device close session ${session} answered HTTP ${status}.`)
    })

  const checkHealthyVersion = (port: number): Effect.Effect<boolean> =>
    http({ url: `http://127.0.0.1:${port}/health`, method: 'GET', timeoutMs: timeouts.healthMs }).pipe(
      Effect.map(response => {
        if (response.status !== 200) {
          return false
        }
        const decoded = decodeHealthAnswer(response.body)
        return Option.isSome(decoded) && decoded.value.version === agentDeviceVersion
      }),
      Effect.orElseSucceed(() => false),
    )

  const requireEntryPath: Effect.Effect<string, DeviceCockpitOperationError> = Effect.gen(function* () {
    const entry = yield* options.agentEntryPath
    if (entry === null) {
      return yield* new DeviceOperationFailed({
        message: 'agent-device is not installed. Install it in the Device panel before opening a device for an agent.',
      })
    }
    if (!(yield* host.exists(entry))) {
      return yield* new DeviceOperationFailed({
        message: 'agent-device is missing its files. Install or update it in the Device panel, then call device_open again.',
      })
    }

    return entry
  })

  const refreshActiveConfigs = (daemon: DaemonInfo): Effect.Effect<void> =>
    Effect.gen(function* () {
      const active = yield* Ref.get(activeRef)
      for (const entry of active) {
        yield* writeConfig(entry.configPath, daemon).pipe(Effect.ignore)
      }
    })

  const readyDaemon = (fresh = false) =>
    Effect.gen(function* () {
      const registration = yield* verifiedDaemon(fresh)

      if (registration === null) {
        return null
      }
      if (registration.version !== null && registration.version !== agentDeviceVersion) {
        return null
      }
      return (yield* checkHealthyVersion(registration.httpPort)) ? registration : null
    })

  const readReadyDaemon = readyDaemon()
  const ensureDaemonLocked: Effect.Effect<{ readonly daemon: DaemonInfo; readonly entryPath: string }, DeviceCockpitOperationError> = Effect.gen(function* () {
    const existing = yield* readReadyDaemon
    if (existing !== null) {
      const entryPath = yield* requireEntryPath
      yield* refreshActiveConfigs(existing)
      return { daemon: existing, entryPath }
    }
    const entryPath = yield* requireEntryPath
    if (yield* verifiedDaemon()) yield* stopDaemonLocked
    yield* forgetDaemon
    if (yield* host.exists(daemonJsonPath))
      return yield* new DeviceOperationFailed({ message: 'Cannot prepare device state. Check folder permissions and retry.' })
    const startedAt = host.now()
    const result = yield* host.run({
      command: host.nodePath,
      args: [entryPath, 'devices', '--json'],
      env: commandEnvironment(),
      timeoutMs: timeouts.daemonStartMs,
    })
    if (result.timedOut) {
      return yield* new DeviceOperationFailed({
        message: 'Agent tools did not start in time. Check the agent-device installation in the Device panel, then call device_open again.',
      })
    }
    if (result.spawnError !== null) {
      return yield* new DeviceOperationFailed({
        message: 'Agent tools could not be started. Check the agent-device installation in the Device panel, then call device_open again.',
      })
    }
    if (result.exitCode !== null && result.exitCode !== 0) {
      const readyAfterExit = yield* readyDaemon(true)
      if (readyAfterExit !== null) {
        yield* refreshActiveConfigs(readyAfterExit)
        return { daemon: readyAfterExit, entryPath }
      }
      return yield* new DeviceOperationFailed({
        message: `Agent tools failed to start (exit code ${result.exitCode}). Check the agent-device installation in the Device panel, then call device_open again.`,
      })
    }
    const deadline = startedAt + timeouts.daemonStartMs
    let ready = yield* readyDaemon(true)
    while (ready === null && host.now() < deadline) {
      const remaining = deadline - host.now()
      yield* Effect.sleep(Duration.millis(Math.max(1, Math.min(timeouts.pollMs, remaining))))
      ready = yield* readyDaemon(true)
    }
    if (ready !== null) {
      yield* refreshActiveConfigs(ready)
      return { daemon: ready, entryPath }
    }
    return yield* new DeviceOperationFailed({
      message: 'Agent tools did not start in time. Check the agent-device installation in the Device panel, then call device_open again.',
    })
  })

  const stopDaemonLocked: Effect.Effect<void> = Effect.gen(function* () {
    const registration = yield* verifiedDaemon()
    if (registration === null) {
      yield* forgetDaemon
      return
    }
    const entryPath = yield* options.agentEntryPath.pipe(Effect.orElseSucceed(() => null))
    if (entryPath !== null) {
      const result = yield* host.run({
        command: host.nodePath,
        args: [entryPath, 'daemon', 'stop', '--state-dir', stateDir],
        env: commandEnvironment(),
        timeoutMs: timeouts.daemonStopMs,
      })
      if (result.timedOut) {
        yield* Effect.logWarning('agent-device daemon stop timed out.')
      }
      if (result.spawnError !== null) {
        yield* Effect.logWarning(`agent-device daemon stop could not start: ${result.spawnError}`)
      }
    }
    // A daemon can survive a failed stop command. Recheck ownership for each signal.
    const pid = registration.pid
    if (pid !== null && pid !== host.pid && pid !== processes.pid) {
      for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
        if ((yield* verifiedDaemon())?.pid !== pid) break
        yield* processes.signal({ pid, signal }).pipe(Effect.ignore)
        if (signal === 'SIGTERM') yield* Effect.sleep(Duration.millis(350))
      }
    }
    const afterText = yield* host.readFile(daemonJsonPath)
    if (afterText !== null) {
      const after = parseDaemon(afterText)
      if (after === null || after.pid === null || !host.isProcessAlive(after.pid)) {
        yield* host.remove(daemonJsonPath, false)
      }
    }
    if (!(yield* host.exists(daemonJsonPath))) yield* host.remove(identityPath, false)
  })

  const endBindingsLocked = (predicate: (binding: AgentCommandBinding) => boolean): Effect.Effect<ReadonlyArray<AgentCommandBinding>> =>
    Effect.gen(function* () {
      const current = yield* Ref.get(activeRef)
      const matched = current.filter(entry => predicate(entry.binding))
      if (matched.length === 0) {
        return []
      }
      yield* Ref.set(
        activeRef,
        current.filter(entry => !matched.includes(entry)),
      )
      const daemon = yield* verifiedDaemon()
      if (daemon !== null) {
        yield* Effect.forEach(matched, entry => closeSessionRpc(daemon, entry.session, timeouts.rpcMs), {
          concurrency: 'unbounded',
        })
      }
      yield* Effect.forEach(matched, entry => host.remove(entry.targetDir, true), { concurrency: 'unbounded' })

      return matched.map(entry => entry.binding)
    })

  const endAllLocked = (): Effect.Effect<ReadonlyArray<AgentCommandBinding>> =>
    Effect.gen(function* () {
      const owner = parseOwner(yield* host.readFile(ownerPath))
      const current = yield* Ref.get(activeRef)
      if (owner?.generationId !== generationId) {
        yield* Ref.set(activeRef, [])
        return current.map(entry => entry.binding)
      }
      const ended = yield* endBindingsLocked(() => true)
      for (const target of yield* host.listDirectory(targetsDir)) yield* host.remove(host.join(targetsDir, target), true)
      yield* stopDaemonLocked

      return ended
    })

  const readOwner = Effect.map(host.readFile(ownerPath), parseOwner)

  const mayReplaceOwner = (owner: ReturnType<typeof parseOwner>, atStart: boolean): boolean => {
    if (owner === null || owner.pid === null) {
      return true
    }
    if (atStart && owner.pid === host.pid) {
      return true
    }
    return owner.pid !== host.pid && !host.isProcessAlive(owner.pid)
  }

  const claimBlock = Effect.gen(function* () {
    yield* ensureDirectory(agentRoot)
    yield* ensureDirectory(stateDir)
    yield* ensureDirectory(claimsDir)
    yield* ensureDirectory(targetsDir)
    yield* atomicWrite(
      guardPath,
      generateAgentIosHelperGuard({
        recordedSha256: options.recordedIosHelperSha256 === undefined ? recordedAgentIosHelperSha256 : options.recordedIosHelperSha256,
        receiptPath,
        refusalPath,
      }),
      0o600,
    )
    yield* atomicWrite(ownerPath, `${JSON.stringify({ generationId, pid: host.pid })}\n`, 0o600)

    const existingDaemonText = yield* host.readFile(daemonJsonPath)
    if (existingDaemonText !== null) {
      const existingDaemon = parseDaemon(existingDaemonText)
      if (existingDaemon === null) {
        yield* host.remove(daemonJsonPath, false)
      } else if (existingDaemon.pid !== null && !host.isProcessAlive(existingDaemon.pid)) {
        yield* host.remove(daemonJsonPath, false)
      }
    }
  })

  const createClaim = (atStart: boolean) =>
    Effect.gen(function* () {
      const claim = JSON.stringify({ pid: host.pid })
      if (yield* host.createExclusive(claimPath, claim, 0o600)) {
        return true
      }
      const text = yield* host.readFile(claimPath)
      if (text === null) {
        return yield* host.createExclusive(claimPath, claim, 0o600)
      }
      const holder = parseClaimPid(text)
      if (holder === null) {
        yield* host.remove(claimPath, false)

        return yield* host.createExclusive(claimPath, claim, 0o600)
      }
      if (holder === host.pid && !atStart) {
        return false
      }
      if (holder !== host.pid && host.isProcessAlive(holder)) {
        return false
      }
      yield* host.remove(claimPath, false)
      return yield* host.createExclusive(claimPath, claim, 0o600)
    })

  const claimOwnership = (atStart: boolean): Effect.Effect<boolean, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      if (!mayReplaceOwner(yield* readOwner, atStart)) {
        return false
      }
      yield* ensureDirectory(agentRoot)
      return yield* Effect.acquireUseRelease(
        createClaim(atStart),
        acquired =>
          acquired
            ? Effect.gen(function* () {
                if (!mayReplaceOwner(yield* readOwner, atStart)) {
                  return false
                }
                yield* claimBlock

                return true
              })
            : Effect.succeed(false),
        acquired => (acquired ? host.remove(claimPath, false) : Effect.void),
      )
    })

  yield* claimOwnership(true)

  const recoverTargets = Effect.gen(function* () {
    const leftovers = yield* host.listDirectory(targetsDir)
    if (leftovers.length === 0) return
    const daemon = yield* verifiedDaemon()
    if (daemon === null) {
      yield* forgetDaemon
    } else {
      yield* Effect.forEach(leftovers, session => closeSessionRpc(daemon, session, Math.min(timeouts.rpcMs, timeouts.startupCloseMs)), {
        concurrency: 'unbounded',
      })
    }
    yield* Effect.forEach(leftovers, target => host.remove(host.join(targetsDir, target), true), { concurrency: 'unbounded' })
  })
  const recovered = yield* Ref.make(false)

  const create = (
    target: AgentCommandTarget,
    authorize: Effect.Effect<void, DeviceCockpitOperationError> = Effect.void,
  ): Effect.Effect<AgentCommandBinding, DeviceCockpitOperationError> =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const owner = yield* readOwner
        if (owner?.generationId !== generationId && !(yield* claimOwnership(false))) {
          return yield* new DeviceOperationFailed({
            message:
              'Another running NOTREcode process still controls the devices, often the previous server finishing its work after a restart. Wait until it stops, then call device_open again.',
          })
        }
        yield* authorize
        if (!(yield* Ref.get(recovered))) {
          yield* recoverTargets
          yield* Ref.set(recovered, true)
        }
        const session = yield* Effect.promise(() => agentSessionName(target.threadId, target.deviceId))
        const current = yield* Ref.get(activeRef)
        const previous = current.filter(
          entry => entry.binding.threadId === target.threadId && entry.binding.deviceId === target.deviceId && entry.binding.platform === target.platform,
        )
        const existing = previous.length === 1 ? previous[0] : undefined
        if (existing !== undefined) {
          const reusableDaemon = yield* Effect.gen(function* () {
            if (yield* host.exists(refusalPath)) {
              return null
            }
            if (!(yield* host.exists(existing.binding.command))) {
              return null
            }
            if (!(yield* host.exists(existing.configPath))) {
              return null
            }
            const launcher = yield* host.readFile(existing.launcherPath)
            if (launcher === null) {
              return null
            }
            const entry = yield* Effect.result(requireEntryPath)
            if (entry._tag === 'Failure') {
              return null
            }
            if (!launcher.includes(`const ENTRY_PATH = ${JSON.stringify(entry.success)}`)) {
              return null
            }
            return yield* readReadyDaemon
          })
          if (reusableDaemon !== null) {
            yield* writeConfig(existing.configPath, reusableDaemon)
            return existing.binding
          }
        }
        const { daemon, entryPath } = yield* ensureDaemonLocked
        yield* host.remove(refusalPath, false)
        if (previous.length > 0) {
          yield* Ref.set(
            activeRef,
            current.filter(entry => !previous.includes(entry)),
          )
          yield* Effect.forEach(previous, entry => closeSessionRpc(daemon, entry.session, timeouts.rpcMs), {
            concurrency: 'unbounded',
          })
          yield* Effect.forEach(previous, entry => host.remove(entry.targetDir, true), { concurrency: 'unbounded' })
        }
        const targetDir = host.join(targetsDir, session)
        yield* host.remove(targetDir, true)
        yield* ensureDirectory(targetDir)
        const configPath = host.join(targetDir, 'config.json')
        yield* writeConfig(configPath, daemon)
        const decisionPath = host.join(targetDir, 'agent-device-decision.mjs')
        const launcherPath = host.join(targetDir, 'agent-device-launcher.mjs')
        const scriptPath = host.join(targetDir, 'agent-device')
        const bound = agentBoundArguments({
          deviceId: target.deviceId,
          platform: target.platform,
          configPath,
          session,
        })
        yield* atomicWrite(decisionPath, renderAgentDecisionModule({ bound }), 0o700)
        const launcherSource = renderAgentLauncherModule({
          nodePath: host.nodePath,
          entryPath,
          configPath,
          session,
          deviceId: target.deviceId,
          platform: target.platform,
          stateDir,
          claimsDir,
          guardPath,
          refusalPath,
          bound,
        })
        yield* atomicWrite(launcherPath, launcherSource, 0o700)
        yield* atomicWrite(scriptPath, renderAgentShellScript(host.nodePath, launcherPath), 0o700)
        const binding: AgentCommandBinding = {
          command: scriptPath,
          threadId: target.threadId,
          deviceId: target.deviceId,
          platform: target.platform,
          createdAt: yield* Clock.currentTimeMillis,
        }
        yield* Ref.update(activeRef, entries => [...entries, { binding, session, targetDir, configPath, launcherPath }])

        return binding
      }),
    )

  const endFor = (
    predicate: (binding: AgentCommandBinding) => boolean,
    condition?: Effect.Effect<boolean>,
  ): Effect.Effect<ReadonlyArray<AgentCommandBinding>> =>
    lock.withPermits(1)(
      condition === undefined
        ? endBindingsLocked(predicate)
        : Effect.flatMap(condition, shouldEnd => (shouldEnd ? endBindingsLocked(predicate) : Effect.succeed<ReadonlyArray<AgentCommandBinding>>([]))),
    )

  return {
    active: lock.withPermits(1)(Effect.map(Ref.get(activeRef), entries => entries.map(entry => entry.binding))),
    create,
    endForThread: (threadId, condition) => endFor(binding => binding.threadId === threadId, condition),
    endForDevice: (deviceId, condition) => endFor(binding => binding.deviceId === deviceId, condition),
    endForSession: (threadId: string, deviceId: DeviceId, condition) =>
      endFor(binding => binding.threadId === threadId && binding.deviceId === deviceId, condition),
    endAll: lock.withPermits(1)(Effect.suspend(() => endAllLocked())),
  }
})
