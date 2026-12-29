import { Subscription } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Scene } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect, Schema } from 'effect'
import type { DeviceDetail } from '../../../src/domain/device-detail.ts'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import { ThreeDCanvasMount } from '../../../src/ui/device/device-3d-mount.ts'
import { DeviceWorkspace, DeviceWorkspaceEvents, ReadDeviceDetail, RunAction, liveBridgeCount } from '../../../src/ui/device/device-workspace.ts'
import { DeviceWorkspaceMessage } from '../../../src/ui/device/device-workspace-message.ts'
import type { DeviceInputControl, DeviceWorkspaceProps, PictureSource } from '../../../src/ui/device/device-workspace-types.ts'
import { WorkspaceVisibilityMount } from '../../../src/ui/device/device-workspace-visibility.ts'
import { LiveScreen, LiveScreenEvents } from '../../../src/ui/device/live-screen.ts'
import { initialLiveScreenState } from '../../../src/ui/device/live-screen-state.ts'

const selectProps = Schema.decodeUnknownSync(
  Schema.Struct({ label: Schema.String, value: Schema.String, options: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })) }),
)
const iosId = asDeviceId('fake-ios-phone')
const androidId = asDeviceId('emulator-5554')
const iosProps: DeviceWorkspaceProps = { threadId: 'thread-1', deviceId: iosId, platform: 'ios', deviceName: 'Fake iPhone 17' }
const androidProps: DeviceWorkspaceProps = { threadId: 'thread-1', deviceId: androidId, platform: 'android', deviceName: 'Fake Pixel AVD' }

const testControl = (): DeviceInputControl => ({
  sendTouch: () => {},
  sendButton: () => {},
  rotate: () => {},
  reconnect: () => {},
})

const detailOf = (platform: 'ios' | 'android', overrides: Partial<DeviceDetail> = {}): DeviceDetail => ({
  deviceId: platform === 'ios' ? iosId : androidId,
  platform,
  foregroundApp: 'com.fake.app',
  appearance: platform === 'ios' ? 'light' : 'dark',
  textSize: 'default',
  reduceMotion: false,
  increaseContrast: platform === 'ios' ? false : null,
  reduceTransparency: platform === 'ios' ? false : null,
  showBorders: platform === 'ios' ? false : null,
  voiceOver: platform === 'ios' ? false : null,
  networkEnabled: platform === 'ios' ? null : true,
  liquidGlass: platform === 'ios' ? 'clear' : null,
  colorFilter: platform === 'ios' ? 'none' : null,
  orientation: 'portrait',
  location: null,
  fold: platform === 'ios' ? { shape: null, stance: null, posture: null } : { shape: null, stance: null, posture: 'open' },
  ...overrides,
})

const streamingState = (overrides: Partial<typeof initialLiveScreenState> = {}) => ({
  ...initialLiveScreenState,
  phase: 'streaming' as const,
  hasPicture: true,
  inputConnected: true,
  orientation: 'portrait' as const,
  media: 'h264' as const,
  ...overrides,
})

const threeDArgs = (props: DeviceWorkspaceProps, detail: DeviceDetail, restoreSeq = 0) => ({
  deviceName: props.deviceName,
  platform: props.platform,
  orientation: props.pictureSource?.orientation ?? detail.orientation ?? 'portrait',
  restoreSeq,
  visible: props.visible !== false,
  pictureSource: props.pictureSource ?? null,
  control: props.control ?? null,
})

const isInputCallback = (value: unknown): value is (control: DeviceInputControl | null) => void => typeof value === 'function'
const isPictureCallback = (value: unknown): value is (source: PictureSource | null) => void => typeof value === 'function'
const isCanvas = (value: unknown): value is HTMLCanvasElement => typeof value === 'object' && value !== null

const loaded = (props: DeviceWorkspaceProps, detail: DeviceDetail) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(DeviceWorkspace, props)

    s.resolve(ReadDeviceDetail, DeviceWorkspaceMessage.CompletedReadDetail({ detail }))
    if (props.visible === undefined) {
      s.expectMount(WorkspaceVisibilityMount({}))
    }
    s.expect(HtmlLocator.role('heading', { level: 1 })).toBeAbsent()
    return s
  })

describe('DeviceWorkspace scene', () => {
  it.effect('shows the iOS rail in order with its menus and the Tools panel sections and labels', () =>
    Effect.gen(function* () {
      const s = yield* loaded(iosProps, detailOf('ios'))
      s.expect(HtmlLocator.role('complementary', { name: 'Device controls' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Home' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Rotate device' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Switch device to dark mode' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Device text size' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Device tools' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Save screenshot' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'More device actions' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Back' }))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: 'Recents' }))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'More device actions' }))
        .expect(HtmlLocator.role('menu', { name: 'More device actions' }))
        .toExist()
        .expect(HtmlLocator.role('menuitem', { name: 'Float device over chat' }))
        .toBeAbsent()
        .expect(HtmlLocator.role('menuitem', { name: 'Close device panel' }))
        .toExist()
        .expect(HtmlLocator.role('menuitem', { name: 'Power off device' }))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'More device actions' }))
        .expect(HtmlLocator.role('menu', { name: 'More device actions' }))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Device tools' }))
        .expect(Locator.attr('aria-label', 'Tools'))
        .toExist()
        .expect(Locator.text('Reading device settings…'))
        .toBeAbsent()
        .expect(HtmlLocator.role('heading', { level: 3, name: 'App' }))
        .toExist()
        .expect(HtmlLocator.role('heading', { level: 3, name: 'Simulator' }))
        .toExist()
        .expect(HtmlLocator.role('heading', { level: 3, name: 'Accessibility' }))
        .toExist()
        .expect(HtmlLocator.role('heading', { level: 3, name: 'Location' }))
        .toExist()
        .expect(HtmlLocator.role('heading', { level: 3, name: 'Permissions' }))
        .toExist()
        .expect(HtmlLocator.role('heading', { level: 3, name: 'Push notification' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Event log' }))
        .toExist()
        .expect(HtmlLocator.placeholder('Bundle ID to launch'))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Reset' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Clear' }))
        .toExist()
      const permission = () => selectProps(Scene.children(s.view, SelectField).find(child => child.key === 'Permission')?.props)
      expect(permission().label).toBe('Permission')
      const labels = permission().options.map(option => option.label)
      expect(labels).toContain('Face ID')
      expect(labels).not.toContain('Physical activity')
      s.childEmit(SelectField, 'Permission', SelectFieldEvents.Changed({ value: 'faceid' }))
      expect(permission().value).toBe('faceid')
    }),
  )

  it.effect('keeps the confirmed appearance pressed while pending and after a failure, then applies the answer', () =>
    Effect.gen(function* () {
      const s = yield* loaded(iosProps, detailOf('ios'))
      s.click(HtmlLocator.role('button', { name: 'Device tools' }))
        .expect(HtmlLocator.role('button', { name: 'Light' }))
        .toHaveAttribute('aria-pressed', 'true')
        .click(HtmlLocator.role('button', { name: 'Dark' }))
        .expectExact(RunAction)
        .expect(HtmlLocator.role('button', { name: 'Light' }))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(HtmlLocator.role('button', { name: 'Dark' }))
        .toHaveAttribute('aria-pressed', 'false')
        .expect(HtmlLocator.role('button', { name: 'Dark' }))
        .toBeDisabled()
        .resolve(RunAction, DeviceWorkspaceMessage.FailedAction({ action: { _tag: 'setAppearance', value: 'dark' }, message: 'The device refused.' }))
        .expect(Locator.text('The device refused.'))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Light' }))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(HtmlLocator.role('button', { name: 'Dark' }))
        .toHaveAttribute('aria-pressed', 'false')
        .click(HtmlLocator.role('button', { name: 'Dark' }))
        .resolve(
          RunAction,
          DeviceWorkspaceMessage.CompletedAction({ action: { _tag: 'setAppearance', value: 'dark' }, detail: detailOf('ios', { appearance: 'dark' }) }),
        )
        .expect(Locator.text('The device refused.'))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: 'Dark' }))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(HtmlLocator.role('button', { name: 'Switch device to light mode' }))
        .toExist()
    }),
  )

  it.effect('shows the Android rail, rotate and text-size radio menus, and the Android-only Tools panel pieces', () =>
    Effect.gen(function* () {
      const s = yield* loaded(androidProps, detailOf('android'))
      s.expect(HtmlLocator.role('button', { name: 'Home' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Back' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Recents' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Switch device to light mode' }))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Rotate device' }))
        .expect(HtmlLocator.role('menu', { name: 'Rotate device' }))
        .toExist()
        .expect(HtmlLocator.role('menuitem', { name: 'Portrait' }))
        .toExist()
        .expect(HtmlLocator.role('menuitem', { name: 'Landscape' }))
        .toExist()
        .click(HtmlLocator.role('menuitem', { name: 'Landscape' }))
        .expectExact(RunAction)
        .expect(HtmlLocator.role('menu', { name: 'Rotate device' }))
        .toBeAbsent()
        .resolve(
          RunAction,
          DeviceWorkspaceMessage.CompletedAction({
            action: { _tag: 'setOrientation', value: 'landscape_left' },
            detail: detailOf('android', { orientation: 'landscape_left' }),
          }),
        )
        .click(HtmlLocator.role('button', { name: 'Device text size' }))
        .expect(HtmlLocator.role('menu', { name: 'Device text size' }))
        .toExist()
        .expect(HtmlLocator.role('menuitemradio', { name: 'Default' }))
        .toHaveAttribute('aria-checked', 'true')
        .click(HtmlLocator.role('menuitemradio', { name: 'Large' }))
        .expectExact(RunAction)
        .resolve(
          RunAction,
          DeviceWorkspaceMessage.CompletedAction({ action: { _tag: 'setTextSize', value: 'large' }, detail: detailOf('android', { textSize: 'large' }) }),
        )
        .click(HtmlLocator.role('button', { name: 'Device tools' }))
        .expect(HtmlLocator.role('heading', { level: 3, name: 'Emulator' }))
        .toExist()
        .expect(HtmlLocator.placeholder('Package name to launch'))
        .toExist()
        .expect(Locator.text('Liquid Glass'))
        .toBeAbsent()
        .expect(Locator.text('Color filter'))
        .toBeAbsent()
        .expect(Locator.text('Push notification'))
        .toBeAbsent()
        .expect(Locator.text('Event log'))
        .toBeAbsent()
        .expect(HtmlLocator.role('switch', { name: 'Network' }))
        .toHaveAttribute('aria-checked', 'true')
        .expect(HtmlLocator.role('button', { name: 'Reset' }))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: 'Clear' }))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: 'Set' }))
        .toBeDisabled()
      const orientation = selectProps(Scene.children(s.view, SelectField).find(child => child.key === 'Orientation')?.props)
      expect(orientation.label).toBe('Orientation')
      expect(orientation.options).toContainEqual({ value: 'portrait', label: 'Portrait' })
      s.childEmit(SelectField, 'Orientation', SelectFieldEvents.Changed({ value: 'portrait' }))
        .expectExact(RunAction)
        .resolve(
          RunAction,
          DeviceWorkspaceMessage.CompletedAction({
            action: { _tag: 'setOrientation', value: 'portrait' },
            detail: detailOf('android', { orientation: 'portrait' }),
          }),
        )
    }),
  )

  it.effect('submits forms through the kernel, clears on success, and shows the floating overlay boxes', () =>
    Effect.gen(function* () {
      const s = yield* loaded(iosProps, detailOf('ios'))
      s.click(HtmlLocator.role('button', { name: 'Device tools' }))
        .type(HtmlLocator.label('Open URL'), 'https://example.test')
        .click(HtmlLocator.role('button', { name: 'Open' }))
        .expectExact(RunAction)
        .resolve(RunAction, DeviceWorkspaceMessage.CompletedAction({ action: { _tag: 'openUrl', url: 'https://example.test' }, detail: detailOf('ios') }))
        .expect(HtmlLocator.label('Open URL'))
        .toHaveValue('')
        .expect(Locator.attr('data-accessibility-overlay'))
        .toBeAbsent()
        .click(HtmlLocator.role('switch', { name: 'Overlay element frames' }))
        .subscription(
          Subscription.keyOf('accessibility-overlay', ['thread-1', iosId]),
          DeviceWorkspaceMessage.AccessibilityRead({
            snapshot: {
              screen: { width: 300, height: 650 },
              elements: [
                { id: 'title', label: 'Fake iOS title', role: 'text', value: null, enabled: true, frame: { x: 0.08, y: 0.12, width: 0.84, height: 0.08 } },
                { id: 'button', label: 'Fake button', role: 'button', value: null, enabled: true, frame: { x: 0.25, y: 0.5, width: 0.5, height: 0.1 } },
              ],
            },
          }),
        )
      const live = Scene.children(s.view, LiveScreen)
      expect(live).toHaveLength(1)
      expect(live[0]?.slots?.overlay).toBeDefined()
    }),
  )

  it.effect('shows Duo fold controls and Android fold controls, keeps the old value on a failed fold, and opens the event log', () =>
    Effect.gen(function* () {
      const duoProps: DeviceWorkspaceProps = { ...iosProps, deviceId: asDeviceId('fake-ios-duo'), deviceName: 'Fake iPhone Duo', control: testControl() }
      const duoDetail = detailOf('ios', { deviceId: asDeviceId('fake-ios-duo'), fold: { shape: 'open', stance: 'laptop', posture: null } })
      const s = yield* loaded(duoProps, duoDetail)
      s.expect(HtmlLocator.role('group', { name: 'iPhone Duo stands' }))
        .toExist()
        .expect(HtmlLocator.role('group', { name: 'Fold shape' }))
        .toExist()
        .expect(HtmlLocator.role('group', { name: 'Device stance' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Closed' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Open' }))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(HtmlLocator.role('button', { name: 'Laptop' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Laptop stand' }))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(HtmlLocator.role('button', { name: 'Tent stand' }))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Closed' }))
        .expectExact(RunAction)
        .resolve(RunAction, DeviceWorkspaceMessage.FailedAction({ action: { _tag: 'setDuoFoldShape', shape: 'closed' }, message: 'The hinge refused.' }))
        .expect(HtmlLocator.role('img', { name: 'The hinge refused.' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Open' }))
        .toHaveAttribute('aria-pressed', 'true')
        .click(HtmlLocator.role('button', { name: 'Device tools' }))
        .click(HtmlLocator.role('button', { name: 'Event log' }))
        .expect(HtmlLocator.role('button', { name: 'Event log' }))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(Locator.text('No events yet.'))
        .toExist()
        .subscription(
          Subscription.keyOf('event-log', ['thread-1', asDeviceId('fake-ios-duo')]),
          DeviceWorkspaceMessage.EventLogRead({ log: { entries: [{ at: 1000, summary: 'App launched' }] } }),
        )
        .expect(Locator.text('App launched'))
        .toExist()
        .expect(Locator.text('No events yet.'))
        .toBeAbsent()

      const android = yield* loaded({ ...androidProps, control: testControl() }, detailOf('android'))
      android
        .childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState() }))
        .expect(HtmlLocator.role('group', { name: 'Android fold controls' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Fold device' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Unfold device' }))
        .toHaveAttribute('aria-pressed', 'true')
        .click(HtmlLocator.role('button', { name: 'Fold device' }))
        .expectExact(RunAction)
        .resolve(RunAction, DeviceWorkspaceMessage.FailedAction({ action: { _tag: 'setFoldPosture', posture: 'closed' }, message: 'Fold command timed out.' }))
        .expect(HtmlLocator.role('img', { name: 'Fold command timed out.' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Unfold device' }))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('switches between the flat screen and the 3D view and shows each unavailable reason', () =>
    Effect.gen(function* () {
      const s = yield* loaded(iosProps, detailOf('ios'))
      expect(Scene.children(s.view, LiveScreen)).toHaveLength(1)
      expect(Scene.children(s.view, LiveScreen)[0]?.key).toBe('live-screen')
      s.childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState() }))
      s.expect(Locator.attr('data-live-hidden'))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: '3D view' }))
        .toHaveAttribute('aria-pressed', 'false')
        .expect(HtmlLocator.role('button', { name: 'Flat view' }))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(HtmlLocator.role('button', { name: 'Restore 3D view' }))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: '3D view' }))
        .expect(HtmlLocator.role('button', { name: '3D view' }))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(HtmlLocator.role('button', { name: 'Flat view' }))
        .toHaveAttribute('aria-pressed', 'false')
        .expect(
          HtmlLocator.role('application', {
            name: 'Interactive 3D device. Drag the screen to interact. Drag outside it or swipe with two fingers to turn.',
          }),
        )
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Restore 3D view' }))
        .toExist()
        .expectMount(ThreeDCanvasMount(threeDArgs(iosProps, detailOf('ios'))))
        .expect(Locator.attr('data-live-hidden'))
        .toExist()
      expect(Scene.children(s.view, LiveScreen)).toHaveLength(1)
      expect(Scene.children(s.view, LiveScreen)[0]?.key).toBe('live-screen')
      s.click(HtmlLocator.role('button', { name: 'Flat view' }))
        .expect(Locator.attr('data-live-hidden'))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: 'Restore 3D view' }))
        .toBeAbsent()
      expect(Scene.children(s.view, LiveScreen)).toHaveLength(1)
      expect(Scene.children(s.view, LiveScreen)[0]?.key).toBe('live-screen')

      const noH264 = yield* loaded(iosProps, detailOf('ios'))
      noH264
        .childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState({ media: 'jpeg' }) }))
        .expect(HtmlLocator.role('button', { name: '3D view' }))
        .toBeDisabled()
        .expect(HtmlLocator.role('group', { name: '3D requires the H.264 stream' }))
        .toExist()

      const noWebgl = yield* loaded({ ...iosProps, webglAvailable: false }, detailOf('ios'))
      noWebgl
        .childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState() }))
        .expect(HtmlLocator.role('button', { name: '3D view' }))
        .toBeDisabled()
        .expect(HtmlLocator.role('group', { name: '3D is unavailable on this browser' }))
        .toExist()

      const overlay = yield* loaded(iosProps, detailOf('ios'))
      overlay
        .childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState() }))
        .click(HtmlLocator.role('button', { name: '3D view' }))
        .expectMount(ThreeDCanvasMount(threeDArgs(iosProps, detailOf('ios'))))
        .click(HtmlLocator.role('button', { name: 'Device tools' }))
        .click(HtmlLocator.role('switch', { name: 'Overlay element frames' }))
        .expect(Locator.attr('data-live-hidden'))
        .toBeAbsent()
        .expect(HtmlLocator.role('group', { name: 'Turn off accessibility frames to use 3D' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: '3D view' }))
        .toBeDisabled()
    }),
  )

  it.effect('keeps the 3D canvas through a reconnect that still has a picture while the rail keeps its streaming rule', () =>
    Effect.gen(function* () {
      const s = yield* loaded(iosProps, detailOf('ios'))
      s.childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState() }))
        .click(HtmlLocator.role('button', { name: '3D view' }))
        .expectMount(ThreeDCanvasMount(threeDArgs(iosProps, detailOf('ios'))))
      s.childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState({ phase: 'connecting', hasPicture: true }) }))
      s.expect(
        HtmlLocator.role('application', {
          name: 'Interactive 3D device. Drag the screen to interact. Drag outside it or swipe with two fingers to turn.',
        }),
      )
        .toExist()
        .expect(Locator.attr('data-live-hidden'))
        .toExist()
        .expect(HtmlLocator.role('button', { name: '3D view' }))
        .toBeDisabled()
        .expect(HtmlLocator.role('button', { name: 'Flat view' }))
        .toBeDisabled()
      s.childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState() }))
      s.expect(HtmlLocator.role('button', { name: '3D view' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Flat view' }))
        .toBeDisabled(false)
    }),
  )

  it.effect('opens the Duo in 3D mode but shows the flat live layer until a picture arrives, then shows 3D and returns to flat on an error', () =>
    Effect.gen(function* () {
      const duoProps: DeviceWorkspaceProps = { ...iosProps, deviceId: asDeviceId('fake-ios-duo'), deviceName: 'Fake iPhone Duo' }
      const duoDetail = detailOf('ios', { deviceId: asDeviceId('fake-ios-duo'), fold: { shape: 'open', stance: 'laptop', posture: null } })
      const s = yield* loaded(duoProps, duoDetail)
      s.expect(HtmlLocator.role('button', { name: '3D view' }))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(
          HtmlLocator.role('application', {
            name: 'Interactive 3D iPhone Duo. Drag the screen to interact. Drag outside it or swipe with two fingers to turn. Pinch over the device to open or close its hinge.',
          }),
        )
        .toBeAbsent()
        .expect(Locator.attr('data-live-hidden'))
        .toBeAbsent()
        .expect(Locator.attr('inert'))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: 'Restore 3D view' }))
        .toExist()
        .childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState() }))
        .expect(
          HtmlLocator.role('application', {
            name: 'Interactive 3D iPhone Duo. Drag the screen to interact. Drag outside it or swipe with two fingers to turn. Pinch over the device to open or close its hinge.',
          }),
        )
        .toExist()
        .expectMount(ThreeDCanvasMount(threeDArgs(duoProps, duoDetail)))
        .expect(Locator.attr('data-live-hidden'))
        .toExist()
        .childEmit(
          LiveScreen,
          'live-screen',
          LiveScreenEvents.Changed({
            state: streamingState({
              phase: 'error',
              hasPicture: false,
              error: 'No video received from the device. Reconnect to try again.',
              orientation: null,
              media: null,
            }),
          }),
        )
        .expect(
          HtmlLocator.role('application', {
            name: 'Interactive 3D iPhone Duo. Drag the screen to interact. Drag outside it or swipe with two fingers to turn. Pinch over the device to open or close its hinge.',
          }),
        )
        .toBeAbsent()
        .expect(Locator.attr('data-live-hidden'))
        .toBeAbsent()
        .expect(Locator.attr('inert'))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: '3D view' }))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )
  it.effect('uses the live control as the only input path and disables input when it is null', () =>
    Effect.gen(function* () {
      const fake = testControl()
      const sent: Array<string> = []
      const control: DeviceInputControl = {
        ...fake,
        sendButton: button => {
          sent.push(button)
        },
      }
      const on = yield* loaded({ ...iosProps, control }, detailOf('ios'))
      on.expect(HtmlLocator.role('button', { name: 'Home' }))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Home' }))
      expect(sent).toEqual(['home'])

      const off = yield* loaded({ ...iosProps, control: null }, detailOf('ios'))
      off.expect(HtmlLocator.role('button', { name: 'Home' })).toBeDisabled()
      off.expect(HtmlLocator.role('button', { name: 'Rotate device' })).toBeDisabled()
    }),
  )

  it.effect('closes a menu with Escape or an outside press and returns focus to its trigger', () =>
    Effect.gen(function* () {
      const s = yield* loaded(androidProps, detailOf('android'))
      s.click(HtmlLocator.role('button', { name: 'Rotate device' }))
        .expect(HtmlLocator.role('menu', { name: 'Rotate device' }))
        .toExist()
        .expect(Locator.attr('data-menu-backdrop'))
        .toExist()
        .fireDocument('keydown', { key: 'Escape' })
        .expect(HtmlLocator.role('menu', { name: 'Rotate device' }))
        .toBeAbsent()
        .expect(Locator.attr('data-menu-backdrop'))
        .toBeAbsent()
        .expectHas(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })

      s.click(HtmlLocator.role('button', { name: 'Device text size' }))
        .expect(HtmlLocator.role('menu', { name: 'Device text size' }))
        .toExist()
        .click(Locator.attr('data-menu-backdrop'))
        .expect(HtmlLocator.role('menu', { name: 'Device text size' }))
        .toBeAbsent()
        .expectHas(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })

      s.click(HtmlLocator.role('button', { name: 'More device actions' }))
        .expect(HtmlLocator.role('menu', { name: 'More device actions' }))
        .toExist()
        .click(Locator.attr('data-menu-backdrop'))
        .expect(HtmlLocator.role('menu', { name: 'More device actions' }))
        .toBeAbsent()
        .expectHas(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('shows Float device over chat only when the workspace has a float action', () =>
    Effect.gen(function* () {
      const floating = yield* loaded({ ...iosProps, onFloat: () => {} }, detailOf('ios'))
      floating
        .click(HtmlLocator.role('button', { name: 'More device actions' }))
        .expect(HtmlLocator.role('menuitem', { name: 'Float device over chat' }))
        .toExist()
    }),
  )

  it.effect('keeps the 3D mount stopped while the panel is not visible', () =>
    Effect.gen(function* () {
      const duoProps: DeviceWorkspaceProps = {
        ...iosProps,
        deviceId: asDeviceId('fake-ios-duo'),
        deviceName: 'Fake iPhone Duo',
        visible: false,
      }
      const s = yield* loaded(duoProps, detailOf('ios', { deviceId: asDeviceId('fake-ios-duo'), fold: { shape: 'open', stance: 'laptop', posture: null } }))
      s.childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState() })).expectMount(
        ThreeDCanvasMount(threeDArgs(duoProps, detailOf('ios', { deviceId: asDeviceId('fake-ios-duo') }))),
      )
    }),
  )

  it.effect('shows accessibility failures as a hint under Overlay element frames and clears old boxes', () =>
    Effect.gen(function* () {
      const s = yield* loaded(iosProps, detailOf('ios'))
      s.click(HtmlLocator.role('button', { name: 'Device tools' }))
        .click(HtmlLocator.role('switch', { name: 'Overlay element frames' }))
        .subscription(
          Subscription.keyOf('accessibility-overlay', ['thread-1', iosId]),
          DeviceWorkspaceMessage.AccessibilityRead({
            snapshot: {
              screen: { width: 300, height: 650 },
              elements: [{ id: 'b', label: 'Fake button', role: 'button', value: null, enabled: true, frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } }],
            },
          }),
        )
        .expect(Locator.attr('data-accessibility-overlay'))
        .toExist()
        .subscription(
          Subscription.keyOf('accessibility-overlay', ['thread-1', iosId]),
          DeviceWorkspaceMessage.AccessibilityFailed({ message: 'The accessibility read failed.' }),
        )
        .expect(Locator.attr('data-accessibility-overlay'))
        .toBeAbsent()
        .expect(Locator.text('The accessibility read failed.'))
        .toExist()
        .subscription(
          Subscription.keyOf('accessibility-overlay', ['thread-1', iosId]),
          DeviceWorkspaceMessage.AccessibilityRead({
            snapshot: {
              screen: { width: 300, height: 650 },
              elements: [{ id: 'c', label: 'Fake title', role: 'text', value: null, enabled: true, frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } }],
            },
          }),
        )
        .expect(Locator.attr('data-accessibility-overlay'))
        .toExist()
        .expect(Locator.text('The accessibility read failed.'))
        .toBeAbsent()
    }),
  )

  it.effect('keeps a long foreground app id in its title and both app actions in the Tools row', () =>
    Effect.gen(function* () {
      const longApp = 'com.example.a-very-long-bundle-identifier-for-a-foreground-application'
      const s = yield* loaded(iosProps, detailOf('ios'))
      s.subscription(Subscription.keyOf('foreground', ['thread-1', iosId]), DeviceWorkspaceMessage.ForegroundRead({ appId: longApp }))
        .click(HtmlLocator.role('button', { name: 'Device tools' }))
        .expect(Locator.attr('data-foreground-app', longApp))
        .toExist()
        .expect(Locator.attr('data-foreground-app', longApp))
        .toHaveAttribute('data-tip', longApp)
        .expect(HtmlLocator.role('button', { name: 'Terminate' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Relaunch' }))
        .toExist()
    }),
  )

  it.effect('emits one close request from the Close device panel menu item', () =>
    Effect.gen(function* () {
      const s = yield* loaded(iosProps, detailOf('ios'))
      s.click(HtmlLocator.role('button', { name: 'More device actions' }))
        .click(HtmlLocator.role('menuitem', { name: 'Close device panel' }))
        .emitted(DeviceWorkspaceEvents.ClosePanelRequested())
      s.expect(Locator.attr('data-menu-backdrop')).toBeAbsent()
    }),
  )

  it.effect('keeps each workspace instance live bridge independent and removes both when they release', () =>
    Effect.gen(function* () {
      const baseline = liveBridgeCount()
      const canvasOne = {}
      const canvasTwo = {}
      if (!isCanvas(canvasOne) || !isCanvas(canvasTwo)) {
        throw new Error('Expected canvas stand-ins')
      }
      const first = yield* loaded(iosProps, detailOf('ios'))
      const firstProps = Scene.children(first.view, LiveScreen)[0]?.props
      const firstInput = typeof firstProps === 'object' && firstProps !== null && 'onInputControl' in firstProps ? firstProps.onInputControl : null
      const firstPicture = typeof firstProps === 'object' && firstProps !== null && 'onPictureSource' in firstProps ? firstProps.onPictureSource : null
      if (!isInputCallback(firstInput) || !isPictureCallback(firstPicture)) {
        throw new Error('Expected the first live and picture callbacks')
      }
      firstInput(testControl())
      firstPicture({ canvas: canvasOne, stream: 'h264', orientation: 'portrait' })

      const second = yield* loaded(iosProps, detailOf('ios'))
      const secondProps = Scene.children(second.view, LiveScreen)[0]?.props
      const secondInput = typeof secondProps === 'object' && secondProps !== null && 'onInputControl' in secondProps ? secondProps.onInputControl : null
      const secondPicture = typeof secondProps === 'object' && secondProps !== null && 'onPictureSource' in secondProps ? secondProps.onPictureSource : null
      if (!isInputCallback(secondInput) || !isPictureCallback(secondPicture)) {
        throw new Error('Expected the second live and picture callbacks')
      }
      const sent: Array<string> = []
      const controlTwo: DeviceInputControl = {
        ...testControl(),
        sendButton: button => {
          sent.push(button)
        },
      }
      secondInput(controlTwo)
      const sourceTwo: PictureSource = { canvas: canvasTwo, stream: 'h264', orientation: 'portrait' }
      secondPicture(sourceTwo)

      firstPicture(null)
      firstInput(null)

      second
        .childEmit(LiveScreen, 'live-screen', LiveScreenEvents.Changed({ state: streamingState() }))
        .expect(HtmlLocator.role('button', { name: 'Home' }))
        .toBeDisabled(false)
        .click(HtmlLocator.role('button', { name: 'Home' }))
      expect(sent).toEqual(['home'])
      second.click(HtmlLocator.role('button', { name: '3D view' }))
      second.expectMount(ThreeDCanvasMount({ ...threeDArgs({ ...iosProps, pictureSource: sourceTwo }, detailOf('ios')), control: controlTwo }))
      expect(liveBridgeCount()).toBe(baseline + 1)

      secondPicture(null)
      secondInput(null)
      expect(liveBridgeCount()).toBe(baseline)

      const third = yield* loaded(iosProps, detailOf('ios'))
      const thirdProps = Scene.children(third.view, LiveScreen)[0]?.props
      const thirdInput = typeof thirdProps === 'object' && thirdProps !== null && 'onInputControl' in thirdProps ? thirdProps.onInputControl : null
      const thirdPicture = typeof thirdProps === 'object' && thirdProps !== null && 'onPictureSource' in thirdProps ? thirdProps.onPictureSource : null
      expect(thirdInput).not.toBe(secondInput)
      expect(thirdInput).not.toBe(firstInput)
      expect(thirdPicture).not.toBe(secondPicture)
      expect(thirdPicture).not.toBe(firstPicture)
    }),
  )
})
