import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { defaultDeviceCockpitSettings } from '../../../src/domain/device-settings.ts'
import { initialDeviceCockpitState } from '../../../src/domain/device-state.ts'
import { deviceToolNames, deviceToolSpecs } from '../../../src/domain/device-tools.ts'
import { DeviceSettingsNoDeps } from '../../../src/ui/settings.ts'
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

const opened = (settings = defaultDeviceCockpitSettings) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(DeviceSettingsNoDeps, {})

    s.resolve(LoadDeviceSettings, DeviceSettingsMessage.SectionLoaded({ settings, tools: plan, projects }))
    return s
  })

describe('DeviceSettings scene', () => {
  it.effect('shows the loading state, defaults off except the floating preview, the tool versions and the plain agent warning', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DeviceSettingsNoDeps, {})
      s.expect(HtmlLocator.role('status')).toExist()
      s.resolve(LoadDeviceSettings, DeviceSettingsMessage.SectionLoaded({ settings: defaultDeviceCockpitSettings, tools: plan, projects }))
      s.expect(HtmlLocator.role('switch', { name: 'Device hub' })).toBeChecked(false)
      s.expect(HtmlLocator.role('switch', { name: 'Device hub' })).toBeDisabled(false)
      s.expect(HtmlLocator.role('switch', { name: 'Agent device access' })).toBeChecked(false)
      s.expect(HtmlLocator.role('switch', { name: 'Agent device access' })).toBeDisabled(true)
      s.expect(Locator.attr('data-setting-row', 'agent-access')).toHaveText(
        /Screenshots go to the agent’s model provider, and the agent can tap, type and change settings on the device\./,
      )
      s.expect(HtmlLocator.role('switch', { name: 'Auto-show floating preview' })).toBeChecked(true)
      s.expect(HtmlLocator.role('switch', { name: 'Auto-show floating preview' })).toBeDisabled(false)
      s.expect(HtmlLocator.role('button', { name: 'Device hub: version 0.26.1. Show details' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Agent device: version 0.22.0. Show details' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Android phone helper: version 4.0. Show details' })).toExist()
      s.expect(Locator.text('Not a security lock: it stops normal agent use, but an agent with a free shell on this machine can get around it.')).toExist()
    }),
  )

  it.effect('turns devices on, enables agents, writes and resets a project choice with the inherited state shown', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const enabled = { ...defaultDeviceCockpitSettings, useDevices: true, onboardingCompleted: true }
      s.click(HtmlLocator.role('switch', { name: 'Device hub' }))
      s.expectExact(SaveDeviceSettings.make({ patch: { useDevices: true } }))
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: enabled }))
      s.expect(HtmlLocator.role('switch', { name: 'Agent device access' })).toBeDisabled(false)
      s.click(HtmlLocator.role('switch', { name: 'Agent device access' }))
      s.expectExact(SaveDeviceSettings.make({ patch: { agentAccess: true } }))
      const withAgents = { ...enabled, agentAccess: true }
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: withAgents }))
      s.expect(Locator.text('Inherited from Agents can use devices')).toExist()
      s.expect(HtmlLocator.role('switch', { name: 'Agent device access for /work/a' })).toBeChecked(true)

      s.click(HtmlLocator.role('switch', { name: 'Agent device access for /work/a' }))
      s.expectExact(SaveDeviceSettings.make({ patch: { projectAgentAccess: { '/work/a': false } } }))
      const withProjectOff = { ...withAgents, projectAgentAccess: { '/work/a': false } }
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: withProjectOff }))
      s.expect(Locator.text('Overridden for this project')).toExist()
      s.expect(Locator.attr('data-project-overridden', 'true')).toExist()

      s.click(HtmlLocator.role('button', { name: 'Reset Agents can use devices for /work/a to default' }))
      s.expectExact(SaveDeviceSettings.make({ patch: { projectAgentAccess: {} } }))
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: withAgents }))
      s.expect(Locator.attr('data-project-overridden', 'true')).toBeAbsent()
      s.expect(Locator.text('Inherited from Agents can use devices')).toExist()
    }),
  )

  it.effect('keeps the agent and project switches disabled while devices are off and after devices come back on', () =>
    Effect.gen(function* () {
      const off = { ...defaultDeviceCockpitSettings, projectAgentAccess: { '/work/a': false } }
      const s = yield* opened(off)
      s.expect(HtmlLocator.role('switch', { name: 'Agent device access' })).toBeDisabled(true)
      s.expect(HtmlLocator.role('switch', { name: 'Agent device access for /work/a' })).toBeDisabled(true)
      s.expect(HtmlLocator.role('button', { name: 'Reset Agents can use devices for /work/a to default' })).toBeDisabled(true)
      const onAgain = { ...off, useDevices: true, agentAccess: false, onboardingCompleted: true }
      s.click(HtmlLocator.role('switch', { name: 'Device hub' }))
      s.expectExact(SaveDeviceSettings.make({ patch: { useDevices: true } }))
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: onAgain }))
      s.expect(HtmlLocator.role('switch', { name: 'Agent device access' })).toBeChecked(false)
      s.expect(HtmlLocator.role('switch', { name: 'Agent device access' })).toBeDisabled(false)
      s.expect(HtmlLocator.role('switch', { name: 'Agent device access for /work/a' })).toBeChecked(false)
    }),
  )

  it.effect('toggles Auto-show floating preview, offers reset only when changed, and opens the tool details', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const off = { ...defaultDeviceCockpitSettings, autoShowFloating: false }
      s.expect(HtmlLocator.role('button', { name: 'Reset auto-show floating preview to default' })).toBeAbsent()
      s.click(HtmlLocator.role('switch', { name: 'Auto-show floating preview' }))
      s.expectExact(SaveDeviceSettings.make({ patch: { autoShowFloating: false } }))
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: off }))
      s.expect(HtmlLocator.role('switch', { name: 'Auto-show floating preview' })).toBeChecked(false)
      s.expect(HtmlLocator.role('button', { name: 'Reset auto-show floating preview to default' })).toExist()
      s.click(HtmlLocator.role('button', { name: 'Reset auto-show floating preview to default' }))
      s.expectExact(SaveDeviceSettings.make({ patch: { autoShowFloating: true } }))
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: defaultDeviceCockpitSettings }))
      s.expect(HtmlLocator.role('button', { name: 'Reset auto-show floating preview to default' })).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Device hub: version 0.26.1. Show details' }))
      s.expect(HtmlLocator.role('group', { name: 'Device hub details' })).toExist()
      s.expect(Locator.text('Required')).toExist()
    }),
  )

  it.effect('keeps a failed save visible through a settings read until the next save clears it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(HtmlLocator.role('switch', { name: 'Auto-show floating preview' }))
        .expectExact(SaveDeviceSettings.make({ patch: { autoShowFloating: false } }))
        .resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaveFailed({ message: 'Could not save.' }))
      s.expect(Locator.text('Could not save.')).toExist()
      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(0) })).expectNone()
      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(1, 'ready') }))
        .expectExact(ReadDeviceSettings)
        .resolve(ReadDeviceSettings, DeviceSettingsMessage.SettingsRead({ settings: defaultDeviceCockpitSettings }))
      s.expect(Locator.text('Could not save.')).toExist()
      s.click(HtmlLocator.role('switch', { name: 'Auto-show floating preview' })).expectExact(SaveDeviceSettings.make({ patch: { autoShowFloating: false } }))
      s.expect(Locator.text('Could not save.')).toBeAbsent()
      s.resolve(SaveDeviceSettings, DeviceSettingsMessage.SettingsSaved({ settings: defaultDeviceCockpitSettings }))
    }),
  )

  it.effect('reads the settings again when the state revision moves, showing a change made elsewhere', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const changed = { ...defaultDeviceCockpitSettings, autoShowFloating: false }
      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(0) }))
      s.expectNone()
      s.subscription('state', DeviceSettingsMessage.StateWatched({ state: stateAt(1, 'ready') }))
      s.expectExact(ReadDeviceSettings)
      s.resolve(ReadDeviceSettings, DeviceSettingsMessage.SettingsRead({ settings: changed }))
      s.expect(HtmlLocator.role('switch', { name: 'Auto-show floating preview' })).toBeChecked(false)
      s.expect(HtmlLocator.role('button', { name: 'Reset auto-show floating preview to default' })).toExist()
    }),
  )
})
