import { describe, expect, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Path, PlatformError } from 'effect'
import { join, mkdtemp } from '../support/node-sync.ts'
import { tmpdir } from '../support/node-sync.ts'
import { nodeFileSystem } from '../support/node-platform.ts'
import { makeDeviceSettingsStore } from '../../src/server/device-settings-store.ts'

const tempDir = () => Effect.promise(() => mkdtemp(join(tmpdir(), 'device-settings-')))

const failingFs = FileSystem.makeNoop({
  exists: () => Effect.succeed(false),
  makeDirectory: () => Effect.void,
  chmod: () => Effect.void,
  readFileString: () =>
    Effect.fail(
      PlatformError.systemError({
        _tag: 'NotFound',
        module: 'FileSystem',
        method: 'readFileString',
        description: 'missing',
      }),
    ),
  writeFileString: () =>
    Effect.fail(
      PlatformError.systemError({
        _tag: 'PermissionDenied',
        module: 'FileSystem',
        method: 'writeFileString',
        description: 'SECRET_CAUSE_TEXT',
      }),
    ),
  rename: () => Effect.void,
  remove: () => Effect.void,
})

describe('device settings store', () => {
  it.effect('serializes concurrent saves so neither patch is lost', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* tempDir()
        const path = yield* Path.Path
        const writeStarted = yield* Deferred.make<void>()
        const releaseWrite = yield* Deferred.make<void>()
        let firstWrite = true
        const gatedFs = FileSystem.makeNoop({
          exists: file => nodeFileSystem.exists(file),
          makeDirectory: (file, options) => nodeFileSystem.makeDirectory(file, options),
          chmod: (file, mode) => nodeFileSystem.chmod(file, mode),
          readFileString: file => nodeFileSystem.readFileString(file),
          writeFileString: (file, data, options) =>
            Effect.gen(function* () {
              if (firstWrite) {
                firstWrite = false
                yield* Deferred.succeed(writeStarted, undefined)
                yield* Deferred.await(releaseWrite)
              }
              return yield* nodeFileSystem.writeFileString(file, data, options)
            }),
          rename: (from, to) => nodeFileSystem.rename(from, to),
          remove: (file, options) => nodeFileSystem.remove(file, options),
        })
        const store = yield* makeDeviceSettingsStore({ dataDir: join(dir, 'data'), fs: gatedFs, path })
        const saves = yield* Effect.forkChild(
          Effect.all([store.save({ useDevices: true }), store.save({ autoShowFloating: false })], {
            concurrency: 'unbounded',
          }),
        )
        yield* Deferred.await(writeStarted)
        yield* Deferred.succeed(releaseWrite, undefined)
        yield* Fiber.join(saves)
        const read = yield* store.read
        expect(read.unreadable).toBe(false)
        expect(read.settings.useDevices).toBe(true)
        expect(read.settings.autoShowFloating).toBe(false)
      }),
      Path.layer,
    ),
  )

  it.effect('does not leak the underlying cause text in the save failure message', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* tempDir()
        const path = yield* Path.Path
        const store = yield* makeDeviceSettingsStore({ dataDir: join(dir, 'data'), fs: failingFs, path })
        const error = yield* Effect.flip(store.save({ useDevices: true }))
        expect(error).toMatchObject({ _tag: 'DeviceOperationFailed' })
        expect(error.message).toContain('could not be saved')
        expect(error.message).not.toContain('SECRET_CAUSE_TEXT')
      }),
      Path.layer,
    ),
  )
})
