import { Story } from '@effect/ui/testing'
import type { Html } from '@effect/ui/html'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { defaultDeviceCockpitSettings } from '../../../src/domain/device-settings.ts'
import { initialDeviceCockpitState } from '../../../src/domain/device-state.ts'
import type { DeviceToolPlan } from '../../../src/domain/device-tools.ts'
import { missingDeviceToolProgresses } from '../../../src/domain/device-tools.ts'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import {
  CancelSetupTool,
  DeviceSetupDialog,
  InstallSetupTool,
  ReadSetupPlan,
  ReadSetupSettings,
  RefreshSetupState,
  SaveSetupSettings,
  WaitBeforeStateReconnect,
} from '../../../src/ui/device/device-setup.ts'
import { DeviceSetup } from '../../../src/ui/device/device-setup-slot.ts'
import { DeviceSetupMessage } from '../../../src/ui/device/device-setup-message.ts'

type HostMessage = { readonly _tag: 'Noop' }
const hostView = (h: Html.H<HostMessage>) => DeviceSetup(h, { threadId: 'thread-1', state: initialDeviceCockpitState() })
void hostView

const props = { threadId: 'thread-1', state: initialDeviceCockpitState() }

const plan: DeviceToolPlan = {
  tools: [
    {
      name: 'hub',
      version: '0.26.1',
      source: 'https://example.test/expo-device-hub-0.26.1.tgz',
      sizeBytes: 39_185_346,
      destination: '/tmp/fake-data/tools/expo-device-hub-0.26.1',
      installed: false,
    },
    {
      name: 'agent',
      version: '0.22.0',
      source: 'https://example.test/agent-device-0.22.0.tgz',
      sizeBytes: 5_428_822,
      destination: '/tmp/fake-data/tools/agent-device-0.22.0',
      installed: false,
    },
    {
      name: 'androidPhoneHelper',
      version: '4.0',
      source: 'https://example.test/scrcpy-server-v4.0',
      sizeBytes: 732_226,
      destination: '/tmp/fake-data/tools/hub/vendor',
      installed: false,
    },
  ],
}

const readyState = {
  ...initialDeviceCockpitState(),
  revision: 2,
  service: { state: 'ready' as const, detail: null },
  platforms: {
    ios: { available: true, reason: null, listIncomplete: false },
    android: { available: true, reason: null, listIncomplete: false },
  },
  devices: [
    { id: asDeviceId('fake-ios-phone'), platform: 'ios' as const, name: 'Fake iPhone 17', version: 'Fake iOS 1.0', booted: true, physical: false },
    {
      id: asDeviceId('FAKE-ANDROID-PHONE-01'),
      platform: 'android' as const,
      name: 'Fake Android Phone',
      version: 'Fake Android 1.0',
      booted: true,
      physical: true,
    },
  ],
  tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installed' as const } },
}

const opened = () =>
  Effect.gen(function* () {
    const s = yield* Story.make(DeviceSetupDialog, props)

    s.resolve(ReadSetupSettings, DeviceSetupMessage.SucceededReadSettings({ settings: defaultDeviceCockpitSettings })).resolve(
      ReadSetupPlan,
      DeviceSetupMessage.SucceededReadPlan({ plan }),
    )
    return s
  })

describe('DeviceSetup story', () => {
  it.effect('waits for a yes before installing, saves devices on after the hub, refreshes, and finishes after agent consent', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      expect(s.model).toMatchObject({ hidden: false, step: 0, hubRequested: false })
      expect(s.subscriptions).toContain('device-setup-state')

      s.send(DeviceSetupMessage.PressedToggleHub())
      expect(s.model.hubRequested).toBe(true)
      expect(s.pending).toEqual([])

      s.send(DeviceSetupMessage.PressedInstallTool({ tool: 'hub' })).expectExact(InstallSetupTool.make({ tool: 'hub' }))
      expect(s.model.awaitingInstall).toBe('hub')
      s.resolve(InstallSetupTool, DeviceSetupMessage.ToolInstalled({ tool: 'hub', alreadyInstalled: false }))
      expect(s.model.plan).toMatchObject({
        _tag: 'Success',
        value: {
          tools: [
            { name: 'hub', installed: true },
            { name: 'agent', installed: false },
            { name: 'androidPhoneHelper', installed: false },
          ],
        },
      })
      expect(s.pending).toHaveLength(1)
      expect(s.pending[0]?.command.args).toEqual({ patch: { useDevices: true }, intent: 'useDevices' })
      s.resolve(
        SaveSetupSettings,
        DeviceSetupMessage.SucceededSavedSettings({
          settings: { ...defaultDeviceCockpitSettings, useDevices: true, onboardingCompleted: true },
          intent: 'useDevices',
        }),
      )
      expect(s.pending[0]?.command.name).toContain('RefreshSetupState')
      s.resolve(RefreshSetupState, DeviceSetupMessage.RefreshedState({ state: readyState }))
      expect(s.model.state.service.state).toBe('ready')

      s.send(DeviceSetupMessage.PressedContinue())
      expect(s.model.step).toBe(1)
      s.send(DeviceSetupMessage.PressedCheckAgain()).expectExact(RefreshSetupState.make())
      s.resolve(RefreshSetupState, DeviceSetupMessage.RefreshedState({ state: readyState }))
      s.send(DeviceSetupMessage.PressedContinue())
      expect(s.model.step).toBe(2)

      s.send(DeviceSetupMessage.PressedToggleAgent()).expectExact(SaveSetupSettings.make({ patch: { agentAccess: true }, intent: 'agentAccess' }))
      s.resolve(
        SaveSetupSettings,
        DeviceSetupMessage.SucceededSavedSettings({
          settings: { ...defaultDeviceCockpitSettings, useDevices: true, onboardingCompleted: true, agentAccess: true },
          intent: 'agentAccess',
        }),
      )
      s.send(DeviceSetupMessage.PressedInstallTool({ tool: 'agent' })).expectExact(InstallSetupTool.make({ tool: 'agent' }))
      s.resolve(InstallSetupTool, DeviceSetupMessage.ToolInstalled({ tool: 'agent', alreadyInstalled: false }))
      expect(s.model.awaitingInstall).toBeNull()

      s.send(DeviceSetupMessage.PressedDone()).expectExact(SaveSetupSettings.make({ patch: { onboardingCompleted: true }, intent: 'done' }))
      s.resolve(
        SaveSetupSettings,
        DeviceSetupMessage.SucceededSavedSettings({
          settings: { ...defaultDeviceCockpitSettings, useDevices: true, onboardingCompleted: true, agentAccess: true },
          intent: 'done',
        }),
      )
      expect(s.model.hidden).toBe(true)
      expect(s.subscriptions).toEqual([])
    }),
  )

  it.effect('keeps the failure and its hint, retries only on a new press, and cancels an install', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.send(DeviceSetupMessage.PressedToggleHub())
      s.send(DeviceSetupMessage.PressedInstallTool({ tool: 'hub' })).expectExact(InstallSetupTool.make({ tool: 'hub' }))
      s.resolve(
        InstallSetupTool,
        DeviceSetupMessage.ToolInstallFailed({
          tool: 'hub',
          code: 'no-network',
          message: 'No network: the device hub could not be downloaded.',
          hint: 'Check this computer’s network connection, then press Install again. Nothing was installed.',
        }),
      )
      expect(s.model.actionFailure).toMatchObject({ tool: 'hub', code: 'no-network' })
      expect(s.pending).toEqual([])

      s.send(DeviceSetupMessage.PressedInstallTool({ tool: 'hub' })).expectExact(InstallSetupTool.make({ tool: 'hub' }))
      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: {
            ...initialDeviceCockpitState(),
            tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installing', step: 'Downloading packages', percent: 65 } },
          },
        }),
      )
      s.send(DeviceSetupMessage.PressedCancelTool({ tool: 'hub' }))
      expect(s.pending.map(entry => entry.command.args)).toContainEqual({ tool: 'hub' })
      expect(s.pending.map(entry => entry.command.name)).toContain('device-cockpit/CancelSetupTool')
      s.resolve(CancelSetupTool, DeviceSetupMessage.ToolCancelFinished({ tool: 'hub', cancelled: true }))
      expect(s.model.actionFailure).toMatchObject({ tool: 'hub', code: 'cancelled' })
      s.resolve(
        InstallSetupTool,
        DeviceSetupMessage.ToolInstallFailed({
          tool: 'hub',
          code: 'cancelled',
          message: 'Installing the device hub was cancelled.',
          hint: 'Press Install again when you are ready.',
        }),
      )
      expect(s.model.awaitingInstall).toBeNull()
      expect(s.model.actionFailure).toMatchObject({ tool: 'hub', code: 'cancelled' })
    }),
  )

  it.effect('restarts the state watch from the initial state after a stream failure', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      expect(s.subscriptions.filter(name => name.startsWith('device-setup-state'))).toEqual(['device-setup-state'])
      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({ state: { ...initialDeviceCockpitState(), revision: 5, service: { state: 'idle', detail: null } } }),
      )
      expect(s.model.state.revision).toBe(5)
      s.subscription('device-setup-state', DeviceSetupMessage.StateStreamFailed({ message: 'The connection dropped.' }))
      expect(s.model.stateWatchError).toBe('The connection dropped.')
      expect(s.model.stateKnown).toBe(true)
      expect(s.pending).toEqual([])
      s.send(DeviceSetupMessage.PressedRetryStateWatch())
      expect(s.model).toMatchObject({ stateWatchError: null, stateKnown: false, stateWatchEpoch: 1, state: { revision: 0 } })
      expect(s.subscriptions.filter(name => name.startsWith('device-setup-state'))).toEqual(['device-setup-state-1'])
      s.subscription(
        'device-setup-state-1',
        DeviceSetupMessage.ReceivedState({ state: { ...initialDeviceCockpitState(), revision: 3, service: { state: 'idle', detail: null } } }),
      )
      expect(s.model.state.revision).toBe(3)
    }),
  )

  it.effect('restarts a hidden state watch after a failure and opens setup when the hub later goes missing', () =>
    Effect.gen(function* () {
      const complete = { ...defaultDeviceCockpitSettings, useDevices: true, onboardingCompleted: true }
      const installed = {
        ...initialDeviceCockpitState(),
        service: { state: 'ready' as const, detail: null },
        tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installed' as const } },
      }
      const s = yield* Story.make(DeviceSetupDialog, props)
      s.resolve(ReadSetupSettings, DeviceSetupMessage.SucceededReadSettings({ settings: complete }))
        .resolve(ReadSetupPlan, DeviceSetupMessage.SucceededReadPlan({ plan }))
        .subscription('device-setup-state', DeviceSetupMessage.ReceivedState({ state: installed }))
      expect(s.model.hidden).toBe(true)
      expect(s.model.stateKnown).toBe(true)

      s.subscription('device-setup-state', DeviceSetupMessage.StateStreamFailed({ message: 'The state stream dropped.' })).expectExact(
        WaitBeforeStateReconnect.make(),
      )
      expect(s.model.hidden).toBe(true)
      s.resolve(WaitBeforeStateReconnect, DeviceSetupMessage.StateReconnectWatch())
      expect(s.model.stateWatchEpoch).toBe(1)
      expect(s.subscriptions).toContain('device-setup-state-1')

      s.subscription(
        'device-setup-state-1',
        DeviceSetupMessage.ReceivedState({
          state: {
            ...installed,
            revision: 3,
            tools: { ...missingDeviceToolProgresses, hub: { _tag: 'missing' } },
          },
        }),
      )
      expect(s.model.hidden).toBe(false)
      expect(s.model.step).toBe(0)
    }),
  )

  it.effect('opens on the hub step when the hub is missing or failed, but not while the state is unknown or starting', () =>
    Effect.gen(function* () {
      const complete = { ...defaultDeviceCockpitSettings, useDevices: true, onboardingCompleted: true }
      const s = yield* Story.make(DeviceSetupDialog, props)
      s.resolve(ReadSetupSettings, DeviceSetupMessage.SucceededReadSettings({ settings: complete })).resolve(
        ReadSetupPlan,
        DeviceSetupMessage.SucceededReadPlan({ plan }),
      )
      expect(s.model.hidden).toBe(true)
      expect(s.model.step).toBe(0)

      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: {
            ...initialDeviceCockpitState(),
            service: { state: 'starting', detail: null },
            tools: { ...missingDeviceToolProgresses, hub: { _tag: 'missing' } },
          },
        }),
      )
      expect(s.model.hidden).toBe(true)

      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: {
            ...initialDeviceCockpitState(),
            revision: 1,
            service: { state: 'ready', detail: null },
            tools: { ...missingDeviceToolProgresses, hub: { _tag: 'missing' } },
          },
        }),
      )
      expect(s.model.hidden).toBe(false)
      expect(s.model.step).toBe(0)

      const failed = yield* Story.make(DeviceSetupDialog, props)
      failed
        .resolve(ReadSetupSettings, DeviceSetupMessage.SucceededReadSettings({ settings: complete }))
        .resolve(ReadSetupPlan, DeviceSetupMessage.SucceededReadPlan({ plan }))
      failed.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: {
            ...initialDeviceCockpitState(),
            service: { state: 'failed', detail: 'The device hub is not installed.' },
            tools: {
              ...missingDeviceToolProgresses,
              hub: {
                _tag: 'failed',
                code: 'no-network',
                message: 'No network: the device hub could not be downloaded.',
                hint: 'Check this computer’s network connection, then press Install again.',
              },
            },
          },
        }),
      )
      expect(failed.model.hidden).toBe(false)
      expect(failed.model.step).toBe(0)
    }),
  )

  it.effect('stays hidden when setup is already complete', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(DeviceSetupDialog, props)
      s.resolve(
        ReadSetupSettings,
        DeviceSetupMessage.SucceededReadSettings({
          settings: { ...defaultDeviceCockpitSettings, useDevices: true, onboardingCompleted: true },
        }),
      ).resolve(ReadSetupPlan, DeviceSetupMessage.SucceededReadPlan({ plan }))
      expect(s.model.hidden).toBe(true)
      expect(s.subscriptions).toEqual(['device-setup-state'])
      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({ state: { ...initialDeviceCockpitState(), tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installed' } } } }),
      )
      expect(s.model.hidden).toBe(true)
    }),
  )
})
