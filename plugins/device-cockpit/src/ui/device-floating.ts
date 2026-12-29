import { Command, Component, Subscription } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import type { IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Duration, Effect, Schema, Stream } from 'effect'
import { buildDevicePanelParams, DEVICE_PANEL_KIND } from '../contracts/device-cockpit-panels.ts'
import { deviceCockpitSettingsRead } from '../contracts/operations/settings.ts'
import { deviceCockpitStateWatch } from '../contracts/operations/state.ts'
import { deviceAutoShowKey, emptyDeviceAutoShowMemory, stepDeviceAutoShow } from '../domain/device-auto-show.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import {
  choiceAfterMove,
  choiceAfterResize,
  clampFloatingRect,
  computeFloatingRect,
  defaultFloatingSize,
  emptyFloatingChoice,
  FLOATING_RESIZE_HANDLES,
  floatingAspect,
  floatingCornerRadius,
  floatingDragHandleInset,
  floatingPageAllowsAutoShow,
  reshapeFloatingRect,
} from '../domain/device-floating-layout.ts'
import type { DeviceSession } from '../domain/device-state.ts'
import { DeviceSession as DeviceSessionSchema } from '../domain/device-state.ts'
import type { FloatingRect, FloatingResizeHandle } from '../domain/device-floating-layout.ts'
import { DevicePlatform } from '../domain/device-values.ts'
import { css } from '@notrecode/design/css'
import { LiveScreen } from './device/live-screen.ts'
import { DeviceFloatingBehavior } from './device/device-floating-behavior.ts'
import { DeviceFloatingMessage, FloatingBoundsSchema, FloatingChoiceSchema, FloatingRectSchema } from './device/device-floating-message.ts'
import { forgetFloatingPictureShape, floatingPictureKey, publishFloatingPictureSource } from './device/device-floating-picture.ts'
import { DeviceFloatingRequestsMount } from './device/device-floating-requests.ts'
import { readDeviceFloatingStore, writeDeviceFloatingStore } from './device/device-floating-store.ts'

const RECONNECT_DELAY_MS = 3000

const styles = {
  passthrough: css.class({ display: 'contents' }),
  root: css.class({
    position: 'fixed',
    zIndex: 30,
    boxSizing: 'border-box',
    color: 'fg',
    outlineStyle: 'none',
  }),
  surface: css.class({
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 47,
    overflow: 'hidden',
    backgroundColor: 'bg-muted',
    boxShadow: 'palette',
  }),
  ring: css.class({
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 48,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    pointerEvents: 'none',
  }),
  dragBarGroup: css.class({
    position: 'absolute',
    top: '-24px',
    left: 0,
    right: 0,
    height: '24px',
    zIndex: 49,
  }),
  dragBar: css.class({
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    boxSizing: 'border-box',
    height: '20px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'grab',
    touchAction: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    boxShadow: 'popover',
    backdropFilter: 'blur(8px)',
    color: 'fg-muted',
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
  }),
  dragBarHidden: css.class({ opacity: 0, touch: { opacity: 1 } }),
  dragBarVisible: css.class({ opacity: 1 }),
  gripMark: css.class({
    display: 'inline-flex',
    flex: 'none',
    width: '16px',
    height: '8px',
    backgroundColor: 'currentColor',
    maskRepeat: 'no-repeat',
    maskPosition: 'center',
    maskSize: 'contain',
    maskImage:
      "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 8' fill='black'%3E%3Ccircle cx='3' cy='4' r='1.4'/%3E%3Ccircle cx='8' cy='4' r='1.4'/%3E%3Ccircle cx='13' cy='4' r='1.4'/%3E%3C/svg%3E\")",
  }),
  pill: css.class({
    position: 'absolute',
    zIndex: 49,
    display: 'flex',
    alignItems: 'center',
    gap: 0.25,
    height: '32px',
    padding: 0.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    backdropFilter: 'blur(8px)',
    cursor: 'grab',
    whiteSpace: 'nowrap',
    touchAction: 'none',
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
  }),
  pillHidden: css.class({ opacity: 0, pointerEvents: 'none' }),
  pillOpen: css.class({ opacity: 1, pointerEvents: 'auto' }),
  pillButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    cursor: 'pointer',
    color: 'fg-muted',
  }),
  panelIcon: css.class({
    display: 'inline-flex',
    flex: 'none',
    width: '16px',
    height: '16px',
    backgroundColor: 'currentColor',
    maskRepeat: 'no-repeat',
    maskPosition: 'center',
    maskSize: 'contain',
    maskImage:
      "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='18' height='18' x='3' y='3' rx='2'/%3E%3Cpath d='M15 3v18'/%3E%3C/svg%3E\")",
  }),
  resizeBase: css.class({ position: 'absolute', zIndex: 49, touchAction: 'none' }),
  resizeN: css.class({ top: '-4px', left: 0, right: 0, height: '8px', cursor: 'ns-resize' }),
  resizeS: css.class({ bottom: '-4px', left: 0, right: 0, height: '8px', cursor: 'ns-resize' }),
  resizeE: css.class({ top: 0, right: '-4px', bottom: 0, width: '8px', cursor: 'ew-resize' }),
  resizeW: css.class({ top: 0, left: '-4px', bottom: 0, width: '8px', cursor: 'ew-resize' }),
  resizeNe: css.class({ top: '-8px', right: '-8px', width: '16px', height: '16px', cursor: 'nesw-resize' }),
  resizeNw: css.class({ top: '-8px', left: '-8px', width: '16px', height: '16px', cursor: 'nwse-resize' }),
  resizeSe: css.class({ right: '-8px', bottom: '-8px', width: '16px', height: '16px', cursor: 'nwse-resize' }),
  resizeSw: css.class({ left: '-8px', bottom: '-8px', width: '16px', height: '16px', cursor: 'nesw-resize' }),
}

const resizeClassOf = {
  n: styles.resizeN,
  s: styles.resizeS,
  e: styles.resizeE,
  w: styles.resizeW,
  ne: styles.resizeNe,
  nw: styles.resizeNw,
  se: styles.resizeSe,
  sw: styles.resizeSw,
} satisfies Readonly<Record<FloatingResizeHandle, string>>

const FloatingMemorySchema = Schema.Struct({
  baseline: Schema.Boolean,
  known: Schema.Array(Schema.String),
  dismissed: Schema.Array(Schema.String),
})

const FloatingActiveSchema = Schema.Struct({
  key: Schema.String,
  threadId: Schema.String,
  platform: DevicePlatform,
  deviceId: Schema.String,
  openedAt: Schema.Finite,
  name: Schema.String,
  version: Schema.String,
  aspect: Schema.Finite,
})

const FloatingDeviceSchema = Schema.Struct({
  id: Schema.String,
  platform: DevicePlatform,
  name: Schema.String,
  version: Schema.String,
})

const nonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const DeviceFloatingModel = Schema.Struct({
  threadId: Schema.String,
  memory: FloatingMemorySchema,
  devices: Schema.Array(FloatingDeviceSchema),
  sessions: Schema.Array(DeviceSessionSchema),
  active: Schema.NullOr(FloatingActiveSchema),
  choice: FloatingChoiceSchema,
  rect: Schema.NullOr(FloatingRectSchema),
  bounds: Schema.NullOr(FloatingBoundsSchema),
  measured: Schema.Boolean,
  pillOpen: Schema.Boolean,
  settingsRequestId: nonNegativeInt,
  pendingSettingsRequest: Schema.NullOr(nonNegativeInt),
  settingsSessions: Schema.Array(DeviceSessionSchema),
  retrySettings: Schema.Array(DeviceSessionSchema),
  docked: Schema.Array(Schema.String),
  watchEpoch: nonNegativeInt,
  reconnecting: Schema.Boolean,
  restored: Schema.Boolean,
})
export type DeviceFloatingModel = typeof DeviceFloatingModel.Type

const initialModel: DeviceFloatingModel = {
  threadId: '',
  memory: emptyDeviceAutoShowMemory,
  devices: [],
  sessions: [],
  active: null,
  choice: emptyFloatingChoice,
  rect: null,
  bounds: null,
  measured: false,
  pillOpen: false,
  settingsRequestId: 0,
  pendingSettingsRequest: null,
  settingsSessions: [],
  retrySettings: [],
  docked: [],
  watchEpoch: 0,
  reconnecting: false,
  restored: false,
}

const persist = (model: DeviceFloatingModel): void => {
  writeDeviceFloatingStore(model.threadId, {
    memory: model.memory,
    active: model.active,
    choice: model.choice,
  })
}

const pageWidthNow = (): number => {
  // SAFETY: a browser page's globalThis carries window's innerWidth; other hosts simply have no such field and the check below keeps the default.
  const value = (globalThis as { readonly innerWidth?: unknown }).innerWidth
  return typeof value === 'number' && Number.isFinite(value) ? value : 1440
}

const sessionIdentity = (session: DeviceSession): string => `${deviceAutoShowKey(session)}:${session.openedAt}`

const uniqueSessions = (sessions: ReadonlyArray<DeviceSession>): ReadonlyArray<DeviceSession> => {
  const seen = new Set<string>()
  return sessions.filter(session => {
    const id = sessionIdentity(session)
    if (seen.has(id)) {
      return false
    }
    seen.add(id)
    return true
  })
}

const liveSessions = (sessions: ReadonlyArray<DeviceSession>, model: DeviceFloatingModel): ReadonlyArray<DeviceSession> =>
  sessions.filter(session => model.sessions.some(live => sessionIdentity(live) === sessionIdentity(session)))

const activeFromSession = (session: DeviceSession, model: DeviceFloatingModel) => {
  const device = model.devices.find(
    candidate =>
      candidate.platform === session.platform && (candidate.id === session.deviceId || (session.openedAs !== undefined && candidate.id === session.openedAs)),
  )
  return {
    key: deviceAutoShowKey(session),
    threadId: session.threadId,
    platform: session.platform,
    deviceId: session.openedAs ?? session.deviceId,
    openedAt: session.openedAt,
    name: device?.name ?? '',
    version: device?.version ?? '',
    aspect: floatingAspect(session.platform),
  }
}

const rectFor = (
  active: NonNullable<DeviceFloatingModel['active']>,
  choice: DeviceFloatingModel['choice'],
  bounds: DeviceFloatingModel['bounds'],
): FloatingRect | null => (bounds === null ? null : computeFloatingRect(choice, bounds, active.aspect))

const clearActive = (model: DeviceFloatingModel): DeviceFloatingModel => {
  if (model.active !== null) {
    forgetFloatingPictureShape(floatingPictureKey(model.threadId, model.active.key))
  }
  return {
    ...model,
    active: null,
    choice: emptyFloatingChoice,
    rect: null,
    pillOpen: false,
  }
}

export class ReadFloatingParams extends Command.Service<ReadFloatingParams>()(`${deviceCockpitPluginId}/ReadFloatingParams`, {
  args: {},
  success: DeviceFloatingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      const threadId = params['threadId'] ?? ''
      return () => Effect.succeed(DeviceFloatingMessage.Configured({ threadId }))
    }),
  )
}

export class ReadFloatingSettings extends Command.Service<ReadFloatingSettings>()(`${deviceCockpitPluginId}/ReadFloatingSettings`, {
  args: { requestId: nonNegativeInt, sessions: Schema.Array(DeviceSessionSchema) },
  success: DeviceFloatingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ requestId, sessions }) =>
        client.invoke(deviceCockpitSettingsRead, {}).pipe(
          Effect.match({
            onSuccess: settings =>
              DeviceFloatingMessage.SettingsRead({
                requestId,
                sessions,
                autoShowFloating: settings.autoShowFloating,
              }),
            onFailure: () => DeviceFloatingMessage.SettingsFailed({ requestId }),
          }),
        )
    }),
  )
}

export class WaitFloatingReconnect extends Command.Service<WaitFloatingReconnect>()(`${deviceCockpitPluginId}/WaitFloatingReconnect`, {
  args: {},
  success: DeviceFloatingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => Effect.sleep(Duration.millis(RECONNECT_DELAY_MS)).pipe(Effect.as(DeviceFloatingMessage.ReconnectWatch()))),
  )
}

const DeviceFloatingDef = Html.component({
  name: 'DeviceFloatingPreview',
  model: DeviceFloatingModel,
  message: DeviceFloatingMessage,
  events: IslandEvents,
})

export const DeviceFloatingNoDeps = DeviceFloatingDef.make({
  init: $ => $.set(initialModel).run(ReadFloatingParams.make()),
  subscriptions: ({ model }) => {
    if (model.threadId === '') {
      return []
    }
    const name = model.watchEpoch === 0 ? 'device-floating-state' : `device-floating-state-${model.watchEpoch}`
    return [
      Subscription.make(
        name,
        Stream.unwrap(
          Effect.gen(function* () {
            const client = yield* KernelClient

            return client.stream(deviceCockpitStateWatch, {})
          }),
        ).pipe(
          Stream.map(state => DeviceFloatingMessage.ReceivedState({ state })),
          Stream.catch(() => Stream.make(DeviceFloatingMessage.StateStreamFailed())),
        ),
      ),
    ]
  },
  update: {
    Configured: ($, { threadId }) => {
      if (threadId === '') {
        return $.set({ ...initialModel })
      }
      const stored = readDeviceFloatingStore(threadId)
      return $.set({
        ...initialModel,
        threadId,
        memory: stored.memory,
        active: stored.active,
        choice: stored.choice,
        restored: stored.active !== null,
      })
    },
    ReceivedState: ($, { state }) => {
      const model = $.model
      const threadId = model.threadId
      if (threadId === '') {
        return $.evolve({})
      }
      const devices = state.devices.map(device => ({
        id: String(device.id),
        platform: device.platform,
        name: device.name,
        version: device.version,
      }))
      const sessions = state.sessions.filter(session => session.threadId === threadId)
      const docked = model.docked.filter(key => sessions.some(session => deviceAutoShowKey(session) === key))
      const step = stepDeviceAutoShow(model.memory, { _tag: 'State', sessions })
      const show = step.show.filter(session => !docked.includes(deviceAutoShowKey(session)))
      const wasRestored = model.restored
      let current: DeviceFloatingModel = { ...model, devices, sessions, memory: step.memory, docked, restored: false }
      const previousActive = model.active
      if (previousActive !== null) {
        const match = sessions.find(session => deviceAutoShowKey(session) === previousActive.key)
        if (match === undefined) {
          current = clearActive(current)
        } else if (wasRestored && previousActive.openedAt !== 0 && match.openedAt !== previousActive.openedAt) {
          current = clearActive(current)
        } else {
          const device = devices.find(
            candidate =>
              candidate.platform === match.platform && (candidate.id === match.deviceId || (match.openedAs !== undefined && candidate.id === match.openedAs)),
          )
          current = {
            ...current,
            active: {
              ...previousActive,
              threadId,
              platform: match.platform,
              deviceId: match.openedAs ?? match.deviceId,
              openedAt: match.openedAt,
              name: device?.name ?? previousActive.name,
              version: device?.version ?? previousActive.version,
            },
          }
        }
      }
      const waiting = uniqueSessions([...liveSessions(model.settingsSessions, current), ...liveSessions(model.retrySettings, current), ...show])
      if (waiting.length === 0) {
        const next: DeviceFloatingModel = {
          ...current,
          pendingSettingsRequest: null,
          settingsSessions: [],
          retrySettings: [],
        }
        persist(next)
        return $.set(next)
      }
      const waitingSignature = waiting.map(sessionIdentity).join('|')
      const pendingSignature = model.settingsSessions.map(sessionIdentity).join('|')
      if (model.pendingSettingsRequest !== null && waitingSignature === pendingSignature) {
        persist(current)
        return $.set(current)
      }
      const requestId = model.settingsRequestId + 1
      const next: DeviceFloatingModel = {
        ...current,
        settingsRequestId: requestId,
        pendingSettingsRequest: requestId,
        settingsSessions: waiting,
        retrySettings: [],
      }
      persist(next)
      return $.set(next).run(ReadFloatingSettings.make({ requestId, sessions: waiting }))
    },
    StateStreamFailed: $ => ($.model.reconnecting ? $.evolve({}) : $.evolve({ reconnecting: true }).run(WaitFloatingReconnect.make())),
    ReconnectWatch: $ => $.evolve({ watchEpoch: $.model.watchEpoch + 1, reconnecting: false }),
    SettingsRead: ($, { requestId, sessions, autoShowFloating }) => {
      const model = $.model
      if (requestId !== model.pendingSettingsRequest) {
        return $.evolve({})
      }
      const cleared: DeviceFloatingModel = {
        ...model,
        pendingSettingsRequest: null,
        settingsSessions: [],
        retrySettings: [],
      }
      if (!autoShowFloating || !floatingPageAllowsAutoShow(pageWidthNow())) {
        return $.set(cleared)
      }
      const stillWaiting = new Set(model.settingsSessions.map(sessionIdentity))
      const candidates = liveSessions(sessions, model).filter(session => stillWaiting.has(sessionIdentity(session)))
      const newest = [...candidates].sort((left, right) => left.openedAt - right.openedAt).at(-1)
      if (newest === undefined || model.memory.dismissed.includes(deviceAutoShowKey(newest))) {
        return $.set(cleared)
      }
      if (cleared.active !== null && cleared.active.key === deviceAutoShowKey(newest)) {
        return $.set(cleared)
      }
      if (cleared.active !== null) {
        forgetFloatingPictureShape(floatingPictureKey(cleared.threadId, cleared.active.key))
      }
      const active = activeFromSession(newest, cleared)
      const next: DeviceFloatingModel = {
        ...cleared,
        active,
        rect: rectFor(active, cleared.choice, cleared.bounds),
        pillOpen: false,
      }
      persist(next)
      return $.set(next)
    },
    SettingsFailed: ($, { requestId }) => {
      const model = $.model
      if (requestId !== model.pendingSettingsRequest) {
        return $.evolve({})
      }
      const retry = liveSessions(model.settingsSessions, model)
      return $.evolve({
        pendingSettingsRequest: null,
        settingsSessions: [],
        retrySettings: retry,
      })
    },
    WindowBounds: ($, { bounds }) => {
      const model = $.model
      if (bounds.width <= 0 || bounds.height <= 0) {
        return $.evolve({})
      }
      const rect = model.active === null ? null : rectFor(model.active, model.choice, bounds)
      const next: DeviceFloatingModel = { ...model, bounds, measured: true, rect }
      return $.set(next)
    },
    Moved: ($, { left, top }) => {
      const model = $.model
      if (model.active === null || model.rect === null) {
        return $.evolve({})
      }
      const candidate =
        model.bounds === null ? { ...model.rect, left, top } : clampFloatingRect({ ...model.rect, left, top }, model.bounds, model.active.aspect)
      const choice = choiceAfterMove(model.choice, candidate)
      const rect = rectFor(model.active, choice, model.bounds) ?? candidate
      const next: DeviceFloatingModel = { ...model, choice, rect }
      persist(next)
      return $.set(next)
    },
    Resized: ($, { rect }) => {
      const model = $.model
      if (model.active === null) {
        return $.evolve({})
      }
      const choice = choiceAfterResize(rect)
      const nextRect = rectFor(model.active, choice, model.bounds) ?? rect
      const next: DeviceFloatingModel = { ...model, choice, rect: nextRect }
      persist(next)
      return $.set(next)
    },
    PictureShapeChanged: ($, { aspect }) => {
      const model = $.model
      const active = model.active
      if (active === null || active.aspect === aspect) {
        return $.evolve({})
      }
      if (model.bounds === null) {
        const next: DeviceFloatingModel = { ...model, active: { ...active, aspect } }
        persist(next)
        return $.set(next)
      }
      const previousRect = model.rect ?? computeFloatingRect(model.choice, model.bounds, active.aspect)
      const reshaped = reshapeFloatingRect(previousRect, model.choice, model.bounds, aspect)
      const next: DeviceFloatingModel = {
        ...model,
        active: { ...active, aspect },
        choice: reshaped.choice,
        rect: reshaped.rect,
      }
      persist(next)
      return $.set(next)
    },
    PillOpenChanged: ($, { open }) => $.evolve({ pillOpen: open }),
    FloatingRequested: ($, { threadId, platform, deviceId, name, version }) => {
      const model = $.model
      if (threadId !== model.threadId || model.threadId === '') {
        return $.evolve({})
      }
      const key = deviceAutoShowKey({ platform, deviceId })
      const docked = model.docked.filter(candidate => candidate !== key)
      const memory = model.memory.dismissed.includes(key)
        ? { ...model.memory, dismissed: model.memory.dismissed.filter(candidate => candidate !== key) }
        : model.memory
      const liveSession = model.sessions.find(session => deviceAutoShowKey(session) === key)
      if (model.active !== null && model.active.key === key) {
        const next: DeviceFloatingModel = {
          ...model,
          memory,
          docked,
          active: {
            ...model.active,
            openedAt: model.active.openedAt === 0 && liveSession !== undefined ? liveSession.openedAt : model.active.openedAt,
            name: name === '' ? model.active.name : name,
            version: version === '' ? model.active.version : version,
          },
        }
        persist(next)
        return $.set(next)
      }
      if (model.active !== null) {
        forgetFloatingPictureShape(floatingPictureKey(model.threadId, model.active.key))
      }
      const active = {
        key,
        threadId: model.threadId,
        platform,
        deviceId,
        openedAt: liveSession?.openedAt ?? 0,
        name,
        version,
        aspect: floatingAspect(platform),
      }
      const next: DeviceFloatingModel = {
        ...model,
        memory,
        docked,
        active,
        rect: rectFor(active, model.choice, model.bounds),
        pillOpen: false,
      }
      persist(next)
      return $.set(next)
    },
    DockedRequested: ($, { platform, deviceId }) => {
      const model = $.model
      const key = deviceAutoShowKey({ platform, deviceId })
      const settingsSessions = model.settingsSessions.filter(session => deviceAutoShowKey(session) !== key)
      const retrySettings = model.retrySettings.filter(session => deviceAutoShowKey(session) !== key)
      const docked = model.docked.includes(key) ? model.docked : [...model.docked, key]
      const activeMatches = model.active !== null && model.active.key === key
      if (
        !activeMatches &&
        settingsSessions.length === model.settingsSessions.length &&
        retrySettings.length === model.retrySettings.length &&
        docked === model.docked
      ) {
        return $.evolve({})
      }
      const base = activeMatches ? clearActive(model) : model
      const next = { ...base, settingsSessions, retrySettings, docked }
      persist(next)
      return $.set(next)
    },
    ClickedOpenInPanel: ($, _) => {
      const model = $.model
      const active = model.active
      if (active === null || model.threadId === '') {
        return $.evolve({})
      }
      const params = buildDevicePanelParams({
        threadId: model.threadId,
        platform: active.platform,
        deviceId: active.deviceId,
      })
      const next = clearActive(model)
      persist(next)
      return $.set(next).emit(
        IslandEvents.OpenPanel({
          kind: DEVICE_PANEL_KIND,
          params: {
            threadId: params.threadId,
            panelKey: params.panelKey,
            platform: params.platform ?? active.platform,
            deviceId: params.deviceId ?? active.deviceId,
          },
          beside: true,
        }),
      )
    },
    ClickedClose: ($, _) => {
      const model = $.model
      const active = model.active
      if (active === null) {
        return $.evolve({})
      }
      const step = stepDeviceAutoShow(model.memory, { _tag: 'PersonClosed', key: active.key })
      const next = clearActive({ ...model, memory: step.memory })
      persist(next)
      return $.set(next)
    },
  },
  view: (h, model) => {
    if (model.threadId === '') {
      return h.span([])
    }
    const active = model.active
    const requestMount = DeviceFloatingRequestsMount({ threadId: model.threadId, floating: active !== null })
    if (active === null) {
      return h.span.class(styles.passthrough).onMount(requestMount)
    }
    const rect =
      model.rect ??
      (() => {
        const size = defaultFloatingSize(active.aspect)
        return { left: 0, top: 0, width: Math.round(size.width), height: Math.round(size.height) }
      })()
    const radius = floatingCornerRadius(active.platform, rect.width, rect.height)
    const inset = floatingDragHandleInset(radius)
    const placed = model.measured && model.rect !== null
    const pillClass = model.pillOpen ? styles.pillOpen : styles.pillHidden
    const barClass = model.pillOpen ? styles.dragBarVisible : styles.dragBarHidden
    const pictureKey = floatingPictureKey(model.threadId, active.key)
    return h.span
      .class(styles.passthrough)
      .onMount(requestMount)
      .children(
        h.section
          .class(styles.root)
          .attr('aria-label', 'Floating device preview')
          .attr('data-floating-preview', '')
          .attr('data-floating-thread-id', model.threadId)
          .attr('data-floating-device-key', active.key)
          .attr('data-floating-platform', active.platform)
          .attr('data-placed', placed ? 'true' : 'false')
          .attr('data-pill-open', model.pillOpen ? 'true' : 'false')
          .style({
            left: `${rect.left}px`,
            top: `${rect.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`,
            visibility: placed ? 'visible' : 'hidden',
          })
          .onMount(
            DeviceFloatingBehavior({
              pictureKey,
              aspect: active.aspect,
              rect: model.rect,
              pillOpen: model.pillOpen,
            }),
          )
          .children(
            h.div
              .class(styles.dragBarGroup)
              .attr('data-floating-handle-group', '')
              .children(
                h.div
                  .class(classes(styles.dragBar, barClass))
                  .attr('data-floating-drag', '')
                  .attr('role', 'button')
                  .attr('tabindex', '0')
                  .attr('aria-label', 'Move floating device')
                  .attr('data-tip', 'Move floating device')
                  .style({
                    borderRadius: 'lg',
                    backgroundColor: 'color-mix(in srgb, var(--notre-color-bg-raised) 92%, transparent)',
                  })
                  .children(h.span.attr('aria-hidden', 'true').class(styles.gripMark)),
              ),
            h.div
              .class(styles.surface)
              .attr('data-floating-surface', '')
              .style({ borderRadius: `${radius}px` })
              .children(
                LiveScreen(h, {
                  key: active.key,
                  props: {
                    threadId: model.threadId,
                    deviceId: active.deviceId,
                    platform: active.platform,
                    deviceName: active.name,
                    deviceDescription: active.version === '' ? '' : `localhost · ${active.version}`,
                    reserveRail: false,
                    onPictureSource: source => {
                      publishFloatingPictureSource(pictureKey, source)
                    },
                  },
                }),
              ),
            h.div.class(styles.ring).style({ borderRadius: `${radius}px` }),
            h.div
              .class(classes(styles.pill, pillClass))
              .attr('data-floating-pill', '')
              .style({
                top: `${inset}px`,
                right: `${inset}px`,
                borderRadius: 'lg',
                backgroundColor: 'color-mix(in srgb, var(--notre-color-bg-raised) 92%, transparent)',
              })
              .children(
                h.button
                  .attr('type', 'button')
                  .attr('aria-label', 'Open preview in right panel')
                  .attr('data-tip', 'Open in right panel')
                  .attr('data-floating-open-panel', '')
                  .class(classes(buttonClasses.iconSm, styles.pillButton))
                  .on('click', DeviceFloatingMessage.ClickedOpenInPanel())
                  .children(h.span.attr('aria-hidden', 'true').class(styles.panelIcon)),
                h.button
                  .attr('type', 'button')
                  .attr('aria-label', 'Close floating preview')
                  .attr('data-tip', 'Close floating preview')
                  .attr('data-floating-close', '')
                  .class(classes(buttonClasses.iconSm, styles.pillButton))
                  .on('click', DeviceFloatingMessage.ClickedClose())
                  .children(h.span.attr('aria-hidden', 'true').class(iconMasks.close)),
              ),
            FLOATING_RESIZE_HANDLES.map(handle =>
              h.div.key(handle).class(classes(styles.resizeBase, resizeClassOf[handle])).attr('data-floating-resize', handle).attr('role', 'presentation'),
            ),
          ),
      )
  },
})

export const DeviceFloating = DeviceFloatingNoDeps.pipe(
  Component.provide([ReadFloatingParams.layer, ReadFloatingSettings.layer, WaitFloatingReconnect.layer], { local: true }),
)

export default { component: DeviceFloating, events: IslandEvents } satisfies IslandModule
