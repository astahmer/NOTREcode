import { describe, expect, it } from '@effect/vitest'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import { availabilityOf, initialDeviceWorkspaceModel, webglAvailableIn } from '../../../src/ui/device/device-workspace-model.ts'
import type { DeviceWorkspaceProps } from '../../../src/ui/device/device-workspace-types.ts'

const props: DeviceWorkspaceProps = {
  threadId: 'thread-1',
  deviceId: asDeviceId('fake-ios-phone'),
  platform: 'ios',
  deviceName: 'Fake iPhone 17',
}

const isDocument = (value: unknown): value is Document => typeof value === 'object' && value !== null

const live = (overrides: Partial<ReturnType<typeof initialDeviceWorkspaceModel>['live']> = {}) => ({
  ...initialDeviceWorkspaceModel().live,
  ...overrides,
})

describe('device workspace availability', () => {
  it('derives streaming, H.264, WebGL and visibility from the model and the live state', () => {
    const base = initialDeviceWorkspaceModel()
    expect(availabilityOf(base, props)).toMatchObject({
      streaming: false,
      hasH264: true,
      webglAvailable: true,
      visible: true,
    })

    const streaming = {
      ...base,
      live: live({ phase: 'streaming', hasPicture: true, media: 'h264', orientation: 'portrait' }),
    }
    expect(availabilityOf(streaming, props)).toMatchObject({
      streaming: true,
      hasH264: true,
      visible: true,
    })

    const jpeg = { ...streaming, live: { ...streaming.live, media: 'jpeg' as const } }
    expect(availabilityOf(jpeg, props)).toMatchObject({ streaming: true, hasH264: false })

    const connectingWithPicture = {
      ...base,
      live: live({ phase: 'connecting', hasPicture: true, media: 'h264' }),
    }
    expect(availabilityOf(connectingWithPicture, props).streaming).toBe(false)

    const losing = { ...streaming, live: { ...streaming.live, hasPicture: false } }
    expect(availabilityOf(losing, props).streaming).toBe(false)

    const hidden = { ...streaming, visible: false }
    expect(availabilityOf(hidden, props).visible).toBe(false)
    expect(availabilityOf(streaming, { ...props, visible: false }).visible).toBe(false)
    expect(availabilityOf(streaming, { ...props, visible: true }).visible).toBe(true)
    expect(availabilityOf({ ...streaming, webglLost: true }, props).webglAvailable).toBe(false)
    expect(availabilityOf(streaming, { ...props, webglAvailable: false }).webglAvailable).toBe(false)
  })

  it('tests WebGL once for a document and keeps that answer', () => {
    let calls = 0
    const supportedValue = {
      createElement: () => ({
        getContext: (kind: string) => {
          calls += 1
          return kind === 'webgl' ? {} : null
        },
      }),
    }
    if (!isDocument(supportedValue)) {
      throw new Error('Expected a document stand-in')
    }
    expect(webglAvailableIn(supportedValue)).toBe(true)
    expect(webglAvailableIn(supportedValue)).toBe(true)
    expect(calls).toBe(1)

    let brokenCalls = 0
    const brokenValue = {
      createElement: () => {
        brokenCalls += 1
        throw new Error('no canvas')
      },
    }
    if (!isDocument(brokenValue)) {
      throw new Error('Expected a document stand-in')
    }
    expect(webglAvailableIn(brokenValue)).toBe(false)
    expect(webglAvailableIn(brokenValue)).toBe(false)
    expect(brokenCalls).toBe(1)
    expect(webglAvailableIn(undefined)).toBe(true)
  })
})
