import { Command, Component, Subscription } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandInstance, IslandParams } from '@notrecode/web-plugin'
import type { IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Option, Schema, Stream } from 'effect'
import { buildDevicePanelParams, DEVICE_PANEL_KIND } from '../contracts/device-cockpit-panels.ts'
import type { DevicePanelParams } from '../contracts/device-cockpit-panels.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import type { DeviceCockpitState } from '../domain/device-state.ts'
import { DeviceCockpitState as DeviceCockpitStateSchema } from '../domain/device-state.ts'
import { asDeviceId, DeviceId, DevicePlatform } from '../domain/device-values.ts'
import { openDevice, refreshDeviceState, shutdownDevice, deviceStateChanges } from './queries/device-cockpit.ts'
import { isStoppable, runningNonPhysical, stoppingKey, targetSnapshot, targetStopped } from './device/device-list.ts'
import type { DeviceTarget } from './device/device-list.ts'
import { emitDeviceFloatingRequest } from './device/device-floating-requests.ts'
import { DevicePanelMessage } from './device/device-panel-message.ts'
import { DEVICE_RECONNECT_DELAY_MS } from './device/device-reconnect.ts'
import { DevicePanelView } from './device/device-panel-view.ts'

const panelParamsRecord = (params: DevicePanelParams) => ({
  threadId: params.threadId,
  panelKey: params.panelKey,
  ...(params.platform === undefined ? null : { platform: params.platform }),
  ...(params.deviceId === undefined ? null : { deviceId: params.deviceId }),
})

const parsePlatform = (value: string | undefined): DevicePlatform | null => (value === 'ios' || value === 'android' ? value : null)

const parseDeviceId = (value: string | undefined): DeviceId | null => (value === undefined || value === '' ? null : asDeviceId(value))

const restoreFocus = (): void => {
  if (typeof document === 'undefined') {
    return
  }
  interface FocusCandidate {
    readonly tagName: string
    readonly id: string
    readonly isConnected: boolean
    readonly isContentEditable?: boolean
    getAttribute(name: string): string | null
    focus?: (options?: { preventScroll?: boolean }) => void
  }
  const saved: FocusCandidate | null = document.activeElement
  if (saved === null) {
    return
  }
  const tag = saved.tagName.toLowerCase()
  const editable =
    saved.isContentEditable === true ||
    tag === 'textarea' ||
    tag === 'input' ||
    saved.getAttribute('contenteditable') === 'true' ||
    tag.startsWith('notre-composer')
  if (!editable) {
    return
  }
  const savedId = saved.id
  let restored = false
  const restore = (): void => {
    if (restored) {
      return
    }
    restored = true
    document.removeEventListener('focusin', restore, true)
    globalThis.clearTimeout(timer)
    const target: FocusCandidate | null = savedId === '' ? saved : (document.getElementById(savedId) ?? saved)
    if (target === null || !target.isConnected || document.activeElement === target) {
      return
    }
    const focus = target.focus
    if (typeof focus === 'function') {
      focus.call(target, { preventScroll: true })
    }
  }
  const timer = globalThis.setTimeout(restore, 1500)
  document.addEventListener('focusin', restore, true)
}

export class ReadPanelConfig extends Command.Service<ReadPanelConfig>()(`${deviceCockpitPluginId}/ReadPanelConfig`, {
  args: {},
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const instance = Option.match(yield* Effect.serviceOption(IslandInstance), {
        onNone: () => '',
        onSome: found => found.id,
      })

      return () => Effect.succeed(DevicePanelMessage.CompletedReadPanelParams({ params, instance }))
    }),
  )
}

export class RefreshDeviceState extends Command.Service<RefreshDeviceState>()(`${deviceCockpitPluginId}/RefreshDeviceState`, {
  args: {},
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        refreshDeviceState().pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: state => DevicePanelMessage.Refreshed({ state }),
            onFailure: error => DevicePanelMessage.FailedRefresh({ message: error.message }),
          }),
        )
    }),
  )
}

export class OpenPanelDevice extends Command.Service<OpenPanelDevice>()(`${deviceCockpitPluginId}/OpenPanelDevice`, {
  args: { threadId: Schema.NonEmptyString, platform: DevicePlatform, deviceId: DeviceId },
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, platform, deviceId }) =>
        openDevice({ threadId, platform, deviceId }).pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: session => DevicePanelMessage.Opened({ platform, deviceId, session }),
            onFailure: error => DevicePanelMessage.FailedOpen({ platform, deviceId, message: error.message }),
          }),
        )
    }),
  )
}

export class ShutdownPanelDevice extends Command.Service<ShutdownPanelDevice>()(`${deviceCockpitPluginId}/ShutdownPanelDevice`, {
  args: { platform: DevicePlatform, deviceId: DeviceId },
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ platform, deviceId }) =>
        shutdownDevice({ platform, deviceId }).pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: () => DevicePanelMessage.Stopped({ platform, deviceId }),
            onFailure: error => DevicePanelMessage.FailedStop({ platform, deviceId, message: error.message }),
          }),
        )
    }),
  )
}

export class RestoreFocusBeforeClose extends Command.Service<RestoreFocusBeforeClose>()(`${deviceCockpitPluginId}/RestoreFocusBeforeClose`, {
  args: {},
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.sync(() => {
        restoreFocus()
        return DevicePanelMessage.PanelCloseReady()
      }),
    ),
  )
}

export class DockFloatingDevice extends Command.Service<DockFloatingDevice>()(`${deviceCockpitPluginId}/DockFloatingDevice`, {
  args: { threadId: Schema.NonEmptyString, platform: DevicePlatform, deviceId: Schema.String },
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ threadId, platform, deviceId }) =>
      Effect.sync(() => emitDeviceFloatingRequest({ _tag: 'docked', threadId, platform, deviceId })).pipe(Effect.as(DevicePanelMessage.Docked())),
    ),
  )
}

export const PANEL_RECONNECT_DELAY_MS = DEVICE_RECONNECT_DELAY_MS

export class WaitBeforeReconnect extends Command.Service<WaitBeforeReconnect>()(`${deviceCockpitPluginId}/WaitBeforePanelReconnect`, {
  args: {},
  success: DevicePanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => Effect.sleep(Duration.millis(PANEL_RECONNECT_DELAY_MS)).pipe(Effect.as(DevicePanelMessage.ReconnectWatch()))),
  )
}

export const DevicePanelModel = Schema.Struct({
  restored: Schema.Boolean,
  threadId: Schema.NullOr(Schema.String),
  platform: Schema.NullOr(DevicePlatform),
  deviceId: Schema.NullOr(DeviceId),
  instanceId: Schema.String,
  state: Schema.NullOr(DeviceCockpitStateSchema),
  connectionError: Schema.NullOr(Schema.String),
  reconnecting: Schema.Boolean,
  streamFailures: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  watchEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  refreshing: Schema.Boolean,
  pendingOpen: Schema.NullOr(Schema.Struct({ platform: DevicePlatform, deviceId: DeviceId })),
  stopping: Schema.Array(Schema.String),
  operationError: Schema.NullOr(Schema.String),
  stopError: Schema.NullOr(Schema.String),
  warningDetailsOpen: Schema.Boolean,
  dismissedWarning: Schema.NullOr(Schema.String),
  targetHadSession: Schema.Boolean,
  targetWasBooted: Schema.Boolean,
  targetDeviceId: Schema.NullOr(DeviceId),
  closing: Schema.Boolean,
  deviceName: Schema.String,
  announcedTitle: Schema.String,
  dockedDevice: Schema.NullOr(Schema.String),
})
export type DevicePanelModel = typeof DevicePanelModel.Type

const initialModel: DevicePanelModel = {
  restored: false,
  threadId: null,
  platform: null,
  deviceId: null,
  instanceId: '',
  state: null,
  connectionError: null,
  reconnecting: false,
  streamFailures: 0,
  watchEpoch: 0,
  refreshing: false,
  pendingOpen: null,
  stopping: [],
  operationError: null,
  stopError: null,
  warningDetailsOpen: false,
  dismissedWarning: null,
  targetHadSession: false,
  targetWasBooted: false,
  targetDeviceId: null,
  closing: false,
  deviceName: '',
  announcedTitle: '',
  dockedDevice: null,
}

const targetOf = (model: DevicePanelModel): DeviceTarget | null =>
  model.platform !== null && model.deviceId !== null ? { platform: model.platform, deviceId: model.deviceId } : null

interface IncomingEffects {
  readonly model: DevicePanelModel
  readonly title: string | null
  readonly close: boolean
  readonly refresh: boolean
  readonly dock: { readonly threadId: string; readonly platform: DevicePlatform; readonly deviceId: DeviceId } | null
}

const reduceIncomingState = (model: DevicePanelModel, incoming: DeviceCockpitState, allowAutoRefresh: boolean): IncomingEffects => {
  if (model.state !== null && incoming.revision <= model.state.revision) {
    return { model, title: null, close: false, refresh: false, dock: null }
  }
  const previous = model.state
  const target = targetOf(model)
  const threadId = model.threadId
  let next: DevicePanelModel = { ...model, state: incoming, connectionError: null }
  let close = false
  let dock: IncomingEffects['dock'] = null
  if (target !== null && threadId !== null) {
    const snapshot = targetSnapshot(incoming, threadId, target, model.targetDeviceId)
    const stopped = targetStopped({
      wasBooted: model.targetWasBooted,
      hadSession: model.targetHadSession,
      nextDevice: snapshot.device,
    })
    close = stopped && !model.closing
    next = {
      ...next,
      targetWasBooted: snapshot.device?.booted === true,
      targetHadSession: snapshot.session !== undefined,
      targetDeviceId: snapshot.device?.id ?? model.targetDeviceId,
      closing: close ? true : model.closing,
      deviceName: snapshot.device?.name ?? model.deviceName,
    }
    const session = snapshot.session
    const device = snapshot.device
    if (!close && incoming.service.state === 'ready' && session !== undefined && device !== undefined) {
      const deviceId = session.openedAs ?? session.deviceId
      const key = `${device.platform}:${deviceId}`
      if (next.dockedDevice !== key) {
        next = { ...next, dockedDevice: key }
        dock = { threadId, platform: device.platform, deviceId }
      }
    } else if (next.dockedDevice !== null) {
      next = { ...next, dockedDevice: null }
    }
  }
  const becameIdle = incoming.service.state === 'idle' && (previous === null || previous.service.state !== 'idle')
  const refresh = allowAutoRefresh && becameIdle && !model.refreshing && !close
  if (refresh) {
    next = { ...next, refreshing: true }
  }
  let title: string | null = null
  if (target !== null && next.deviceName !== '' && model.announcedTitle !== next.deviceName) {
    title = next.deviceName
    next = { ...next, announcedTitle: next.deviceName }
  }
  return { model: next, title, close, refresh, dock }
}

const DevicePanelDef = Html.component({
  name: 'DevicePanel',
  model: DevicePanelModel,
  message: DevicePanelMessage,
  events: IslandEvents,
})

export const DevicePanelNoDeps = DevicePanelDef.make({
  init: $ => $.set(initialModel).run(ReadPanelConfig.make()),
  subscriptions: ({ model }) => {
    if (model.threadId === null || (model.connectionError !== null && model.state === null)) {
      return []
    }
    const name = model.watchEpoch === 0 ? 'device-panel-state' : `device-panel-state-${model.watchEpoch}`
    return [
      Subscription.make(
        name,
        deviceStateChanges.pipe(
          Stream.map(state => DevicePanelMessage.StateReceived({ state })),
          Stream.catch(error => Stream.make(DevicePanelMessage.StateStreamFailed({ message: error.message }))),
        ),
      ),
    ]
  },
  update: {
    CompletedReadPanelParams: ($, { params, instance }) => {
      const rawThread = params['threadId']
      const threadId = rawThread === undefined || rawThread === '' ? null : rawThread
      const platform = parsePlatform(params['platform'])
      const deviceId = parseDeviceId(params['deviceId'])
      const base: DevicePanelModel = {
        ...initialModel,
        restored: true,
        threadId,
        platform,
        deviceId,
        instanceId: instance,
      }
      if (threadId === null) {
        return $.set(base)
      }
      const expected = buildDevicePanelParams({
        threadId,
        ...(platform === null ? null : { platform }),
        ...(deviceId === null ? null : { deviceId }),
      })
      if (params['panelKey'] !== expected.panelKey) {
        return $.set(base).emit(IslandEvents.ParamsChanged({ params: panelParamsRecord(expected) }))
      }
      return $.set(base)
    },
    StateReceived: ($, { state }) => {
      const reduced = reduceIncomingState($.model, state, true)
      const events = reduced.title === null ? [] : [IslandEvents.TitleChanged({ title: reduced.title })]
      const commands = [
        ...(reduced.close ? [RestoreFocusBeforeClose.make()] : []),
        ...(reduced.refresh ? [RefreshDeviceState.make()] : []),
        ...(reduced.dock === null ? [] : [DockFloatingDevice.make(reduced.dock)]),
      ]
      return $.set({ ...reduced.model, connectionError: null, streamFailures: 0 })
        .emit(...events)
        .run(...commands)
    },
    StateStreamFailed: ($, { message }) => {
      if ($.model.state === null) {
        return $.evolve({ connectionError: message, refreshing: false })
      }
      const streamFailures = $.model.streamFailures + 1
      const failed = streamFailures >= 3
      const change = {
        streamFailures,
        refreshing: false,
        ...(failed ? { connectionError: message } : null),
      }
      return $.model.reconnecting ? $.evolve(change) : $.evolve({ ...change, reconnecting: true }).run(WaitBeforeReconnect.make())
    },
    ReconnectWatch: $ => $.evolve({ watchEpoch: $.model.watchEpoch + 1, reconnecting: false }),
    ClickedRetryLoad: $ =>
      $.evolve({
        state: null,
        connectionError: null,
        reconnecting: false,
        streamFailures: 0,
        refreshing: false,
        watchEpoch: $.model.watchEpoch + 1,
        dockedDevice: null,
      }),
    ClickedRefresh: $ => ($.model.refreshing ? $.evolve({}) : $.evolve({ refreshing: true }).run(RefreshDeviceState.make())),
    Refreshed: ($, { state }) => {
      const current: DevicePanelModel = { ...$.model, refreshing: false, connectionError: null }
      const reduced = reduceIncomingState(current, state, false)
      const events = reduced.title === null ? [] : [IslandEvents.TitleChanged({ title: reduced.title })]
      const commands = [
        ...(reduced.close ? [RestoreFocusBeforeClose.make()] : []),
        ...(reduced.refresh ? [RefreshDeviceState.make()] : []),
        ...(reduced.dock === null ? [] : [DockFloatingDevice.make(reduced.dock)]),
      ]
      return $.set({ ...reduced.model, refreshing: false, connectionError: null })
        .emit(...events)
        .run(...commands)
    },
    FailedRefresh: ($, { message }) => {
      const state = $.model.state
      const loading = state === null || state.service.state === 'idle'
      return loading ? $.evolve({ refreshing: false, connectionError: message }) : $.evolve({ refreshing: false, operationError: message })
    },
    ClickedOpen: ($, { platform, deviceId }) => {
      if ($.model.threadId === null || $.model.pendingOpen !== null) {
        return $.evolve({})
      }
      if ($.model.stopping.includes(stoppingKey(platform, deviceId))) {
        return $.evolve({})
      }
      return $.evolve({ pendingOpen: { platform, deviceId } }).run(OpenPanelDevice.make({ threadId: $.model.threadId, platform, deviceId }))
    },
    Opened: ($, { platform, deviceId }) => {
      const next = { ...$.model, pendingOpen: null }
      const threadId = $.model.threadId
      if (threadId === null) {
        return $.set(next)
      }
      if ($.model.platform === platform && $.model.deviceId === deviceId) {
        return $.set(next)
      }
      const params = buildDevicePanelParams({ threadId, platform, deviceId })
      return $.set(next).emit(
        IslandEvents.OpenPanel({
          kind: DEVICE_PANEL_KIND,
          params: panelParamsRecord(params),
          replace: true,
        }),
      )
    },
    FailedOpen: ($, { message }) => $.evolve({ pendingOpen: null, operationError: message }),
    ClickedStop: ($, { platform, deviceId }) => {
      const key = stoppingKey(platform, deviceId)
      const device = $.model.state?.devices.find(candidate => candidate.platform === platform && candidate.id === deviceId)
      if (device === undefined || !isStoppable(device) || $.model.stopping.includes(key) || $.model.closing) {
        return $.evolve({})
      }
      return $.evolve({ stopping: [...$.model.stopping, key] }).run(ShutdownPanelDevice.make({ platform, deviceId }))
    },
    ClickedStopAll: $ => {
      const state = $.model.state
      if (state === null) {
        return $.evolve({})
      }
      const stoppable = runningNonPhysical(state.devices).filter(device => !$.model.stopping.includes(stoppingKey(device.platform, device.id)))
      if (stoppable.length === 0) {
        return $.evolve({})
      }
      const keys = stoppable.map(device => stoppingKey(device.platform, device.id))
      return $.evolve({ stopping: [...$.model.stopping, ...keys] }).run(
        ...stoppable.map(device => ShutdownPanelDevice.make({ platform: device.platform, deviceId: device.id })),
      )
    },
    Stopped: ($, { platform, deviceId }) => {
      const key = stoppingKey(platform, deviceId)
      return $.evolve({ stopping: $.model.stopping.filter(candidate => candidate !== key) })
    },
    FailedStop: ($, { platform, deviceId, message }) => {
      const key = stoppingKey(platform, deviceId)
      return $.evolve({
        stopping: $.model.stopping.filter(candidate => candidate !== key),
        stopError: $.model.stopError ?? message,
      })
    },
    Docked: $ => $.evolve({}),
    DismissedOperationError: $ => $.evolve({ operationError: null }),
    DismissedStopError: $ => $.evolve({ stopError: null }),
    DismissedWarning: ($, { signature }) => $.evolve({ dismissedWarning: signature, warningDetailsOpen: false }),
    ToggledWarningDetails: $ => $.evolve({ warningDetailsOpen: !$.model.warningDetailsOpen }),
    RequestedClosePanel: $ => {
      if ($.model.closing) {
        return $.evolve({})
      }
      return $.evolve({ closing: true }).run(RestoreFocusBeforeClose.make())
    },
    PanelCloseReady: $ => {
      if (!$.model.closing || $.model.instanceId === '') {
        return $.evolve({ closing: false })
      }
      return $.evolve({}).emit(IslandEvents.RunCommand({ command: 'tab.close', input: { panel: $.model.instanceId } }))
    },
  },
  view: (h, model) =>
    DevicePanelView(h, {
      restored: model.restored,
      threadId: model.threadId,
      target: targetOf(model),
      state: model.state,
      connectionError: model.connectionError,
      refreshing: model.refreshing,
      pendingOpen: model.pendingOpen,
      stopping: model.stopping,
      operationError: model.operationError,
      stopError: model.stopError,
      dismissedWarning: model.dismissedWarning,
      warningDetailsOpen: model.warningDetailsOpen,
      deviceName: model.deviceName,
    }),
})

export const DevicePanel = DevicePanelNoDeps.pipe(
  Component.provide(
    [
      ReadPanelConfig.layer,
      RefreshDeviceState.layer,
      OpenPanelDevice.layer,
      ShutdownPanelDevice.layer,
      RestoreFocusBeforeClose.layer,
      DockFloatingDevice.layer,
      WaitBeforeReconnect.layer,
    ],
    { local: true },
  ),
)

export default { component: DevicePanel, events: IslandEvents } satisfies IslandModule
