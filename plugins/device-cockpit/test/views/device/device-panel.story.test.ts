import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { DEVICE_PANEL_KIND } from '../../../src/contracts/device-cockpit-panels.ts'
import type { DeviceCockpitState } from '../../../src/domain/device-state.ts'
import type { DeviceId } from '../../../src/domain/device-values.ts'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import {
  androidAvd,
  androidPhone,
  iosPhone,
  iosTablet,
  pickerParams,
  readyState,
  sessionOf,
  targetParams,
} from '../../support/views/testing/device-fixtures.ts'
import {
  DevicePanel,
  DockFloatingDevice,
  OpenPanelDevice,
  ReadPanelConfig,
  RefreshDeviceState,
  RestoreFocusBeforeClose,
  ShutdownPanelDevice,
  WaitBeforeReconnect,
} from '../../../src/ui/device-panel.ts'
import { DevicePanelMessage } from '../../../src/ui/device/device-panel-message.ts'

const configure = <S extends Story.Steps<typeof DevicePanel>>(s: S, params: Readonly<Record<string, string>>, instance = 'p17') =>
  s.expectExact(ReadPanelConfig).resolve(ReadPanelConfig, DevicePanelMessage.CompletedReadPanelParams({ params, instance }))

const mounted = (params: Readonly<Record<string, string>> = pickerParams('thread-1'), instance = 'p17') =>
  Effect.gen(function* () {
    const s = yield* Story.make(DevicePanel, {})

    return configure(s, params, instance)
  })

const pushed = (key: string, state: DeviceCockpitState) => DevicePanelMessage.StateReceived({ state })

const openMessage = (platform: 'ios' | 'android', deviceId: DeviceId, threadId = 'thread-1') => OpenPanelDevice.make({ threadId, platform, deviceId })

describe('DevicePanel story', () => {
  it.effect('pins the picker panel key, follows pushed state and ignores a repeated revision', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DevicePanel, {})
      s.expectExact(ReadPanelConfig)
        .resolve(ReadPanelConfig, DevicePanelMessage.CompletedReadPanelParams({ params: { threadId: 'thread-1' }, instance: 'p17' }))
        .emitted(IslandEvents.ParamsChanged({ params: pickerParams('thread-1') }))
      expect(s.model).toMatchObject({ restored: true, threadId: 'thread-1', instanceId: 'p17', state: null, connectionError: null })
      expect(s.subscriptions).toEqual(['device-panel-state'])

      s.subscription('device-panel-state', pushed('device-panel-state', readyState({ revision: 3 })))
      expect(s.model.state?.revision).toBe(3)
      s.subscription(
        'device-panel-state',
        pushed('device-panel-state', readyState({ revision: 2, sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })] })),
      )
      expect(s.model.state?.revision).toBe(3)
      expect(s.model.state?.sessions).toEqual([])
    }),
  )

  it.effect('asks for nothing when opened without a thread', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DevicePanel, {})
      s.resolve(ReadPanelConfig, DevicePanelMessage.CompletedReadPanelParams({ params: {}, instance: 'p17' }))
      expect(s.model).toMatchObject({ restored: true, threadId: null, state: null })
      expect(s.subscriptions).toEqual([])
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('finds devices when the switch turns them on, refreshes on demand and keeps a refresh error dismissible', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription(
        'device-panel-state',
        pushed('device-panel-state', readyState({ revision: 1, service: { state: 'idle', detail: null }, devices: [] })),
      ).expectExact(RefreshDeviceState.make())
      expect(s.model).toMatchObject({ refreshing: true, state: { revision: 1 } })
      s.resolve(RefreshDeviceState, DevicePanelMessage.Refreshed({ state: readyState({ revision: 2 }) }))
      expect(s.model).toMatchObject({ refreshing: false, state: { revision: 2, service: { state: 'ready' } } })

      s.send(DevicePanelMessage.ClickedRefresh()).expectExact(RefreshDeviceState.make())
      s.resolve(RefreshDeviceState, DevicePanelMessage.FailedRefresh({ message: 'The list failed.' }))
      expect(s.model.operationError).toBe('The list failed.')
      s.send(DevicePanelMessage.DismissedOperationError())
      expect(s.model.operationError).toBeNull()
    }),
  )

  it.effect('stops following a failed state stream and retries with a fresh watch only', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('device-panel-state', DevicePanelMessage.StateStreamFailed({ message: 'The connection dropped.' }))
      expect(s.model.connectionError).toBe('The connection dropped.')
      expect(s.subscriptions).toEqual([])

      s.send(DevicePanelMessage.ClickedRetryLoad())
      expect(s.model).toMatchObject({ state: null, connectionError: null, refreshing: false, watchEpoch: 1 })
      expect(s.pending).toHaveLength(0)
      expect(s.subscriptions).toEqual(['device-panel-state-1'])

      const idle = readyState({ revision: 1, service: { state: 'idle', detail: null }, devices: [] })
      s.subscription('device-panel-state-1', pushed('device-panel-state-1', idle)).expectExact(RefreshDeviceState.make())
      expect(s.model).toMatchObject({ refreshing: true, state: { revision: 1 } })
      s.resolve(RefreshDeviceState, DevicePanelMessage.Refreshed({ state: readyState({ revision: 4 }) }))
      expect(s.model).toMatchObject({ connectionError: null, refreshing: false, state: { revision: 4, service: { state: 'ready' } } })
    }),
  )

  it.effect('counts consecutive state stream failures and shows the error from the third', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('device-panel-state', pushed('device-panel-state', readyState({ revision: 3 })))
      expect(s.model).toMatchObject({ streamFailures: 0, connectionError: null })
      s.subscription('device-panel-state', DevicePanelMessage.StateStreamFailed({ message: 'First drop.' })).expectExact(WaitBeforeReconnect.make())
      expect(s.model).toMatchObject({ streamFailures: 1, connectionError: null })
      s.resolve(WaitBeforeReconnect, DevicePanelMessage.ReconnectWatch())
      expect(s.subscriptions).toEqual(['device-panel-state-1'])
      s.subscription('device-panel-state-1', DevicePanelMessage.StateStreamFailed({ message: 'Second drop.' })).expectExact(WaitBeforeReconnect.make())
      expect(s.model).toMatchObject({ streamFailures: 2, connectionError: null })
      s.resolve(WaitBeforeReconnect, DevicePanelMessage.ReconnectWatch())
      expect(s.subscriptions).toEqual(['device-panel-state-2'])
      s.subscription('device-panel-state-2', DevicePanelMessage.StateStreamFailed({ message: 'Third drop.' })).expectExact(WaitBeforeReconnect.make())
      expect(s.model).toMatchObject({ streamFailures: 3, connectionError: 'Third drop.' })
      expect(s.subscriptions).toEqual(['device-panel-state-2'])
      s.resolve(WaitBeforeReconnect, DevicePanelMessage.ReconnectWatch())
      expect(s.subscriptions).toEqual(['device-panel-state-3'])
      s.subscription('device-panel-state-3', pushed('device-panel-state-3', readyState({ revision: 4 })))
      expect(s.model).toMatchObject({ streamFailures: 0, connectionError: null, state: { revision: 4 } })
    }),
  )

  it.effect('reconnects after a state stream failure with the last state still in place', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('device-panel-state', pushed('device-panel-state', readyState({ revision: 3 })))
      s.subscription('device-panel-state', DevicePanelMessage.StateStreamFailed({ message: 'The connection dropped.' })).expectExact(WaitBeforeReconnect.make())
      expect(s.model).toMatchObject({ connectionError: null, reconnecting: true, state: { revision: 3 } })
      expect(s.subscriptions).toEqual(['device-panel-state'])
      s.resolve(WaitBeforeReconnect, DevicePanelMessage.ReconnectWatch())
      expect(s.model).toMatchObject({ connectionError: null, reconnecting: false, watchEpoch: 1, state: { revision: 3 } })
      expect(s.subscriptions).toEqual(['device-panel-state-1'])
    }),
  )

  it.effect('recovers from a failed idle refresh when Retry receives the same revision again', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      const idle = readyState({ revision: 1, service: { state: 'idle', detail: null }, devices: [] })
      s.subscription('device-panel-state', pushed('device-panel-state', idle)).expectExact(RefreshDeviceState.make())
      s.resolve(RefreshDeviceState, DevicePanelMessage.FailedRefresh({ message: 'Devices are off.' }))
      expect(s.model).toMatchObject({ connectionError: 'Devices are off.', refreshing: false, state: { revision: 1, service: { state: 'idle' } } })

      s.send(DevicePanelMessage.ClickedRetryLoad())
      expect(s.model).toMatchObject({ state: null, connectionError: null, refreshing: false, watchEpoch: 1 })
      expect(s.pending).toHaveLength(0)
      expect(s.subscriptions).toEqual(['device-panel-state-1'])
      s.subscription('device-panel-state-1', pushed('device-panel-state-1', idle)).expectExact(RefreshDeviceState.make())
      expect(s.model.refreshing).toBe(true)
      s.resolve(RefreshDeviceState, DevicePanelMessage.Refreshed({ state: readyState({ revision: 2 }) }))
      expect(s.model).toMatchObject({ connectionError: null, refreshing: false, state: { revision: 2, service: { state: 'ready' } } })
    }),
  )

  it.effect('opens a stopped device, replaces the picker with the device panel and ignores a second open while pending', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('device-panel-state', pushed('device-panel-state', readyState()))
      s.send(DevicePanelMessage.ClickedOpen({ platform: 'ios', deviceId: iosTablet })).expectExact(openMessage('ios', iosTablet))
      expect(s.model.pendingOpen).toEqual({ platform: 'ios', deviceId: iosTablet })
      s.keepPending(openMessage('ios', iosTablet)).send(DevicePanelMessage.ClickedOpen({ platform: 'ios', deviceId: iosTablet }))
      expect(s.pending).toHaveLength(1)
      const session = sessionOf({ threadId: 'thread-1', deviceId: iosTablet, platform: 'ios' })
      s.resolve(openMessage('ios', iosTablet), DevicePanelMessage.Opened({ platform: 'ios', deviceId: iosTablet, session })).emitted(
        IslandEvents.OpenPanel({
          kind: DEVICE_PANEL_KIND,
          params: targetParams('thread-1', 'ios', iosTablet),
          replace: true,
        }),
      )
      expect(s.model.pendingOpen).toBeNull()
    }),
  )

  it.effect('does not open a second panel when the targeted panel itself opens its own device', () =>
    Effect.gen(function* () {
      const s = yield* mounted(targetParams('thread-1', 'ios', iosPhone))
      s.subscription('device-panel-state', pushed('device-panel-state', readyState())).emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
      s.send(DevicePanelMessage.ClickedOpen({ platform: 'ios', deviceId: iosPhone })).expectExact(openMessage('ios', iosPhone))
      const session = sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })
      s.resolve(openMessage('ios', iosPhone), DevicePanelMessage.Opened({ platform: 'ios', deviceId: iosPhone, session }))
      expect(s.current.emitted).toEqual([])
      expect(s.model.pendingOpen).toBeNull()
    }),
  )

  it.effect('shows a failed open as an operation error that can be dismissed', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('device-panel-state', pushed('device-panel-state', readyState()))
      s.send(DevicePanelMessage.ClickedOpen({ platform: 'ios', deviceId: iosTablet })).expectExact(openMessage('ios', iosTablet))
      s.resolve(
        openMessage('ios', iosTablet),
        DevicePanelMessage.FailedOpen({ platform: 'ios', deviceId: iosTablet, message: 'Device fake-ios-tablet failed to boot: no space left.' }),
      )
      expect(s.model).toMatchObject({
        pendingOpen: null,
        operationError: 'Device fake-ios-tablet failed to boot: no space left.',
      })
      s.send(DevicePanelMessage.DismissedOperationError())
      expect(s.model.operationError).toBeNull()
    }),
  )

  it.effect('stops one running virtual device, stops all running virtual devices but never a physical phone, and shows the first stop error', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('device-panel-state', pushed('device-panel-state', readyState()))
      s.send(DevicePanelMessage.ClickedStop({ platform: 'ios', deviceId: iosPhone })).expectExact(
        ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }),
      )
      expect(s.model.stopping).toEqual(['ios:fake-ios-phone'])
      s.resolve(
        ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }),
        DevicePanelMessage.FailedStop({ platform: 'ios', deviceId: iosPhone, message: 'Device shutdown failed: busy.' }),
      )
      expect(s.model).toMatchObject({ stopping: [], stopError: 'Device shutdown failed: busy.' })

      s.send(DevicePanelMessage.ClickedStopAll()).expectExact(ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }))
      expect(s.model.stopping).toEqual(['ios:fake-ios-phone'])
      expect(s.pending).toHaveLength(1)
      s.resolve(
        ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }),
        DevicePanelMessage.FailedStop({ platform: 'ios', deviceId: iosPhone, message: 'Second failure.' }),
      )
      expect(s.model).toMatchObject({ stopping: [], stopError: 'Device shutdown failed: busy.' })
      s.send(DevicePanelMessage.DismissedStopError())
      expect(s.model.stopError).toBeNull()

      s.send(DevicePanelMessage.ClickedStop({ platform: 'android', deviceId: androidPhone }))
      expect(s.pending).toHaveLength(0)
      expect(s.model.stopping).toEqual([])
      s.send(DevicePanelMessage.ClickedStopAll()).expectExact(ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }))
      s.resolve(ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }), DevicePanelMessage.Stopped({ platform: 'ios', deviceId: iosPhone }))
      expect(s.model.stopping).toEqual([])
      expect(s.model.stopError).toBeNull()
    }),
  )

  it.effect('announces the target device name as the title once and keeps the picker title', () =>
    Effect.gen(function* () {
      const s = yield* mounted(targetParams('thread-1', 'ios', iosPhone))
      const withSession = readyState({
        revision: 1,
        sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })],
      })
      s.subscription('device-panel-state', pushed('device-panel-state', withSession))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      expect(s.model).toMatchObject({ deviceName: 'Fake iPhone 17', announcedTitle: 'Fake iPhone 17', targetHadSession: true })
      s.subscription('device-panel-state', pushed('device-panel-state', { ...withSession, revision: 2 }))
      expect(s.pending).toEqual([])
      expect(s.current.emitted).toEqual([])

      const picker = yield* mounted()
      picker.subscription('device-panel-state', pushed('device-panel-state', withSession))
      expect(picker.current.emitted).toEqual([])
    }),
  )

  it.effect('close requests restore focus and close the tab once without ending the session or reacting twice to a powered-off state', () =>
    Effect.gen(function* () {
      const s = yield* mounted(targetParams('thread-1', 'ios', iosPhone))
      const open = readyState({
        revision: 1,
        sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })],
      })
      s.subscription('device-panel-state', pushed('device-panel-state', open))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      s.send(DevicePanelMessage.RequestedClosePanel()).expectExact(RestoreFocusBeforeClose.make())
      expect(s.model.closing).toBe(true)
      expect(s.model.state?.sessions).toHaveLength(1)
      s.keepPending(RestoreFocusBeforeClose)

      const stopped = readyState({
        revision: 2,
        devices: readyState().devices.map(device => (device.id === iosPhone ? { ...device, booted: false } : device)),
        sessions: [],
      })
      s.subscription('device-panel-state', pushed('device-panel-state', stopped)).expectExact(RestoreFocusBeforeClose.make())
      s.send(DevicePanelMessage.RequestedClosePanel()).expectExact(RestoreFocusBeforeClose.make())
      s.resolve(RestoreFocusBeforeClose, DevicePanelMessage.PanelCloseReady()).emitted(
        IslandEvents.RunCommand({ command: 'tab.close', input: { panel: 'p17' } }),
      )
      expect(s.pending).toHaveLength(0)

      const poweredOff = yield* mounted(targetParams('thread-1', 'ios', iosPhone))
      poweredOff
        .subscription('device-panel-state', pushed('device-panel-state', open))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone }))
      poweredOff.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      poweredOff.subscription('device-panel-state', pushed('device-panel-state', stopped)).expectExact(RestoreFocusBeforeClose.make())
      poweredOff.keepPending(RestoreFocusBeforeClose).send(DevicePanelMessage.RequestedClosePanel()).expectExact(RestoreFocusBeforeClose.make())
      poweredOff
        .resolve(RestoreFocusBeforeClose, DevicePanelMessage.PanelCloseReady())
        .emitted(IslandEvents.RunCommand({ command: 'tab.close', input: { panel: 'p17' } }))
    }),
  )

  it.effect('asks once to dock each shown device and sends the device it was opened as', () =>
    Effect.gen(function* () {
      const s = yield* mounted(targetParams('thread-1', 'android', androidAvd))
      const emulator = readyState({
        revision: 1,
        devices: readyState().devices.map(device =>
          device.platform === 'android' && !device.physical ? { ...device, id: asDeviceId('emulator-5554'), booted: true } : device,
        ),
        sessions: [
          sessionOf({
            threadId: 'thread-1',
            deviceId: asDeviceId('emulator-5554'),
            platform: 'android',
            openedAs: androidAvd,
          }),
        ],
      })
      s.subscription('device-panel-state', pushed('device-panel-state', emulator))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake Pixel AVD' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'android', deviceId: androidAvd }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      s.subscription('device-panel-state', pushed('device-panel-state', { ...emulator, revision: 2 }))
      expect(s.pending).toEqual([])
      expect(s.current.emitted).toEqual([])

      s.send(DevicePanelMessage.CompletedReadPanelParams({ params: targetParams('thread-1', 'ios', iosTablet), instance: 'p17' }))
      const other = readyState({
        revision: 3,
        sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosTablet, platform: 'ios' })],
      })
      s.subscription('device-panel-state', pushed('device-panel-state', other))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPad mini' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosTablet }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
    }),
  )

  it.effect('closes its own tab when its device stops and falls back to the list when only the session ends', () =>
    Effect.gen(function* () {
      const s = yield* mounted(targetParams('thread-1', 'ios', iosPhone))
      const open = readyState({
        revision: 1,
        sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })],
      })
      s.subscription('device-panel-state', pushed('device-panel-state', open))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      const stopped = readyState({
        revision: 2,
        devices: readyState().devices.map(device => (device.id === iosPhone ? { ...device, booted: false } : device)),
        sessions: [],
      })
      s.subscription('device-panel-state', pushed('device-panel-state', stopped)).expectExact(RestoreFocusBeforeClose.make())
      expect(s.model.closing).toBe(true)
      s.resolve(RestoreFocusBeforeClose, DevicePanelMessage.PanelCloseReady()).emitted(
        IslandEvents.RunCommand({ command: 'tab.close', input: { panel: 'p17' } }),
      )
      expect(s.pending).toHaveLength(0)

      const fallback = yield* mounted(targetParams('thread-1', 'android', androidAvd))
      const runningEmulator = readyState({
        revision: 1,
        devices: readyState().devices.map(device =>
          device.platform === 'android' && !device.physical ? { ...device, id: asDeviceId('emulator-5554'), booted: true } : device,
        ),
        sessions: [
          sessionOf({
            threadId: 'thread-1',
            deviceId: asDeviceId('emulator-5554'),
            platform: 'android',
            openedAs: androidAvd,
          }),
        ],
      })
      fallback
        .subscription('device-panel-state', pushed('device-panel-state', runningEmulator))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake Pixel AVD' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'android', deviceId: androidAvd }))
      fallback.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      const ended = { ...runningEmulator, revision: 2, sessions: [] }
      fallback.subscription('device-panel-state', pushed('device-panel-state', ended))
      expect(fallback.pending).toHaveLength(0)
      expect(fallback.model).toMatchObject({ closing: false, targetHadSession: false })
      expect(fallback.model.state?.devices.find(device => device.id === 'emulator-5554')?.booted).toBe(true)

      fallback
        .subscription('device-panel-state', pushed('device-panel-state', readyState({ revision: 3, sessions: [] })))
        .expectExact(RestoreFocusBeforeClose.make())
      fallback
        .resolve(RestoreFocusBeforeClose, DevicePanelMessage.PanelCloseReady())
        .emitted(IslandEvents.RunCommand({ command: 'tab.close', input: { panel: 'p17' } }))
    }),
  )
})
