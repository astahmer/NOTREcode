import { describe, expect, it } from '@effect/vitest'
import { deviceCockpitPluginId } from '../../../src/domain/device-cockpit-identity.ts'
import {
  decodeDeviceFloatingRequest,
  DEVICE_FLOATING_REQUEST_EVENT,
  emitDeviceFloatingRequest,
  listenDeviceFloatingRequests,
} from '../../../src/ui/device/device-floating-requests.ts'
import type { DeviceFloatingRequest } from '../../../src/ui/device/device-floating-requests.ts'

const floatRequest: DeviceFloatingRequest = {
  _tag: 'float',
  threadId: 'thread-1',
  platform: 'ios',
  deviceId: 'fake-ios-phone',
  name: 'Fake iPhone 17',
  version: 'Fake iOS 1.0',
}

const dockedRequest: DeviceFloatingRequest = {
  _tag: 'docked',
  threadId: 'thread-1',
  platform: 'ios',
  deviceId: 'fake-ios-phone',
}

describe('device floating requests', () => {
  it('names the window event from the plugin id and decodes only valid payloads', () => {
    expect(DEVICE_FLOATING_REQUEST_EVENT).toBe(`${deviceCockpitPluginId}/floating-request`)
    expect(decodeDeviceFloatingRequest(floatRequest)).toEqual(floatRequest)
    expect(decodeDeviceFloatingRequest(dockedRequest)).toEqual(dockedRequest)
    expect(decodeDeviceFloatingRequest({ _tag: 'float', threadId: 'thread-1' })).toBeNull()
    expect(decodeDeviceFloatingRequest({ _tag: 'other', threadId: 'thread-1', platform: 'ios', deviceId: 'x' })).toBeNull()
    expect(decodeDeviceFloatingRequest(null)).toBeNull()
  })

  it('delivers float and docked requests for its thread, ignores wrong payloads and other threads, and unsubscribes', () => {
    const target = new EventTarget()
    const received: Array<DeviceFloatingRequest> = []
    const stop = listenDeviceFloatingRequests('thread-1', request => received.push(request), target)
    emitDeviceFloatingRequest(floatRequest, target)
    target.dispatchEvent(new CustomEvent(DEVICE_FLOATING_REQUEST_EVENT, { detail: { _tag: 'float' } }))
    emitDeviceFloatingRequest({ ...dockedRequest, threadId: 'thread-2' }, target)
    emitDeviceFloatingRequest(dockedRequest, target)
    expect(received).toEqual([floatRequest, dockedRequest])
    stop()
    emitDeviceFloatingRequest(floatRequest, target)
    expect(received).toEqual([floatRequest, dockedRequest])
  })
})
