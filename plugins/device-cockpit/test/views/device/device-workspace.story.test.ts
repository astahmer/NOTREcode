import { Subscription } from '@effect/ui'
import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { DeviceDetail } from '../../../src/domain/device-detail.ts'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import {
  CaptureScreenshot,
  DeviceWorkspace,
  DeviceWorkspaceEvents,
  PowerOffDevice,
  ReadDeviceDetail,
  RunAction,
  WaitBeforeForegroundReconnect,
} from '../../../src/ui/device/device-workspace.ts'
import { DeviceWorkspaceMessage } from '../../../src/ui/device/device-workspace-message.ts'
import type { DeviceInputControl, DeviceWorkspaceProps } from '../../../src/ui/device/device-workspace-types.ts'
import { initialLiveScreenState } from '../../../src/ui/device/live-screen-state.ts'

const deviceId = asDeviceId('fake-ios-phone')
const props: DeviceWorkspaceProps = {
  threadId: 'thread-1',
  deviceId,
  platform: 'ios',
  deviceName: 'Fake iPhone 17',
}

const streamingState = (overrides: Partial<typeof initialLiveScreenState> = {}) => ({
  ...initialLiveScreenState,
  phase: 'streaming' as const,
  hasPicture: true,
  inputConnected: true,
  orientation: 'portrait' as const,
  media: 'h264' as const,
  ...overrides,
})

const detailOf = (overrides: Partial<DeviceDetail> = {}): DeviceDetail => ({
  deviceId,
  platform: 'ios',
  foregroundApp: 'com.fake.app',
  appearance: 'light',
  textSize: 'default',
  reduceMotion: false,
  increaseContrast: false,
  reduceTransparency: false,
  showBorders: false,
  voiceOver: false,
  networkEnabled: null,
  liquidGlass: 'clear',
  colorFilter: 'none',
  orientation: 'portrait',
  location: null,
  fold: { shape: null, stance: null, posture: null },
  ...overrides,
})

const subscriptionKey = (name: string) => Subscription.keyOf(name, ['thread-1', deviceId])

const started = (overrides: Partial<DeviceWorkspaceProps> = {}) =>
  Effect.gen(function* () {
    const story = yield* Story.make(DeviceWorkspace, { ...props, ...overrides })

    story.expectExact(ReadDeviceDetail.make({ threadId: 'thread-1', deviceId }))
    return story
  })

const isCanvas = (value: unknown): value is HTMLCanvasElement => typeof value === 'object' && value !== null

const fakeCanvas = (): HTMLCanvasElement => {
  const value = {}
  if (!isCanvas(value)) {
    throw new Error('Expected a canvas')
  }
  return value
}

const controlOf = () => {
  const buttons: Array<string> = []
  const touches: Array<unknown> = []
  let rotations = 0
  const control: DeviceInputControl = {
    sendTouch: events => {
      touches.push(...events)
    },
    sendButton: button => {
      buttons.push(button)
    },
    rotate: () => {
      rotations += 1
    },
    reconnect: () => {},
  }
  return { control, buttons, touches, rotations: () => rotations }
}

describe('DeviceWorkspace story', () => {
  it.effect('keeps the confirmed setting until the answer, ignores a second action while pending, and keeps it on failure', () =>
    Effect.gen(function* () {
      const story = yield* started()
      story.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      expect(story.model.detail?.appearance).toBe('light')

      const dark = { _tag: 'setAppearance', value: 'dark' } as const
      story.send(DeviceWorkspaceMessage.RequestedAction({ action: dark }))
      story.expectExact(RunAction.make({ threadId: 'thread-1', deviceId, action: dark }))
      expect(story.model.pendingAction).toBe('setAppearance')
      expect(story.model.detail?.appearance).toBe('light')

      story.send(DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setTextSize', value: 'large' } }))
      expect(story.model.pendingAction).toBe('setAppearance')
      expect(story.model.detail?.textSize).toBe('default')

      story.resolve(RunAction, DeviceWorkspaceMessage.FailedAction({ action: dark, message: 'The device refused.' }))
      expect(story.model.pendingAction).toBeNull()
      expect(story.model.actionError).toBe('The device refused.')
      expect(story.model.detail?.appearance).toBe('light')

      story.send(DeviceWorkspaceMessage.RequestedAction({ action: dark }))
      story.resolve(RunAction, DeviceWorkspaceMessage.CompletedAction({ action: dark, detail: detailOf({ appearance: 'dark' }) }))
      expect(story.model.pendingAction).toBeNull()
      expect(story.model.actionError).toBeNull()
      expect(story.model.detail?.appearance).toBe('dark')
    }),
  )

  it.effect('clears submit fields only on success, fills presets and resolves the permission app from the foreground', () =>
    Effect.gen(function* () {
      const story = yield* started()
      story.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      story.send(DeviceWorkspaceMessage.ForegroundRead({ appId: 'com.fake.foreground' }))
      expect(story.model.foregroundApp).toBe('com.fake.foreground')

      story.send(DeviceWorkspaceMessage.UpdatedOpenUrl({ value: ' https://example.test ' }))
      story.send(DeviceWorkspaceMessage.SubmittedOpenUrl())
      story.expectExact(RunAction.make({ threadId: 'thread-1', deviceId, action: { _tag: 'openUrl', url: 'https://example.test' } }))
      story.resolve(RunAction, DeviceWorkspaceMessage.FailedAction({ action: { _tag: 'openUrl', url: 'https://example.test' }, message: 'No browser.' }))
      expect(story.model.openUrl).toBe(' https://example.test ')

      story.send(DeviceWorkspaceMessage.SubmittedOpenUrl())
      story.resolve(RunAction, DeviceWorkspaceMessage.CompletedAction({ action: { _tag: 'openUrl', url: 'https://example.test' }, detail: detailOf() }))
      expect(story.model.openUrl).toBe('')

      story.send(DeviceWorkspaceMessage.PickedLocationPreset({ presetId: 'tokyo' }))
      expect(story.model.latitude).toBe('35.6762')
      expect(story.model.longitude).toBe('139.6503')
      story.expectExact(RunAction.make({ threadId: 'thread-1', deviceId, action: { _tag: 'setLocation', latitude: 35.6762, longitude: 139.6503 } }))
      story.resolve(
        RunAction,
        DeviceWorkspaceMessage.CompletedAction({
          action: { _tag: 'setLocation', latitude: 35.6762, longitude: 139.6503 },
          detail: detailOf({ location: { latitude: 35.6762, longitude: 139.6503 } }),
        }),
      )
      story.send(DeviceWorkspaceMessage.UpdatedLatitude({ value: '91' }))
      story.send(DeviceWorkspaceMessage.SubmittedLocation())
      expect(story.current.pending).toEqual([])

      story.send(DeviceWorkspaceMessage.UpdatedPermissionAppId({ value: '' }))
      story.send(DeviceWorkspaceMessage.SubmittedPermission({ decision: 'reset' }))
      story.expectExact(
        RunAction.make({
          threadId: 'thread-1',
          deviceId,
          action: { _tag: 'setPermission', appId: 'com.fake.foreground', permission: 'camera', decision: 'reset' },
        }),
      )
      story.resolve(
        RunAction,
        DeviceWorkspaceMessage.CompletedAction({
          action: { _tag: 'setPermission', appId: 'com.fake.foreground', permission: 'camera', decision: 'reset' },
          detail: detailOf(),
        }),
      )

      story.send(DeviceWorkspaceMessage.UpdatedPushText({ value: 'Hello there' }))
      story.send(DeviceWorkspaceMessage.SubmittedPush())
      story.expectExact(
        RunAction.make({
          threadId: 'thread-1',
          deviceId,
          action: { _tag: 'sendPush', appId: 'com.fake.foreground', payload: 'Hello there' },
        }),
      )
      story.resolve(
        RunAction,
        DeviceWorkspaceMessage.CompletedAction({
          action: { _tag: 'sendPush', appId: 'com.fake.foreground', payload: 'Hello there' },
          detail: detailOf(),
        }),
      )
      expect(story.model.pushText).toBe('')
    }),
  )

  it.effect('runs overlay and iOS event-log subscriptions only while they are on and visible', () =>
    Effect.gen(function* () {
      const story = yield* started()
      story.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      expect(story.subscriptions).toEqual([subscriptionKey('foreground')])

      story.send(DeviceWorkspaceMessage.ToggledOverlay())
      expect(story.model.overlayOn).toBe(true)
      expect(story.subscriptions).toContain(subscriptionKey('accessibility-overlay'))
      story.subscription(
        subscriptionKey('accessibility-overlay'),
        DeviceWorkspaceMessage.AccessibilityRead({
          snapshot: {
            screen: { width: 300, height: 650 },
            elements: [{ id: 'b', label: 'Fake button', role: 'button', value: null, enabled: true, frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } }],
          },
        }),
      )
      expect(story.model.accessibility?.elements).toHaveLength(1)
      expect(story.model.overlayReading).toBe(false)

      story.send(DeviceWorkspaceMessage.ToggledEventLog())
      expect(story.subscriptions).toContain(subscriptionKey('event-log'))
      story.subscription(subscriptionKey('event-log'), DeviceWorkspaceMessage.EventLogRead({ log: { entries: [{ at: 1000, summary: 'Launched' }] } }))
      expect(story.model.eventLogEntries).toEqual([{ at: 1000, summary: 'Launched' }])
      expect(story.model.eventLogLoading).toBe(false)

      story.send(DeviceWorkspaceMessage.ToggledOverlay())
      story.send(DeviceWorkspaceMessage.ToggledEventLog())
      expect(story.model.accessibility).toBeNull()
      expect(story.subscriptions).toEqual([subscriptionKey('foreground')])
    }),
  )

  it.effect('hands input events to the live control and keeps input off while control is null', () =>
    Effect.gen(function* () {
      const fake = controlOf()
      const story = yield* started({ control: fake.control })
      story.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      story.send(DeviceWorkspaceMessage.RequestedInput({ event: { _tag: 'button', button: 'home' } }))
      story.send(DeviceWorkspaceMessage.RequestedInput({ event: { _tag: 'rotate' } }))
      story.send(DeviceWorkspaceMessage.RequestedInput({ event: { _tag: 'pointer', action: 'begin', x: 0.25, y: 0.75 } }))
      expect(fake.buttons).toEqual(['home'])
      expect(fake.rotations()).toBe(1)
      expect(fake.touches).toEqual([{ _tag: 'pointer', action: 'begin', x: 0.25, y: 0.75 }])
      expect(story.current.pending).toEqual([])

      const off = yield* started({ control: null })
      off.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      off.send(DeviceWorkspaceMessage.RequestedInput({ event: { _tag: 'button', button: 'home' } }))
      expect(off.current.pending).toEqual([])
    }),
  )

  it.effect('captures a screenshot, powers off, calls close and float callbacks, and remembers fold errors', () =>
    Effect.gen(function* () {
      let floated = 0
      const story = yield* started({
        onFloat: () => {
          floated += 1
        },
      })
      story.resolve(
        ReadDeviceDetail,
        DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf({ fold: { shape: 'open', stance: 'laptop', posture: null } }) }),
      )

      story.send(DeviceWorkspaceMessage.LiveStateChanged({ state: streamingState() }))
      story.send(DeviceWorkspaceMessage.RequestedScreenshot())
      story.expectExact(CaptureScreenshot.make({ threadId: 'thread-1', deviceId, deviceName: 'Fake iPhone 17' }))
      expect(story.model.screenshotPending).toBe(true)
      story.resolve(CaptureScreenshot, DeviceWorkspaceMessage.CapturedScreenshot({ bytes: new Uint8Array([1, 2]), fileName: 'shot.png' }))
      expect(story.model.screenshotPending).toBe(false)
      expect(story.model.screenshot?.fileName).toBe('shot.png')

      story.send(DeviceWorkspaceMessage.ToggledMenu({ menu: 'more' }))
      expect(story.model.openMenu).toBe('more')
      story.send(DeviceWorkspaceMessage.ClickedFloat()).emitted(DeviceWorkspaceEvents.ClosePanelRequested())
      expect(floated).toBe(1)
      expect(story.model.openMenu).toBe('none')

      story.send(DeviceWorkspaceMessage.ToggledMenu({ menu: 'more' }))
      story.send(DeviceWorkspaceMessage.ClickedClosePanel()).emitted(DeviceWorkspaceEvents.ClosePanelRequested())
      expect(story.model.openMenu).toBe('none')

      story.send(DeviceWorkspaceMessage.RequestedPowerOff())
      story.expectExact(PowerOffDevice.make({ threadId: 'thread-1', deviceId }))
      expect(story.model.powerOffPending).toBe(true)
      story.resolve(PowerOffDevice, DeviceWorkspaceMessage.PoweredOff()).emitted(DeviceWorkspaceEvents.ClosePanelRequested())
      expect(story.model.powerOffPending).toBe(false)

      const fold = { _tag: 'setDuoFoldShape', shape: 'closed' } as const
      story.send(DeviceWorkspaceMessage.RequestedAction({ action: fold }))
      story.resolve(RunAction, DeviceWorkspaceMessage.FailedAction({ action: fold, message: 'The hinge refused.' }))
      expect(story.model.foldError).toBe('The hinge refused.')
      expect(story.model.actionError).toBe('The hinge refused.')
      expect(story.model.detail?.fold.shape).toBe('open')
    }),
  )

  it.effect('switches to 3D, restores from the live picture orientation first, and falls back to flat on a lost WebGL context', () =>
    Effect.gen(function* () {
      const fake = controlOf()
      const story = yield* started({
        control: fake.control,
        pictureSource: { canvas: fakeCanvas(), stream: 'h264', orientation: 'landscape_left' },
      })
      story.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf({ orientation: 'portrait' }) }))
      story.send(DeviceWorkspaceMessage.LiveStateChanged({ state: streamingState() }))
      expect(story.model.viewMode).toBe('flat')
      story.send(DeviceWorkspaceMessage.SelectedViewMode({ mode: '3d' }))
      expect(story.model.viewMode).toBe('3d')
      story.send(DeviceWorkspaceMessage.Restored3DView())
      expect(story.model.restoreSeq).toBe(1)
      expect(fake.rotations()).toBe(3)

      story.send(DeviceWorkspaceMessage.ToggledOverlay())
      expect(story.model.overlayOn).toBe(true)
      expect(story.model.viewMode).toBe('flat')
      story.send(DeviceWorkspaceMessage.SelectedViewMode({ mode: '3d' }))
      expect(story.model.viewMode).toBe('flat')
      story.send(DeviceWorkspaceMessage.ToggledOverlay())

      story.send(DeviceWorkspaceMessage.SelectedViewMode({ mode: '3d' }))
      expect(story.model.viewMode).toBe('3d')
      story.send(DeviceWorkspaceMessage.ThreeDContextLost())
      expect(story.model.webglLost).toBe(true)
      expect(story.model.viewMode).toBe('flat')
      story.send(DeviceWorkspaceMessage.SelectedViewMode({ mode: '3d' }))
      expect(story.model.viewMode).toBe('flat')
    }),
  )

  it.effect('opens the Duo in 3D by default and ignores hinge changes on ordinary devices', () =>
    Effect.gen(function* () {
      const duo = yield* Story.make(DeviceWorkspace, { ...props, deviceName: 'Fake iPhone Duo' })
      duo.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf({ orientation: 'portrait' }) }))
      expect(duo.model.viewMode).toBe('3d')
      const hinge = { _tag: 'setDuoFoldShape', shape: 'closed' } as const
      duo.send(DeviceWorkspaceMessage.ThreeDHinge({ shape: 'closed' }))
      duo.expectExact(RunAction.make({ threadId: 'thread-1', deviceId, action: hinge }))
      duo.resolve(
        RunAction,
        DeviceWorkspaceMessage.CompletedAction({ action: hinge, detail: detailOf({ fold: { shape: 'closed', stance: 'laptop', posture: null } }) }),
      )

      const other = yield* started()
      other.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      other.send(DeviceWorkspaceMessage.ThreeDHinge({ shape: 'open' }))
      expect(other.current.pending).toEqual([])
    }),
  )

  it.effect('clears boxes and shows a hint when accessibility fails, then clears the hint on the next good read', () =>
    Effect.gen(function* () {
      const story = yield* started()
      story.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      story.send(DeviceWorkspaceMessage.ToggledOverlay())
      const snapshot = {
        screen: { width: 300, height: 650 },
        elements: [{ id: 'b', label: 'Fake button', role: 'button', value: null, enabled: true, frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } }],
      }
      story.subscription(subscriptionKey('accessibility-overlay'), DeviceWorkspaceMessage.AccessibilityRead({ snapshot }))
      expect(story.model.accessibility?.elements).toHaveLength(1)
      expect(story.model.accessibilityError).toBeNull()

      story.subscription(subscriptionKey('accessibility-overlay'), DeviceWorkspaceMessage.AccessibilityFailed({ message: 'The overlay read failed.' }))
      expect(story.model.accessibility).toBeNull()
      expect(story.model.overlayReading).toBe(false)
      expect(story.model.accessibilityError).toBe('The overlay read failed.')

      story.subscription(subscriptionKey('accessibility-overlay'), DeviceWorkspaceMessage.AccessibilityRead({ snapshot }))
      expect(story.model.accessibility?.elements).toHaveLength(1)
      expect(story.model.accessibilityError).toBeNull()
    }),
  )

  it.effect('clears the foreground app, waits and restarts its watch after the stream ends, and hides reads while not visible', () =>
    Effect.gen(function* () {
      const story = yield* started()
      story.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      story.send(DeviceWorkspaceMessage.LiveStateChanged({ state: streamingState() }))
      expect(story.subscriptions).toEqual([subscriptionKey('foreground')])

      story.send(DeviceWorkspaceMessage.ForegroundRead({ appId: 'com.fake.app' }))
      expect(story.model.foregroundApp).toBe('com.fake.app')
      story.send(DeviceWorkspaceMessage.ForegroundStreamEnded())
      expect(story.model.foregroundApp).toBeNull()
      expect(story.subscriptions).toEqual([])
      story.expectExact(WaitBeforeForegroundReconnect.make())
      story.resolve(WaitBeforeForegroundReconnect, DeviceWorkspaceMessage.ForegroundReconnectWatch())
      expect(story.model.foregroundReconnecting).toBe(false)
      expect(story.subscriptions).toEqual([subscriptionKey('foreground-1')])
      story.subscription(subscriptionKey('foreground-1'), DeviceWorkspaceMessage.ForegroundRead({ appId: 'com.fake.again' }))
      expect(story.model.foregroundApp).toBe('com.fake.again')

      story.send(DeviceWorkspaceMessage.ToggledOverlay())
      story.send(DeviceWorkspaceMessage.ToggledEventLog())
      expect(story.subscriptions).toContain(subscriptionKey('accessibility-overlay'))
      expect(story.subscriptions).toContain(subscriptionKey('event-log'))
      story.send(DeviceWorkspaceMessage.VisibilityRead({ visible: false }))
      expect(story.model.visible).toBe(false)
      expect(story.subscriptions).toEqual([])
      story.send(DeviceWorkspaceMessage.VisibilityRead({ visible: true }))
      expect(story.model.visible).toBe(true)
      expect(story.subscriptions).toContain(subscriptionKey('foreground-1'))
      expect(story.subscriptions).toContain(subscriptionKey('accessibility-overlay'))
      expect(story.subscriptions).toContain(subscriptionKey('event-log'))
    }),
  )

  it.effect('updates only detail retry visibility from DetailVisibilityRead and never the panel visibility', () =>
    Effect.gen(function* () {
      const story = yield* started()
      story.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.FailedReadDetail({ message: 'The detail failed.' }))
      expect(story.model.visible).toBe(true)
      story.subscription(Subscription.keyOf('detail-visibility', true), DeviceWorkspaceMessage.DetailVisibilityRead({ visible: false }))
      expect(story.model.visible).toBe(true)
      expect(story.model.wasVisible).toBe(false)
      expect(story.model.retryRequested).toBe(false)
      story.subscription(Subscription.keyOf('detail-visibility', true), DeviceWorkspaceMessage.DetailVisibilityRead({ visible: true }))
      expect(story.model.visible).toBe(true)
      expect(story.model.wasVisible).toBe(true)
      expect(story.model.retryRequested).toBe(true)
    }),
  )

  it.effect('reads the detail again when a hidden panel becomes visible and when Tools opens without a detail', () =>
    Effect.gen(function* () {
      const hidden = yield* started({ visible: false })
      hidden.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.FailedReadDetail({ message: 'The detail failed.' }))
      expect(hidden.model.detailFailed).toBe('The detail failed.')
      expect(hidden.subscriptions).toContain(Subscription.keyOf('detail-visibility', false))
      hidden.props({ ...props, visible: true })
      expect(hidden.subscriptions).toContain(Subscription.keyOf('detail-visibility', true))
      hidden.subscription(Subscription.keyOf('detail-visibility', true), DeviceWorkspaceMessage.DetailVisibilityRead({ visible: true }))
      expect(hidden.subscriptions).toContain(Subscription.keyOf('detail-retry'))
      hidden.subscription(Subscription.keyOf('detail-retry'), DeviceWorkspaceMessage.RequestedRetryDetail())
      hidden.expectExact(ReadDeviceDetail.make({ threadId: 'thread-1', deviceId }))
      hidden.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      expect(hidden.model.detailFailed).toBeNull()

      const toggled = yield* started()
      toggled.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.FailedReadDetail({ message: 'The detail failed.' }))
      toggled.props({ ...props, visible: false })
      toggled.subscription(Subscription.keyOf('detail-visibility', false), DeviceWorkspaceMessage.DetailVisibilityRead({ visible: false }))
      toggled.props({ ...props, visible: true })
      toggled.subscription(Subscription.keyOf('detail-visibility', true), DeviceWorkspaceMessage.DetailVisibilityRead({ visible: true }))
      toggled.subscription(Subscription.keyOf('detail-retry'), DeviceWorkspaceMessage.RequestedRetryDetail())
      toggled.expectExact(ReadDeviceDetail.make({ threadId: 'thread-1', deviceId }))
      toggled.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))

      const tools = yield* started()
      tools.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.FailedReadDetail({ message: 'The detail failed.' }))
      tools.send(DeviceWorkspaceMessage.ToggledTools())
      expect(tools.model.toolsOpen).toBe(true)
      expect(tools.subscriptions).toContain(Subscription.keyOf('detail-retry'))
      tools.subscription(Subscription.keyOf('detail-retry'), DeviceWorkspaceMessage.RequestedRetryDetail())
      tools.expectExact(ReadDeviceDetail.make({ threadId: 'thread-1', deviceId }))
      expect(tools.model.detailReading).toBe(true)
      tools.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail: detailOf() }))
      expect(tools.model.detailFailed).toBeNull()
    }),
  )
})
