import { describe, expect, it } from '@effect/vitest'
import { deviceAutoShowKey, emptyDeviceAutoShowMemory, stepDeviceAutoShow } from '../../src/domain/device-auto-show.ts'
import type { DeviceAutoShowSession } from '../../src/domain/device-auto-show.ts'

const session = (deviceId: string, openedBy: 'person' | 'agent' = 'agent', openedAs?: string, openedAt = 1): DeviceAutoShowSession => ({
  platform: deviceId.startsWith('android') ? 'android' : 'ios',
  deviceId,
  openedBy,
  openedAt,
  ...(openedAs === undefined ? null : { openedAs }),
})

describe('device auto-show rule', () => {
  it('takes the first state as a baseline and never shows its existing sessions', () => {
    const result = stepDeviceAutoShow(emptyDeviceAutoShowMemory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone'), session('fake-ios-tablet', 'person')],
    })
    expect(result.show).toEqual([])
    expect(result.memory).toEqual({
      baseline: true,
      known: ['ios:fake-ios-phone:1', 'ios:fake-ios-tablet:1'],
      dismissed: [],
    })
  })

  it('shows new agent sessions only, and shows nothing for person-opened sessions', () => {
    const baseline = stepDeviceAutoShow(emptyDeviceAutoShowMemory, { _tag: 'State', sessions: [session('fake-ios-phone')] })
    const next = stepDeviceAutoShow(baseline.memory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone'), session('fake-ios-tablet'), session('fake-ios-duo', 'person')],
    })
    expect(next.show.map(item => item.deviceId)).toEqual(['fake-ios-tablet'])
    expect(next.memory.known).toEqual(['ios:fake-ios-phone:1', 'ios:fake-ios-tablet:1', 'ios:fake-ios-duo:1'])
  })

  it('shows a session that appeared during a connection gap, and keeps the baseline across it', () => {
    const baseline = stepDeviceAutoShow(emptyDeviceAutoShowMemory, { _tag: 'State', sessions: [] })
    const afterGap = stepDeviceAutoShow(baseline.memory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone')],
    })
    expect(afterGap.show.map(item => item.deviceId)).toEqual(['fake-ios-phone'])
    expect(afterGap.memory.baseline).toBe(true)
  })

  it('shows a device closed and opened again with a new openedAt between two states', () => {
    const baseline = stepDeviceAutoShow(emptyDeviceAutoShowMemory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone', 'agent', undefined, 10)],
    })
    const reopened = stepDeviceAutoShow(baseline.memory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone', 'agent', undefined, 20)],
    })
    expect(reopened.show.map(item => item.deviceId)).toEqual(['fake-ios-phone'])
    expect(reopened.memory.known).toEqual(['ios:fake-ios-phone:20'])
  })

  it('does not reopen a device the person closed, until the person opens it again', () => {
    const baseline = stepDeviceAutoShow(emptyDeviceAutoShowMemory, { _tag: 'State', sessions: [] })
    const opened = stepDeviceAutoShow(baseline.memory, { _tag: 'State', sessions: [session('fake-ios-phone')] })
    expect(opened.show).toHaveLength(1)
    const closed = stepDeviceAutoShow(opened.memory, { _tag: 'PersonClosed', key: deviceAutoShowKey(session('fake-ios-phone')) })
    expect(closed.memory.dismissed).toEqual(['ios:fake-ios-phone'])

    const reopenedByAgent = stepDeviceAutoShow(closed.memory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone', 'agent', undefined, 2)],
    })
    expect(reopenedByAgent.show).toEqual([])
    const again = stepDeviceAutoShow(reopenedByAgent.memory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone', 'agent', undefined, 2)],
    })
    expect(again.show).toEqual([])
    expect(again.memory.dismissed).toEqual(['ios:fake-ios-phone'])

    const personOpened = stepDeviceAutoShow(again.memory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone', 'person', undefined, 3)],
    })
    expect(personOpened.show).toEqual([])
    expect(personOpened.memory.dismissed).toEqual([])
    const personClosedSession = stepDeviceAutoShow(personOpened.memory, { _tag: 'State', sessions: [] })
    const agentOpenedAgain = stepDeviceAutoShow(personClosedSession.memory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone', 'agent', undefined, 4)],
    })
    expect(agentOpenedAgain.show.map(item => item.deviceId)).toEqual(['fake-ios-phone'])
  })

  it('matches a booted Android emulator to the AVD name it was opened as', () => {
    const avd = session('android:Fake Pixel AVD', 'agent', 'Fake Pixel AVD')
    const serial = session('android:emulator-5554', 'agent', 'Fake Pixel AVD', 2)
    expect(deviceAutoShowKey(avd)).toBe('android:Fake Pixel AVD')
    expect(deviceAutoShowKey(serial)).toBe('android:Fake Pixel AVD')
    const baseline = stepDeviceAutoShow(emptyDeviceAutoShowMemory, { _tag: 'State', sessions: [] })
    const dismissed = stepDeviceAutoShow(baseline.memory, { _tag: 'PersonClosed', key: deviceAutoShowKey(avd) })
    const reopened = stepDeviceAutoShow(dismissed.memory, { _tag: 'State', sessions: [serial] })
    expect(reopened.show).toEqual([])
  })

  it('returns every fresh agent session in one state change', () => {
    const baseline = stepDeviceAutoShow(emptyDeviceAutoShowMemory, { _tag: 'State', sessions: [] })
    const next = stepDeviceAutoShow(baseline.memory, {
      _tag: 'State',
      sessions: [session('fake-ios-phone'), session('fake-ios-tablet')],
    })
    expect(next.show.map(item => item.deviceId)).toEqual(['fake-ios-phone', 'fake-ios-tablet'])
  })
})
