import { Effect, Semaphore, Schema } from 'effect'
import type { FileSystem, Path } from 'effect'
import { DeviceOperationFailed } from '../domain/device-errors.ts'
import type { DeviceCockpitSettingsPatch } from '../domain/device-settings.ts'
import { DeviceCockpitSettings, applySettingsPatch, defaultDeviceCockpitSettings } from '../domain/device-settings.ts'

export interface DeviceSettingsStoreShape {
  readonly read: Effect.Effect<{ readonly settings: DeviceCockpitSettings; readonly unreadable: boolean }>
  readonly save: (
    patch: DeviceCockpitSettingsPatch,
  ) => Effect.Effect<{ readonly settings: DeviceCockpitSettings; readonly previous: DeviceCockpitSettings }, DeviceOperationFailed>
  readonly filePath: string
}

export interface DeviceSettingsStoreOptions {
  readonly dataDir: string
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
}

const settingsFile = 'settings.json'

export const makeDeviceSettingsStore = Effect.fn('device settings store make')(function* (
  options: DeviceSettingsStoreOptions,
): Effect.fn.Return<DeviceSettingsStoreShape, DeviceOperationFailed> {
  const { dataDir, fs, path } = options
  const dir = path.join(dataDir, 'settings')
  const filePath = path.join(dir, settingsFile)
  let current = defaultDeviceCockpitSettings
  const saveLock = yield* Semaphore.make(1)

  const ensureDir = fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(fs.chmod(dir, 0o700).pipe(Effect.ignore)),
    Effect.mapError(
      error =>
        new DeviceOperationFailed({
          message: `Device settings could not be prepared: ${error.message}`,
        }),
    ),
  )

  yield* ensureDir

  const read = Effect.gen(function* () {
    const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false))
    if (!exists) {
      current = defaultDeviceCockpitSettings
      return { settings: current, unreadable: false } as const
    }
    const text = yield* fs.readFileString(filePath).pipe(Effect.option)
    if (text._tag === 'None') {
      current = defaultDeviceCockpitSettings
      return { settings: current, unreadable: true } as const
    }
    try {
      const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(DeviceCockpitSettings))(text.value)
      current = decoded
      return { settings: decoded, unreadable: false } as const
    } catch {
      current = defaultDeviceCockpitSettings
      return { settings: current, unreadable: true } as const
    }
  })

  const save = (patch: DeviceCockpitSettingsPatch) =>
    Semaphore.withPermit(saveLock)(
      Effect.gen(function* () {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot of the settings before the assignment to current below
        const previous = current
        const next = applySettingsPatch(previous, patch)
        const random = globalThis.crypto.randomUUID().replaceAll('-', '')
        const tempPath = path.join(dir, `.settings-${random}.tmp`)
        const write = Effect.gen(function* () {
          yield* ensureDir
          yield* fs.writeFileString(tempPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
          yield* fs.chmod(tempPath, 0o600).pipe(Effect.ignore)
          yield* fs.rename(tempPath, filePath)
        }).pipe(
          Effect.catchCause(() =>
            Effect.gen(function* () {
              yield* fs.remove(tempPath, { force: true }).pipe(Effect.ignore)
              return yield* new DeviceOperationFailed({
                message: 'Device settings could not be saved. Check that the plugin data folder is writable, then try again.',
              })
            }),
          ),
        )
        yield* write

        current = next
        return { settings: next, previous } as const
      }),
    )

  return { read, save, filePath }
})
