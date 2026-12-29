import { Command, Component, Subscription } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents } from '@notrecode/web-plugin'
import type { IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Queue, Stream } from 'effect'
import { deviceCockpitStateWatch } from '../contracts/operations/state.ts'
import { DeviceSettingsMessage, LoadDeviceSettings, ReadDeviceSettings, SaveDeviceSettings } from './settings/device-settings-message.ts'
import { DeviceSettingsModel, resetProjectAccess, setProjectAccess } from './settings/device-settings-model.ts'
import { DEVICE_RECONNECT_DELAY_MS } from './device/device-reconnect.ts'
import { DeviceSettingsContent } from './settings/device-settings-view.ts'

const watchState = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient

    return Stream.callback<DeviceSettingsMessage>(queue => {
      let closing = false
      return Effect.gen(function* () {
        yield* Effect.forkScoped(
          client.stream(deviceCockpitStateWatch, {}).pipe(
            Stream.runForEach(state =>
              Effect.sync(() => {
                Queue.offerUnsafe(queue, DeviceSettingsMessage.StateWatched({ state }))
              }),
            ),
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(
              Effect.sync(() => {
                if (!closing) {
                  Queue.offerUnsafe(queue, DeviceSettingsMessage.StateStreamFailed({ message: 'The device state stream ended.' }))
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

export class WaitBeforeReconnect extends Command.Service<WaitBeforeReconnect>()('device-settings/WaitBeforeReconnect', {
  args: {},
  success: DeviceSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => Effect.sleep(Duration.millis(DEVICE_RECONNECT_DELAY_MS)).pipe(Effect.as(DeviceSettingsMessage.ReconnectWatch()))),
  )
}

const DeviceSettingsDef = Html.component({
  name: 'DeviceSettings',
  model: DeviceSettingsModel,
  message: DeviceSettingsMessage,
  events: IslandEvents,
})

export const DeviceSettingsNoDeps = DeviceSettingsDef.make({
  init: $ =>
    $.set({
      settings: null,
      tools: null,
      projects: [],
      state: null,
      lastRevision: null,
      saving: '',
      readAgain: false,
      loadError: '',
      error: '',
      saveError: '',
      stateWatchEpoch: 0,
      reconnecting: false,
      openTool: null,
    }).run(LoadDeviceSettings.make()),
  subscriptions: ({ model }) => [Subscription.make(model.stateWatchEpoch === 0 ? 'state' : `state-${model.stateWatchEpoch}`, watchState)],
  update: {
    SectionLoaded: ($, { settings, tools, projects }) => {
      const next = $.evolve({ settings, tools, projects, loadError: '', error: '', readAgain: false })
      return $.model.readAgain ? $.evolve({ settings, tools, projects, loadError: '', error: '', readAgain: false }).run(ReadDeviceSettings.make()) : next
    },
    LoadFailed: ($, { message }) => $.evolve({ settings: null, loadError: message, error: '' }),
    SettingsRead: ($, { settings }) => $.evolve({ settings, error: '' }),
    SettingsReadFailed: ($, { message }) => $.evolve({ error: message }),
    SettingsSaved: ($, { settings }) => {
      const next = $.evolve({ settings, saving: '', error: '', saveError: '', readAgain: false })
      return $.model.readAgain ? $.evolve({ settings, saving: '', error: '', saveError: '', readAgain: false }).run(ReadDeviceSettings.make()) : next
    },
    SettingsSaveFailed: ($, { message }) => {
      const next = $.evolve({ saving: '', saveError: message, readAgain: false })
      return $.model.readAgain ? $.evolve({ saving: '', saveError: message, readAgain: false }).run(ReadDeviceSettings.make()) : next
    },
    StateStreamFailed: $ => ($.model.reconnecting ? $.evolve({}) : $.evolve({ reconnecting: true }).run(WaitBeforeReconnect.make())),
    ReconnectWatch: $ => $.evolve({ stateWatchEpoch: $.model.stateWatchEpoch + 1, reconnecting: false }),
    StateWatched: ($, { state }) => {
      const moved = $.model.lastRevision !== null && $.model.lastRevision !== state.revision
      const next = $.evolve({ state, lastRevision: state.revision, readAgain: $.model.readAgain || moved })
      return moved && $.model.saving === '' && $.model.settings !== null ? next.evolve({ readAgain: false }).run(ReadDeviceSettings.make()) : next
    },
    ToggledUseDevices: $ => {
      const settings = $.model.settings
      if (settings === null || $.model.saving !== '') {
        return $
      }
      return $.evolve({ saving: 'useDevices', error: '', saveError: '' }).run(SaveDeviceSettings.make({ patch: { useDevices: !settings.useDevices } }))
    },
    ToggledAgentAccess: $ => {
      const settings = $.model.settings
      if (settings === null || !settings.useDevices || $.model.saving !== '') {
        return $
      }
      return $.evolve({ saving: 'agentAccess', error: '', saveError: '' }).run(SaveDeviceSettings.make({ patch: { agentAccess: !settings.agentAccess } }))
    },
    ToggledProjectAccess: ($, { project }) => {
      const settings = $.model.settings
      if (settings === null || !settings.useDevices || $.model.saving !== '') {
        return $
      }
      const current = settings.projectAgentAccess[project] ?? settings.agentAccess
      return $.evolve({ saving: 'project', error: '', saveError: '' }).run(
        SaveDeviceSettings.make({ patch: { projectAgentAccess: setProjectAccess(settings.projectAgentAccess, project, !current) } }),
      )
    },
    ResetProjectAccess: ($, { project }) => {
      const settings = $.model.settings
      if (settings === null || !settings.useDevices || $.model.saving !== '' || settings.projectAgentAccess[project] === undefined) {
        return $
      }
      return $.evolve({ saving: 'project', error: '', saveError: '' }).run(
        SaveDeviceSettings.make({ patch: { projectAgentAccess: resetProjectAccess(settings.projectAgentAccess, project) } }),
      )
    },
    ToggledAutoShowFloating: $ => {
      const settings = $.model.settings
      if (settings === null || $.model.saving !== '') {
        return $
      }
      return $.evolve({ saving: 'autoShowFloating', error: '', saveError: '' }).run(
        SaveDeviceSettings.make({ patch: { autoShowFloating: !settings.autoShowFloating } }),
      )
    },
    ResetAutoShowFloating: $ => {
      const settings = $.model.settings
      if (settings === null || $.model.saving !== '') {
        return $
      }
      return $.evolve({ saving: 'autoShowFloating', error: '', saveError: '' }).run(SaveDeviceSettings.make({ patch: { autoShowFloating: true } }))
    },
    ClickedToolDetails: ($, { tool }) => $.evolve({ openTool: $.model.openTool === tool ? null : tool }),
    ClickedRetry: $ =>
      $.evolve({ settings: null, tools: null, projects: [], readAgain: false, loadError: '', error: '', saveError: '' }).run(LoadDeviceSettings.make()),
  },
  view: (h, model) => DeviceSettingsContent(h, model),
})

export const DeviceSettings = DeviceSettingsNoDeps.pipe(
  Component.provide([LoadDeviceSettings.layer, ReadDeviceSettings.layer, SaveDeviceSettings.layer, WaitBeforeReconnect.layer], { local: true }),
)

export default { component: DeviceSettings, events: IslandEvents } satisfies IslandModule
