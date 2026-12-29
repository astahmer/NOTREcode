import { Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { defaultDeviceCockpitSettings } from '../../../src/domain/device-settings.ts'
import { initialDeviceCockpitState } from '../../../src/domain/device-state.ts'
import { deviceToolNames, deviceToolSpecs } from '../../../src/domain/device-tools.ts'
import { DeviceSettingsNoDeps, WaitBeforeReconnect } from '../../../src/ui/settings.ts'
import { DeviceSettingsMessage, LoadDeviceSettings, ReadDeviceSettings, SaveDeviceSettings } from '../../../src/ui/settings/device-settings-message.ts'

const plan = {
  tools: deviceToolNames.map(name => ({
    name,
    version: deviceToolSpecs[name].version,
    source: deviceToolSpecs[name].source,
    sizeBytes: deviceToolSpecs[name].sizeBytes,
    destination: `/tmp/device-cockpit-test/${name}`,
    installed: false,
  })),
}
const projects = [
  { path: '/work/a', name: 'Work A' },
  { path: '/work/b', name: 'Work B' },
]
const stateAt = (revision: number, service: 'disabled' | 'ready' = 'disabled') => ({
  ...initialDeviceCockpitState(),
  revision,
  service: { state: service, detail: null },
})

const loaded = () =>
  Effect.gen(function* () {
    const s = yield* Story.make(DeviceSettingsNoDeps, {})

    s.expectExact(LoadDeviceSettings).resolve(
      LoadDeviceSettings,
      DeviceSettingsMessage.SectionLoaded({ settings: defaultDeviceCockpitSettings, tools: plan, projects }),
    )
    return s
  })

describe('DeviceSettings story', () => {
  it.effect('loads settings, then reads them again without a reload when the state revision moves', () =>
    Effect.gen(function* () {
      const s = yield* loaded()
      expect(s.subscriptions).toEqual(['state'])
      expect(s.model.settings).toEqual(defaultDeviceCockpitSettings)
      expect(s.model.tools).toEqual(plan)
      expect(s.model.projects).toEqual(projects)

      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(0) })).expectNone()
      expect(s.model.lastRevision).toBe(0)

      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(1, 'ready') })).expectExact(ReadDeviceSettings)
      expect(s.model.lastRevision).toBe(1)
      const changed = { ...defaultDeviceCockpitSettings, useDevices: true, agentAccess: true, autoShowFloating: false }
      s.resolve(ReadDeviceSettings, DeviceSettingsMessage.SettingsRead({ settings: changed })).expectNone()
      expect(s.model.settings).toEqual(changed)
    }),
  )

  it.effect('reads once more when the state moved while a save ran or before the settings were loaded', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DeviceSettingsNoDeps, {})
      s.keepPending(LoadDeviceSettings)
      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(0) }))
      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(1, 'ready') }))
      expect(s.model.readAgain).toBe(true)
      s.expectHas(LoadDeviceSettings)
      s.resolve(LoadDeviceSettings, DeviceSettingsMessage.SectionLoaded({ settings: defaultDeviceCockpitSettings, tools: plan, projects }))
      s.expectExact(ReadDeviceSettings)
      expect(s.model.readAgain).toBe(false)
      const afterLoad = { ...defaultDeviceCockpitSettings, autoShowFloating: false }
      s.resolve(ReadDeviceSettings, DeviceSettingsMessage.SettingsRead({ settings: afterLoad }))
      expect(s.model.settings).toEqual(afterLoad)

      s.send(DeviceSettingsMessage.ToggledAutoShowFloating())
      s.keepPending(SaveDeviceSettings)
      s.expectHas(SaveDeviceSettings.make({ patch: { autoShowFloating: true } }))
      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(2, 'ready') }))
      expect(s.model.readAgain).toBe(true)
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: defaultDeviceCockpitSettings }))
      s.expectExact(ReadDeviceSettings)
      expect(s.model.readAgain).toBe(false)
      const final = { ...defaultDeviceCockpitSettings, autoShowFloating: false }
      s.resolve(ReadDeviceSettings, DeviceSettingsMessage.SettingsRead({ settings: final }))
      expect(s.model.settings).toEqual(final)
    }),
  )

  it.effect('saves each toggle, re-reads the server state after devices go off, and keeps agents off until enabled again', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DeviceSettingsNoDeps, {})
      const enabled = {
        ...defaultDeviceCockpitSettings,
        useDevices: true,
        agentAccess: true,
        projectAgentAccess: { '/work/a': false, '/work/b': true },
        onboardingCompleted: true,
      }
      s.expectExact(LoadDeviceSettings).resolve(LoadDeviceSettings, DeviceSettingsMessage.SectionLoaded({ settings: enabled, tools: plan, projects }))

      s.send(DeviceSettingsMessage.ToggledProjectAccess({ project: '/work/b' }))
        .expectExact(SaveDeviceSettings.make({ patch: { projectAgentAccess: { '/work/a': false, '/work/b': false } } }))
        .resolve(
          SaveDeviceSettings,
          DeviceSettingsMessage.SettingsSaved({ settings: { ...enabled, projectAgentAccess: { '/work/a': false, '/work/b': false } } }),
        )
      expect(s.model.saving).toBe('')

      s.send(DeviceSettingsMessage.ResetProjectAccess({ project: '/work/a' }))
        .expectExact(SaveDeviceSettings.make({ patch: { projectAgentAccess: { '/work/b': false } } }))
        .resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: { ...enabled, projectAgentAccess: { '/work/b': false } } }))

      s.send(DeviceSettingsMessage.ToggledAutoShowFloating())
        .expectExact(SaveDeviceSettings.make({ patch: { autoShowFloating: false } }))
        .resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: { ...enabled, autoShowFloating: false } }))
      expect(s.model.settings?.autoShowFloating).toBe(false)
      s.send(DeviceSettingsMessage.ResetAutoShowFloating())
        .expectExact(SaveDeviceSettings.make({ patch: { autoShowFloating: true } }))
        .resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: enabled }))

      s.send(DeviceSettingsMessage.ToggledUseDevices())
        .expectExact(SaveDeviceSettings.make({ patch: { useDevices: false } }))
        .resolve(
          SaveDeviceSettings,
          DeviceSettingsMessage.SettingsSaved({
            settings: { ...enabled, useDevices: false, agentAccess: false, projectAgentAccess: { '/work/a': false } },
          }),
        )
      expect(s.model.settings?.projectAgentAccess).toEqual({ '/work/a': false })

      s.send(DeviceSettingsMessage.ToggledAgentAccess()).expectNone()
      s.send(DeviceSettingsMessage.ToggledProjectAccess({ project: '/work/a' })).expectNone()
      s.send(DeviceSettingsMessage.ToggledUseDevices())
        .expectExact(SaveDeviceSettings.make({ patch: { useDevices: true } }))
        .resolve(
          SaveDeviceSettings,
          DeviceSettingsMessage.SettingsSaved({
            settings: { ...enabled, useDevices: true, agentAccess: false, projectAgentAccess: { '/work/a': false } },
          }),
        )
      expect(s.model.settings?.agentAccess).toBe(false)

      s.send(DeviceSettingsMessage.ToggledAgentAccess())
        .expectExact(SaveDeviceSettings.make({ patch: { agentAccess: true } }))
        .resolve(
          SaveDeviceSettings,
          DeviceSettingsMessage.SettingsSaved({
            settings: { ...enabled, useDevices: true, agentAccess: true, projectAgentAccess: { '/work/a': false } },
          }),
        )
      expect(s.model.settings?.agentAccess).toBe(true)
    }),
  )

  it.effect('keeps an unread save error across a settings read and clears it only on a new save or retry', () =>
    Effect.gen(function* () {
      const s = yield* loaded()
      s.send(DeviceSettingsMessage.ToggledAutoShowFloating())
        .expectExact(SaveDeviceSettings.make({ patch: { autoShowFloating: false } }))
        .resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaveFailed({ message: 'Could not save.' }))
      expect(s.model.saveError).toBe('Could not save.')

      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(0) })).expectNone()
      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(1, 'ready') })).expectExact(ReadDeviceSettings)
      s.resolve(ReadDeviceSettings, DeviceSettingsMessage.SettingsRead({ settings: defaultDeviceCockpitSettings }))
      expect(s.model.saveError).toBe('Could not save.')

      s.send(DeviceSettingsMessage.ToggledAutoShowFloating()).expectExact(SaveDeviceSettings.make({ patch: { autoShowFloating: false } }))
      expect(s.model.saveError).toBe('')
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaveFailed({ message: 'Could not save again.' }))
      expect(s.model.saveError).toBe('Could not save again.')

      s.send(DeviceSettingsMessage.ClickedRetry()).expectExact(LoadDeviceSettings)
      expect(s.model.saveError).toBe('')
      s.resolve(LoadDeviceSettings, DeviceSettingsMessage.SectionLoaded({ settings: defaultDeviceCockpitSettings, tools: plan, projects }))
    }),
  )

  it.effect('waits and restarts the state stream after an error, keeping the settings and revision', () =>
    Effect.gen(function* () {
      const s = yield* loaded()
      expect(s.subscriptions).toEqual(['state'])
      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(3, 'ready') }))
      s.subscription('state', DeviceSettingsMessage.StateStreamFailed({ message: 'The state dropped.' })).expectExact(WaitBeforeReconnect.make())
      expect(s.model.reconnecting).toBe(true)
      expect(s.model.lastRevision).toBe(3)
      expect(s.model.settings).toEqual(defaultDeviceCockpitSettings)
      s.resolve(WaitBeforeReconnect, DeviceSettingsMessage.ReconnectWatch())
      expect(s.model.reconnecting).toBe(false)
      expect(s.model.stateWatchEpoch).toBe(1)
      expect(s.subscriptions).toEqual(['state-1'])
      s.subscription('state-1', DeviceSettingsMessage.StateWatched({ state: stateAt(4, 'ready') })).expectExact(ReadDeviceSettings)
      s.resolve(ReadDeviceSettings, DeviceSettingsMessage.SettingsRead({ settings: defaultDeviceCockpitSettings }))
      expect(s.model.lastRevision).toBe(4)
    }),
  )

  it.effect('keeps a failed load retryable and shows a failed save until the next action', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DeviceSettingsNoDeps, {})
      s.expectExact(LoadDeviceSettings)
        .resolve(LoadDeviceSettings, DeviceSettingsMessage.LoadFailed({ message: 'The server did not answer.' }))
        .expectNone()
      expect(s.model.settings).toBeNull()
      expect(s.model.loadError).toBe('The server did not answer.')

      s.send(DeviceSettingsMessage.ClickedRetry())
        .expectExact(LoadDeviceSettings)
        .resolve(LoadDeviceSettings, DeviceSettingsMessage.SectionLoaded({ settings: defaultDeviceCockpitSettings, tools: plan, projects }))
      expect(s.model.loadError).toBe('')

      s.send(DeviceSettingsMessage.ToggledAutoShowFloating())
        .expectExact(SaveDeviceSettings.make({ patch: { autoShowFloating: false } }))
        .resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaveFailed({ message: 'Could not save.' }))
      expect(s.model.saveError).toBe('Could not save.')
      expect(s.model.saving).toBe('')
      expect(s.model.settings?.autoShowFloating).toBe(true)
    }),
  )
})
