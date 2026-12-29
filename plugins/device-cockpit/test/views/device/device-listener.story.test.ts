import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Duration, Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { IslandEvents } from '@notrecode/web-plugin'
import { DEVICE_PANEL_KIND } from '../../../src/contracts/device-cockpit-panels.ts'
import { makeFakeDeviceService } from '../../support/fake-device-service.ts'
import { iosPhone, iosTablet, readyState, sessionOf, targetParams } from '../../support/views/testing/device-fixtures.ts'
import { ConfigureListener, DeviceListener, DeviceListenerMessage, ReadListenerSettings, WaitBeforeReconnect } from '../../../src/ui/device-listener.ts'

const agentSession = (deviceId: ReturnType<typeof sessionOf>['deviceId'], openedAs?: ReturnType<typeof sessionOf>['deviceId'], openedAt = 10) =>
  sessionOf({
    threadId: 'thread-1',
    deviceId,
    platform: 'ios',
    openedBy: 'agent',
    openedAt,
    ...(openedAs === undefined ? null : { openedAs }),
  })

const panelOpen = (threadId: string, platform: 'ios' | 'android', deviceId: string, threadLabel = threadId) =>
  IslandEvents.RunCommand({
    command: 'panel.open',
    input: {
      kind: DEVICE_PANEL_KIND,
      params: targetParams(threadLabel, platform, deviceId),
      background: true,
    },
  })

const mounted = () =>
  Effect.gen(function* () {
    const s = yield* Story.make(DeviceListener, {})

    return s.expectExact(ConfigureListener).resolve(ConfigureListener, DeviceListenerMessage.Configured({ threadId: 'thread-1' }))
  })

describe('DevicePanelListener story', () => {
  it.effect('takes the first state as a baseline and opens background panels for new agent sessions only when floating previews are off', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      expect(s.subscriptions).toEqual(['device-listener-state'])
      const existing = agentSession(iosPhone)
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: readyState({ sessions: [existing] }) }))
      expect(s.model.memory).toMatchObject({ baseline: true, known: ['ios:fake-ios-phone:10'] })
      expect(s.pending).toEqual([])
      expect(s.current.emitted).toEqual([])

      const next = agentSession(iosTablet)
      s.subscription(
        'device-listener-state',
        DeviceListenerMessage.ReceivedState({ state: readyState({ revision: 2, sessions: [existing, next] }) }),
      ).expectExact(ReadListenerSettings.make({ sessions: [next] }))
      s.resolve(
        ReadListenerSettings.make({ sessions: [next] }),
        DeviceListenerMessage.ListenerSettingsRead({ sessions: [next], autoShowFloating: false }),
      ).emitted(panelOpen('thread-1', 'ios', iosTablet))
      expect(s.model.memory.known).toEqual(['ios:fake-ios-phone:10', 'ios:fake-ios-tablet:10'])

      const third = agentSession(iosTablet, iosTablet, 11)
      s.subscription(
        'device-listener-state',
        DeviceListenerMessage.ReceivedState({ state: readyState({ revision: 3, sessions: [existing, next, third] }) }),
      ).expectExact(ReadListenerSettings.make({ sessions: [third] }))
      s.resolve(ReadListenerSettings.make({ sessions: [third] }), DeviceListenerMessage.ListenerSettingsRead({ sessions: [third], autoShowFloating: true }))
      expect(s.current.emitted).toEqual([])

      const person = sessionOf({ threadId: 'thread-1', deviceId: iosTablet, platform: 'ios', openedBy: 'person' })
      s.subscription(
        'device-listener-state',
        DeviceListenerMessage.ReceivedState({ state: readyState({ revision: 4, sessions: [existing, next, third, person] }) }),
      )
      expect(s.pending).toEqual([])
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('opens every new agent device in one state change and ignores settings failures', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: readyState({ sessions: [] }) }))
      const first = agentSession(iosPhone)
      const second = agentSession(iosTablet)
      s.subscription(
        'device-listener-state',
        DeviceListenerMessage.ReceivedState({ state: readyState({ revision: 2, sessions: [first, second] }) }),
      ).expectExact(ReadListenerSettings.make({ sessions: [first, second] }))
      s.resolve(
        ReadListenerSettings.make({ sessions: [first, second] }),
        DeviceListenerMessage.ListenerSettingsRead({ sessions: [first, second], autoShowFloating: false }),
      ).emitted(panelOpen('thread-1', 'ios', iosPhone), panelOpen('thread-1', 'ios', iosTablet))

      const third = agentSession(iosPhone, iosPhone, 11)
      s.subscription(
        'device-listener-state',
        DeviceListenerMessage.ReceivedState({ state: readyState({ revision: 3, sessions: [first, second, third] }) }),
      ).expectExact(ReadListenerSettings.make({ sessions: [third] }))
      s.resolve(ReadListenerSettings.make({ sessions: [third] }), DeviceListenerMessage.ListenerSettingsFailed())
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('does not open a panel again when the same agent opens an already open device', () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const s = yield* mounted()
      const base = yield* fake.state
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: base }))
      yield* fake.open({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone, openedBy: 'agent' })
      const opened = yield* fake.state
      const first = opened.sessions.find(session => session.threadId === 'thread-1' && session.deviceId === iosPhone)
      expect(first).toBeDefined()
      if (first === undefined) {
        return
      }
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: opened })).expectExact(
        ReadListenerSettings.make({ sessions: [first] }),
      )
      s.resolve(
        ReadListenerSettings.make({ sessions: [first] }),
        DeviceListenerMessage.ListenerSettingsRead({ sessions: [first], autoShowFloating: false }),
      ).emitted(panelOpen('thread-1', 'ios', iosPhone))
      yield* TestClock.adjust(Duration.millis(50))
      yield* fake.open({ threadId: 'thread-1', platform: 'ios', deviceId: iosPhone, openedBy: 'agent' })
      const reopened = yield* fake.state
      expect(reopened.sessions.find(session => session.threadId === 'thread-1' && session.deviceId === iosPhone)?.openedAt).toBe(first.openedAt)
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: reopened }))
      expect(s.pending).toEqual([])
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('shows a device when an agent opens a person device and when it opens a device quit outside the app', () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const threadId = 'thread-1'
      const s = yield* mounted()
      yield* fake.open({ threadId, platform: 'ios', deviceId: iosPhone, openedBy: 'person' })
      const personState = yield* fake.state
      const personSession = personState.sessions.find(session => session.threadId === threadId && session.deviceId === iosPhone)
      expect(personSession).toBeDefined()
      if (personSession === undefined) {
        return
      }
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: personState }))
      expect(s.pending).toEqual([])
      yield* TestClock.adjust(Duration.millis(50))
      yield* fake.open({ threadId, platform: 'ios', deviceId: iosPhone, openedBy: 'agent' })
      const personThenAgent = yield* fake.state
      const agentSession = personThenAgent.sessions.find(session => session.threadId === threadId && session.deviceId === iosPhone)
      expect(agentSession?.openedAt).not.toBe(personSession.openedAt)
      if (agentSession === undefined) {
        return
      }
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: personThenAgent })).expectExact(
        ReadListenerSettings.make({ sessions: [agentSession] }),
      )
      s.resolve(
        ReadListenerSettings.make({ sessions: [agentSession] }),
        DeviceListenerMessage.ListenerSettingsRead({ sessions: [agentSession], autoShowFloating: false }),
      ).emitted(panelOpen('thread-1', 'ios', iosPhone))

      yield* TestClock.adjust(Duration.millis(50))
      yield* fake.setDeviceBooted(iosPhone, false)
      const quitState = yield* fake.state
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: quitState }))
      expect(s.pending).toEqual([])
      yield* TestClock.adjust(Duration.millis(50))
      yield* fake.open({ threadId, platform: 'ios', deviceId: iosPhone, openedBy: 'agent' })
      const reopened = yield* fake.state
      const reopenedSession = reopened.sessions.find(session => session.threadId === threadId && session.deviceId === iosPhone)
      expect(reopenedSession?.openedAt).not.toBe(agentSession.openedAt)
      if (reopenedSession === undefined) {
        return
      }
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: reopened })).expectExact(
        ReadListenerSettings.make({ sessions: [reopenedSession] }),
      )
      s.resolve(
        ReadListenerSettings.make({ sessions: [reopenedSession] }),
        DeviceListenerMessage.ListenerSettingsRead({ sessions: [reopenedSession], autoShowFloating: false }),
      ).emitted(panelOpen('thread-1', 'ios', iosPhone))
    }),
  )

  it.effect('waits and resubscribes after a failed watch, keeping its baseline and seeing devices opened during the gap', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      const existing = agentSession(iosPhone)
      s.subscription('device-listener-state', DeviceListenerMessage.ReceivedState({ state: readyState({ sessions: [existing] }) }))
      expect(s.model).toMatchObject({
        memory: { baseline: true, known: ['ios:fake-ios-phone:10'] },
        watchEpoch: 0,
        reconnecting: false,
      })

      s.subscription('device-listener-state', DeviceListenerMessage.StateStreamFailed()).expectExact(WaitBeforeReconnect.make())
      expect(s.model).toMatchObject({
        reconnecting: true,
        memory: { baseline: true, known: ['ios:fake-ios-phone:10'] },
        watchEpoch: 0,
      })
      s.resolve(WaitBeforeReconnect, DeviceListenerMessage.ReconnectWatch())
      expect(s.model).toMatchObject({
        reconnecting: false,
        memory: { baseline: true, known: ['ios:fake-ios-phone:10'] },
        watchEpoch: 1,
      })
      expect(s.subscriptions).toEqual(['device-listener-state-1'])

      const openedDuringGap = agentSession(iosTablet)
      s.subscription(
        'device-listener-state-1',
        DeviceListenerMessage.ReceivedState({ state: readyState({ revision: 2, sessions: [existing, openedDuringGap] }) }),
      ).expectExact(ReadListenerSettings.make({ sessions: [openedDuringGap] }))
      s.resolve(
        ReadListenerSettings.make({ sessions: [openedDuringGap] }),
        DeviceListenerMessage.ListenerSettingsRead({ sessions: [openedDuringGap], autoShowFloating: false }),
      ).emitted(panelOpen('thread-1', 'ios', iosTablet))
    }),
  )

  it.effect('draws a hidden span and asks for no stream without a thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DeviceListener, {})
      s.resolve(ConfigureListener, DeviceListenerMessage.Configured({ threadId: '' }))
        .expect(Locator.attr('data-device-listener'))
        .toExist()
        .expect(Locator.attr('hidden'))
        .toExist()
      expect(s.subscriptions).toEqual([])
    }),
  )
})
