import { describe, expect, it } from '@effect/vitest'
import { emptyDeviceAutoShowMemory } from '../../../src/domain/device-auto-show.ts'
import { deviceCockpitPluginId } from '../../../src/domain/device-cockpit-identity.ts'
import { emptyFloatingChoice } from '../../../src/domain/device-floating-layout.ts'
import { readDeviceFloatingStore, resetDeviceFloatingStores, writeDeviceFloatingStore } from '../../../src/ui/device/device-floating-store.ts'

const fakeStorage = () => {
  const data = new Map<string, string>()
  const storage: Storage = {
    get length() {
      return data.size
    },
    clear: () => {
      data.clear()
    },
    getItem: key => data.get(key) ?? null,
    key: index => [...data.keys()][index] ?? null,
    removeItem: key => {
      data.delete(key)
    },
    setItem: (key, value) => {
      data.set(key, String(value))
    },
  }
  return { storage, data }
}

describe('device floating store', () => {
  it('keeps the float and its place across a reload and forgets it when the float closes', () => {
    const { storage, data } = fakeStorage()
    const hadStorage = Object.hasOwn(globalThis, 'sessionStorage')
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, writable: true, value: storage })
    try {
      resetDeviceFloatingStores()
      const threadId = 'thread-1'
      const key = `${deviceCockpitPluginId}/floating/${threadId}`
      const active = {
        key: 'ios:fake-ios-phone',
        threadId,
        platform: 'ios' as const,
        deviceId: 'fake-ios-phone',
        openedAt: 10,
        name: 'Fake iPhone 17',
        version: 'Fake iOS 1.0',
        aspect: 150 / 325,
      }
      const choice = { left: 120, top: 80, width: 200 }
      writeDeviceFloatingStore(threadId, {
        memory: { baseline: true, known: ['ios:fake-ios-phone:10'], dismissed: [] },
        active,
        choice,
      })
      const raw = data.get(key)
      expect(raw).toBeDefined()
      expect(JSON.parse(raw ?? 'null')).toEqual({ active, choice })

      resetDeviceFloatingStores()
      expect(data.size).toBe(0)
      if (raw !== undefined) {
        data.set(key, raw)
      }
      const reloaded = readDeviceFloatingStore(threadId)
      expect(reloaded.active).toEqual(active)
      expect(reloaded.choice).toEqual(choice)
      expect(reloaded.memory).toEqual(emptyDeviceAutoShowMemory)

      writeDeviceFloatingStore(threadId, { ...reloaded, active: null, choice: emptyFloatingChoice })
      expect(data.has(key)).toBe(false)
      resetDeviceFloatingStores()
      expect(readDeviceFloatingStore(threadId)).toEqual({
        memory: emptyDeviceAutoShowMemory,
        active: null,
        choice: emptyFloatingChoice,
      })

      data.set(key, '{"active":null}')
      expect(readDeviceFloatingStore(threadId).active).toBeNull()
    } finally {
      resetDeviceFloatingStores()
      if (hadStorage && previous !== undefined) {
        Object.defineProperty(globalThis, 'sessionStorage', previous)
      } else {
        Reflect.deleteProperty(globalThis, 'sessionStorage')
      }
    }
  })
})
