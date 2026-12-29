import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand, HtmlSubscription } from '@effect/ui/html'
import { classes } from '@notrecode/web-plugin/design'
import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Duration, Effect, Match, Option, Queue, Schema, Stream } from 'effect'
import { DeviceAction, permissionSupportedOn } from '../../domain/device-actions.ts'
import { deviceCockpitAccessibilityRead } from '../../contracts/operations/accessibility.ts'
import { deviceCockpitActionRun } from '../../contracts/operations/action.ts'
import { deviceCockpitDetailRead } from '../../contracts/operations/detail.ts'
import { deviceCockpitEventLogWatch } from '../../contracts/operations/event-log.ts'
import { deviceCockpitForegroundWatch } from '../../contracts/operations/foreground.ts'
import { deviceCockpitScreenshot } from '../../contracts/operations/screenshot.ts'
import { deviceCockpitClose } from '../../contracts/operations/sessions.ts'
import { deviceCockpitPluginId } from '../../domain/device-cockpit-identity.ts'
import { flatEnabled, initialViewMode, rotationsToPortrait, threeDEnabled, threeDUnavailableReason } from '../../domain/device-3d.ts'
import { isDuoDevice, locationFixFromInput, locationPresets, screenshotFileName } from '../../domain/device-controls.ts'
import { DeviceId, asDeviceId } from '../../domain/device-values.ts'
import type { DeviceOrientation } from '../../domain/device-values.ts'
import { ThreeDCanvasMount } from './device-3d-mount.ts'
import { SaveScreenshot } from './device-screenshot-download.ts'
import { DeviceWorkspaceMessage } from './device-workspace-message.ts'
import { DeviceWorkspaceModel, availabilityOf, canAct, initialDeviceWorkspaceModel } from './device-workspace-model.ts'
import { styles } from './device-workspace-styles.ts'
import type { DeviceInputControl, DeviceWorkspaceProps, PictureSource } from './device-workspace-types.ts'
import { DeviceWorkspacePropsSchema } from './device-workspace-types.ts'
import { WorkspaceVisibilityMount } from './device-workspace-visibility.ts'
import { AccessibilityOverlayView, DeviceFoldControlsView, DeviceRailView, DeviceToolsPanelView, menuTriggerRef } from './device-workspace-view.ts'
import { DEVICE_RECONNECT_DELAY_MS } from './device-reconnect.ts'
import { LiveScreen } from './live-screen.ts'

const commandId = (name: string) => `${deviceCockpitPluginId}/ui/${name}`

interface LiveBridge {
  control: DeviceInputControl | null
  pictureSource: PictureSource | null
  readonly setControl: (control: DeviceInputControl | null) => void
  readonly setPictureSource: (source: PictureSource | null) => void
}

const liveBridges = new Map<string, Map<string, LiveBridge>>()

export const liveBridgeCount = (): number => {
  let count = 0
  for (const bridges of liveBridges.values()) {
    count += bridges.size
  }
  return count
}

const newLiveBridgeId = (): string => {
  const bytes = new Uint8Array(8)
  globalThis.crypto.getRandomValues(bytes)
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

const liveBridgeFor = (props: Pick<DeviceWorkspaceProps, 'threadId' | 'deviceId'>, instanceId: string): LiveBridge => {
  const key = `${props.threadId}\u0000${props.deviceId}`
  const existing = liveBridges.get(key)?.get(instanceId)
  if (existing !== undefined) {
    return existing
  }
  const release = () => {
    if (bridge.control !== null || bridge.pictureSource !== null) {
      return
    }
    const instances = liveBridges.get(key)
    if (instances?.get(instanceId) !== bridge) {
      return
    }
    instances.delete(instanceId)
    if (instances.size === 0) {
      liveBridges.delete(key)
    }
  }
  const register = () => {
    let instances = liveBridges.get(key)
    if (instances === undefined) {
      instances = new Map()
      liveBridges.set(key, instances)
    }
    instances.set(instanceId, bridge)
  }
  const bridge: LiveBridge = {
    control: null,
    pictureSource: null,
    setControl(control) {
      bridge.control = control
      if (control !== null) {
        register()
      }
      release()
    },
    setPictureSource(source) {
      bridge.pictureSource = source
      if (source !== null) {
        register()
      }
      release()
    },
  }
  return bridge
}

const controlOf = (model: DeviceWorkspaceModel, props: DeviceWorkspaceProps): DeviceInputControl | null => {
  if (props.control !== undefined) {
    return props.control
  }
  return model.live.inputConnected ? liveBridgeFor(props, model.liveBridgeId).control : null
}

const pictureSourceOf = (model: DeviceWorkspaceModel, props: DeviceWorkspaceProps): PictureSource | null => {
  if (props.pictureSource !== undefined) {
    return props.pictureSource
  }
  return model.live.hasPicture ? liveBridgeFor(props, model.liveBridgeId).pictureSource : null
}

const orientationOf = (model: DeviceWorkspaceModel, props: DeviceWorkspaceProps): DeviceOrientation | null => {
  const source = pictureSourceOf(model, props)
  if (source !== null) {
    return source.orientation
  }
  if (props.pictureSource === undefined && model.live.hasPicture && model.live.orientation !== null) {
    return model.live.orientation
  }
  return model.detail?.orientation ?? null
}

export class ReadDeviceDetail extends Command.Service<ReadDeviceDetail>()(commandId('ReadDeviceDetail'), {
  args: { threadId: Schema.String, deviceId: DeviceId },
  success: DeviceWorkspaceMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, deviceId }) =>
        client.invoke(deviceCockpitDetailRead, { threadId, deviceId }).pipe(
          Effect.match({
            onSuccess: detail => DeviceWorkspaceMessage.CompletedReadDetail({ detail }),
            onFailure: error => DeviceWorkspaceMessage.FailedReadDetail({ message: explainError(error).text }),
          }),
        )
    }),
  )
}

export class RunAction extends Command.Service<RunAction>()(commandId('RunAction'), {
  args: { threadId: Schema.String, deviceId: DeviceId, action: DeviceAction },
  success: DeviceWorkspaceMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, deviceId, action }) => {
        const handled = client.invoke(deviceCockpitActionRun, { threadId, deviceId, action }).pipe(
          Effect.match({
            onSuccess: detail => DeviceWorkspaceMessage.CompletedAction({ action, detail }),
            onFailure: error => DeviceWorkspaceMessage.FailedAction({ action, message: explainError(error).text }),
          }),
        )
        return action._tag === 'setFoldPosture'
          ? handled.pipe(
              Effect.timeoutOption(Duration.seconds(12)),
              Effect.map(option =>
                Option.isSome(option) ? option.value : DeviceWorkspaceMessage.FailedAction({ action, message: 'Fold command timed out.' }),
              ),
            )
          : handled
      }
    }),
  )
}

export class CaptureScreenshot extends Command.Service<CaptureScreenshot>()(commandId('CaptureScreenshot'), {
  args: { threadId: Schema.String, deviceId: DeviceId, deviceName: Schema.String },
  success: DeviceWorkspaceMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, deviceId, deviceName }) =>
        Effect.gen(function* () {
          const bytes = yield* client.invoke(deviceCockpitScreenshot, { threadId, deviceId })
          const timestamp = yield* Effect.clockWith(clock => clock.currentTimeMillis)

          return DeviceWorkspaceMessage.CapturedScreenshot({ bytes, fileName: screenshotFileName(deviceName, timestamp) })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => DeviceWorkspaceMessage.FailedScreenshot({ message: explainError(error).text }),
          }),
        )
    }),
  )
}

export class PowerOffDevice extends Command.Service<PowerOffDevice>()(commandId('PowerOffDevice'), {
  args: { threadId: Schema.String, deviceId: DeviceId },
  success: DeviceWorkspaceMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, deviceId }) =>
        client.invoke(deviceCockpitClose, { threadId, deviceId, shutdown: true }).pipe(
          Effect.match({
            onSuccess: () => DeviceWorkspaceMessage.PoweredOff(),
            onFailure: error => DeviceWorkspaceMessage.FailedPowerOff({ message: explainError(error).text }),
          }),
        )
    }),
  )
}

const foregroundSubscription = (threadId: string, deviceId: DeviceId) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return Stream.callback<DeviceWorkspaceMessage>(queue => {
        let closing = false
        return Effect.gen(function* () {
          yield* Effect.forkScoped(
            client.stream(deviceCockpitForegroundWatch, { threadId, deviceId }).pipe(
              Stream.runForEach(app =>
                Effect.sync(() => {
                  Queue.offerUnsafe(queue, DeviceWorkspaceMessage.ForegroundRead({ appId: app.appId }))
                }),
              ),
              Effect.catchCause(() => Effect.void),
              Effect.ensuring(
                Effect.sync(() => {
                  if (!closing) {
                    Queue.offerUnsafe(queue, DeviceWorkspaceMessage.ForegroundStreamEnded())
                  }
                }),
              ),
            ),
          )
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closing = true
            }),
          )
        })
      })
    }),
  )

const eventLogSubscription = (threadId: string, deviceId: DeviceId) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return client.stream(deviceCockpitEventLogWatch, { threadId, deviceId }).pipe(
        Stream.map(log => DeviceWorkspaceMessage.EventLogRead({ log })),
        Stream.catch(error => Stream.make(DeviceWorkspaceMessage.EventLogFailed({ message: explainError(error).text }))),
      )
    }),
  )

const accessibilitySubscription = (threadId: string, deviceId: DeviceId) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return Stream.callback<DeviceWorkspaceMessage>(queue =>
        Effect.forkScoped(
          Effect.gen(function* () {
            while (true) {
              const message = yield* client.invoke(deviceCockpitAccessibilityRead, { threadId, deviceId }).pipe(
                Effect.match({
                  onSuccess: snapshot => DeviceWorkspaceMessage.AccessibilityRead({ snapshot }),
                  onFailure: error => DeviceWorkspaceMessage.AccessibilityFailed({ message: explainError(error).text }),
                }),
              )
              yield* Effect.sync(() => {
                Queue.offerUnsafe(queue, message)
              })
              yield* Effect.sleep(Duration.millis(2000))
            }
          }),
        ),
      )
    }),
  )

export class WaitBeforeForegroundReconnect extends Command.Service<WaitBeforeForegroundReconnect>()(`${deviceCockpitPluginId}/WaitBeforeForegroundReconnect`, {
  args: {},
  success: DeviceWorkspaceMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => Effect.sleep(Duration.millis(DEVICE_RECONNECT_DELAY_MS)).pipe(Effect.as(DeviceWorkspaceMessage.ForegroundReconnectWatch()))),
  )
}

const actionFor = (threadId: string, deviceId: DeviceId, action: DeviceAction) => RunAction.make({ threadId, deviceId, action })

const clearedBy = (action: DeviceAction): Partial<DeviceWorkspaceModel> =>
  Match.value(action).pipe(
    Match.tag('openUrl', () => ({ openUrl: '' })),
    Match.tag('launchApp', () => ({ launchApp: '' })),
    Match.tag('sendPush', () => ({ pushText: '' })),
    Match.tag('clearLocation', () => ({ latitude: '', longitude: '' })),
    Match.orElse(() => ({})),
  )

export const DeviceWorkspaceEvents = UiSchema.TaggedEnum({
  ClosePanelRequested: {},
})
export type DeviceWorkspaceEvents = typeof DeviceWorkspaceEvents.Type

const DeviceWorkspaceDef = Html.component({
  name: 'DeviceWorkspace',
  props: DeviceWorkspacePropsSchema,
  model: DeviceWorkspaceModel,
  message: DeviceWorkspaceMessage,
  events: DeviceWorkspaceEvents,
})

const DeviceWorkspaceNoDeps = DeviceWorkspaceDef.make({
  init: $ =>
    $.set({
      ...initialDeviceWorkspaceModel(initialViewMode(isDuoDevice($.props.deviceName)), $.props.visible ?? true),
      liveBridgeId: newLiveBridgeId(),
    }).run(
      ReadDeviceDetail.make({
        threadId: $.props.threadId,
        deviceId: asDeviceId($.props.deviceId),
      }),
    ),
  subscriptions: ({ model, props }) => {
    const availability = availabilityOf(model, props)
    const visible = availability.visible
    const threadId = props.threadId
    const foregroundName = model.foregroundEpoch === 0 ? 'foreground' : `foreground-${model.foregroundEpoch}`
    return [
      visible &&
        !model.foregroundReconnecting &&
        Subscription.make(foregroundName, [threadId, props.deviceId] as const, ([thread, device]) => foregroundSubscription(thread, asDeviceId(device))),
      visible &&
        model.overlayOn &&
        Subscription.make('accessibility-overlay', [threadId, props.deviceId] as const, ([thread, device]) =>
          accessibilitySubscription(thread, asDeviceId(device)),
        ),
      visible &&
        props.platform === 'ios' &&
        model.eventLogOpen &&
        Subscription.make('event-log', [threadId, props.deviceId] as const, ([thread, device]) => eventLogSubscription(thread, asDeviceId(device))),
      model.detailFailed !== null &&
        Subscription.make('detail-visibility', [visible] as const, ([isVisible]) =>
          Stream.make(DeviceWorkspaceMessage.DetailVisibilityRead({ visible: isVisible })),
        ),
      model.retryRequested && visible && Subscription.make('detail-retry', Stream.make(DeviceWorkspaceMessage.RequestedRetryDetail())),
      model.openMenu !== 'none' && HtmlSubscription.onDocument('keydown', ({ key }) => (key === 'Escape' ? DeviceWorkspaceMessage.ClosedMenu() : undefined)),
    ]
  },
  update: {
    CompletedReadDetail: ($, { detail }) =>
      $.evolve({
        detail,
        detailReading: false,
        detailFailed: null,
        retryRequested: false,
        wasVisible: availabilityOf($.model, $.props).visible,
        foregroundApp: detail.foregroundApp !== null ? detail.foregroundApp : $.model.foregroundApp,
      }),
    FailedReadDetail: ($, { message }) => $.evolve({ detailReading: false, detailFailed: message, retryRequested: false }),
    RequestedRetryDetail: $ =>
      $.model.detailReading && $.model.detailFailed === null
        ? $.model
        : $.evolve({ detailReading: true, detailFailed: null, retryRequested: false, wasVisible: availabilityOf($.model, $.props).visible }).run(
            ReadDeviceDetail.make({
              threadId: $.props.threadId,
              deviceId: asDeviceId($.props.deviceId),
            }),
          ),
    VisibilityRead: ($, { visible }) => {
      const forced = $.props.visible !== undefined
      const current = forced ? $.props.visible === true : visible
      const nextVisible = forced ? $.model.visible : visible
      if (current === $.model.wasVisible && nextVisible === $.model.visible) {
        return $.model
      }
      if (current && $.model.detailFailed !== null && $.model.detail === null) {
        return $.evolve({ visible: nextVisible, wasVisible: current, retryRequested: true })
      }
      return $.evolve({ visible: nextVisible, wasVisible: current })
    },
    DetailVisibilityRead: ($, { visible }) => {
      if (visible === $.model.wasVisible) {
        return $.model
      }
      if (visible && $.model.detailFailed !== null && $.model.detail === null) {
        return $.evolve({ wasVisible: true, retryRequested: true })
      }
      return $.evolve({ wasVisible: visible })
    },
    RequestedAction: ($, { action }) => {
      if (!canAct($.model, $.props)) {
        return $.model
      }
      return $.evolve({ pendingAction: action._tag, actionError: null, foldError: null, openMenu: 'none' }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), action),
      )
    },
    CompletedAction: ($, { action, detail }) =>
      $.evolve({
        detail,
        pendingAction: null,
        actionError: null,
        foldError: null,
        ...clearedBy(action),
      }),
    FailedAction: ($, { action, message }) =>
      $.evolve({
        pendingAction: null,
        actionError: message,
        foldError: action._tag === 'setDuoFoldShape' || action._tag === 'setDuoStance' || action._tag === 'setFoldPosture' ? message : $.model.foldError,
      }),
    ForegroundRead: ($, { appId }) => $.evolve({ foregroundApp: appId }),
    ForegroundStreamEnded: $ => {
      if ($.model.foregroundReconnecting) {
        return $.evolve({ foregroundApp: null })
      }
      return $.evolve({ foregroundApp: null, foregroundReconnecting: true }).run(WaitBeforeForegroundReconnect.make())
    },
    ForegroundReconnectWatch: $ => $.evolve({ foregroundEpoch: $.model.foregroundEpoch + 1, foregroundReconnecting: false }),
    ToggledTools: $ => {
      const toolsOpen = !$.model.toolsOpen
      if (toolsOpen && $.model.detail === null && !$.model.detailReading) {
        return $.evolve({ toolsOpen, openMenu: 'none', retryRequested: true })
      }
      return $.evolve({ toolsOpen, openMenu: 'none' })
    },
    ToggledOverlay: $ => {
      const overlayOn = !$.model.overlayOn
      return $.evolve({
        overlayOn,
        overlayReading: overlayOn,
        accessibility: null,
        accessibilityError: null,
        viewMode: overlayOn && $.model.viewMode === '3d' ? 'flat' : $.model.viewMode,
      })
    },
    AccessibilityRead: ($, { snapshot }) =>
      $.model.overlayOn && availabilityOf($.model, $.props).visible
        ? $.evolve({ accessibility: snapshot, overlayReading: false, accessibilityError: null })
        : $.model,
    AccessibilityFailed: ($, { message }) =>
      $.model.overlayOn ? $.evolve({ accessibility: null, overlayReading: false, accessibilityError: message }) : $.model,
    ToggledEventLog: $ => {
      const eventLogOpen = !$.model.eventLogOpen
      return $.evolve({
        eventLogOpen,
        eventLogLoading: eventLogOpen,
        eventLogError: null,
      })
    },
    EventLogRead: ($, { log }) =>
      $.model.eventLogOpen ? $.evolve({ eventLogEntries: log.entries.slice(-100), eventLogLoading: false, eventLogError: null }) : $.model,
    EventLogFailed: ($, { message }) => ($.model.eventLogOpen ? $.evolve({ eventLogLoading: false, eventLogError: message }) : $.model),
    UpdatedOpenUrl: ($, { value }) => $.evolve({ openUrl: value }),
    UpdatedLaunchApp: ($, { value }) => $.evolve({ launchApp: value }),
    UpdatedLatitude: ($, { value }) => $.evolve({ latitude: value }),
    UpdatedLongitude: ($, { value }) => $.evolve({ longitude: value }),
    UpdatedPermissionAppId: ($, { value }) => $.evolve({ permissionAppId: value }),
    UpdatedPermission: ($, { value }) => $.evolve({ permission: value }),
    UpdatedPushText: ($, { value }) => $.evolve({ pushText: value }),
    PickedLocationPreset: ($, { presetId }) => {
      const preset = locationPresets.find(candidate => candidate.id === presetId)
      if (preset === undefined || !canAct($.model, $.props)) {
        return $.model
      }
      const fix = locationFixFromInput(preset.latitude, preset.longitude)
      if (fix === null) {
        return $.model
      }
      return $.evolve({
        latitude: preset.latitude,
        longitude: preset.longitude,
        pendingAction: 'setLocation',
        actionError: null,
        foldError: null,
        openMenu: 'none',
      }).run(actionFor($.props.threadId, asDeviceId($.props.deviceId), { _tag: 'setLocation', latitude: fix.latitude, longitude: fix.longitude }))
    },
    SubmittedOpenUrl: $ => {
      if (!canAct($.model, $.props) || $.model.openUrl.trim() === '') {
        return $.model
      }
      return $.evolve({ pendingAction: 'openUrl', actionError: null, foldError: null }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), { _tag: 'openUrl', url: $.model.openUrl.trim() }),
      )
    },
    SubmittedLaunchApp: $ => {
      if (!canAct($.model, $.props) || $.model.launchApp.trim() === '') {
        return $.model
      }
      return $.evolve({ pendingAction: 'launchApp', actionError: null, foldError: null }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), { _tag: 'launchApp', appId: $.model.launchApp.trim() }),
      )
    },
    SubmittedLocation: $ => {
      const fix = locationFixFromInput($.model.latitude, $.model.longitude)
      if (fix === null || !canAct($.model, $.props)) {
        return $.model
      }
      return $.evolve({ pendingAction: 'setLocation', actionError: null, foldError: null }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), { _tag: 'setLocation', latitude: fix.latitude, longitude: fix.longitude }),
      )
    },
    SubmittedClearLocation: $ => {
      if (!canAct($.model, $.props)) {
        return $.model
      }
      return $.evolve({ pendingAction: 'clearLocation', actionError: null, foldError: null }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), { _tag: 'clearLocation' }),
      )
    },
    SubmittedPermission: ($, { decision }) => {
      const appId = $.model.permissionAppId.trim() !== '' ? $.model.permissionAppId.trim() : ($.model.foregroundApp?.trim() ?? '')
      if (!canAct($.model, $.props) || appId === '' || !permissionSupportedOn($.props.platform, $.model.permission)) {
        return $.model
      }
      return $.evolve({ pendingAction: 'setPermission', actionError: null, foldError: null }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), {
          _tag: 'setPermission',
          appId,
          permission: $.model.permission,
          decision,
        }),
      )
    },
    SubmittedPush: $ => {
      const appId = $.model.foregroundApp?.trim() ?? ''
      if ($.props.platform !== 'ios' || !canAct($.model, $.props) || appId === '') {
        return $.model
      }
      return $.evolve({ pendingAction: 'sendPush', actionError: null, foldError: null }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), { _tag: 'sendPush', appId, payload: $.model.pushText }),
      )
    },
    RequestedInput: ($, { event }) => {
      if (!availabilityOf($.model, $.props).visible) {
        return $.model
      }
      const control = controlOf($.model, $.props)
      if (control === null) {
        return $.model
      }
      if (event._tag === 'button') {
        control.sendButton(event.button)
      } else if (event._tag === 'rotate') {
        control.rotate()
      } else {
        control.sendTouch([event])
      }
      return $.model
    },
    RequestedScreenshot: $ => {
      const availability = availabilityOf($.model, $.props)
      if ($.model.screenshotPending || !availability.streaming || !availability.visible) {
        return $.model
      }
      return $.evolve({ screenshotPending: true, workspaceError: null }).run(
        CaptureScreenshot.make({
          threadId: $.props.threadId,
          deviceId: asDeviceId($.props.deviceId),
          deviceName: $.props.deviceName,
        }),
      )
    },
    CapturedScreenshot: ($, { bytes, fileName }) =>
      $.evolve({
        screenshotPending: false,
        screenshot: { bytes, fileName },
        screenshotSeq: $.model.screenshotSeq + 1,
      }),
    FailedScreenshot: ($, { message }) => $.evolve({ screenshotPending: false, workspaceError: message }),
    ToggledMenu: ($, { menu }) => $.evolve({ openMenu: $.model.openMenu === menu ? 'none' : menu }),
    ClosedMenu: $ => {
      const previous = $.model.openMenu
      if (previous === 'none') {
        return $.model
      }
      return $.evolve({ openMenu: 'none' }).run(HtmlCommand.focus(menuTriggerRef(previous), () => DeviceWorkspaceMessage.MenuFocusRestored()))
    },
    MenuFocusRestored: $ => $.model,
    PickedRotateOption: ($, { value }) => {
      if (!canAct($.model, $.props)) {
        return $.model
      }
      return $.evolve({ pendingAction: 'setOrientation', actionError: null, foldError: null, openMenu: 'none' }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), { _tag: 'setOrientation', value }),
      )
    },
    PickedTextSize: ($, { value }) => {
      if (!canAct($.model, $.props)) {
        return $.model
      }
      return $.evolve({ pendingAction: 'setTextSize', actionError: null, foldError: null, openMenu: 'none' }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), { _tag: 'setTextSize', value }),
      )
    },
    ClickedFloat: $ => {
      if ($.props.onFloat === undefined) {
        return $.evolve({ openMenu: 'none' })
      }
      $.props.onFloat()
      return $.evolve({ openMenu: 'none' }).emit(DeviceWorkspaceEvents.ClosePanelRequested())
    },
    ClickedClosePanel: $ => $.evolve({ openMenu: 'none' }).emit(DeviceWorkspaceEvents.ClosePanelRequested()),
    RequestedPowerOff: $ => {
      if ($.model.powerOffPending || !availabilityOf($.model, $.props).visible) {
        return $.model
      }
      return $.evolve({ powerOffPending: true, workspaceError: null, openMenu: 'none' }).run(
        PowerOffDevice.make({
          threadId: $.props.threadId,
          deviceId: asDeviceId($.props.deviceId),
        }),
      )
    },
    PoweredOff: $ => $.evolve({ powerOffPending: false, workspaceError: null }).emit(DeviceWorkspaceEvents.ClosePanelRequested()),
    FailedPowerOff: ($, { message }) => $.evolve({ powerOffPending: false, workspaceError: message }),
    OverlayToggledNoop: $ => $.model,
    SelectedViewMode: ($, { mode }) => {
      const availability = availabilityOf($.model, $.props)
      if (mode === '3d' && !threeDEnabled(availability)) {
        return $.model
      }
      if (mode === 'flat' && !flatEnabled(availability)) {
        return $.model
      }
      return $.evolve({ viewMode: mode, openMenu: 'none' })
    },
    Restored3DView: $ => {
      const nextSeq = $.model.restoreSeq + 1
      const orientation = orientationOf($.model, $.props)
      if ($.props.platform === 'android' && orientation !== null && orientation !== 'portrait' && canAct($.model, $.props)) {
        return $.evolve({ restoreSeq: nextSeq, pendingAction: 'setOrientation', actionError: null, foldError: null }).run(
          actionFor($.props.threadId, asDeviceId($.props.deviceId), { _tag: 'setOrientation', value: 'portrait' }),
        )
      }
      if ($.props.platform === 'ios' && orientation !== null) {
        const count = rotationsToPortrait(orientation)
        if (count > 0) {
          const control = controlOf($.model, $.props)
          if (control !== null) {
            for (let index = 0; index < count; index += 1) {
              control.rotate()
            }
          }
          return $.evolve({ restoreSeq: nextSeq })
        }
      }
      return $.evolve({ restoreSeq: nextSeq })
    },
    ThreeDContextLost: $ => $.evolve({ webglLost: true, viewMode: 'flat' }),
    ThreeDHinge: ($, { shape }) => {
      if (!isDuoDevice($.props.deviceName) || !canAct($.model, $.props)) {
        return $.model
      }
      const action = { _tag: 'setDuoFoldShape', shape } as const
      return $.evolve({ pendingAction: action._tag, actionError: null, foldError: null, openMenu: 'none' }).run(
        actionFor($.props.threadId, asDeviceId($.props.deviceId), action),
      )
    },
    LiveStateChanged: ($, { state }) => $.evolve({ live: state }),
  },
  view: (h, model) => {
    const props = h.props
    const detail = model.detail
    const source = pictureSourceOf(model, props)
    const control = controlOf(model, props)
    const orientation = orientationOf(model, props)
    const availability = availabilityOf(model, props)
    const show3d = model.viewMode === '3d' && threeDUnavailableReason(availability) === null && model.live.hasPicture && model.live.phase !== 'error'
    const visible = availability.visible
    const duo = isDuoDevice(props.deviceName)
    const threeDLabel = duo
      ? 'Interactive 3D iPhone Duo. Drag the screen to interact. Drag outside it or swipe with two fingers to turn. Pinch over the device to open or close its hinge.'
      : 'Interactive 3D device. Drag the screen to interact. Drag outside it or swipe with two fingers to turn.'
    const bridge = liveBridgeFor(props, model.liveBridgeId)
    const overlay = AccessibilityOverlayView(h, model.accessibility)
    const root = h.div.class(styles.workspace).attr('data-device-workspace', '').attr('data-device-id', props.deviceId).attr('data-platform', props.platform)
    const mountedRoot =
      props.visible === undefined
        ? root.onMount(WorkspaceVisibilityMount({}).pipe(Mount.map(visible => DeviceWorkspaceMessage.VisibilityRead({ visible }))))
        : root
    return mountedRoot.children(
      model.workspaceError !== null && h.div.class(styles.errorStrip).attr('role', 'alert').children(model.workspaceError),
      h.div.class(styles.screenArea).children(
        h.div.class(classes(styles.main, !show3d && styles.mainFlat)).children(
          h.div.class(styles.screenHost).children(
            h.div
              .attr('data-live-layer', '')
              .attr('data-live-hidden', show3d ? '' : undefined)
              .class(classes(styles.liveLayer, show3d && styles.liveHidden))
              .attr('aria-hidden', show3d ? 'true' : undefined)
              .attr('inert', show3d ? '' : undefined)
              .children(
                LiveScreen(h, {
                  key: 'live-screen',
                  props: {
                    threadId: props.threadId,
                    deviceId: props.deviceId,
                    platform: props.platform,
                    deviceName: props.deviceName,
                    ...(props.deviceDescription === undefined ? null : { deviceDescription: props.deviceDescription }),
                    reserveRail: false,
                    reportState: true,
                    onPictureSource: bridge.setPictureSource,
                    onInputControl: bridge.setControl,
                  },
                  slots: { overlay },
                  onEmit: {
                    Changed: ({ state }) => DeviceWorkspaceMessage.LiveStateChanged({ state }),
                  },
                }),
              ),
            show3d &&
              h.div.class(styles.threeDStage).children(
                h.canvas
                  .attr('role', 'application')
                  .attr('aria-label', threeDLabel)
                  .attr('tabindex', '0')
                  .class(styles.threeDCanvas)
                  .onMount(
                    ThreeDCanvasMount({
                      deviceName: props.deviceName,
                      platform: props.platform,
                      orientation: orientation ?? 'portrait',
                      restoreSeq: model.restoreSeq,
                      visible,
                      pictureSource: source,
                      control,
                    }).pipe(
                      Mount.map(event =>
                        event._tag === 'ContextLost' ? DeviceWorkspaceMessage.ThreeDContextLost() : DeviceWorkspaceMessage.ThreeDHinge({ shape: event.shape }),
                      ),
                    ),
                  ),
                h.div.class(styles.threeDShadow).attr('aria-hidden', 'true'),
              ),
          ),
          DeviceFoldControlsView(h, { model, props, detail, control }),
        ),
        DeviceRailView(h, { model, props, detail, control }),
      ),
      model.toolsOpen && DeviceToolsPanelView(h, { model, props, detail }),
      model.openMenu !== 'none' &&
        h.div.attr('data-menu-backdrop', '').attr('aria-hidden', 'true').class(styles.menuBackdrop).on('click', DeviceWorkspaceMessage.ClosedMenu()),
      model.screenshot !== null &&
        h.span
          .key(String(model.screenshotSeq))
          .class(styles.srOnly)
          .attr('aria-hidden', 'true')
          .onMount(SaveScreenshot({ bytes: model.screenshot.bytes, fileName: model.screenshot.fileName })),
    )
  },
})

export const DeviceWorkspace = DeviceWorkspaceNoDeps.pipe(
  Component.provide([ReadDeviceDetail.layer, RunAction.layer, CaptureScreenshot.layer, PowerOffDevice.layer, WaitBeforeForegroundReconnect.layer], {
    local: true,
  }),
)
