import { describe, expect, it } from '@effect/vitest'
import { DEVICE_PANEL_PARAMS, buildDevicePanelParams, devicePanelKey } from '../../src/contracts/device-cockpit-panels.ts'

describe('device panel params', () => {
  it('declares the thread, optional target and composite panel key', () => {
    expect(DEVICE_PANEL_PARAMS).toEqual(['threadId', 'platform', 'deviceId', 'panelKey'])
  })

  it('builds one distinct key per thread and target with separate list and device prefixes', () => {
    const picker = buildDevicePanelParams({ threadId: 'thread-1' })
    const pickerOther = buildDevicePanelParams({ threadId: 'thread-2' })
    const ios = buildDevicePanelParams({ threadId: 'thread-1', platform: 'ios', deviceId: 'fake-ios-phone' })
    const iosOther = buildDevicePanelParams({ threadId: 'thread-2', platform: 'ios', deviceId: 'fake-ios-phone' })
    const android = buildDevicePanelParams({ threadId: 'thread-1', platform: 'android', deviceId: 'fake-ios-phone' })
    const namedPicker = buildDevicePanelParams({ threadId: 'thread-1', deviceId: 'picker' })
    expect(picker.panelKey).toBe('list:thread-1:all')
    expect(pickerOther.panelKey).not.toBe(picker.panelKey)
    expect(ios.panelKey).toBe('device:thread-1:ios:fake-ios-phone')
    expect(iosOther.panelKey).not.toBe(ios.panelKey)
    expect(android.panelKey).not.toBe(ios.panelKey)
    expect(namedPicker.panelKey).toBe('device:thread-1:all:picker')
    expect(namedPicker.panelKey).not.toBe(picker.panelKey)
    expect(devicePanelKey({ threadId: 'thread 1', platform: 'ios', deviceId: 'a:b' })).toBe('device:thread%201:ios:a%3Ab')
    expect(buildDevicePanelParams({ threadId: 't', platform: 'ios' })).toEqual({
      threadId: 't',
      panelKey: 'list:t:ios',
      platform: 'ios',
    })
  })
})
