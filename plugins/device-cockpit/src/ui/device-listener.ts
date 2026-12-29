import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import type { IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Schema, Stream } from 'effect'
import { buildDevicePanelParams, DEVICE_PANEL_KIND } from '../contracts/device-cockpit-panels.ts'
import { emptyDeviceAutoShowMemory, stepDeviceAutoShow } from '../domain/device-auto-show.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import { DeviceCockpitState as DeviceCockpitStateSchema, DeviceSession as DeviceSessionSchema } from '../domain/device-state.ts'
import { readDeviceSettings, deviceStateChanges } from './queries/device-cockpit.ts'

export const LISTENER_RECONNECT_DELAY_MS = 3000

const DeviceAutoShowMemorySchema = Schema.Struct({
  baseline: Schema.Boolean,
  known: Schema.Array(Schema.String),
  dismissed: Schema.Array(Schema.String),
})

export const DeviceListenerMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String },
  ReceivedState: { state: DeviceCockpitStateSchema },
  ListenerSettingsRead: { sessions: Schema.Array(DeviceSessionSchema), autoShowFloating: Schema.Boolean },
  ListenerSettingsFailed: {},
  StateStreamFailed: {},
  ReconnectWatch: {},
})
export type DeviceListenerMessage = typeof DeviceListenerMessage.Type

export const DeviceListenerModel = Schema.Struct({
  threadId: Schema.String,
  memory: DeviceAutoShowMemorySchema,
  watchEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reconnecting: Schema.Boolean,
})
export type DeviceListenerModel = typeof DeviceListenerModel.Type

export class ConfigureListener extends Command.Service<ConfigureListener>()(`${deviceCockpitPluginId}/ConfigureListener`, {
  args: {},
  success: DeviceListenerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      const threadId = params['threadId'] ?? ''
      return () => Effect.succeed(DeviceListenerMessage.Configured({ threadId }))
    }),
  )
}

export class ReadListenerSettings extends Command.Service<ReadListenerSettings>()(`${deviceCockpitPluginId}/ReadListenerSettings`, {
  args: { sessions: Schema.Array(DeviceSessionSchema) },
  success: DeviceListenerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ sessions }) =>
        readDeviceSettings().pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: settings => DeviceListenerMessage.ListenerSettingsRead({ sessions, autoShowFloating: settings.autoShowFloating }),
            onFailure: () => DeviceListenerMessage.ListenerSettingsFailed(),
          }),
        )
    }),
  )
}

export class WaitBeforeReconnect extends Command.Service<WaitBeforeReconnect>()(`${deviceCockpitPluginId}/WaitBeforeReconnect`, {
  args: {},
  success: DeviceListenerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => Effect.sleep(Duration.millis(LISTENER_RECONNECT_DELAY_MS)).pipe(Effect.as(DeviceListenerMessage.ReconnectWatch()))),
  )
}

const DeviceListenerDef = Html.component({
  name: 'DevicePanelListener',
  model: DeviceListenerModel,
  message: DeviceListenerMessage,
  events: IslandEvents,
})

export const DeviceListenerNoDeps = DeviceListenerDef.make({
  init: $ => $.set({ threadId: '', memory: emptyDeviceAutoShowMemory, watchEpoch: 0, reconnecting: false }).run(ConfigureListener.make()),
  subscriptions: ({ model }) => {
    if (model.threadId === '') {
      return []
    }
    const name = model.watchEpoch === 0 ? 'device-listener-state' : `device-listener-state-${model.watchEpoch}`
    return [
      Subscription.make(
        name,
        deviceStateChanges.pipe(
          Stream.map(state => DeviceListenerMessage.ReceivedState({ state })),
          Stream.catch(() => Stream.make(DeviceListenerMessage.StateStreamFailed())),
        ),
      ),
    ]
  },
  update: {
    Configured: ($, { threadId }) => $.evolve({ threadId, memory: emptyDeviceAutoShowMemory }),
    ReceivedState: ($, { state }) => {
      const threadId = $.model.threadId
      if (threadId === '') {
        return $.evolve({})
      }
      const current = state.sessions.filter(session => session.threadId === threadId)
      const step = stepDeviceAutoShow($.model.memory, { _tag: 'State', sessions: current })
      return step.show.length === 0
        ? $.evolve({ memory: step.memory })
        : $.evolve({ memory: step.memory }).run(ReadListenerSettings.make({ sessions: step.show }))
    },
    ListenerSettingsRead: ($, { sessions, autoShowFloating }) => {
      const threadId = $.model.threadId
      if (autoShowFloating || threadId === '') {
        return $.evolve({})
      }
      const events = sessions.map(session => {
        const deviceId = session.openedAs ?? session.deviceId
        const params = buildDevicePanelParams({ threadId, platform: session.platform, deviceId })
        return IslandEvents.RunCommand({
          command: 'panel.open',
          input: { kind: DEVICE_PANEL_KIND, params: { ...params }, background: true },
        })
      })
      return $.evolve({}).emit(...events)
    },
    ListenerSettingsFailed: $ => $.evolve({}),
    StateStreamFailed: $ => ($.model.reconnecting ? $.evolve({}) : $.evolve({ reconnecting: true }).run(WaitBeforeReconnect.make())),
    ReconnectWatch: $ => $.evolve({ watchEpoch: $.model.watchEpoch + 1, reconnecting: false }),
  },
  view: h => h.span.attr('hidden', '').attr('data-device-listener', ''),
})

export const DeviceListener = DeviceListenerNoDeps.pipe(
  Component.provide([ConfigureListener.layer, ReadListenerSettings.layer, WaitBeforeReconnect.layer], { local: true }),
)

export default { component: DeviceListener, events: IslandEvents } satisfies IslandModule
