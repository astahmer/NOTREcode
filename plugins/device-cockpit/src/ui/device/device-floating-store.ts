/* oxlint-disable antislop/no-export-bag -- the floating preview's persisted-store seam: read, write and reset are used by the floating view, its scenes and the tests. */
import { Option, Schema } from 'effect'
import type { DeviceAutoShowMemory } from '../../domain/device-auto-show.ts'
import { emptyDeviceAutoShowMemory } from '../../domain/device-auto-show.ts'
import { deviceCockpitPluginId } from '../../domain/device-cockpit-identity.ts'
import type { FloatingChoice } from '../../domain/device-floating-layout.ts'
import { emptyFloatingChoice } from '../../domain/device-floating-layout.ts'
import { DevicePlatform } from '../../domain/device-values.ts'

interface StoredFloatingActive {
  readonly key: string
  readonly threadId: string
  readonly platform: DevicePlatform
  readonly deviceId: string
  readonly openedAt: number
  readonly name: string
  readonly version: string
  readonly aspect: number
}

interface StoredFloatingThread {
  readonly memory: DeviceAutoShowMemory
  readonly active: StoredFloatingActive | null
  readonly choice: FloatingChoice
}

const StoredFloatingActiveSchema = Schema.Struct({
  key: Schema.String,
  threadId: Schema.String,
  platform: DevicePlatform,
  deviceId: Schema.String,
  openedAt: Schema.Finite,
  name: Schema.String,
  version: Schema.String,
  aspect: Schema.Finite,
})

const StoredFloatingChoiceSchema = Schema.Struct({
  left: Schema.NullOr(Schema.Finite),
  top: Schema.NullOr(Schema.Finite),
  width: Schema.NullOr(Schema.Finite),
})

const StoredFloatingSchema = Schema.Struct({
  active: StoredFloatingActiveSchema,
  choice: StoredFloatingChoiceSchema,
})

const StoredFloatingJsonSchema = Schema.fromJsonString(StoredFloatingSchema)
const decodeStoredFloating = Schema.decodeUnknownOption(StoredFloatingJsonSchema)
const encodeStoredFloating = Schema.encodeSync(StoredFloatingJsonSchema)

const stores = new Map<string, StoredFloatingThread>()

const storagePrefix = `${deviceCockpitPluginId}/floating/`
const storageKey = (threadId: string): string => `${storagePrefix}${threadId}`

const storageNow = (): Storage | null => {
  try {
    return globalThis.sessionStorage === undefined ? null : globalThis.sessionStorage
  } catch {
    return null
  }
}

const emptyThread = (): StoredFloatingThread => ({
  memory: emptyDeviceAutoShowMemory,
  active: null,
  choice: emptyFloatingChoice,
})

const readStored = (threadId: string): StoredFloatingThread | null => {
  const storage = storageNow()
  if (storage === null) {
    return null
  }
  try {
    const raw = storage.getItem(storageKey(threadId))
    if (raw === null) {
      return null
    }
    const decoded = decodeStoredFloating(raw)
    return Option.isSome(decoded) ? { memory: emptyDeviceAutoShowMemory, active: decoded.value.active, choice: decoded.value.choice } : null
  } catch {
    return null
  }
}

const writeStored = (threadId: string, value: StoredFloatingThread): void => {
  const storage = storageNow()
  if (storage === null) {
    return
  }
  try {
    const key = storageKey(threadId)
    if (value.active === null) {
      storage.removeItem(key)
    } else {
      storage.setItem(key, encodeStoredFloating({ active: value.active, choice: value.choice }))
    }
  } catch {
    return
  }
}

export const readDeviceFloatingStore = (threadId: string): StoredFloatingThread => stores.get(threadId) ?? readStored(threadId) ?? emptyThread()

export const writeDeviceFloatingStore = (threadId: string, value: StoredFloatingThread): void => {
  if (threadId !== '') {
    stores.set(threadId, value)
    writeStored(threadId, value)
  }
}

export const resetDeviceFloatingStores = (): void => {
  stores.clear()
  const storage = storageNow()
  if (storage === null) {
    return
  }
  try {
    const keys: Array<string> = []
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index)
      if (key !== null && key.startsWith(storagePrefix)) {
        keys.push(key)
      }
    }
    for (const key of keys) {
      storage.removeItem(key)
    }
  } catch {
    return
  }
}
