import agentPackageTemplate from './device-tool-packages/agent/package.template.json' with { type: 'json' }
import agentLockTemplate from './device-tool-packages/agent/package-lock.template.json' with { type: 'json' }
import hubPackageTemplate from './device-tool-packages/hub/package.template.json' with { type: 'json' }
import hubLockTemplate from './device-tool-packages/hub/package-lock.template.json' with { type: 'json' }
import { ChildProcess } from 'effect/process'
import type { ChildProcessSpawner } from 'effect/process'
import { Deferred, Duration, Effect, Fiber, Ref, Stream, SubscriptionRef } from 'effect'
import type { FileSystem, Path, Scope } from 'effect'
import { Host } from '@notrecode/host'
import { DeviceOperationFailed, DeviceToolInstallFailed } from '../domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import type {
  DeviceToolCancelResult,
  DeviceToolFailureCode,
  DeviceToolInstallResult,
  DeviceToolName,
  DeviceToolPlan,
  DeviceToolProgresses,
} from '../domain/device-tools.ts'
import { deviceToolFailure, deviceToolNames, deviceToolSpecs, missingDeviceToolProgresses } from '../domain/device-tools.ts'
import type { DeviceToolsShape } from './device-tools.ts'

export interface RealDeviceToolsOptions {
  readonly dataDir: string
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly nodePath: string
  readonly npmPath?: string
  readonly fetchImpl?: (url: string, signal: AbortSignal) => Promise<Response>
  readonly helperChecksum?: string
  readonly helperDownloadTimeoutMs?: number
}

export interface RealDeviceToolsShape extends DeviceToolsShape {
  readonly progress: Effect.Effect<DeviceToolProgresses>
  readonly destination: (tool: DeviceToolName) => string
}

const helperLabel = 'the Android phone helper'

const drainOutput = (stream: Stream.Stream<Uint8Array, unknown>, collect: (chunk: string) => Effect.Effect<void>) =>
  stream.pipe(Stream.decodeText(), Stream.runForEach(collect), Effect.ignoreCause)

const failureResult = (error: DeviceCockpitOperationError): DeviceCockpitOperationError => {
  if (error._tag === 'DeviceToolInstallFailed') {
    return error
  }
  return new DeviceToolInstallFailed({
    tool: 'hub',
    code: 'other',
    message: helperLabel + ' could not be installed.',
    hint: 'Read the message above, then press Install again.',
  })
}

const classifyFailure = (text: string): DeviceToolFailureCode => {
  if (/ENOSPC|no space left|disk full|not enough space/iu.test(text)) {
    return 'disk-full'
  }
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|fetch failed|getaddrinfo/iu.test(text)) {
    return 'no-network'
  }
  if (/ENOENT|not found|no such file/iu.test(text) && /npm/iu.test(text)) {
    return 'no-npm'
  }
  return 'other'
}

const hexOf = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

const sha256Hex = (bytes: Uint8Array): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.slice().buffer)
    return hexOf(new Uint8Array(digest))
  })

export const makeRealDeviceTools = Effect.fn('real device tools make')(function* (
  options: RealDeviceToolsOptions,
): Effect.fn.Return<RealDeviceToolsShape, DeviceOperationFailed, Scope.Scope> {
  const { dataDir, fs, path, spawner, nodePath } = options
  const host = yield* Host
  const hostEnv = yield* host.env
  const serviceScope = yield* Effect.scope
  const toolsDir = path.join(dataDir, 'tools')
  const npmPath = options.npmPath ?? path.join(path.dirname(nodePath), 'npm')
  const progressRef = yield* SubscriptionRef.make<DeviceToolProgresses>(missingDeviceToolProgresses)
  const active = yield* Ref.make<ReadonlyMap<DeviceToolName, Deferred.Deferred<void>>>(new Map())

  const destination = (tool: DeviceToolName): string => path.join(dataDir, deviceToolSpecs[tool].folder)
  const markerPath = (tool: DeviceToolName): string => path.join(destination(tool), '.install-complete')

  const setProgress = (change: (progress: DeviceToolProgresses) => DeviceToolProgresses) => SubscriptionRef.updateAndGet(progressRef, change)

  const setFailedDetails = (tool: DeviceToolName, code: DeviceToolFailureCode, message: string, hint: string): Effect.Effect<never, DeviceToolInstallFailed> =>
    Effect.gen(function* () {
      yield* setProgress(progress => ({
        ...progress,
        [tool]: { _tag: 'failed', code, message, hint },
      }))
      return yield* Effect.fail(new DeviceToolInstallFailed({ tool, code, message, hint }))
    })

  const setFailed = (tool: DeviceToolName, code: DeviceToolFailureCode): Effect.Effect<never, DeviceToolInstallFailed> => {
    const failure = deviceToolFailure(tool, code)
    return setFailedDetails(tool, code, failure.message, failure.hint)
  }

  const recoverToolError = (tool: DeviceToolName, error: unknown): Effect.Effect<never, DeviceCockpitOperationError> => {
    if (
      typeof error === 'object' &&
      error !== null &&
      '_tag' in error &&
      error._tag === 'DeviceToolInstallFailed' &&
      'code' in error &&
      'message' in error &&
      'hint' in error &&
      typeof error.message === 'string' &&
      typeof error.hint === 'string'
    ) {
      const code = error.code
      if (code === 'no-network' || code === 'no-npm' || code === 'disk-full' || code === 'wrong-checksum' || code === 'cancelled' || code === 'other') {
        return setFailedDetails(tool, code, error.message, error.hint)
      }
    }
    return setFailed(tool, classifyFailure(String(error)))
  }

  const fileExists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))

  const installedNow = (tool: DeviceToolName): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (tool === 'androidPhoneHelper') {
        const file = path.join(destination(tool), deviceToolSpecs[tool].entry)
        if (!(yield* fileExists(file))) {
          return false
        }
        const bytes = yield* fs.readFile(file).pipe(Effect.option)
        if (bytes._tag === 'None') {
          return false
        }
        const expected = deviceToolSpecs[tool].checksumSha256
        if (expected === undefined) {
          return false
        }
        const actual = yield* sha256Hex(bytes.value)
        if (actual !== expected) {
          yield* fs.remove(file, { force: true }).pipe(Effect.ignore)
          return false
        }
        return true
      }
      const marker = yield* fs.readFileString(markerPath(tool)).pipe(Effect.option)
      if (marker._tag === 'None' || marker.value.trim() !== deviceToolSpecs[tool].version) {
        return false
      }
      return yield* fileExists(path.join(destination(tool), deviceToolSpecs[tool].entry))
    })

  const ensureToolsDir = Effect.gen(function* () {
    yield* fs.makeDirectory(dataDir, { recursive: true, mode: 0o700 })
    yield* fs.chmod(dataDir, 0o700).pipe(Effect.ignore)
    yield* fs.makeDirectory(toolsDir, { recursive: true, mode: 0o700 })
    yield* fs.chmod(toolsDir, 0o700).pipe(Effect.ignore)
  }).pipe(
    Effect.mapError(
      error =>
        new DeviceOperationFailed({
          message: `The device tools folder could not be prepared: ${error.message}`,
        }),
    ),
  )

  yield* ensureToolsDir

  const initialProgress: DeviceToolProgresses = {
    hub: (yield* installedNow('hub')) ? { _tag: 'installed' } : { _tag: 'missing' },
    agent: (yield* installedNow('agent')) ? { _tag: 'installed' } : { _tag: 'missing' },
    androidPhoneHelper: (yield* installedNow('androidPhoneHelper')) ? { _tag: 'installed' } : { _tag: 'missing' },
  }
  yield* SubscriptionRef.set(progressRef, initialProgress)

  const plan: Effect.Effect<DeviceToolPlan> = Effect.map(SubscriptionRef.get(progressRef), progress => ({
    tools: deviceToolNames.map(name => ({
      name,
      version: deviceToolSpecs[name].version,
      source: deviceToolSpecs[name].source,
      sizeBytes: deviceToolSpecs[name].sizeBytes,
      destination: destination(name),
      installed: progress[name]._tag === 'installed',
    })),
  }))

  const entryPath = (tool: DeviceToolName): Effect.Effect<string | null> =>
    Effect.map(SubscriptionRef.get(progressRef), progress =>
      progress[tool]._tag === 'installed' ? path.join(destination(tool), deviceToolSpecs[tool].entry) : null,
    )

  const resetIncompleteDestination = (tool: DeviceToolName) =>
    Effect.gen(function* () {
      const installed = yield* installedNow(tool)
      if (!installed) {
        yield* fs.remove(destination(tool), { recursive: true, force: true }).pipe(Effect.ignore)
      }
    })

  const installNpmTool = (
    tool: 'hub' | 'agent',
    staging: string,
    report: (step: string, percent: number) => Effect.Effect<void>,
  ): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const spec = deviceToolSpecs[tool]
      const npmFound = yield* fileExists(npmPath)
      if (!npmFound) {
        return yield* setFailed(tool, 'no-npm')
      }
      const packageJson = JSON.stringify(tool === 'hub' ? hubPackageTemplate : agentPackageTemplate, null, 2)
      const lock = JSON.stringify(tool === 'hub' ? hubLockTemplate : agentLockTemplate, null, 2)
      yield* ensureToolsDir
      yield* fs.makeDirectory(staging, { recursive: true, mode: 0o700 })
      yield* fs.chmod(staging, 0o700).pipe(Effect.ignore)
      yield* fs.writeFileString(path.join(staging, 'package.json'), `${packageJson}\n`, { mode: 0o600 })
      yield* fs.writeFileString(path.join(staging, 'package-lock.json'), `${lock}\n`, { mode: 0o600 })
      yield* report('Running npm ci --ignore-scripts', 25)

      const npmHome = path.join(dataDir, 'npm-home')
      const npmCache = path.join(dataDir, 'npm-cache')
      yield* fs.makeDirectory(npmHome, { recursive: true, mode: 0o700 }).pipe(Effect.ignore)
      yield* fs.makeDirectory(npmCache, { recursive: true, mode: 0o700 }).pipe(Effect.ignore)
      const pathDir = [path.dirname(nodePath), path.dirname(npmPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin']
        .filter((dir, index, all) => dir !== '' && all.indexOf(dir) === index)
        .join(':')
      const childEnv: Record<string, string> = {}
      childEnv['PATH'] = pathDir
      childEnv['HOME'] = npmHome
      childEnv['npm_config_cache'] = npmCache
      childEnv['npm_config_update_notifier'] = 'false'
      childEnv['npm_config_fund'] = 'false'
      childEnv['npm_config_audit'] = 'false'
      childEnv['npm_config_loglevel'] = 'error'
      childEnv['npm_config_fetch_retries'] = '0'
      for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS'] as const) {
        const value = hostEnv[key]
        if (value !== undefined && value !== '') {
          childEnv[key] = value
        }
      }

      let output = ''
      const collect = (chunk: string) =>
        Effect.sync(() => {
          output = (output + chunk).slice(-16_000)
        })

      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner
            .spawn(
              ChildProcess.make(npmPath, ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
                cwd: staging,
                env: childEnv,
                extendEnv: false,
                stdin: 'ignore',
                stdout: 'pipe',
                stderr: 'pipe',
                forceKillAfter: '1 second',
              }),
            )
            .pipe(
              Effect.catch(error =>
                Effect.succeed({
                  failedToSpawn: error.message,
                } as const),
              ),
            )
          if ('failedToSpawn' in handle) {
            output += handle.failedToSpawn
            return { exitCode: 127 }
          }
          yield* Effect.addFinalizer(() => handle.kill({ killSignal: 'SIGTERM', forceKillAfter: '1 second' }).pipe(Effect.ignore))
          yield* report('Downloading packages', 45)
          let exited = false
          const progressFiber = yield* Effect.forkScoped(
            Effect.gen(function* () {
              yield* Effect.sleep(Duration.millis(1200))
              if (!exited) {
                yield* report('Downloading packages', 65)
              }
            }),
          )
          const [exitCode] = yield* Effect.all([handle.exitCode, drainOutput(handle.stdout, collect), drainOutput(handle.stderr, collect)], {
            concurrency: 'unbounded',
          })
          exited = true
          yield* Fiber.interrupt(progressFiber).pipe(Effect.ignore)

          return { exitCode: Number(exitCode) }
        }),
      )

      if (result.exitCode !== 0) {
        return yield* setFailed(tool, classifyFailure(output))
      }
      const entryExists = yield* fileExists(path.join(staging, spec.entry))
      if (!entryExists) {
        return yield* setFailed(tool, 'other')
      }
      yield* fs.writeFileString(path.join(staging, '.install-complete'), spec.version, { mode: 0o600 })
      yield* fs.chmod(staging, 0o700).pipe(Effect.ignore)
      yield* fs.remove(destination(tool), { recursive: true, force: true }).pipe(Effect.ignore)
      yield* fs.rename(staging, destination(tool))
      yield* fs.chmod(destination(tool), 0o700).pipe(Effect.ignore)
    }).pipe(Effect.catch(error => recoverToolError(tool, error)))

  const installHelper = (staging: string, report: (step: string, percent: number) => Effect.Effect<void>): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const hubInstalled = yield* fileExists(path.join(destination('hub'), deviceToolSpecs.hub.entry))
      if (!hubInstalled) {
        return yield* setFailedDetails(
          'androidPhoneHelper',
          'other',
          'Install the device hub first: the Android phone helper goes inside the hub package before the hub can use it.',
          'Press Install for the device hub, then install the Android phone helper.',
        )
      }
      yield* report('Downloading the Android phone helper', 20)
      const fetchImpl = options.fetchImpl ?? ((url: string, signal: AbortSignal) => globalThis.fetch(url, { signal }))
      const controller = new AbortController()
      const expectedSize = deviceToolSpecs.androidPhoneHelper.sizeBytes
      const timeoutMs = options.helperDownloadTimeoutMs ?? 60_000
      const download = Effect.gen(function* () {
        const response = yield* Effect.tryPromise(() => fetchImpl(deviceToolSpecs.androidPhoneHelper.source, controller.signal)).pipe(
          Effect.orElseSucceed(() => null),
        )
        if (response === null || !response.ok) {
          return { _tag: 'failed' as const, reason: 'network' as const }
        }
        const lengthHeader = response.headers.get('content-length')
        if (lengthHeader !== null) {
          const length = Number(lengthHeader)
          if (Number.isFinite(length) && length > expectedSize) {
            return { _tag: 'failed' as const, reason: 'too-large' as const }
          }
        }
        const bytes = yield* Effect.tryPromise(async () => new Uint8Array(await response.arrayBuffer())).pipe(Effect.orElseSucceed(() => null))

        if (bytes === null) {
          return { _tag: 'failed' as const, reason: 'network' as const }
        }
        if (bytes.byteLength > expectedSize) {
          return { _tag: 'failed' as const, reason: 'too-large' as const }
        }
        return { _tag: 'ok' as const, bytes }
      }).pipe(
        Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
        Effect.timeoutOption(Duration.millis(timeoutMs)),
      )
      const downloaded = yield* download
      if (downloaded._tag === 'None') {
        controller.abort()
        return yield* setFailed('androidPhoneHelper', 'no-network')
      }
      const outcome = downloaded.value
      if (outcome._tag === 'failed') {
        if (outcome.reason === 'too-large') {
          return yield* setFailedDetails(
            'androidPhoneHelper',
            'other',
            `The Android phone helper download was larger than the expected ${expectedSize} bytes, so nothing was installed.`,
            'Check this computer’s network connection and try again.',
          )
        }
        return yield* setFailed('androidPhoneHelper', 'no-network')
      }
      const bytes = outcome.bytes
      yield* report('Checking the checksum', 80)
      const digest = yield* sha256Hex(bytes).pipe(Effect.catchCause(() => setFailed('androidPhoneHelper', 'wrong-checksum')))
      const expected = options.helperChecksum ?? deviceToolSpecs.androidPhoneHelper.checksumSha256
      if (expected === undefined || digest !== expected) {
        return yield* setFailed('androidPhoneHelper', 'wrong-checksum')
      }
      yield* ensureToolsDir
      const finalDir = destination('androidPhoneHelper')
      yield* fs.makeDirectory(staging, { recursive: true, mode: 0o700 })
      const stagedFile = path.join(staging, deviceToolSpecs.androidPhoneHelper.entry)
      yield* fs.writeFile(stagedFile, bytes, { mode: 0o600 })
      yield* fs.makeDirectory(finalDir, { recursive: true, mode: 0o700 })
      yield* fs.chmod(finalDir, 0o700).pipe(Effect.ignore)
      const finalFile = path.join(finalDir, deviceToolSpecs.androidPhoneHelper.entry)
      yield* fs.remove(finalFile, { force: true }).pipe(Effect.ignore)
      yield* fs.rename(stagedFile, finalFile)
    }).pipe(Effect.catch(error => recoverToolError('androidPhoneHelper', error)))

  const performInstall = (tool: DeviceToolName, cancelSignal: Deferred.Deferred<void>): Effect.Effect<DeviceToolInstallResult, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const random = globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 10)
      yield* ensureToolsDir
      yield* resetIncompleteDestination(tool)
      const staging = path.join(toolsDir, `.staging-${tool}-${random}`)
      yield* setProgress(progress => ({
        ...progress,
        [tool]: {
          _tag: 'installing',
          step: tool === 'androidPhoneHelper' ? 'Preparing the download' : 'Preparing the install',
          percent: 10,
        },
      }))
      const report = (step: string, percent: number) =>
        setProgress(progress => ({
          ...progress,
          [tool]: { _tag: 'installing', step, percent },
        })).pipe(Effect.asVoid)

      const work = tool === 'androidPhoneHelper' ? installHelper(staging, report) : installNpmTool(tool, staging, report)
      const raced = yield* Effect.race(
        work.pipe(
          Effect.as({ _tag: 'done' } as const),
          Effect.catch(error => Effect.succeed({ _tag: 'failed' as const, error } as const)),
        ),
        Deferred.await(cancelSignal).pipe(Effect.as({ _tag: 'cancelled' } as const)),
      ).pipe(Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)))
      if (raced._tag === 'cancelled') {
        return yield* setFailed(tool, 'cancelled')
      }
      if (raced._tag === 'failed') {
        if (raced.error._tag === 'DeviceToolInstallFailed') {
          return yield* Effect.fail(raced.error)
        }
        return yield* Effect.fail(failureResult(raced.error))
      }
      yield* setProgress(progress => ({ ...progress, [tool]: { _tag: 'installed' } }))

      return { tool, alreadyInstalled: false }
    }).pipe(
      Effect.ensuring(
        Ref.update(active, map => {
          const next = new Map(map)
          next.delete(tool)
          return next
        }),
      ),
    )

  const install = (tool: DeviceToolName): Effect.Effect<DeviceToolInstallResult, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const current = yield* SubscriptionRef.get(progressRef)
      if (current[tool]._tag === 'installed') {
        return { tool, alreadyInstalled: true }
      }
      if (current[tool]._tag === 'installing') {
        return yield* Effect.fail(new DeviceOperationFailed({ message: `Installing ${tool} is already in progress.` }))
      }
      const cancelSignal = yield* Deferred.make<void>()
      const claimed = yield* Ref.modify(active, map => {
        if (map.has(tool)) {
          return [false, map] as const
        }
        return [true, new Map(map).set(tool, cancelSignal)] as const
      })
      if (!claimed) {
        return yield* Effect.fail(new DeviceOperationFailed({ message: `Installing ${tool} is already in progress.` }))
      }
      const deferred = yield* Deferred.make<DeviceToolInstallResult, DeviceCockpitOperationError>()
      const runner = Effect.gen(function* () {
        const outcome = yield* Effect.exit(performInstall(tool, cancelSignal))
        yield* Deferred.done(deferred, outcome).pipe(Effect.ignore)
      }).pipe(
        Effect.onInterrupt(() =>
          Deferred.fail(deferred, new DeviceOperationFailed({ message: 'Device tools closed before the installation finished.' })).pipe(Effect.ignore),
        ),
      )
      yield* Effect.forkIn(runner, serviceScope)
      return yield* Deferred.await(deferred)
    })

  const cancel = (tool: DeviceToolName): Effect.Effect<DeviceToolCancelResult, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const map = yield* Ref.get(active)
      const signal = map.get(tool)
      if (signal === undefined) {
        return { cancelled: false }
      }
      yield* Deferred.succeed(signal, undefined)

      return { cancelled: true }
    })

  return {
    plan,
    install,
    cancel,
    changes: SubscriptionRef.changes(progressRef),
    entryPath,
    progress: SubscriptionRef.get(progressRef),
    destination,
  }
})
