import { describe, expect, it } from '@effect/vitest'
import { Deferred, Duration, Effect, Exit, Fiber, FileSystem, Option, Path, Schedule, Schema, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from '../support/node-sync.ts'
import { join } from '../support/node-sync.ts'
import { deviceToolSpecs } from '../../src/domain/device-tools.ts'
import { makeRealDeviceTools } from '../../src/server/device-tools-real.ts'
import type { RealDeviceToolsOptions } from '../../src/server/device-tools-real.ts'
import { makeNodeSpawner, nodeFileSystem } from '../support/node-platform.ts'

const tempDir = (prefix: string) => mkdtemp(join('/tmp', prefix))

const scriptFile = async (dir: string, name: string, body: string): Promise<string> => {
  const file = join(dir, name)
  await writeFile(file, body, { mode: 0o700 })
  await chmod(file, 0o700)
  return file
}

const okNpm = `#!/bin/sh
if grep -q expo-device-hub package.json; then
  mkdir -p node_modules/expo-device-hub/dist/server
  echo "console.log('hub')" > node_modules/expo-device-hub/dist/server/cli.mjs
else
  mkdir -p node_modules/agent-device/bin
  echo "console.log('agent')" > node_modules/agent-device/bin/agent-device.mjs
fi
echo "added 1 package"
`

const failingNpm = (message: string) => `#!/bin/sh
echo "${message}" >&2
exit 1
`

const withPath = <A, E>(effect: Effect.Effect<A, E, Path.Path | Scope.Scope>) => Effect.provide(effect, Path.layer)

const pidAlive = (pid: number): boolean => {
  try {
    globalThis.process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const waitFor = (check: Effect.Effect<boolean>) =>
  check.pipe(
    Effect.repeat({ until: found => found, schedule: Schedule.spaced(Duration.millis(25)) }),
    Effect.timeoutOption(Duration.seconds(5)),
    Effect.map(Option.isSome),
  )

const makeTools = (
  dataDir: string,
  npmPath: string,
  extra: Partial<Omit<RealDeviceToolsOptions, 'dataDir' | 'fs' | 'path' | 'spawner' | 'nodePath' | 'npmPath'>> = {},
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    return yield* makeRealDeviceTools({
      dataDir,
      fs: nodeFileSystem,
      path,
      spawner: makeNodeSpawner(),
      nodePath: globalThis.process.execPath,
      npmPath,
      ...extra,
    })
  })

describe('real DeviceTools', () => {
  it.effect('installs the pinned hub and agent with npm ci, and a second call does nothing', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-ok-'))
        const dataDir = join(dir, 'data')
        const npm = yield* Effect.promise(() => scriptFile(dir, 'npm', okNpm))
        const tools = yield* makeTools(dataDir, npm)
        expect(yield* tools.plan).toMatchObject({
          tools: [
            { name: 'hub', installed: false, version: '0.26.1', source: deviceToolSpecs.hub.source, sizeBytes: deviceToolSpecs.hub.sizeBytes },
            { name: 'agent', installed: false, version: '0.22.0' },
            { name: 'androidPhoneHelper', installed: false, version: '4.0' },
          ],
        })
        const hub = yield* tools.install('hub')
        expect(hub).toEqual({ tool: 'hub', alreadyInstalled: false })
        const hubDir = tools.destination('hub')
        expect((yield* Effect.promise(() => stat(hubDir))).mode & 0o777).toBe(0o700)
        expect(yield* Effect.promise(() => readFile(join(hubDir, '.install-complete'), 'utf8'))).toBe('0.26.1')
        expect(yield* Effect.promise(() => stat(join(hubDir, deviceToolSpecs.hub.entry)))).toBeDefined()
        expect(yield* tools.install('hub')).toEqual({ tool: 'hub', alreadyInstalled: true })
        expect(yield* tools.plan).toMatchObject({ tools: [{ installed: true }, { installed: false }, { installed: false }] })
        const agent = yield* tools.install('agent')
        expect(agent).toEqual({ tool: 'agent', alreadyInstalled: false })
        expect(yield* tools.entryPath('agent')).toBe(join(tools.destination('agent'), deviceToolSpecs.agent.entry))
        expect(yield* Effect.promise(() => readdir(join(dataDir, 'tools')))).not.toContainEqual(expect.stringMatching(/^\.staging/u))
      }),
    ),
  )

  it.effect('recognises a half-finished install and redoes it from scratch', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-half-'))
        const dataDir = join(dir, 'data')
        const npm = yield* Effect.promise(() => scriptFile(dir, 'npm', okNpm))
        const hubDir = join(dataDir, deviceToolSpecs.hub.folder)
        yield* Effect.promise(() => mkdir(hubDir, { recursive: true }))
        yield* Effect.promise(() => writeFile(join(hubDir, 'partial.txt'), 'half'))
        const tools = yield* makeTools(dataDir, npm)
        expect((yield* tools.plan).tools[0]?.installed).toBe(false)
        expect(yield* tools.install('hub')).toEqual({ tool: 'hub', alreadyInstalled: false })
        expect(yield* Effect.promise(() => readdir(hubDir))).not.toContain('partial.txt')
        expect(yield* tools.entryPath('hub')).not.toBeNull()
      }),
    ),
  )

  it.effect('reports safe failure codes and leaves no staging folder behind', () =>
    withPath(
      Effect.gen(function* () {
        const cases: ReadonlyArray<{ readonly message: string; readonly code: 'no-network' | 'disk-full' | 'other' }> = [
          { message: 'npm error code ENOTFOUND registry.npmjs.org', code: 'no-network' },
          { message: 'npm error ENOSPC: no space left on device', code: 'disk-full' },
          { message: 'npm error something else happened', code: 'other' },
        ]
        for (const entry of cases) {
          const dir = yield* Effect.promise(() => tempDir('device-tools-fail-'))
          const npm = yield* Effect.promise(() => scriptFile(dir, 'npm', failingNpm(entry.message)))
          const tools = yield* makeTools(join(dir, 'data'), npm)
          const error = yield* Effect.flip(tools.install('hub'))
          expect(error).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: entry.code, tool: 'hub' })
          const progress = yield* tools.progress
          expect(progress.hub).toMatchObject({ _tag: 'failed', code: entry.code })
          expect(yield* Effect.promise(() => readdir(join(dir, 'data', 'tools')).catch(() => []))).not.toContainEqual(expect.stringMatching(/^\.staging/u))
          expect(
            yield* Effect.promise(() =>
              stat(tools.destination('hub'))
                .then(() => true)
                .catch(() => false),
            ),
          ).toBe(false)
        }
        const dir = yield* Effect.promise(() => tempDir('device-tools-nonpm-'))
        const tools = yield* makeTools(join(dir, 'data'), join(dir, 'missing-npm'))
        const error = yield* Effect.flip(tools.install('hub'))
        expect(error).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: 'no-npm' })
      }),
    ),
  )

  it.effect('cancels an install, removes partial files, and records cancelled', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-cancel-'))
        const npm = yield* Effect.promise(() =>
          scriptFile(
            dir,
            'npm',
            `#!/bin/sh
mkdir -p node_modules/expo-device-hub
sleep 5
`,
          ),
        )
        const dataDir = join(dir, 'data')
        const tools = yield* makeTools(dataDir, npm)
        const fiber = yield* Effect.forkChild(tools.install('hub'))
        yield* Stream.runHead(Stream.filter(tools.changes, progress => progress.hub._tag === 'installing'))
        expect(yield* tools.cancel('hub')).toEqual({ cancelled: true })
        const exit = yield* Effect.flip(Fiber.join(fiber))
        expect(exit).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: 'cancelled' })
        expect(yield* tools.cancel('hub')).toEqual({ cancelled: false })
        expect((yield* tools.progress).hub).toMatchObject({ _tag: 'failed', code: 'cancelled' })
        expect(yield* Effect.promise(() => readdir(join(dataDir, 'tools')))).not.toContainEqual(expect.stringMatching(/^\.staging/u))
      }),
    ),
  )

  it.effect('downloads the Android phone helper only after its own yes, checks SHA-256, and deletes a wrong file', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-helper-'))
        const dataDir = join(dir, 'data')
        const npm = yield* Effect.promise(() => scriptFile(dir, 'npm', okNpm))
        const goodBytes = new TextEncoder().encode('helper-bytes-for-test')
        const checksum = yield* Effect.promise(async () => {
          const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', goodBytes.slice().buffer))
          return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
        })
        let requested = 0
        const tools = yield* makeTools(dataDir, npm, {
          fetchImpl: async url => {
            requested += 1
            expect(url).toBe(deviceToolSpecs.androidPhoneHelper.source)
            return new Response(goodBytes, { status: 200 })
          },
          helperChecksum: checksum,
        })
        const tooEarly = yield* Effect.flip(tools.install('androidPhoneHelper'))
        expect(tooEarly).toMatchObject({ _tag: 'DeviceToolInstallFailed' })
        expect(requested).toBe(0)
        yield* tools.install('hub')
        expect(requested).toBe(0)
        const installed = yield* tools.install('androidPhoneHelper')
        expect(installed).toEqual({ tool: 'androidPhoneHelper', alreadyInstalled: false })
        expect(requested).toBe(1)
        const finalFile = join(tools.destination('androidPhoneHelper'), deviceToolSpecs.androidPhoneHelper.entry)
        expect(new Uint8Array(yield* Effect.promise(() => readFile(finalFile)))).toEqual(goodBytes)
        const otherDir = yield* Effect.promise(() => tempDir('device-tools-helper-bad-'))
        const badTools = yield* makeTools(join(otherDir, 'data'), npm, {
          fetchImpl: async () => new Response(new TextEncoder().encode('wrong'), { status: 200 }),
          helperChecksum: checksum,
        })
        yield* badTools.install('hub')
        const bad = yield* Effect.flip(badTools.install('androidPhoneHelper'))
        expect(bad).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: 'wrong-checksum' })
        const badFile = join(badTools.destination('androidPhoneHelper'), deviceToolSpecs.androidPhoneHelper.entry)
        expect(
          yield* Effect.promise(() =>
            stat(badFile)
              .then(() => true)
              .catch(() => false),
          ),
        ).toBe(false)
        expect((yield* badTools.progress).androidPhoneHelper).toMatchObject({ _tag: 'failed', code: 'wrong-checksum' })
      }),
    ),
  )

  it.effect('rejects an Android phone helper that does not match the checksum written in code', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-helper-fixed-'))
        const dataDir = join(dir, 'data')
        const npm = yield* Effect.promise(() => scriptFile(dir, 'npm', okNpm))
        const tools = yield* makeTools(dataDir, npm, {
          fetchImpl: async () => new Response(new TextEncoder().encode('wrong'), { status: 200 }),
        })
        yield* tools.install('hub')
        const error = yield* Effect.flip(tools.install('androidPhoneHelper'))
        expect(error).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: 'wrong-checksum' })
        const helperFile = join(tools.destination('androidPhoneHelper'), deviceToolSpecs.androidPhoneHelper.entry)
        expect(
          yield* Effect.promise(() =>
            stat(helperFile)
              .then(() => true)
              .catch(() => false),
          ),
        ).toBe(false)
      }),
    ),
  )

  it.effect('atomically refuses a second install while one is running', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-concurrent-'))
        const npm = yield* Effect.promise(() =>
          scriptFile(
            dir,
            'npm',
            `#!/bin/sh
sleep 1
if grep -q expo-device-hub package.json; then
  mkdir -p node_modules/expo-device-hub/dist/server
  echo ok > node_modules/expo-device-hub/dist/server/cli.mjs
fi
`,
          ),
        )
        const tools = yield* makeTools(join(dir, 'data'), npm)
        const [first, second] = yield* Effect.all([Effect.result(tools.install('hub')), Effect.result(tools.install('hub'))], {
          concurrency: 'unbounded',
        })
        const results = [first, second]
        expect(results.filter(result => result._tag === 'Success')).toHaveLength(1)
        const failures = results.filter(result => result._tag === 'Failure')
        expect(failures).toHaveLength(1)
        const failure = failures[0]
        if (failure !== undefined && failure._tag === 'Failure') {
          expect(failure.failure).toMatchObject({ _tag: 'DeviceOperationFailed' })
          if (failure.failure._tag === 'DeviceOperationFailed') {
            expect(failure.failure.message).toContain('already in progress')
          }
        }
      }),
    ),
  )

  it.effect('explains that the hub must be installed before the Android phone helper', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-helper-no-hub-'))
        const npm = yield* Effect.promise(() => scriptFile(dir, 'npm', okNpm))
        const tools = yield* makeTools(join(dir, 'data'), npm)
        const error = yield* Effect.flip(tools.install('androidPhoneHelper'))
        expect(error).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: 'other' })
        expect(error.message).toContain('Install the device hub first')
        expect((yield* tools.progress).androidPhoneHelper).toMatchObject({ _tag: 'failed', code: 'other' })
      }),
    ),
  )

  it.effect('refuses an oversized helper download, times out, and aborts the fetch on cancel', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-helper-limits-'))
        const npm = yield* Effect.promise(() => scriptFile(dir, 'npm', okNpm))
        const dataDir = join(dir, 'data')
        const oversized = yield* makeTools(dataDir, npm, {
          fetchImpl: async () =>
            new Response('tiny', {
              status: 200,
              headers: { 'content-length': String(deviceToolSpecs.androidPhoneHelper.sizeBytes + 1) },
            }),
        })
        yield* oversized.install('hub')
        const tooLarge = yield* Effect.flip(oversized.install('androidPhoneHelper'))
        expect(tooLarge).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: 'other' })
        expect(tooLarge.message).toContain('larger than the expected')

        const timeoutDir = yield* Effect.promise(() => tempDir('device-tools-helper-timeout-'))
        const timeoutFetchStarted = yield* Deferred.make<void>()
        const timeoutTools = yield* makeTools(join(timeoutDir, 'data'), npm, {
          fetchImpl: async () => {
            void Effect.runPromise(Deferred.succeed(timeoutFetchStarted, undefined))
            return new Promise<Response>(() => {})
          },
          helperDownloadTimeoutMs: 1000,
        })
        yield* timeoutTools.install('hub')
        const timeoutFiber = yield* Effect.forkChild(timeoutTools.install('androidPhoneHelper'))
        yield* Stream.runHead(Stream.filter(timeoutTools.changes, progress => progress.androidPhoneHelper._tag === 'installing'))
        yield* Deferred.await(timeoutFetchStarted)
        yield* TestClock.adjust(Duration.millis(1100))
        const timedOut = yield* Effect.flip(Fiber.join(timeoutFiber))
        expect(timedOut).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: 'no-network' })

        const cancelDir = yield* Effect.promise(() => tempDir('device-tools-helper-cancel-'))
        const aborted = yield* Deferred.make<void>()
        const fetchStarted = yield* Deferred.make<void>()
        const cancelTools = yield* makeTools(join(cancelDir, 'data'), npm, {
          fetchImpl: async (_url, signal) => {
            signal.addEventListener('abort', () => {
              void Effect.runPromise(Deferred.succeed(aborted, undefined))
            })
            void Effect.runPromise(Deferred.succeed(fetchStarted, undefined))
            return new Promise<Response>(() => {})
          },
        })
        yield* cancelTools.install('hub')
        const cancelFiber = yield* Effect.forkChild(cancelTools.install('androidPhoneHelper'))
        yield* Stream.runHead(Stream.filter(cancelTools.changes, progress => progress.androidPhoneHelper._tag === 'installing'))
        yield* Deferred.await(fetchStarted)
        expect(yield* cancelTools.cancel('androidPhoneHelper')).toEqual({ cancelled: true })
        const cancelled = yield* Effect.flip(Fiber.join(cancelFiber))
        expect(cancelled).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: 'cancelled' })
        expect(yield* Deferred.isDone(aborted)).toBe(true)
      }),
    ),
  )

  it.live('finishes an installation after its caller is interrupted', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-caller-'))
        const slowNpm = `#!/bin/sh
sleep 0.4
if grep -q expo-device-hub package.json; then
  mkdir -p node_modules/expo-device-hub/dist/server
  echo "console.log('hub')" > node_modules/expo-device-hub/dist/server/cli.mjs
else
  mkdir -p node_modules/agent-device/bin
  echo "console.log('agent')" > node_modules/agent-device/bin/agent-device.mjs
fi
`
        const npm = yield* Effect.promise(() => scriptFile(dir, 'npm', slowNpm))
        const tools = yield* makeTools(join(dir, 'data'), npm)
        const fiber = yield* Effect.forkChild(tools.install('hub'))
        yield* Stream.runHead(Stream.filter(tools.changes, progress => progress.hub._tag === 'installing'))
        yield* Fiber.interrupt(fiber)
        expect((yield* tools.progress).hub._tag).toBe('installing')
        const installed = yield* waitFor(Effect.map(tools.progress, progress => progress.hub._tag === 'installed'))
        expect(installed).toBe(true)
        expect(yield* tools.progress).toMatchObject({ hub: { _tag: 'installed' } })
        expect(yield* tools.entryPath('hub')).not.toBeNull()
      }),
    ),
  )

  it.live('stops a running installation process when the service scope closes', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-scope-'))
        const pidFile = join(dir, 'npm.pid')
        const npm = yield* Effect.promise(() =>
          scriptFile(
            dir,
            'npm',
            `#!/bin/sh
echo $$ > ${JSON.stringify(pidFile)}
exec sleep 30
`,
          ),
        )
        const serviceScope = yield* Scope.make()
        const tools = yield* makeTools(join(dir, 'data'), npm).pipe(Effect.provideService(Scope.Scope, serviceScope))
        const fiber = yield* Effect.forkChild(tools.install('hub'))
        const wrotePid = yield* waitFor(
          Effect.promise(() =>
            access(pidFile).then(
              () => true,
              () => false,
            ),
          ),
        )
        expect(wrotePid).toBe(true)
        const pid = Number(yield* Effect.promise(() => readFile(pidFile, 'utf8')))
        expect(pidAlive(pid)).toBe(true)
        yield* Scope.close(serviceScope, Exit.void)
        const gone = yield* waitFor(Effect.sync(() => !pidAlive(pid)))
        expect(gone).toBe(true)
        yield* Fiber.interrupt(fiber)
      }),
    ),
  )

  it.effect('passes proxy and certificate settings to npm without showing them in a failure', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-proxy-'))
        const npm = yield* Effect.promise(() =>
          scriptFile(
            dir,
            'npm',
            `#!/bin/sh
echo "$HTTPS_PROXY" >&2
echo "$NODE_EXTRA_CA_CERTS" >&2
exit 1
`,
          ),
        )
        const path = yield* Path.Path
        const values = {
          HTTPS_PROXY: 'http://user:proxy-secret@proxy.example:8080',
          HTTP_PROXY: 'http://proxy.example:8080',
          NO_PROXY: 'localhost,127.0.0.1',
          https_proxy: 'http://user:proxy-secret@proxy.example:8080',
          http_proxy: 'http://proxy.example:8080',
          no_proxy: 'localhost,127.0.0.1',
          NODE_EXTRA_CA_CERTS: '/tmp/fake-cert.pem',
        } as const
        const extraKey = 'DEVICE_TOOLS_TEST_SECRET'
        const saved = new Map<string, string | undefined>()
        const restore = () => {
          for (const [key, value] of saved) {
            if (value === undefined) {
              delete globalThis.process.env[key]
            } else {
              globalThis.process.env[key] = value
            }
          }
        }
        for (const [key, value] of [...Object.entries(values), [extraKey, 'not-for-child'] as const]) {
          saved.set(key, globalThis.process.env[key])
          globalThis.process.env[key] = value
        }
        const spawned: Array<Readonly<Record<string, string>>> = []
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const tools = yield* makeRealDeviceTools({
              dataDir: join(dir, 'data'),
              fs: nodeFileSystem,
              path,
              spawner: makeNodeSpawner({
                record: call => {
                  spawned.push(call.env)
                },
              }),
              nodePath: globalThis.process.execPath,
              npmPath: npm,
            })
            const error = yield* Effect.flip(tools.install('hub'))
            expect(spawned).toHaveLength(1)
            expect(spawned[0]).toMatchObject(values)
            expect(spawned[0]?.[extraKey]).toBeUndefined()
            const shown = JSON.stringify({ error, progress: yield* tools.progress })
            expect(shown).not.toContain('proxy-secret')
            expect(shown).not.toContain('fake-cert')
          }),
          Effect.sync(restore),
        )
      }),
    ),
  )

  it.effect('writes the tool package files from embedded templates without reading the source folder', () =>
    withPath(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-tools-templates-'))
        const dataDir = join(dir, 'data')
        const capturedDir = join(dir, 'captured')
        yield* Effect.promise(() => mkdir(capturedDir, { recursive: true }))
        const capturedNpm = `#!/bin/sh
if grep -q expo-device-hub package.json; then
  cp package.json "${capturedDir}/hub-package.json"
  cp package-lock.json "${capturedDir}/hub-lock.json"
  mkdir -p node_modules/expo-device-hub/dist/server
  echo "console.log('hub')" > node_modules/expo-device-hub/dist/server/cli.mjs
else
  cp package.json "${capturedDir}/agent-package.json"
  cp package-lock.json "${capturedDir}/agent-lock.json"
  mkdir -p node_modules/agent-device/bin
  echo "console.log('agent')" > node_modules/agent-device/bin/agent-device.mjs
fi
echo "added 1 package"
`
        const npm = yield* Effect.promise(() => scriptFile(dir, 'npm', capturedNpm))
        const guardedFs: FileSystem.FileSystem = {
          ...nodeFileSystem,
          readFile: path => {
            expect(path).not.toContain('device-tool-packages')
            return nodeFileSystem.readFile(path)
          },
          readFileString: (path, options) => {
            expect(path).not.toContain('device-tool-packages')
            return nodeFileSystem.readFileString(path, options)
          },
        }
        const path = yield* Path.Path
        const tools = yield* makeRealDeviceTools({
          dataDir,
          fs: guardedFs,
          path,
          spawner: makeNodeSpawner(),
          nodePath: globalThis.process.execPath,
          npmPath: npm,
        })
        yield* tools.install('hub')
        yield* tools.install('agent')

        const PackageJson = Schema.Struct({
          name: Schema.String,
          dependencies: Schema.Record(Schema.String, Schema.String),
        })
        const LockJson = Schema.Struct({
          name: Schema.String,
          lockfileVersion: Schema.Number,
          packages: Schema.Record(Schema.String, Schema.Struct({ version: Schema.optionalKey(Schema.String) })),
        })
        const decodePackage = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJson))
        const decodeLock = Schema.decodeUnknownSync(Schema.fromJsonString(LockJson))
        const hubPackage = decodePackage(yield* Effect.promise(() => readFile(join(capturedDir, 'hub-package.json'), 'utf8')))
        expect(hubPackage).toEqual({
          name: 'device-cockpit-hub-tool',
          dependencies: { 'expo-device-hub': '0.26.1' },
        })
        const hubLock = decodeLock(yield* Effect.promise(() => readFile(join(capturedDir, 'hub-lock.json'), 'utf8')))
        expect(hubLock.lockfileVersion).toBe(3)
        expect(hubLock.packages['node_modules/expo-device-hub']?.version).toBe('0.26.1')
        const agentPackage = decodePackage(yield* Effect.promise(() => readFile(join(capturedDir, 'agent-package.json'), 'utf8')))
        expect(agentPackage).toEqual({
          name: 'device-cockpit-agent-tool',
          dependencies: { 'agent-device': '0.22.0' },
        })
        const agentLock = decodeLock(yield* Effect.promise(() => readFile(join(capturedDir, 'agent-lock.json'), 'utf8')))
        expect(agentLock.packages['node_modules/agent-device']?.version).toBe('0.22.0')
      }),
    ),
  )
})
