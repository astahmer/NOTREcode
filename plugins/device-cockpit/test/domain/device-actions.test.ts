import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { DeviceAction, actionSupportedOn, permissionLabel, permissionSupportedOn, toggleSettingSupportedOn } from '../../src/domain/device-actions.ts'

const decode = Schema.decodeUnknownSync(DeviceAction)

describe('device actions', () => {
  it('accepts every action shape and its bounds', () => {
    const actions = [
      { _tag: 'setAppearance', value: 'dark' },
      { _tag: 'setTextSize', value: 'extra-large' },
      { _tag: 'setToggle', setting: 'reduceMotion', value: true },
      { _tag: 'setLiquidGlass', value: 'tinted' },
      { _tag: 'setColorFilter', value: 'blue-yellow' },
      { _tag: 'setOrientation', value: 'landscape_left' },
      { _tag: 'setLocation', latitude: -90, longitude: 180 },
      { _tag: 'clearLocation' },
      { _tag: 'setPermission', appId: 'com.fake.app', permission: 'camera', decision: 'reset' },
      { _tag: 'openUrl', url: 'https://example.test/path?q=1' },
      { _tag: 'launchApp', appId: 'com.fake.app' },
      { _tag: 'terminateApp', appId: 'com.fake.app' },
      { _tag: 'sendPush', appId: 'com.fake.app', payload: 'Notification text' },
      { _tag: 'sendPush', appId: 'com.fake.app', payload: { aps: { alert: 'Notification text' } } },
      { _tag: 'shake' },
      { _tag: 'setDuoFoldShape', shape: 'closed' },
      { _tag: 'setDuoStance', stance: 'tent' },
      { _tag: 'setFoldPosture', posture: 'open' },
    ] as const
    for (const action of actions) {
      expect(decode(action)).toEqual(action)
    }
  })

  it('refuses out of bounds coordinates, empty trimmed ids and URLs, unknown permissions and array push payloads', () => {
    expect(() => decode({ _tag: 'setLocation', latitude: 90.01, longitude: 0 })).toThrow()
    expect(() => decode({ _tag: 'setLocation', latitude: 0, longitude: -180.01 })).toThrow()
    expect(() => decode({ _tag: 'openUrl', url: '   ' })).toThrow()
    expect(() => decode({ _tag: 'launchApp', appId: ' com.fake.app ' })).toThrow()
    expect(() => decode({ _tag: 'terminateApp', appId: '' })).toThrow()
    expect(() => decode({ _tag: 'setPermission', appId: '  ', permission: 'camera', decision: 'grant' })).toThrow()
    expect(() => decode({ _tag: 'setPermission', appId: 'app', permission: 'unknown', decision: 'grant' })).toThrow()
    expect(() => decode({ _tag: 'sendPush', appId: 'app', payload: ['not', 'an', 'object'] })).toThrow()
  })

  it('uses the platform support table for actions, toggles and permissions', () => {
    expect(actionSupportedOn('ios', decode({ _tag: 'setLiquidGlass', value: 'clear' }))).toBe(true)
    expect(actionSupportedOn('android', decode({ _tag: 'setLiquidGlass', value: 'clear' }))).toBe(false)
    expect(actionSupportedOn('ios', decode({ _tag: 'setOrientation', value: 'portrait' }))).toBe(false)
    expect(actionSupportedOn('android', decode({ _tag: 'setOrientation', value: 'portrait' }))).toBe(true)
    expect(actionSupportedOn('ios', decode({ _tag: 'sendPush', appId: 'app', payload: 'hi' }))).toBe(true)
    expect(actionSupportedOn('android', decode({ _tag: 'sendPush', appId: 'app', payload: 'hi' }))).toBe(false)
    expect(actionSupportedOn('ios', decode({ _tag: 'shake' }))).toBe(false)
    expect(actionSupportedOn('android', decode({ _tag: 'shake' }))).toBe(false)
    expect(actionSupportedOn('ios', decode({ _tag: 'setDuoFoldShape', shape: 'book' }))).toBe(true)
    expect(actionSupportedOn('android', decode({ _tag: 'setDuoFoldShape', shape: 'book' }))).toBe(false)
    expect(actionSupportedOn('android', decode({ _tag: 'setFoldPosture', posture: 'closed' }))).toBe(true)
    expect(actionSupportedOn('ios', decode({ _tag: 'setFoldPosture', posture: 'closed' }))).toBe(false)
    expect(toggleSettingSupportedOn('android', 'networkEnabled')).toBe(true)
    expect(toggleSettingSupportedOn('ios', 'networkEnabled')).toBe(false)
    expect(toggleSettingSupportedOn('ios', 'voiceOver')).toBe(true)
    expect(toggleSettingSupportedOn('android', 'voiceOver')).toBe(false)
    expect(permissionSupportedOn('ios', 'faceid')).toBe(true)
    expect(permissionSupportedOn('android', 'faceid')).toBe(false)
    expect(permissionSupportedOn('android', 'camera')).toBe(true)
    expect(permissionSupportedOn('ios', 'motion')).toBe(true)
    expect(permissionSupportedOn('android', 'motion')).toBe(true)
    expect(actionSupportedOn('android', decode({ _tag: 'setPermission', appId: 'app', permission: 'motion', decision: 'grant' }))).toBe(true)
    expect(actionSupportedOn('android', decode({ _tag: 'setToggle', setting: 'voiceOver', value: true }))).toBe(false)
    expect(actionSupportedOn('android', decode({ _tag: 'setPermission', appId: 'app', permission: 'reminders', decision: 'grant' }))).toBe(false)
    expect(permissionLabel('ios', 'motion')).toBe('Motion')
    expect(permissionLabel('android', 'motion')).toBe('Physical activity')
  })
})
