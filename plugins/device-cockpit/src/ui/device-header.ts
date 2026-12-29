import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import type { IslandModule } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { buildDevicePanelParams, DEVICE_PANEL_KIND } from '../contracts/device-cockpit-panels.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import { claimFloatingDevicePanel } from './device/device-floating-requests.ts'
import { deviceIcons } from './device/device-icons.ts'

export const DeviceHeaderMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String },
  Clicked: { threadId: Schema.String },
  Claimed: { claimed: Schema.Boolean },
})
export type DeviceHeaderMessage = typeof DeviceHeaderMessage.Type

export const DeviceHeaderModel = Schema.Struct({
  threadId: Schema.String,
})
export type DeviceHeaderModel = typeof DeviceHeaderModel.Type

export class ConfigureDeviceHeader extends Command.Service<ConfigureDeviceHeader>()(`${deviceCockpitPluginId}/ConfigureDeviceHeader`, {
  args: {},
  success: DeviceHeaderMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      const threadId = params['threadId'] ?? ''
      return () => Effect.succeed(DeviceHeaderMessage.Configured({ threadId }))
    }),
  )
}

export class ClaimDeviceHeader extends Command.Service<ClaimDeviceHeader>()(`${deviceCockpitPluginId}/ClaimDeviceHeader`, {
  args: { threadId: Schema.String },
  success: DeviceHeaderMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ threadId }) => Effect.sync(() => DeviceHeaderMessage.Claimed({ claimed: claimFloatingDevicePanel(threadId) }))),
  )
}

const DeviceHeaderDef = Html.component({
  name: 'DeviceHeaderButton',
  model: DeviceHeaderModel,
  message: DeviceHeaderMessage,
  events: IslandEvents,
})

const DeviceHeaderNoDeps = DeviceHeaderDef.make({
  init: $ => $.set({ threadId: '' }).run(ConfigureDeviceHeader.make()),
  subscriptions: () => [],
  update: {
    Configured: ($, { threadId }) => $.evolve({ threadId }),
    Clicked: ($, { threadId }) => {
      if (threadId === '') {
        return $.evolve({})
      }
      return $.run(ClaimDeviceHeader.make({ threadId }))
    },
    Claimed: ($, { claimed }) => {
      const threadId = $.model.threadId
      if (claimed || threadId === '') {
        return $.evolve({})
      }
      const params = buildDevicePanelParams({ threadId })
      return $.emit(
        IslandEvents.RunCommand({
          command: 'panel.open',
          input: { kind: DEVICE_PANEL_KIND, params: { ...params } },
        }),
      )
    },
  },
  view: (h, model) =>
    model.threadId === ''
      ? h.span.attr('hidden', '').attr('data-device-header-launcher', '')
      : h.button
          .attr('type', 'button')
          .attr('aria-label', 'Open Device for this thread')
          .attr('data-tip', 'Device')
          .attr('data-tip-side', 'bottom')
          .attr('data-thread-launcher', DEVICE_PANEL_KIND)
          .attr('data-device-header-launcher', '')
          .class(buttonClasses.iconHeader)
          .on('click', DeviceHeaderMessage.Clicked({ threadId: model.threadId }))
          .children(h.span.attr('aria-hidden', 'true').class(deviceIcons.smartphone)),
})

export const DeviceHeaderButton = DeviceHeaderNoDeps.pipe(Component.provide([ConfigureDeviceHeader.layer, ClaimDeviceHeader.layer], { local: true }))

export default { component: DeviceHeaderButton, events: IslandEvents } satisfies IslandModule
