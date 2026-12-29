import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { deviceAgentAccessRefusal, deviceAgentToolsVisible } from '../../src/domain/device-agent-access.ts'
import { pngDimensions } from '../../src/domain/device-agent-png.ts'
import { chooseAgentDevice } from '../../src/domain/device-agent-selection.ts'
import { agentDeviceHolderWarning } from '../../src/domain/device-agent-warning.ts'
import { defaultDeviceCockpitSettings } from '../../src/domain/device-settings.ts'
import type { Device, DevicePlatform } from '../../src/domain/device-values.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'

const parseTagOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && '_tag' in value && typeof value._tag === 'string' ? value._tag : undefined

const device = (id: string, platform: DevicePlatform, booted: boolean, physical = false): Device => ({
  id: asDeviceId(id),
  platform,
  name: id,
  version: 'Fake 1.0',
  booted,
  physical,
})

const platforms = {
  ios: { available: true, reason: null, listIncomplete: false },
  android: { available: true, reason: null, listIncomplete: false },
}

const iosStopped = device('ios-stopped', 'ios', false)
const iosBooted = device('ios-booted', 'ios', true)
const androidStopped = device('android-stopped', 'android', false)
const androidBooted = device('android-booted', 'android', true)

const refusalReason = (settings: Parameters<typeof deviceAgentAccessRefusal>[0], projectId: string | null) => {
  const refusal = deviceAgentAccessRefusal(settings, projectId)
  return { tag: refusal === null ? null : parseTagOf(refusal), message: refusal === null ? null : refusal.message }
}

describe('agent device access', () => {
  it('refuses devices off, agent access off, the project choice off and an unknown project', () => {
    expect(refusalReason(defaultDeviceCockpitSettings, '/work/a').tag).toBe('DevicesOff')
    const enabled = { ...defaultDeviceCockpitSettings, useDevices: true, agentAccess: true }
    expect(deviceAgentToolsVisible(enabled, '/work/a')).toBe(true)
    expect(deviceAgentToolsVisible({ ...enabled, agentAccess: false }, '/work/a')).toBe(false)
    expect(deviceAgentToolsVisible({ ...enabled, projectAgentAccess: { '/work/a': false } }, '/work/a')).toBe(false)
    expect(deviceAgentToolsVisible({ ...enabled, projectAgentAccess: { '/work/a': true }, agentAccess: false }, '/work/a')).toBe(true)
    expect(deviceAgentToolsVisible({ ...enabled, projectAgentAccess: { '/work/a': false } }, null)).toBe(false)
    expect(refusalReason({ ...enabled, projectAgentAccess: { '/work/a': false } }, null).tag).toBe('AgentAccessOff')
    expect(refusalReason({ ...enabled, projectAgentAccess: { '/work/a': false } }, null).message).toContain('project is unknown')
  })
})

describe('choosing a device for an agent', () => {
  it('uses an explicit device id first, including a stopped Android AVD name', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const chosen = yield* chooseAgentDevice({
          devices: [iosStopped, iosBooted, androidStopped],
          platforms,
          deviceId: asDeviceId('android-stopped'),
        })
        expect(chosen).toEqual(androidStopped)
        const refused = yield* Effect.flip(chooseAgentDevice({ devices: [iosStopped], platforms, deviceId: asDeviceId('missing') }))
        expect(parseTagOf(refused)).toBe('DeviceNotFound')
      }),
    ))

  it('refuses two platforms without a choice, filters by platform and prefers a booted device', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const both = yield* Effect.flip(chooseAgentDevice({ devices: [iosStopped, androidStopped], platforms }))
        expect(parseTagOf(both)).toBe('DeviceChoiceNeeded')
        const ios = yield* chooseAgentDevice({ devices: [iosStopped, iosBooted], platforms, platform: 'ios' })
        expect(ios.id).toBe('ios-booted')
        const android = yield* chooseAgentDevice({ devices: [androidStopped, androidBooted], platforms, platform: 'android' })
        expect(android.id).toBe('android-booted')
        const noAndroid = yield* Effect.flip(chooseAgentDevice({ devices: [iosStopped], platforms, platform: 'android' }))
        expect(parseTagOf(noAndroid)).toBe('DeviceNotFound')
        const unavailable = yield* Effect.flip(
          chooseAgentDevice({
            devices: [iosStopped],
            platforms: { ...platforms, ios: { available: false, reason: 'No runtime', listIncomplete: false } },
            platform: 'ios',
          }),
        )
        expect(parseTagOf(unavailable)).toBe('DevicePlatformUnavailable')
      }),
    ))

  it('picks the first candidate when none is booted and refuses an empty list', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const chosen = yield* chooseAgentDevice({ devices: [iosStopped, device('ios-second', 'ios', false)], platforms })
        expect(chosen.id).toBe('ios-stopped')
        const empty = yield* Effect.flip(chooseAgentDevice({ devices: [], platforms, platform: 'ios' }))
        expect(parseTagOf(empty)).toBe('DeviceNotFound')
      }),
    ))
})

describe('two agents on one device', () => {
  it('warns about one holder and several holders with their titles and ids', () => {
    expect(agentDeviceHolderWarning([])).toBeUndefined()
    expect(agentDeviceHolderWarning([{ threadId: 'thread-a', title: 'Build the app' }])).toBe(
      'Thread Build the app (thread-a) also has this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for that thread.',
    )
    expect(
      agentDeviceHolderWarning([
        { threadId: 'thread-a', title: 'Build the app' },
        { threadId: 'thread-b', title: null },
      ]),
    ).toBe(
      'Threads Build the app (thread-a), thread-b also have this device open and may be driving it. If a command fails with DEVICE_IN_USE, open another device from device_list or wait for those threads.',
    )
  })
})

describe('screenshot PNG validation', () => {
  it('reads width and height from a PNG header and refuses other bytes', () => {
    const header = new Uint8Array(24)
    header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
    header.set([0x49, 0x48, 0x44, 0x52], 12)
    const view = new DataView(header.buffer)
    view.setUint32(16, 300, false)
    view.setUint32(20, 650, false)
    expect(pngDimensions(header)).toEqual({ width: 300, height: 650 })
    expect(pngDimensions(new Uint8Array([1, 2, 3]))).toBeNull()
    header[0] = 0
    expect(pngDimensions(header)).toBeNull()
  })
})
