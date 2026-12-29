import { describe, expect, it } from '@effect/vitest'
import type { DeviceCockpitState, DeviceSession } from '../../../src/domain/device-state.ts'
import { initialDeviceCockpitState } from '../../../src/domain/device-state.ts'
import type { Device } from '../../../src/domain/device-values.ts'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import {
  androidEmptyHint,
  bootingBannerText,
  deviceGroups,
  deviceMeta,
  devicePanelTitle,
  failureMessage,
  incompleteWarning,
  isStoppable,
  runningNonPhysical,
  stoppingKey,
  targetSnapshot,
  targetStopped,
  unavailableNotes,
} from '../../../src/ui/device/device-list.ts'

const device = (over: Partial<Device> & Pick<Device, 'id' | 'platform' | 'name'>): Device => ({
  version: '1.0',
  booted: false,
  physical: false,
  ...over,
})

const readyState = (devices: ReadonlyArray<Device>, over: Partial<DeviceCockpitState> = {}): DeviceCockpitState => ({
  ...initialDeviceCockpitState(),
  revision: 1,
  service: { state: 'ready', detail: null },
  platforms: {
    ios: { available: true, reason: null, listIncomplete: false },
    android: { available: true, reason: null, listIncomplete: false },
  },
  devices,
  ...over,
})

const session = (over: Partial<DeviceSession> & Pick<DeviceSession, 'threadId' | 'deviceId' | 'platform'>): DeviceSession => ({
  openedAt: 1,
  openedBy: 'person',
  ...over,
})

const iosStopped = device({ id: asDeviceId('ios-stopped'), platform: 'ios', name: 'Zeta iPhone', booted: false })
const iosRunning = device({ id: asDeviceId('ios-running'), platform: 'ios', name: 'Beta iPhone', booted: true })
const iosAlpha = device({ id: asDeviceId('ios-alpha'), platform: 'ios', name: 'Alpha iPhone', booted: false })
const androidAvd = device({ id: asDeviceId('Pixel AVD'), platform: 'android', name: 'Pixel AVD', booted: false })
const androidPhone = device({ id: asDeviceId('R5CT123'), platform: 'android', name: 'Galaxy Phone', booted: true, physical: true })

describe('device list rules', () => {
  it('groups iOS then Android, running first then by name, with physical-aware headings', () => {
    const groups = deviceGroups([androidAvd, iosStopped, iosRunning, androidPhone, iosAlpha])
    expect(groups.map(group => [group.platform, group.heading, group.devices.map(each => each.name)])).toEqual([
      ['ios', 'iOS Simulators', ['Beta iPhone', 'Alpha iPhone', 'Zeta iPhone']],
      ['android', 'Android Devices', ['Galaxy Phone', 'Pixel AVD']],
    ])
    const emulatorsOnly = deviceGroups([androidAvd])
    expect(emulatorsOnly[0]?.heading).toBe('Android Emulators')
    expect(deviceGroups([])).toEqual([])
  })

  it('names the row metadata, only stopping running non-physical devices', () => {
    expect(deviceMeta(iosRunning)).toBe('Device host · 1.0 · Running')
    expect(deviceMeta(iosStopped)).toBe('Device host · 1.0 · Stopped')
    expect(deviceMeta(androidPhone)).toBe('Device host · 1.0 · Physical · Running')
    expect(isStoppable(iosRunning)).toBe(true)
    expect(isStoppable(iosStopped)).toBe(false)
    expect(isStoppable(androidPhone)).toBe(false)
    expect(runningNonPhysical([iosRunning, iosStopped, androidPhone]).map(each => each.name)).toEqual(['Beta iPhone'])
    expect(stoppingKey('ios', asDeviceId('a:b'))).toBe('ios:a:b')
  })

  it('describes booting devices of this thread only', () => {
    const state = readyState([], {
      starting: [
        { threadId: 'thread-1', deviceId: androidAvd.id, platform: 'android', name: 'Pixel AVD' },
        { threadId: 'thread-1', deviceId: iosStopped.id, platform: 'ios', name: 'Zeta iPhone' },
        { threadId: 'thread-2', deviceId: iosAlpha.id, platform: 'ios', name: 'Alpha iPhone' },
      ],
    })
    expect(bootingBannerText(state, 'thread-1')).toBe('Starting Pixel AVD, Zeta iPhone… This can take a minute.')
    expect(bootingBannerText(state, 'thread-2')).toBe('Starting Alpha iPhone… This can take a minute.')
    expect(bootingBannerText(state, 'thread-3')).toBeNull()
    expect(targetSnapshot(state, 'thread-1', { platform: 'android', deviceId: androidAvd.id }).starting?.name).toBe('Pixel AVD')
    expect(targetSnapshot(state, 'thread-2', { platform: 'android', deviceId: androidAvd.id }).starting).toBeUndefined()
  })

  it('tells incomplete discovery, unavailable platforms and the Android empty hint', () => {
    const clean = readyState([iosRunning])
    expect(incompleteWarning(clean)).toBeNull()
    expect(unavailableNotes(clean)).toEqual([])
    expect(androidEmptyHint(clean)).toBe("No Android virtual devices found. Create one in Android Studio's Device Manager, then refresh.")

    const oneIncomplete = readyState([iosRunning], {
      platforms: {
        ios: { available: true, reason: 'The device hub did not answer within 40 seconds.', listIncomplete: true },
        android: { available: false, reason: 'Android SDK was not found.', listIncomplete: false },
      },
    })
    expect(incompleteWarning(oneIncomplete)).toEqual({
      signature: JSON.stringify(oneIncomplete.platforms),
      text: 'iOS list on this environment may be incomplete.',
      detail: 'The device hub did not answer within 40 seconds.',
    })
    expect(unavailableNotes(oneIncomplete)).toEqual([
      { platform: 'android', text: 'Android devices are unavailable on this environment: Android SDK was not found.' },
    ])
    expect(androidEmptyHint(oneIncomplete)).toBeNull()

    const bothIncomplete = readyState([], {
      platforms: {
        ios: { available: true, reason: null, listIncomplete: true },
        android: { available: true, reason: null, listIncomplete: true },
      },
    })
    expect(incompleteWarning(bothIncomplete)?.text).toBe('iOS and Android lists on this environment may be incomplete.')
    expect(incompleteWarning(bothIncomplete)?.detail).toBe('No detail was reported.')
    expect(androidEmptyHint(bothIncomplete)).toBeNull()

    const noReason = readyState([iosRunning], {
      platforms: {
        ios: { available: false, reason: null, listIncomplete: false },
        android: { available: true, reason: null, listIncomplete: false },
      },
    })
    expect(unavailableNotes(noReason)).toEqual([{ platform: 'ios', text: 'iOS support was not detected.' }])
  })

  it('matches sessions through the openedAs alias and follows a target across boot and stop', () => {
    const open = session({ threadId: 'thread-1', deviceId: asDeviceId('emulator-5554'), platform: 'android', openedAs: androidAvd.id })
    const running = device({ id: asDeviceId('emulator-5554'), platform: 'android', name: 'Pixel AVD', booted: true })
    const state = readyState([running], { sessions: [open] })
    const target = { platform: 'android' as const, deviceId: androidAvd.id }
    const snapshot = targetSnapshot(state, 'thread-1', target)
    expect(snapshot.session?.deviceId).toBe('emulator-5554')
    expect(snapshot.device?.id).toBe('emulator-5554')
    expect(targetSnapshot(state, 'thread-2', target).session).toBeUndefined()
    expect(targetStopped({ wasBooted: true, hadSession: false, nextDevice: running })).toBe(false)
    const stopped = device({ id: androidAvd.id, platform: 'android', name: 'Pixel AVD', booted: false })
    expect(targetStopped({ wasBooted: true, hadSession: true, nextDevice: stopped })).toBe(true)
    expect(targetStopped({ wasBooted: false, hadSession: true, nextDevice: stopped })).toBe(true)
    expect(targetStopped({ wasBooted: false, hadSession: false, nextDevice: stopped })).toBe(false)
    expect(targetStopped({ wasBooted: true, hadSession: true, nextDevice: undefined })).toBe(false)
  })

  it('chooses the panel title from the target device, and reads failure messages safely', () => {
    const named = device({ id: asDeviceId('ios-running'), platform: 'ios', name: 'Beta iPhone', booted: true })
    expect(devicePanelTitle(null, '')).toBe('Device')
    expect(devicePanelTitle({ platform: 'ios', deviceId: named.id }, '')).toBe('Device')
    expect(devicePanelTitle({ platform: 'ios', deviceId: named.id }, 'Beta iPhone')).toBe('Beta iPhone')
    expect(failureMessage({ _tag: 'DeviceBootFailed', message: 'Device x failed to boot: long.', hint: 'Reopen it.' }, 'fallback')).toBe(
      'Device x failed to boot: long.',
    )
    expect(failureMessage({ _tag: 'SomethingNew', message: 'Lost.', hint: 'retry' }, 'fallback')).toBe('Lost. — retry')
    expect(failureMessage({}, 'fallback')).toBe('fallback')
  })
})
