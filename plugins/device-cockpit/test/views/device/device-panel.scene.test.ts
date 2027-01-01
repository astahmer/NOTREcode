import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Scene } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { DEVICE_PANEL_KIND } from '../../../src/contracts/device-cockpit-panels.ts'
import type { DeviceId } from '../../../src/domain/device-values.ts'
import { androidAvd, iosPhone, iosTablet, pickerParams, readyState, sessionOf, targetParams } from '../../support/views/testing/device-fixtures.ts'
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
import { DeviceSetupDialog } from '../../../src/ui/device/device-setup.ts'
import { DeviceWorkspace, DeviceWorkspaceEvents } from '../../../src/ui/device/device-workspace.ts'

const scene = (params: Readonly<Record<string, string>> = pickerParams('thread-1'), instance = 'p17') =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(DevicePanel, {})

    s.resolve(ReadPanelConfig, DevicePanelMessage.CompletedReadPanelParams({ params, instance }))
    if (params['panelKey'] === undefined) {
      const threadId = params['threadId'] ?? ''
      const pinned =
        params['platform'] === undefined || params['deviceId'] === undefined
          ? pickerParams(threadId)
          : targetParams(threadId, params['platform'] === 'android' ? 'android' : 'ios', params['deviceId'])
      s.emitted(IslandEvents.ParamsChanged({ params: pinned }))
    }
    return s
  })

const pushed = (state: ReturnType<typeof readyState>) => DevicePanelMessage.StateReceived({ state })

const openCommand = (platform: 'ios' | 'android', deviceId: DeviceId, threadId = 'thread-1') => OpenPanelDevice.make({ threadId, platform, deviceId })

describe('DevicePanel scene', () => {
  it.effect('shows the finding state, then the grouped list with running devices first and physical devices never offered Power off', () =>
    Effect.gen(function* () {
      const s = yield* scene({ threadId: 'thread-1' })
      s.expect(HtmlLocator.role('status'))
        .toExist()
        .expect(Locator.attr('data-device-loading'))
        .toHaveText(/Finding devices…/)
        .expect(Locator.attr('aria-label', 'Step 1 of 2: open device'))
        .toExist()
        .expect(HtmlLocator.role('heading', { level: 1 }))
        .toHaveText('Device')

      s.subscription('device-panel-state', pushed(readyState()))
      s.expect(Locator.attr('data-device-group')).toExist()
      s.expect(Locator.attr('data-device-group', 'ios')).toHaveText(/iOS Simulators/)
      s.expect(Locator.attr('data-device-group', 'android')).toHaveText(/Android Devices/)
      s.expect(HtmlLocator.role('heading', { level: 2, name: 'iOS Simulators' })).toExist()
      s.expect(HtmlLocator.role('heading', { level: 2, name: 'Android Devices' })).toExist()
      s.expect(Locator.attr('data-device-row')).toHaveCount(5)
      s.expect(Locator.attr('data-device-group', 'ios')).toHaveText(
        /Device host · Fake iOS 1\.0 · Running.*Fake iPad mini.*Device host · Fake iOS 1\.0 · Stopped.*Fake iPhone Duo/,
      )
      s.expect(Locator.attr('data-device-group', 'android')).toHaveText(
        /Fake Android Phone.*Device host · Fake Android 1\.0 · Physical · Running.*Fake Pixel AVD.*Stopped/,
      )
      s.expect(HtmlLocator.role('button', { name: 'Power off Fake iPhone 17' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Power off Fake Android Phone' })).toBeAbsent()
      s.expect(HtmlLocator.role('button', { name: 'Open Fake iPhone 17' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Start Fake iPad mini' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Refresh devices' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Power off all devices' })).toExist()
    }),
  )

  it.effect('shows the setup child while devices are off and the empty, hub-failed and Android hint states when loaded', () =>
    Effect.gen(function* () {
      const setup = yield* scene()
      const disabled = readyState({
        revision: 1,
        service: { state: 'disabled', detail: null },
        devices: [],
        platforms: {
          ios: { available: false, reason: 'Devices are off.', listIncomplete: false },
          android: { available: false, reason: 'Devices are off.', listIncomplete: false },
        },
      })
      setup.subscription('device-panel-state', pushed(disabled))
      const setupChildren = Scene.children(setup.view, DeviceSetupDialog)
      expect(setupChildren).toHaveLength(1)
      expect(setupChildren[0]?.props).toMatchObject({ threadId: 'thread-1', state: disabled })
      setup.expect(Locator.attr('data-device-list')).toExist()

      const empty = yield* scene()
      empty.subscription('device-panel-state', pushed(readyState({ devices: [] })))
      empty.expect(Locator.attr('data-device-empty-view')).toHaveText(/No simulator or emulator found on this machine\./)
      empty
        .expect(Locator.attr('data-device-android-hint'))
        .toHaveText(/No Android virtual devices found\. Create one in Android Studio's Device Manager, then refresh\./)
      empty.expect(HtmlLocator.role('button', { name: 'Refresh devices' })).toExist()
      empty.expect(HtmlLocator.role('button', { name: 'Power off all devices' })).toBeAbsent()

      const failed = yield* scene()
      failed.subscription(
        'device-panel-state',
        pushed(
          readyState({
            revision: 1,
            service: { state: 'failed', detail: null },
            devices: [],
            platforms: { ios: { available: false, reason: null, listIncomplete: false }, android: { available: false, reason: null, listIncomplete: false } },
          }),
        ),
      )
      failed.expect(Locator.attr('data-device-empty-view')).toHaveText(/The device hub failed to start\./)
      failed.expect(Locator.attr('tabindex', '0')).toHaveText(/The device hub failed to start\./)
    }),
  )

  it.effect('shows unavailable platforms and an incomplete warning with Retry, Details and a dismissal that resets when the cause changes', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      const incomplete = readyState({
        revision: 1,
        devices: [readyState().devices[0]!],
        platforms: {
          ios: { available: true, reason: 'The device hub did not answer within 40 seconds.', listIncomplete: true },
          android: { available: false, reason: 'Android SDK was not found.', listIncomplete: false },
        },
      })
      s.subscription('device-panel-state', pushed(incomplete))
      s.expect(Locator.attr('data-device-warning')).toHaveText(/iOS list on this environment may be incomplete\./)
      s.expect(HtmlLocator.role('button', { name: 'Retry device discovery on this environment' })).toHaveAttribute('class', buttonClasses.ghostSm)
      s.expect(HtmlLocator.role('button', { name: 'Details' })).toHaveAttribute('class', buttonClasses.ghostSm)
      s.expect(Locator.attr('aria-label', 'Dismiss device warning for this environment')).toHaveAttribute('class', buttonClasses.ghostSm)
      s.expect(Locator.attr('data-device-unavailable', 'android')).toHaveText('Android devices are unavailable on this environment: Android SDK was not found.')
      s.expect(Locator.attr('data-device-android-hint')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Details' }))
        .expect(Locator.attr('data-device-warning-detail'))
        .toHaveText('The device hub did not answer within 40 seconds.')
      s.click(Locator.attr('aria-label', 'Dismiss device warning for this environment')).expect(Locator.attr('data-device-warning')).toBeAbsent()
      s.subscription(
        'device-panel-state',
        pushed({
          ...incomplete,
          revision: 2,
          platforms: { ...incomplete.platforms, ios: { available: true, reason: 'Another cause.', listIncomplete: true } },
        }),
      )
      s.expect(Locator.attr('data-device-warning')).toExist()
      s.click(HtmlLocator.role('button', { name: 'Retry device discovery on this environment' })).expectExact(RefreshDeviceState.make())
      s.expect(HtmlLocator.role('button', { name: 'Retry device discovery on this environment' })).toHaveText('Retrying…')
      s.resolve(RefreshDeviceState, DevicePanelMessage.Refreshed({ state: readyState({ revision: 3, devices: [readyState().devices[0]!] }) }))
      s.expect(Locator.attr('data-device-warning')).toBeAbsent()
    }),
  )

  it.effect('opens a device from the list with a spinner and disabled peers, emits the targeted panel, and shows a dismissible error when opening fails', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.subscription('device-panel-state', pushed(readyState()))
      s.click(HtmlLocator.role('button', { name: 'Open Fake iPhone 17' })).expectExact(openCommand('ios', iosPhone))
      s.expect(HtmlLocator.role('button', { name: 'Open Fake iPhone 17' })).toBeDisabled()
      s.expect(HtmlLocator.role('button', { name: 'Power off Fake iPhone 17' })).toBeDisabled()
      s.expect(HtmlLocator.role('button', { name: 'Start Fake iPad mini' })).toBeDisabled()
      s.expect(Locator.attr('data-device-spinner')).toExist()
      s.resolve(
        openCommand('ios', iosPhone),
        DevicePanelMessage.Opened({ platform: 'ios', deviceId: iosPhone, session: sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' }) }),
      ).emitted(
        IslandEvents.OpenPanel({
          kind: DEVICE_PANEL_KIND,
          params: targetParams('thread-1', 'ios', iosPhone),
          replace: true,
        }),
      )
      s.click(HtmlLocator.role('button', { name: 'Start Fake iPad mini' })).expectExact(openCommand('ios', iosTablet))
      s.resolve(
        openCommand('ios', iosTablet),
        DevicePanelMessage.FailedOpen({ platform: 'ios', deviceId: iosTablet, message: 'Device fake-ios-tablet failed to boot: no space left.' }),
      )
      s.expect(Locator.attr('data-device-notice', 'operation')).toHaveText(/Device fake-ios-tablet failed to boot: no space left\./)
      s.click(Locator.attr('aria-label', 'Dismiss device error')).expect(Locator.attr('data-device-notice', 'operation')).toBeAbsent()
    }),
  )

  it.effect('stops one virtual device and all virtual devices, with spinners, disabled peers and a dismissible stop error', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.subscription('device-panel-state', pushed(readyState()))
      s.click(HtmlLocator.role('button', { name: 'Power off Fake iPhone 17' })).expectExact(ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }))
      s.expect(HtmlLocator.role('button', { name: 'Power off Fake iPhone 17' })).toBeDisabled()
      s.resolve(
        ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }),
        DevicePanelMessage.FailedStop({ platform: 'ios', deviceId: iosPhone, message: 'Device shutdown failed: busy.' }),
      )
      s.expect(Locator.attr('data-device-notice', 'stop')).toHaveText(/Device shutdown failed: busy\./)
      s.click(Locator.attr('aria-label', 'Dismiss device error')).expect(Locator.attr('data-device-notice', 'stop')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Power off all devices' })).expectExact(ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }))
      s.expect(HtmlLocator.role('button', { name: 'Power off all devices' })).toBeDisabled()
      s.resolve(ShutdownPanelDevice.make({ platform: 'ios', deviceId: iosPhone }), DevicePanelMessage.Stopped({ platform: 'ios', deviceId: iosPhone }))
      s.expect(HtmlLocator.role('button', { name: 'Power off all devices' })).toBeDisabled(false)
    }),
  )

  it.effect('shows the booting banner on the list and a starting view in the targeted panel', () =>
    Effect.gen(function* () {
      const starting = { threadId: 'thread-1', deviceId: androidAvd, platform: 'android' as const, name: 'Fake Pixel AVD' }
      const state = readyState({ starting: [starting] })
      const list = yield* scene()
      list.subscription('device-panel-state', pushed(state))
      list.expect(Locator.attr('data-device-booting')).toHaveText('Starting Fake Pixel AVD… This can take a minute.')

      const target = yield* scene(targetParams('thread-1', 'android', androidAvd))
      target
        .subscription('device-panel-state', pushed(state))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake Pixel AVD' }))
        .expect(Locator.attr('data-device-loading'))
        .toHaveText(/Fake Pixel AVD.*Starting device…/)
        .expect(Locator.attr('aria-label', 'Step 1 of 2: open device'))
        .toExist()
    }),
  )

  it.effect('shows the live screen for the open device, leaves the controls column out, and falls back to the list when only its session ends', () =>
    Effect.gen(function* () {
      const s = yield* scene(targetParams('thread-1', 'ios', iosPhone))
      const open = readyState({
        revision: 1,
        sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })],
      })
      s.subscription('device-panel-state', pushed(open))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      s.expect(Locator.attr('data-device-screen')).toExist()
      s.expect(Locator.attr('data-device-screen-slot')).toBeAbsent()
      s.expect(Locator.attr('data-device-rail-slot')).toBeAbsent()
      s.expect(HtmlLocator.role('complementary', { name: 'Device controls' })).toBeAbsent()
      s.expect(Locator.attr('data-device-footer')).toBeAbsent()
      s.expect(HtmlLocator.role('heading', { level: 1 })).toHaveText('Fake iPhone 17')
      const workspace = Scene.children(s.view, DeviceWorkspace)
      expect(workspace).toHaveLength(1)
      expect(workspace[0]?.key).toBe('fake-ios-phone')
      expect(workspace[0]?.props).toMatchObject({
        threadId: 'thread-1',
        deviceId: 'fake-ios-phone',
        platform: 'ios',
        deviceName: 'Fake iPhone 17',
        deviceDescription: 'Device host · Fake iOS 1.0',
      })

      s.subscription('device-panel-state', pushed({ ...open, revision: 2, sessions: [] }))
      s.expect(Locator.attr('data-device-screen')).toBeAbsent()
      expect(Scene.children(s.view, DeviceWorkspace)).toHaveLength(0)
      s.expect(Locator.attr('data-device-list')).toExist()
      s.expect(Locator.attr('data-device-footer')).toExist()
    }),
  )

  it.effect('shows Opening device while a running device opens in its targeted panel, without emitting a second panel', () =>
    Effect.gen(function* () {
      const s = yield* scene(targetParams('thread-1', 'ios', iosPhone))
      s.subscription('device-panel-state', pushed(readyState())).emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
      s.click(HtmlLocator.role('button', { name: 'Open Fake iPhone 17' })).expectExact(openCommand('ios', iosPhone))
      s.expect(Locator.attr('data-device-loading')).toHaveText(/Fake iPhone 17.*Opening device…/)
      s.expect(Locator.attr('aria-label', 'Step 1 of 2: open device')).toExist()
      s.resolve(
        openCommand('ios', iosPhone),
        DevicePanelMessage.Opened({ platform: 'ios', deviceId: iosPhone, session: sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' }) }),
      )
      s.expect(Locator.attr('data-device-list')).toExist()
    }),
  )

  it.effect('maps the workspace close event to one panel close without a shutdown', () =>
    Effect.gen(function* () {
      const s = yield* scene(targetParams('thread-1', 'ios', iosPhone))
      const open = readyState({
        revision: 1,
        sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })],
      })
      s.subscription('device-panel-state', pushed(open))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      s.childEmit(DeviceWorkspace, 'fake-ios-phone', DeviceWorkspaceEvents.ClosePanelRequested()).expectExact(RestoreFocusBeforeClose.make())
      s.keepPending(RestoreFocusBeforeClose)
        .childEmit(DeviceWorkspace, 'fake-ios-phone', DeviceWorkspaceEvents.ClosePanelRequested())
        .expectExact(RestoreFocusBeforeClose.make())
      s.resolve(RestoreFocusBeforeClose, DevicePanelMessage.PanelCloseReady()).emitted(
        IslandEvents.RunCommand({ command: 'tab.close', input: { panel: 'p17' } }),
      )
    }),
  )

  it.effect('closes its own panel, keeping the message focus, when its device stops', () =>
    Effect.gen(function* () {
      const s = yield* scene(targetParams('thread-1', 'ios', iosPhone))
      const open = readyState({
        revision: 1,
        sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })],
      })
      s.subscription('device-panel-state', pushed(open))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      const stopped = readyState({
        revision: 2,
        devices: readyState().devices.map(device => (device.id === iosPhone ? { ...device, booted: false } : device)),
        sessions: [],
      })
      s.subscription('device-panel-state', pushed(stopped)).expectExact(RestoreFocusBeforeClose.make())
      s.resolve(RestoreFocusBeforeClose, DevicePanelMessage.PanelCloseReady()).emitted(
        IslandEvents.RunCommand({ command: 'tab.close', input: { panel: 'p17' } }),
      )
    }),
  )

  it.effect('keeps the live screen through two stream failures, then shows the error from the third until state returns', () =>
    Effect.gen(function* () {
      const s = yield* scene(targetParams('thread-1', 'ios', iosPhone))
      const open = readyState({
        revision: 1,
        sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })],
      })
      s.subscription('device-panel-state', pushed(open))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      s.subscription('device-panel-state', DevicePanelMessage.StateStreamFailed({ message: 'First drop.' })).expectExact(WaitBeforeReconnect.make())
      s.resolve(WaitBeforeReconnect, DevicePanelMessage.ReconnectWatch())
      s.expect(Locator.attr('data-device-screen')).toExist()
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.subscription('device-panel-state-1', DevicePanelMessage.StateStreamFailed({ message: 'Second drop.' })).expectExact(WaitBeforeReconnect.make())
      s.resolve(WaitBeforeReconnect, DevicePanelMessage.ReconnectWatch())
      s.expect(Locator.attr('data-device-screen')).toExist()
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.subscription('device-panel-state-2', DevicePanelMessage.StateStreamFailed({ message: 'Third drop.' })).expectExact(WaitBeforeReconnect.make())
      s.expect(Locator.attr('data-device-screen')).toBeAbsent()
      s.expect(HtmlLocator.role('alert')).toHaveText(/Third drop\./)
      s.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist()
      s.resolve(WaitBeforeReconnect, DevicePanelMessage.ReconnectWatch())
      expect(s.subscriptions).toEqual(['device-panel-state-3'])
      s.expect(HtmlLocator.role('alert')).toHaveText(/Third drop\./)
      s.subscription('device-panel-state-3', pushed({ ...open, revision: 2 }))
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.expect(Locator.attr('data-device-screen')).toExist()
      s.expect(Locator.attr('data-device-list')).toBeAbsent()
    }),
  )

  it.effect('keeps the live screen during a stream reconnect and only resubscribes after the wait', () =>
    Effect.gen(function* () {
      const s = yield* scene(targetParams('thread-1', 'ios', iosPhone))
      const open = readyState({
        revision: 1,
        sessions: [sessionOf({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios' })],
      })
      s.subscription('device-panel-state', pushed(open))
        .emitted(IslandEvents.TitleChanged({ title: 'Fake iPhone 17' }))
        .expectExact(DockFloatingDevice.make({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone }))
      s.resolve(DockFloatingDevice, DevicePanelMessage.Docked())
      s.expect(Locator.attr('data-device-screen')).toExist()
      s.subscription('device-panel-state', DevicePanelMessage.StateStreamFailed({ message: 'The connection dropped.' })).expectExact(WaitBeforeReconnect.make())
      s.expect(Locator.attr('data-device-screen')).toExist()
      s.expect(Locator.attr('data-device-load-error')).toBeAbsent()
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.resolve(WaitBeforeReconnect, DevicePanelMessage.ReconnectWatch())
      expect(s.subscriptions).toEqual(['device-panel-state-1'])
      s.expect(Locator.attr('data-device-screen')).toExist()
    }),
  )

  it.effect('shows a stream error with Retry and recovers through a fresh watch and refresh', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.subscription('device-panel-state', DevicePanelMessage.StateStreamFailed({ message: 'The connection dropped.' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/The connection dropped\./)
      s.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist()
      s.click(HtmlLocator.role('button', { name: 'Retry' }))
      expect(s.subscriptions).toEqual(['device-panel-state-1'])
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.expect(Locator.attr('data-device-loading')).toHaveText(/Finding devices…/)
      const idle = readyState({ revision: 1, service: { state: 'idle', detail: null }, devices: [] })
      s.subscription('device-panel-state-1', DevicePanelMessage.StateReceived({ state: idle })).expectExact(RefreshDeviceState.make())
      s.resolve(RefreshDeviceState, DevicePanelMessage.Refreshed({ state: readyState({ revision: 2 }) }))
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      s.expect(Locator.attr('data-device-list')).toExist()
    }),
  )

  it.effect('recovers to setup with no alert when Retry follows a stream failure with devices off', () =>
    Effect.gen(function* () {
      const s = yield* scene()
      s.subscription('device-panel-state', DevicePanelMessage.StateStreamFailed({ message: 'Devices are off.' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/Devices are off\./)
      s.click(HtmlLocator.role('button', { name: 'Retry' }))
      expect(s.pending).toHaveLength(0)
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      const disabled = readyState({
        revision: 0,
        service: { state: 'disabled', detail: null },
        devices: [],
        platforms: {
          ios: { available: false, reason: 'Devices are off.', listIncomplete: false },
          android: { available: false, reason: 'Devices are off.', listIncomplete: false },
        },
      })
      s.subscription('device-panel-state-1', DevicePanelMessage.StateReceived({ state: disabled }))
      expect(s.pending).toHaveLength(0)
      s.expect(HtmlLocator.role('alert')).toBeAbsent()
      expect(Scene.children(s.view, DeviceSetupDialog)).toHaveLength(1)
    }),
  )

  it.effect('keeps the setup child mounted for every service state so it can hide itself once setup is complete', () =>
    Effect.gen(function* () {
      const serviceStates = [
        { state: 'disabled' as const, detail: null },
        { state: 'idle' as const, detail: null },
        { state: 'installing' as const, detail: 'Installing device support…' },
        { state: 'starting' as const, detail: 'Starting device support…' },
        { state: 'ready' as const, detail: null },
        { state: 'failed' as const, detail: 'Device support could not start.' },
      ]
      for (const service of serviceStates) {
        const s = yield* scene()
        const state = readyState({
          revision: 1,
          service,
          devices: [],
          platforms: {
            ios: { available: service.state === 'ready', reason: null, listIncomplete: false },
            android: { available: false, reason: 'Android SDK was not found.', listIncomplete: false },
          },
        })
        const subscribed = s.subscription('device-panel-state', pushed(state))
        if (service.state === 'idle') {
          subscribed.expectExact(RefreshDeviceState.make())
        }
        const children = Scene.children(s.view, DeviceSetupDialog)
        expect(children).toHaveLength(1)
        expect(children[0]?.props).toMatchObject({ threadId: 'thread-1', state })
        if (service.state === 'idle') {
          subscribed.resolve(RefreshDeviceState, DevicePanelMessage.Refreshed({ state: readyState({ revision: 1, devices: [], platforms: state.platforms }) }))
        }
      }
    }),
  )

  it.effect('initialises with no thread as an empty panel rather than a device list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DevicePanel, {})
      s.resolve(ReadPanelConfig, DevicePanelMessage.CompletedReadPanelParams({ params: {}, instance: 'p17' }))
        .expect(Locator.attr('data-device-no-thread'))
        .toHaveText(/Open beside a thread.*thread header/)
      s.expect(Locator.attr('data-device-list')).toBeAbsent()
      expect(Scene.children(s.view, DeviceWorkspace)).toHaveLength(0)
      s.expect(HtmlLocator.role('menuitem', { name: 'Float device over chat' })).toBeAbsent()
    }),
  )
})
