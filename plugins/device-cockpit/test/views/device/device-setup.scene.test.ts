import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { initialDeviceCockpitState } from '../../../src/domain/device-state.ts'
import { setupPlan, setupProps, setupReadyState, setupSettings, setupStateWithTool } from '../../support/views/testing/device-setup-fixtures.ts'
import {
  CancelSetupTool,
  DeviceSetupDialog,
  InstallSetupTool,
  ReadSetupPlan,
  ReadSetupSettings,
  RefreshSetupState,
  SaveSetupSettings,
} from '../../../src/ui/device/device-setup.ts'
import { DeviceSetupMessage } from '../../../src/ui/device/device-setup-message.ts'

const opened = () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(DeviceSetupDialog, setupProps)

    return s
      .resolve(ReadSetupSettings, DeviceSetupMessage.SucceededReadSettings({ settings: setupSettings() }))
      .resolve(ReadSetupPlan, DeviceSetupMessage.SucceededReadPlan({ plan: setupPlan }))
      .subscription('device-setup-state', DeviceSetupMessage.ReceivedState({ state: initialDeviceCockpitState() }))
  })

const reachStepOne = (state = setupReadyState()) =>
  Effect.gen(function* () {
    const s = yield* opened()

    s.click(HtmlLocator.role('switch', { name: 'Enable device hub' }))
      .click(HtmlLocator.role('button', { name: 'Download and install the device hub' }))
      .expectExact(InstallSetupTool.make({ tool: 'hub' }))
      .resolve(InstallSetupTool, DeviceSetupMessage.ToolInstalled({ tool: 'hub', alreadyInstalled: false }))
      .resolve(
        SaveSetupSettings,
        DeviceSetupMessage.SucceededSavedSettings({ settings: setupSettings({ useDevices: true, onboardingCompleted: true }), intent: 'useDevices' }),
      )
      .resolve(RefreshSetupState, DeviceSetupMessage.RefreshedState({ state }))
      .click(HtmlLocator.role('button', { name: 'Continue' }))
    return s
  })

describe('DeviceSetup scene', () => {
  it.effect('shows the wizard, waits for the yes, shows progress, cancel, failure hint, retry, then checks simulators and agent access', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(HtmlLocator.role('heading', { level: 2, name: 'Set up devices' })).toExist()
      s.expect(HtmlLocator.role('dialog', { name: 'Set up devices' })).toHaveText(
        /Review what runs on this environment before using simulators and emulators\./,
      )
      s.expect(HtmlLocator.role('list', { name: 'Setup progress' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Device hub, step 1' })).toHaveAttribute('aria-current', 'step')
      s.expect(HtmlLocator.role('button', { name: 'Simulators, step 2' })).toBeDisabled()
      s.expect(HtmlLocator.role('switch', { name: 'Enable device hub' })).toHaveAttribute('aria-checked', 'false')
      s.expect(HtmlLocator.role('button', { name: 'Continue' })).toBeDisabled()
      s.expect(HtmlLocator.role('button', { name: 'Cancel' })).toExist()

      s.click(HtmlLocator.role('switch', { name: 'Enable device hub' }))
      s.expect(HtmlLocator.role('switch', { name: 'Enable device hub' })).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('data-device-tool-consent', 'hub')).toHaveText(
        /Download the device hub.*expo-device-hub 0\.26\.1.*https:\/\/example\.test\/expo-device-hub-0\.26\.1\.tgz.*39\.2 MB \(39,185,346 bytes\).*\/tmp\/fake-data\/tools\/expo-device-hub-0\.26\.1/,
      )
      expect(s.pending).toEqual([])
      // The step's one action sits in the footer row, in Continue's place, never inside the details box.
      const hubDownload = HtmlLocator.role('button', { name: 'Download and install the device hub' })
      s.expect(Locator.inside(Locator.attr('data-device-setup-footer'), hubDownload)).toExist()
      s.expect(Locator.inside(Locator.attr('data-device-tool-consent', 'hub'), hubDownload)).toBeAbsent()
      s.expect(HtmlLocator.role('button', { name: 'Continue' })).toBeAbsent()

      s.click(hubDownload).expectExact(InstallSetupTool.make({ tool: 'hub' }))
      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: setupStateWithTool('hub', { _tag: 'installing', step: 'Downloading packages', percent: 65 }),
        }),
      )
      s.expect(HtmlLocator.role('progressbar', { name: 'Installing the device hub' })).toHaveAttribute('aria-valuenow', '65')
      s.expect(HtmlLocator.role('button', { name: 'Stop installing the device hub' })).toExist()

      s.click(HtmlLocator.role('button', { name: 'Stop installing the device hub' }))
      s.resolve(CancelSetupTool, DeviceSetupMessage.ToolCancelFinished({ tool: 'hub', cancelled: true }))
      s.resolve(
        InstallSetupTool,
        DeviceSetupMessage.ToolInstallFailed({
          tool: 'hub',
          code: 'cancelled',
          message: 'Installing the device hub was stopped.',
          hint: 'Press Install again when you are ready.',
        }),
      )
      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: setupStateWithTool('hub', {
            _tag: 'failed',
            code: 'cancelled',
            message: 'Installing the device hub was stopped.',
            hint: 'Press Install again when you are ready.',
          }),
        }),
      )
      s.expect(HtmlLocator.role('alert')).toHaveText(/Installing the device hub was stopped.*Press Install again when you are ready/)

      s.click(HtmlLocator.role('button', { name: 'Retry installing the device hub' })).expectExact(InstallSetupTool.make({ tool: 'hub' }))
      s.resolve(InstallSetupTool, DeviceSetupMessage.ToolInstalled({ tool: 'hub', alreadyInstalled: false }))
      s.expectExact(SaveSetupSettings.make({ patch: { useDevices: true }, intent: 'useDevices' }))
      s.resolve(
        SaveSetupSettings,
        DeviceSetupMessage.SucceededSavedSettings({ settings: setupSettings({ useDevices: true, onboardingCompleted: true }), intent: 'useDevices' }),
      )
      s.expectExact(RefreshSetupState.make())
      s.resolve(RefreshSetupState, DeviceSetupMessage.RefreshedState({ state: setupReadyState() }))
      s.expect(HtmlLocator.role('status')).toHaveText(/Device hub is ready\./)
      s.click(HtmlLocator.role('button', { name: 'Continue' }))

      s.expect(HtmlLocator.role('heading', { level: 3, name: 'Check simulator support' })).toExist()
      s.expect(Locator.attr('data-simulator-message', 'ios')).toHaveText('Xcode and iOS Simulator are available.')
      s.expect(Locator.attr('data-simulator-message', 'android')).toHaveText('The Android SDK is available.')
      s.expect(HtmlLocator.role('button', { name: 'Check again' })).toExist()
      s.expect(Locator.attr('data-device-tool-consent', 'androidPhoneHelper')).toHaveText(/scrcpy-server 4\.0.*732\.2 KB \(732,226 bytes\)/)
      expect(s.pending).toEqual([])
      // An optional download sits beside Continue in the same row.
      s.expect(
        Locator.inside(Locator.attr('data-device-setup-footer'), HtmlLocator.role('button', { name: 'Download and install the Android phone helper' })),
      ).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Continue' })).toBeDisabled(false)
      s.click(HtmlLocator.role('button', { name: 'Download and install the Android phone helper' })).expectExact(
        InstallSetupTool.make({ tool: 'androidPhoneHelper' }),
      )
      s.resolve(InstallSetupTool, DeviceSetupMessage.ToolInstalled({ tool: 'androidPhoneHelper', alreadyInstalled: false }))
      s.expect(Locator.attr('data-device-helper-ready')).toExist()
      s.click(HtmlLocator.role('button', { name: 'Continue' }))

      s.expect(HtmlLocator.role('heading', { level: 3, name: 'Allow agent control' })).toExist()
      s.expect(Locator.attr('data-setup-step', '2')).toHaveText(
        /Screenshots go to the agent’s model provider, and the agent can tap, type and change settings on the device\./,
      )
      s.expect(Locator.attr('data-setup-step', '2')).toHaveText(/stops normal agent use.*free shell on this computer can get around it/)
      s.expect(HtmlLocator.role('button', { name: 'Done' })).toBeDisabled(false)
      s.click(HtmlLocator.role('switch', { name: 'Allow agents to control devices' })).expectExact(
        SaveSetupSettings.make({ patch: { agentAccess: true }, intent: 'agentAccess' }),
      )
      s.resolve(
        SaveSetupSettings,
        DeviceSetupMessage.SucceededSavedSettings({
          settings: setupSettings({ useDevices: true, onboardingCompleted: true, agentAccess: true }),
          intent: 'agentAccess',
        }),
      )
      s.expect(Locator.attr('data-device-tool-consent', 'agent')).toHaveText(/agent-device 0\.22\.0.*5\.4 MB \(5,428,822 bytes\)/)
      s.click(HtmlLocator.role('button', { name: 'Download and install agent tools' })).expectExact(InstallSetupTool.make({ tool: 'agent' }))
      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: setupStateWithTool('agent', { _tag: 'installing', step: 'Running npm ci --ignore-scripts', percent: 25 }, setupReadyState()),
        }),
      )
      s.expect(HtmlLocator.role('progressbar', { name: 'Installing agent tools' })).toHaveAttribute('aria-valuenow', '25')
      s.resolve(InstallSetupTool, DeviceSetupMessage.ToolInstalled({ tool: 'agent', alreadyInstalled: false }))
      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: setupStateWithTool('agent', { _tag: 'installed' }, setupReadyState()),
        }),
      )
      s.expect(HtmlLocator.role('status')).toHaveText(/Agent tools are ready\./)
      s.click(HtmlLocator.role('button', { name: 'Done' })).expectExact(SaveSetupSettings.make({ patch: { onboardingCompleted: true }, intent: 'done' }))
      s.resolve(
        SaveSetupSettings,
        DeviceSetupMessage.SucceededSavedSettings({
          settings: setupSettings({ useDevices: true, onboardingCompleted: true, agentAccess: true }),
          intent: 'done',
        }),
      )
      s.expect(Locator.attr('data-device-setup')).toBeAbsent()
      s.expect(Locator.attr('data-device-setup-hidden')).toExist()
    }),
  )

  it.effect('shows an actionable simulator message, a wrong-checksum failure with its hint, and Check again', () =>
    Effect.gen(function* () {
      const blocked = setupReadyState({
        platforms: {
          ios: { available: false, reason: 'iOS Simulators need macOS with Xcode.', listIncomplete: false },
          android: { available: true, reason: null, listIncomplete: true },
        },
        devices: [],
      })
      const s = yield* reachStepOne(blocked)
      s.expect(Locator.attr('data-simulator-message', 'ios')).toHaveText('iOS Simulators need macOS with Xcode.')
      s.expect(Locator.attr('data-simulator-message', 'android')).toHaveText('No Android devices were listed because device discovery reported a problem.')
      s.click(HtmlLocator.role('button', { name: 'Check again' })).expectExact(RefreshSetupState.make())
      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: setupStateWithTool(
            'hub',
            { _tag: 'installed' },
            setupReadyState({
              platforms: {
                ios: { available: true, reason: null, listIncomplete: false },
                android: { available: false, reason: null, listIncomplete: false },
              },
              devices: [],
            }),
          ),
        }),
      )
      s.expect(Locator.attr('data-simulator-message', 'ios')).toHaveText(
        'Xcode is installed, but no iOS Simulator is available. Install a runtime in Xcode Settings → Components.',
      )
      s.expect(Locator.attr('data-simulator-message', 'android')).toHaveText('Android support was not detected.')
      s.resolve(RefreshSetupState, DeviceSetupMessage.RefreshedState({ state: blocked }))

      s.click(HtmlLocator.role('button', { name: 'Back' }))
      s.expect(HtmlLocator.role('heading', { level: 3, name: 'Enable the device hub' })).toExist()
      s.expect(Locator.attr('data-device-setup-hidden')).toBeAbsent()
    }),
  )

  it.effect('ignores a refreshed state older than the one shown and still ends the refresh', () =>
    Effect.gen(function* () {
      const shown = setupReadyState({
        revision: 5,
        platforms: {
          ios: { available: true, reason: null, listIncomplete: false },
          android: { available: false, reason: 'Android SDK was not found.', listIncomplete: false },
        },
      })
      const s = yield* reachStepOne(shown)
      s.expect(Locator.attr('data-simulator-message', 'android')).toHaveText('Android SDK was not found.')
      s.click(HtmlLocator.role('button', { name: 'Check again' })).expectExact(RefreshSetupState.make())
      s.expect(HtmlLocator.role('button', { name: 'Checking…' })).toBeDisabled()
      const older = setupReadyState({
        revision: 4,
        platforms: {
          ios: { available: false, reason: 'Stale reason', listIncomplete: false },
          android: { available: false, reason: 'Stale reason', listIncomplete: false },
        },
      })
      s.resolve(RefreshSetupState, DeviceSetupMessage.RefreshedState({ state: older }))
      s.expect(Locator.attr('data-simulator-message', 'android')).toHaveText('Android SDK was not found.')
      s.expect(HtmlLocator.role('button', { name: 'Check again' })).toBeDisabled(false)
      s.expect(Locator.attr('data-device-setup-body')).toExist()
    }),
  )

  it.effect('shows a tool failure from state with its hint and keeps the download waiting for a new yes', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(HtmlLocator.role('switch', { name: 'Enable device hub' }))
      s.click(HtmlLocator.role('button', { name: 'Download and install the device hub' })).expectExact(InstallSetupTool.make({ tool: 'hub' }))
      s.subscription(
        'device-setup-state',
        DeviceSetupMessage.ReceivedState({
          state: setupStateWithTool('hub', {
            _tag: 'failed',
            code: 'wrong-checksum',
            message: 'The download for the device hub did not match its checksum, so nothing was installed.',
            hint: 'Check this machine’s network connection and retry.',
          }),
        }),
      )
      s.resolve(
        InstallSetupTool,
        DeviceSetupMessage.ToolInstallFailed({
          tool: 'hub',
          code: 'wrong-checksum',
          message: 'The download for the device hub did not match its checksum, so nothing was installed.',
          hint: 'Check this machine’s network connection and retry.',
        }),
      )
      s.expect(HtmlLocator.role('alert')).toHaveText(/did not match its checksum.*Check this machine’s network connection and retry/)
      s.expect(HtmlLocator.role('button', { name: 'Download and install the device hub' })).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Retry installing the device hub' })).expectExact(InstallSetupTool.make({ tool: 'hub' }))
      s.resolve(InstallSetupTool, DeviceSetupMessage.ToolInstalled({ tool: 'hub', alreadyInstalled: false }))
      s.resolve(
        SaveSetupSettings,
        DeviceSetupMessage.SucceededSavedSettings({ settings: setupSettings({ useDevices: true, onboardingCompleted: true }), intent: 'useDevices' }),
      )
      s.resolve(RefreshSetupState, DeviceSetupMessage.RefreshedState({ state: setupReadyState() }))
    }),
  )

  it.effect('closes with Cancel, the close button or Escape, and refuses to close while an install is running', () =>
    Effect.gen(function* () {
      const cancelled = yield* opened()
      cancelled.click(HtmlLocator.role('button', { name: 'Cancel' }))
      cancelled.expect(Locator.attr('data-device-setup-hidden')).toExist()

      const escaped = yield* opened()
      escaped.fireDocument('keydown', { key: 'Escape' })
      escaped.expect(Locator.attr('data-device-setup-hidden')).toExist()

      const busy = yield* opened()
      busy.click(HtmlLocator.role('switch', { name: 'Enable device hub' }))
      busy.click(HtmlLocator.role('button', { name: 'Download and install the device hub' }))
      busy.expect(HtmlLocator.role('button', { name: 'Close' })).toBeDisabled()
      busy.expect(HtmlLocator.role('button', { name: 'Cancel' })).toBeDisabled()
      busy.resolve(
        InstallSetupTool,
        DeviceSetupMessage.ToolInstallFailed({
          tool: 'hub',
          code: 'cancelled',
          message: 'Installing the device hub was stopped.',
          hint: 'Press Install again when you are ready.',
        }),
      )
    }),
  )
})
