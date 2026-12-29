import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Duration, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { DEVICE_PANEL_KIND } from '../../../src/contracts/device-cockpit-panels.ts'
import { deviceCockpitPluginId } from '../../../src/domain/device-cockpit-identity.ts'
import { emptyFloatingChoice, floatingAspect } from '../../../src/domain/device-floating-layout.ts'
import type { DeviceCockpitState, DeviceSession } from '../../../src/domain/device-state.ts'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import { makeFakeDeviceService } from '../../support/fake-device-service.ts'
import { mountRun } from '../../support/views/testing/mount-run.ts'
import { DeviceFloating, ReadFloatingParams, ReadFloatingSettings, WaitFloatingReconnect } from '../../../src/ui/device-floating.ts'
import { DeviceFloatingMessage } from '../../../src/ui/device/device-floating-message.ts'
import { claimFloatingDevicePanel, DeviceFloatingRequestsMount } from '../../../src/ui/device/device-floating-requests.ts'
import { readDeviceFloatingStore, resetDeviceFloatingStores, writeDeviceFloatingStore } from '../../../src/ui/device/device-floating-store.ts'

const floatingStorageKey = (threadId: string) => `${deviceCockpitPluginId}/floating/${threadId}`

const configured = (threadId: string) =>
  Effect.gen(function* () {
    const s = yield* Story.make(DeviceFloating, {})

    s.resolve(ReadFloatingParams, DeviceFloatingMessage.Configured({ threadId }))
    return s
  })

const threadSession = (state: DeviceCockpitState, threadId: string, deviceId: string): DeviceSession => {
  const session = state.sessions.find(candidate => candidate.threadId === threadId && candidate.deviceId === deviceId)
  if (session === undefined) {
    throw new Error(`Missing session for ${threadId} ${deviceId}`)
  }
  return session
}

const withPageWidth = <A, E, R>(width: number | undefined, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  // SAFETY: the page test sets window's innerWidth on globalThis for the run and restores what was there afterwards.
  const holder = globalThis as { innerWidth?: number }
  const previous = holder.innerWidth
  if (width === undefined) {
    delete holder.innerWidth
  } else {
    holder.innerWidth = width
  }
  return effect.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        if (previous === undefined) {
          delete holder.innerWidth
        } else {
          holder.innerWidth = previous
        }
      }),
    ),
  )
}

const shownFromState = (s: Story.Steps<typeof DeviceFloating>, state: DeviceCockpitState, threadId: string, deviceId: string) => {
  const session = threadSession(state, threadId, deviceId)
  const previousRequest = s.model.pendingSettingsRequest ?? s.model.settingsRequestId
  s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state }))
  s.resolve(
    ReadFloatingSettings,
    DeviceFloatingMessage.SettingsRead({ requestId: s.model.pendingSettingsRequest ?? previousRequest, sessions: [session], autoShowFloating: true }),
  )
  return session
}

describe('DeviceFloating story', () => {
  it.effect('takes the first state as a baseline, shows a new agent device when the setting is on, and places it at the lower right', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-1'
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const first = yield* fake.state
      const phone = threadSession(first, threadId, 'fake-ios-phone')
      const s = yield* configured(threadId)
      expect(s.subscriptions).toEqual(['device-floating-state'])
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      expect(s.model.memory.baseline).toBe(true)
      expect(s.model.memory.known).toEqual([`ios:fake-ios-phone:${phone.openedAt}`])
      expect(s.model.active).toBeNull()
      expect(s.pending).toEqual([])

      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-tablet'), openedBy: 'agent' })
      const second = yield* fake.state
      const tablet = threadSession(second, threadId, 'fake-ios-tablet')
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: second }))
      expect(s.pending).toHaveLength(1)
      expect(s.model.pendingSettingsRequest).toBe(1)
      s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 1, sessions: [tablet], autoShowFloating: true }))
      expect(s.model.active).toMatchObject({
        key: 'ios:fake-ios-tablet',
        platform: 'ios',
        deviceId: 'fake-ios-tablet',
        name: 'Demo iPad 1',
        version: 'Fake iOS 1.0',
        aspect: floatingAspect('ios'),
      })
      expect(s.model.rect).toBeNull()
      expect(s.model.measured).toBe(false)
      s.send(DeviceFloatingMessage.WindowBounds({ bounds: { left: 100, top: 50, width: 1000, height: 800 } }))
      expect(s.model.measured).toBe(true)
      expect(s.model.rect).toEqual({ left: 938, top: 513, width: 150, height: 325 })
      expect(s.pending).toEqual([])
    }),
  )

  it.effect('does nothing when the setting is off or the page is too narrow', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-2'
      const s = yield* configured(threadId)
      const first = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const second = yield* fake.state
      const phone = threadSession(second, threadId, 'fake-ios-phone')
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: second }))
      s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 1, sessions: [phone], autoShowFloating: false }))
      expect(s.model.active).toBeNull()
      expect(s.model.pendingSettingsRequest).toBeNull()

      const narrow = yield* withPageWidth(
        390,
        Effect.gen(function* () {
          const otherThread = 'thread-3'
          const scene = yield* configured(otherThread)
          const base = yield* fake.state
          scene.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: base }))
          yield* fake.open({ threadId: otherThread, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
          const next = yield* fake.state

          const session = threadSession(next, otherThread, 'fake-ios-phone')
          scene.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: next }))
          scene.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 1, sessions: [session], autoShowFloating: true }))
          return scene
        }),
      )
      expect(narrow.model.active).toBeNull()
    }),
  )

  it.effect('keeps current sessions and retries a failed settings read at the next state instead of losing the device', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-4'
      const s = yield* configured(threadId)
      const base = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: base }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const fresh = yield* fake.state
      const phone = threadSession(fresh, threadId, 'fake-ios-phone')
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: fresh }))
      expect(s.model.pendingSettingsRequest).toBe(1)
      s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsFailed({ requestId: 1 }))
      expect(s.model.pendingSettingsRequest).toBeNull()
      expect(s.model.retrySettings).toEqual([phone])
      expect(s.model.active).toBeNull()

      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: fresh }))
      expect(s.model.pendingSettingsRequest).toBe(2)
      s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 2, sessions: [phone], autoShowFloating: true }))
      expect(s.model.active?.key).toBe('ios:fake-ios-phone')
    }),
  )

  it.effect('drops a docked device while settings are loading and removes it from pending and retry sessions', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-16'
      const s = yield* configured(threadId)
      const base = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: base }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const fresh = yield* fake.state
      const phone = threadSession(fresh, threadId, 'fake-ios-phone')
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: fresh }))
      expect(s.model.pendingSettingsRequest).toBe(1)
      expect(s.model.settingsSessions).toEqual([phone])
      s.keepPending(ReadFloatingSettings)
      s.send(DeviceFloatingMessage.DockedRequested({ platform: 'ios', deviceId: 'fake-ios-phone' }))
      expect(s.model.settingsSessions).toEqual([])
      s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 1, sessions: [phone], autoShowFloating: true }))
      expect(s.model.active).toBeNull()
      expect(s.model.pendingSettingsRequest).toBeNull()

      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-tablet'), openedBy: 'agent' })
      const second = yield* fake.state
      const tablet = threadSession(second, threadId, 'fake-ios-tablet')
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: second }))
      expect(s.model.pendingSettingsRequest).toBe(2)
      s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsFailed({ requestId: 2 }))
      expect(s.model.retrySettings).toEqual([tablet])
      s.send(DeviceFloatingMessage.DockedRequested({ platform: 'ios', deviceId: 'fake-ios-tablet' }))
      expect(s.model.retrySettings).toEqual([])
      expect(s.model.active).toBeNull()
    }),
  )

  it.effect('remembers a docked device before its session arrives, does not auto-show it, and forgets it at session end or on a float request', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-17'
      const s = yield* configured(threadId)
      const base = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: base }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const opened = yield* fake.state
      s.send(DeviceFloatingMessage.DockedRequested({ platform: 'ios', deviceId: 'fake-ios-phone' }))
      expect(s.model.docked).toEqual(['ios:fake-ios-phone'])
      expect(readDeviceFloatingStore(threadId)).not.toHaveProperty('docked')
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: opened }))
      expect(s.pending).toEqual([])
      expect(s.model.active).toBeNull()
      expect(s.model.docked).toEqual(['ios:fake-ios-phone'])

      s.send(
        DeviceFloatingMessage.FloatingRequested({
          threadId,
          platform: 'ios',
          deviceId: 'fake-ios-phone',
          name: 'Demo iPhone 1',
          version: 'Fake iOS 1.0',
        }),
      )
      expect(s.model.active?.key).toBe('ios:fake-ios-phone')
      expect(s.model.docked).toEqual([])
      s.send(DeviceFloatingMessage.DockedRequested({ platform: 'ios', deviceId: 'fake-ios-phone' }))
      expect(s.model.active).toBeNull()
      expect(s.model.docked).toEqual(['ios:fake-ios-phone'])

      yield* fake.close({ threadId, deviceId: asDeviceId('fake-ios-phone') })
      const ended = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: ended }))
      expect(s.model.docked).toEqual([])
      yield* TestClock.adjust(Duration.millis(50))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const reopened = yield* fake.state
      const reopenedSession = threadSession(reopened, threadId, 'fake-ios-phone')
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: reopened }))
      const requestId = s.model.pendingSettingsRequest
      expect(requestId).not.toBeNull()
      s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: requestId ?? 0, sessions: [reopenedSession], autoShowFloating: true }))
      expect(s.model.active?.key).toBe('ios:fake-ios-phone')
    }),
  )

  it.effect('does not float a device already visible in the panel when an agent opens it', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-18'
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'person' })
      const personState = yield* fake.state
      const personSession = threadSession(personState, threadId, 'fake-ios-phone')
      const s = yield* configured(threadId)
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: personState }))
      s.send(DeviceFloatingMessage.DockedRequested({ platform: 'ios', deviceId: 'fake-ios-phone' }))
      yield* TestClock.adjust(Duration.millis(50))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const agentState = yield* fake.state
      const agentSession = threadSession(agentState, threadId, 'fake-ios-phone')
      expect(agentSession.openedAt).not.toBe(personSession.openedAt)
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: agentState }))
      expect(s.pending).toEqual([])
      expect(s.model.active).toBeNull()
    }),
  )

  it.effect('does not show a device that ended before the settings read answers', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-5'
      const s = yield* configured(threadId)
      const base = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: base }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const fresh = yield* fake.state
      const phone = threadSession(fresh, threadId, 'fake-ios-phone')
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: fresh }))
      s.keepPending(ReadFloatingSettings)
      yield* fake.close({ threadId, deviceId: asDeviceId('fake-ios-phone') })
      const ended = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: ended }))
      s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 1, sessions: [phone], autoShowFloating: true }))
      expect(s.model.active).toBeNull()
      expect(s.model.sessions).toEqual([])
    }),
  )

  it.effect('replaces one source with a newer one, inherits its stored place, forgets it at session end, and stays closed after the person closes it', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-6'
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const first = yield* fake.state
      const s = yield* configured(threadId)
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-tablet'), openedBy: 'agent' })
      const second = yield* fake.state
      shownFromState(s, second, threadId, 'fake-ios-tablet')
      s.send(DeviceFloatingMessage.WindowBounds({ bounds: { left: 0, top: 0, width: 1000, height: 800 } }))
      s.send(DeviceFloatingMessage.PillOpenChanged({ open: true }))
      expect(s.model.rect).toEqual({ left: 838, top: 463, width: 150, height: 325 })
      s.send(DeviceFloatingMessage.Resized({ rect: { left: 700, top: 300, width: 200, height: 433 } }))
      expect(s.model.rect).toMatchObject({ left: 700, top: 300, width: 200 })
      expect(s.model.choice).toEqual({ left: 700, top: 300, width: 200 })

      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-duo'), openedBy: 'agent' })
      const third = yield* fake.state
      shownFromState(s, third, threadId, 'fake-ios-duo')
      expect(s.model.active?.key).toBe('ios:fake-ios-duo')
      expect(s.model.rect).toMatchObject({ left: 700, top: 300, width: 200 })

      yield* fake.close({ threadId, deviceId: asDeviceId('fake-ios-duo') })
      const ended = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: ended }))
      expect(s.model.active).toBeNull()
      expect(s.model.rect).toBeNull()
      expect(s.model.choice).toEqual(emptyFloatingChoice)

      const reopened = yield* configured('thread-7')
      const empty = yield* fake.state
      reopened.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: empty }))
      yield* fake.open({ threadId: 'thread-7', platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const fresh = yield* fake.state
      shownFromState(reopened, fresh, 'thread-7', 'fake-ios-phone')
      expect(reopened.model.active?.key).toBe('ios:fake-ios-phone')
      reopened.send(DeviceFloatingMessage.WindowBounds({ bounds: { left: 0, top: 0, width: 1000, height: 800 } }))
      reopened.send(DeviceFloatingMessage.ClickedClose())
      expect(reopened.model.active).toBeNull()
      expect(reopened.model.rect).toBeNull()
      expect(reopened.model.choice).toEqual(emptyFloatingChoice)
      expect(reopened.model.memory.dismissed).toContain('ios:fake-ios-phone')
      expect(reopened.pending).toEqual([])

      yield* fake.close({ threadId: 'thread-7', deviceId: asDeviceId('fake-ios-phone') })
      const gone = yield* fake.state
      reopened.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: gone }))
      yield* fake.open({ threadId: 'thread-7', platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const reopenedByAgent = yield* fake.state
      reopened.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: reopenedByAgent }))
      expect(reopened.pending).toEqual([])
      expect(reopened.model.active).toBeNull()

      yield* fake.open({ threadId: 'thread-7', platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'person' })
      const personOpened = yield* fake.state
      reopened.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: personOpened }))
      expect(reopened.model.memory.dismissed).toEqual([])
      yield* fake.close({ threadId: 'thread-7', deviceId: asDeviceId('fake-ios-phone') })
      const personClosed = yield* fake.state
      reopened.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: personClosed }))
      yield* fake.open({ threadId: 'thread-7', platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const agentAgain = yield* fake.state
      const agentAgainSession = threadSession(agentAgain, 'thread-7', 'fake-ios-phone')
      reopened.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: agentAgain }))
      reopened.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 2, sessions: [agentAgainSession], autoShowFloating: true }))
      expect(reopened.model.active?.key).toBe('ios:fake-ios-phone')
    }),
  )

  it.effect('reshapes for the first picture and rotation, keeping the chosen width and the nearest corner', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-8'
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const first = yield* fake.state
      const s = yield* configured(threadId)
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-tablet'), openedBy: 'agent' })
      const second = yield* fake.state
      shownFromState(s, second, threadId, 'fake-ios-tablet')
      s.send(DeviceFloatingMessage.WindowBounds({ bounds: { left: 0, top: 0, width: 1000, height: 800 } }))
      expect(s.model.rect).toEqual({ left: 838, top: 463, width: 150, height: 325 })
      s.send(DeviceFloatingMessage.PictureShapeChanged({ aspect: 0.75 }))
      expect(s.model.active?.aspect).toBe(0.75)
      expect(s.model.rect).toEqual({ left: 748, top: 468, width: 240, height: 320 })
      expect(s.model.choice).toEqual(emptyFloatingChoice)

      s.send(DeviceFloatingMessage.Resized({ rect: { left: 600, top: 200, width: 200, height: 267 } }))
      s.send(DeviceFloatingMessage.PictureShapeChanged({ aspect: 650 / 300 }))
      expect(s.model.active?.aspect).toBe(650 / 300)
      expect(s.model.rect).toEqual({ left: 475, top: 200, width: 325, height: 150 })
      expect(s.model.choice).toEqual({ left: 475, top: 200, width: 200 })
    }),
  )

  it.effect('keeps chosen place and width across bounds changes while untouched windows stay lower-right', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-9'
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const first = yield* fake.state
      const s = yield* configured(threadId)
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-tablet'), openedBy: 'agent' })
      const second = yield* fake.state
      shownFromState(s, second, threadId, 'fake-ios-tablet')
      const wide = { left: 0, top: 0, width: 1000, height: 800 }
      const narrow = { left: 0, top: 0, width: 400, height: 400 }
      s.send(DeviceFloatingMessage.WindowBounds({ bounds: narrow }))
      expect(s.model.rect).toEqual({ left: 238, top: 63, width: 150, height: 325 })
      s.send(DeviceFloatingMessage.WindowBounds({ bounds: wide }))
      expect(s.model.rect).toEqual({ left: 838, top: 463, width: 150, height: 325 })

      s.send(DeviceFloatingMessage.Resized({ rect: { left: 300, top: 200, width: 250, height: 542 } }))
      s.send(DeviceFloatingMessage.WindowBounds({ bounds: narrow }))
      expect(s.model.rect?.width).toBeLessThan(250)
      expect(s.model.choice).toEqual({ left: 300, top: 200, width: 250 })
      s.send(DeviceFloatingMessage.WindowBounds({ bounds: wide }))
      expect(s.model.rect).toEqual({ left: 300, top: 200, width: 250, height: 542 })
    }),
  )

  it.effect('opens a closed float in the right panel and emits the device panel without closing the device', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-10'
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const first = yield* fake.state
      const s = yield* configured(threadId)
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      yield* fake.open({ threadId, platform: 'android', deviceId: asDeviceId('Demo Pixel AVD'), openedBy: 'agent' })
      const second = yield* fake.state
      shownFromState(s, second, threadId, 'emulator-5554')
      expect(s.model.active?.deviceId).toBe('Demo Pixel AVD')
      s.send(DeviceFloatingMessage.ClickedOpenInPanel()).emitted(
        IslandEvents.OpenPanel({
          kind: DEVICE_PANEL_KIND,
          params: {
            threadId,
            panelKey: `device:${threadId}:android:Demo%20Pixel%20AVD`,
            platform: 'android',
            deviceId: 'Demo Pixel AVD',
          },
          beside: true,
        }),
      )
      expect(s.model.active).toBeNull()
      expect(s.model.rect).toBeNull()
      expect(s.model.choice).toEqual(emptyFloatingChoice)
      expect(s.pending).toEqual([])
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('does not restore a stored float for another session and restores one for the same openedAt', () => {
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
    const hadStorage = Object.hasOwn(globalThis, 'sessionStorage')
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, writable: true, value: storage })
    return Effect.gen(function* () {
      try {
        resetDeviceFloatingStores()
        const fake = yield* makeFakeDeviceService()
        yield* fake.saveSettings({ useDevices: true })
        const firstThread = 'thread-restore-other'
        yield* fake.open({ threadId: firstThread, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
        const state = yield* fake.state
        const session = threadSession(state, firstThread, 'fake-ios-phone')
        const active = {
          key: 'ios:fake-ios-phone',
          threadId: firstThread,
          platform: 'ios' as const,
          deviceId: 'fake-ios-phone',
          openedAt: 10,
          name: 'Fake iPhone 17',
          version: 'Fake iOS 1.0',
          aspect: floatingAspect('ios'),
        }
        const choice = { left: 120, top: 80, width: 200 }
        writeDeviceFloatingStore(firstThread, { memory: { baseline: true, known: [], dismissed: [] }, active, choice })
        const rawOther = data.get(floatingStorageKey(firstThread))
        resetDeviceFloatingStores()
        if (rawOther !== undefined) {
          data.set(floatingStorageKey(firstThread), rawOther)
        }
        const other = yield* configured(firstThread)
        expect(other.model.active).toEqual(active)
        other.subscription(
          'device-floating-state',
          DeviceFloatingMessage.ReceivedState({
            state: { ...state, sessions: state.sessions.map(candidate => (candidate.threadId === firstThread ? { ...candidate, openedAt: 11 } : candidate)) },
          }),
        )
        expect(other.model.active).toBeNull()
        expect(other.model.choice).toEqual(emptyFloatingChoice)
        expect(data.has(floatingStorageKey(firstThread))).toBe(false)

        const sameThread = 'thread-restore-same'
        const sameActive = { ...active, threadId: sameThread }
        writeDeviceFloatingStore(sameThread, { memory: { baseline: true, known: [], dismissed: [] }, active: sameActive, choice })
        const rawSame = data.get(floatingStorageKey(sameThread))
        resetDeviceFloatingStores()
        if (rawSame !== undefined) {
          data.set(floatingStorageKey(sameThread), rawSame)
        }
        const same = yield* configured(sameThread)
        same.subscription(
          'device-floating-state',
          DeviceFloatingMessage.ReceivedState({
            state: { ...state, sessions: [{ ...session, threadId: sameThread, openedAt: 10 }] },
          }),
        )
        expect(same.model.active?.key).toBe('ios:fake-ios-phone')
        expect(same.model.choice).toEqual(choice)
        same.send(DeviceFloatingMessage.WindowBounds({ bounds: { left: 0, top: 0, width: 1000, height: 800 } }))
        expect(same.model.rect).toMatchObject({ left: 120, top: 80, width: 200 })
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

  it.effect('docks its float and opens its device in the panel when its thread is claimed', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-claim'
      const s = yield* configured(threadId)
      const first = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const second = yield* fake.state
      shownFromState(s, second, threadId, 'fake-ios-phone')
      // SAFETY: the test installs a Node EventTarget as globalThis.window for the event dispatch and restores it afterwards.
      const holder = globalThis as { window?: unknown }
      const hadWindow = Object.hasOwn(globalThis, 'window')
      const previousWindow = holder.window
      holder.window = new EventTarget()
      try {
        const args = { threadId, floating: true }
        const run = mountRun<typeof args, DeviceFloatingMessage, Record<string, never>>(DeviceFloatingRequestsMount(args))
        yield* Effect.forkScoped(
          run({}, args, Stream.never, message =>
            Effect.sync(() => {
              s.send(message)
            }),
          ),
        )
        yield* Effect.yieldNow
        expect(claimFloatingDevicePanel('thread-other')).toBe(false)
        expect(claimFloatingDevicePanel(threadId)).toBe(true)
        yield* Effect.yieldNow
        expect(s.model.active).toBeNull()
        s.emitted(
          IslandEvents.OpenPanel({
            kind: DEVICE_PANEL_KIND,
            params: {
              threadId,
              panelKey: `device:${threadId}:ios:fake-ios-phone`,
              platform: 'ios',
              deviceId: 'fake-ios-phone',
            },
            beside: true,
          }),
        )
        expect(s.current.emitted).toEqual([])
      } finally {
        if (hadWindow) {
          holder.window = previousWindow
        } else {
          delete holder.window
        }
      }
    }),
  )

  it.effect('resubscribes after a failed watch, keeps its baseline and shows a device opened during the gap', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-11'
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const first = yield* fake.state
      const s = yield* configured(threadId)
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      expect(s.model.memory.baseline).toBe(true)
      s.subscription('device-floating-state', DeviceFloatingMessage.StateStreamFailed())
      expect(s.pending).toHaveLength(1)
      expect(s.model.reconnecting).toBe(true)
      s.resolve(WaitFloatingReconnect, DeviceFloatingMessage.ReconnectWatch())
      expect(s.model.watchEpoch).toBe(1)
      expect(s.model.reconnecting).toBe(false)
      expect(s.subscriptions).toEqual(['device-floating-state-1'])
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-tablet'), openedBy: 'agent' })
      const second = yield* fake.state
      const tablet = threadSession(second, threadId, 'fake-ios-tablet')
      s.subscription('device-floating-state-1', DeviceFloatingMessage.ReceivedState({ state: second }))
      s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 1, sessions: [tablet], autoShowFloating: true }))
      expect(s.model.active?.key).toBe('ios:fake-ios-tablet')
    }),
  )

  it.effect('remembers chosen place and dismissal per thread in memory, but no thread keeps a second window', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-12'
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const first = yield* fake.state
      const s = yield* configured(threadId)
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-tablet'), openedBy: 'agent' })
      const second = yield* fake.state
      shownFromState(s, second, threadId, 'fake-ios-tablet')
      s.send(DeviceFloatingMessage.WindowBounds({ bounds: { left: 0, top: 0, width: 1000, height: 800 } }))
      s.send(DeviceFloatingMessage.Moved({ left: 100, top: 100 }))
      expect(s.model.rect).toMatchObject({ left: 100, top: 100 })
      expect(s.model.choice).toEqual({ left: 100, top: 100, width: null })

      const remounted = yield* configured(threadId)
      expect(remounted.model.active?.key).toBe('ios:fake-ios-tablet')
      expect(remounted.model.choice).toEqual({ left: 100, top: 100, width: null })
      expect(remounted.model.rect).toBeNull()
      remounted.send(DeviceFloatingMessage.WindowBounds({ bounds: { left: 0, top: 0, width: 1000, height: 800 } }))
      expect(remounted.model.rect).toMatchObject({ left: 100, top: 100, width: 150, height: 325 })
      expect(remounted.subscriptions).toEqual(['device-floating-state'])
    }),
  )

  it.effect(
    'receives float and docked requests: float clears dismissal and bypasses settings, docked closes without dismissal, and a person open stays until docked',
    () =>
      Effect.gen(function* () {
        resetDeviceFloatingStores()
        const fake = yield* makeFakeDeviceService()
        yield* fake.saveSettings({ useDevices: true })
        const threadId = 'thread-13'
        yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
        const first = yield* fake.state
        const s = yield* configured(threadId)
        s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
        yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-tablet'), openedBy: 'agent' })
        const second = yield* fake.state
        shownFromState(s, second, threadId, 'fake-ios-tablet')
        s.send(DeviceFloatingMessage.WindowBounds({ bounds: { left: 0, top: 0, width: 1000, height: 800 } }))
        s.send(DeviceFloatingMessage.ClickedClose())
        expect(s.model.memory.dismissed).toContain('ios:fake-ios-tablet')
        expect(s.model.active).toBeNull()

        s.send(
          DeviceFloatingMessage.FloatingRequested({
            threadId,
            platform: 'ios',
            deviceId: 'fake-ios-tablet',
            name: 'Demo iPad 1',
            version: 'Fake iOS 1.0',
          }),
        )
        expect(s.model.active?.key).toBe('ios:fake-ios-tablet')
        expect(s.model.memory.dismissed).toEqual([])
        expect(s.model.rect).toEqual({ left: 838, top: 463, width: 150, height: 325 })
        expect(s.pending).toEqual([])

        yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-tablet'), openedBy: 'person' })
        const personOpened = yield* fake.state
        s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: personOpened }))
        expect(s.model.active?.key).toBe('ios:fake-ios-tablet')

        s.send(DeviceFloatingMessage.DockedRequested({ platform: 'ios', deviceId: 'fake-ios-phone' }))
        expect(s.model.active?.key).toBe('ios:fake-ios-tablet')
        s.send(DeviceFloatingMessage.DockedRequested({ platform: 'ios', deviceId: 'fake-ios-tablet' }))
        expect(s.model.active).toBeNull()
        expect(s.model.memory.dismissed).toEqual([])

        s.send(
          DeviceFloatingMessage.FloatingRequested({
            threadId,
            platform: 'ios',
            deviceId: 'fake-ios-tablet',
            name: 'Demo iPad 1',
            version: 'Fake iOS 1.0',
          }),
        )
        expect(s.model.active?.key).toBe('ios:fake-ios-tablet')
        s.send(DeviceFloatingMessage.FloatingRequested({ threadId: 'thread-other', platform: 'ios', deviceId: 'x', name: '', version: '' }))
        expect(s.model.active?.key).toBe('ios:fake-ios-tablet')
      }),
  )

  it.effect('never shows a device for another thread', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-14'
      const s = yield* configured(threadId)
      const first = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: first }))
      yield* fake.open({ threadId: 'thread-15', platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
      const second = yield* fake.state
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: second }))
      expect(s.pending).toEqual([])
      expect(s.model.active).toBeNull()
    }),
  )
})
