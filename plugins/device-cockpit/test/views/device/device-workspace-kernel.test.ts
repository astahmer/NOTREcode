import { describe, expect, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { deviceCockpitAccessibilityRead } from '../../../src/contracts/operations/accessibility.ts'
import { deviceCockpitActionRun } from '../../../src/contracts/operations/action.ts'
import { deviceCockpitDetailRead } from '../../../src/contracts/operations/detail.ts'
import { deviceCockpitEventLogWatch } from '../../../src/contracts/operations/event-log.ts'
import { deviceCockpitForegroundWatch } from '../../../src/contracts/operations/foreground.ts'
import { deviceCockpitLiveInput } from '../../../src/contracts/operations/live-input.ts'
import { deviceCockpitScreenshot } from '../../../src/contracts/operations/screenshot.ts'
import { deviceCockpitClose, deviceCockpitOpen } from '../../../src/contracts/operations/sessions.ts'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import { invokeAs, streamAs } from '../../support/handler-kernel.ts'
import { personInvocation } from '../../support/test-invocations.ts'
import { deviceWorkspaceKernel } from '../../support/views/testing/device-workspace-kernel.ts'

const threadId = 'thread-1'
const deviceId = asDeviceId('fake-ios-phone')
const target = { threadId, deviceId }

const enabledAndOpen = () =>
  Effect.gen(function* () {
    const { service, kernel } = yield* deviceWorkspaceKernel
    yield* service.saveSettings({ useDevices: true })
    yield* service.refresh
    yield* invokeAs(kernel, personInvocation, deviceCockpitOpen, { threadId, deviceId, platform: 'ios' })

    return { service, kernel }
  })

describe('DeviceWorkspace operations over the fake kernel and fake device service', () => {
  it.effect('reads the detail, runs an action, sends input, saves a PNG screenshot and powers off', () =>
    Effect.gen(function* () {
      const { service, kernel } = yield* enabledAndOpen()

      const detail = yield* invokeAs(kernel, personInvocation, deviceCockpitDetailRead, target)
      expect(detail).toMatchObject({ deviceId, platform: 'ios', appearance: 'light', textSize: 'default' })

      const changed = yield* invokeAs(kernel, personInvocation, deviceCockpitActionRun, { ...target, action: { _tag: 'setAppearance', value: 'dark' } })
      expect(changed.appearance).toBe('dark')
      expect((yield* service.recordedActions).map(entry => entry.action)).toEqual([{ _tag: 'setAppearance', value: 'dark' }])

      const moved = yield* invokeAs(kernel, personInvocation, deviceCockpitActionRun, {
        ...target,
        action: { _tag: 'setLocation', latitude: 35.6762, longitude: 139.6503 },
      })
      expect(moved.location).toEqual({ latitude: 35.6762, longitude: 139.6503 })

      const ticket = yield* service.liveTicket({ ...target, media: 'h264' })
      const ack = yield* invokeAs(kernel, personInvocation, deviceCockpitLiveInput, {
        viewerId: ticket.viewerId,
        batchSeq: 1,
        events: [{ _tag: 'button', button: 'home' }],
      })
      expect(ack).toEqual({ batchSeq: 1 })
      expect((yield* service.recordedInputBatches).flatMap(batch => batch.events)).toEqual([{ _tag: 'button', button: 'home' }])

      const screenshot = yield* invokeAs(kernel, personInvocation, deviceCockpitScreenshot, target)
      expect(screenshot.length).toBeGreaterThan(0)
      expect(Array.from(screenshot.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47])

      const snapshot = yield* invokeAs(kernel, personInvocation, deviceCockpitAccessibilityRead, target)
      expect(snapshot.elements.length).toBeGreaterThan(0)
      const [foreground] = yield* Stream.runCollect(Stream.take(streamAs(kernel, personInvocation, deviceCockpitForegroundWatch, target), 1))
      expect(foreground).toEqual({ appId: null })
      const [log] = yield* Stream.runCollect(Stream.take(streamAs(kernel, personInvocation, deviceCockpitEventLogWatch, target), 1))
      expect(log?.entries.length).toBeGreaterThan(0)

      const closed = yield* invokeAs(kernel, personInvocation, deviceCockpitClose, { threadId, deviceId, shutdown: true })
      expect(closed).toEqual({ closedSessions: 1, poweredOff: true })
      const state = yield* service.state
      expect(state.sessions).toEqual([])
      expect(state.devices.find(device => device.id === deviceId)?.booted).toBe(false)
    }),
  )

  it.effect('keeps an unsupported action, a stale input batch and an unopened device as typed failures', () =>
    Effect.gen(function* () {
      const { kernel } = yield* enabledAndOpen()
      const unsupported = yield* Effect.flip(
        invokeAs(kernel, personInvocation, deviceCockpitActionRun, { ...target, action: { _tag: 'setOrientation', value: 'landscape_left' } }),
      )
      expect(unsupported._tag).toBe('DeviceActionUnavailable')

      const refused = yield* Effect.flip(invokeAs(kernel, personInvocation, deviceCockpitLiveInput, { viewerId: 'missing-viewer', batchSeq: 1, events: [] }))
      expect(refused._tag).toBe('LiveInputRefused')

      const notOpen = yield* Effect.flip(invokeAs(kernel, personInvocation, deviceCockpitDetailRead, { threadId: 'thread-2', deviceId }))
      expect(notOpen._tag).toBe('DeviceNotOpen')
      const detail = yield* invokeAs(kernel, personInvocation, deviceCockpitDetailRead, target)
      expect(detail.appearance).toBe('light')
    }),
  )
})
