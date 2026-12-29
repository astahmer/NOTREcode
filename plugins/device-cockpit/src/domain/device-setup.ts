/* oxlint-disable antislop/no-export-bag -- the setup status derivations and labels are read together by the setup dialog, its view and tests; a namespace class would only add a level between them. */
import { Schema } from 'effect'
import type { DeviceCockpitSettings } from './device-settings.ts'
import type { DeviceCockpitState, PlatformSupport } from './device-state.ts'
import type { DeviceToolName, DeviceToolPlanEntry } from './device-tools.ts'
import { deviceToolNames } from './device-tools.ts'
import type { Device, DevicePlatform } from './device-values.ts'
import { platformLabel } from './device-values.ts'

export const SetupStep = Schema.Literals([0, 1, 2])
export type SetupStep = typeof SetupStep.Type

export const setupSteps: ReadonlyArray<{ readonly step: SetupStep; readonly label: string }> = [
  { step: 0, label: 'Device hub' },
  { step: 1, label: 'Simulators' },
  { step: 2, label: 'Agent access' },
]

export const setupIsNeeded = (settings: DeviceCockpitSettings, state: Pick<DeviceCockpitState, 'service' | 'tools'> | null): boolean => {
  if (!settings.onboardingCompleted || !settings.useDevices) {
    return true
  }
  if (state === null) {
    return false
  }
  if (state.service.state === 'starting' || state.service.state === 'installing') {
    return false
  }
  return state.tools.hub._tag === 'missing' || state.tools.hub._tag === 'failed'
}

const toolDisplayNames = {
  hub: 'Device hub',
  agent: 'Agent tools',
  androidPhoneHelper: 'Android phone helper',
} satisfies Readonly<Record<DeviceToolName, string>>

const toolPackageNames = {
  hub: 'expo-device-hub',
  agent: 'agent-device',
  androidPhoneHelper: 'scrcpy-server',
} satisfies Readonly<Record<DeviceToolName, string>>

export const toolDisplayName = (tool: DeviceToolName): string => toolDisplayNames[tool]
export const toolPackageName = (tool: DeviceToolName): string => toolPackageNames[tool]

export const formatBytes = (bytes: number): string => {
  const exact = String(bytes).replaceAll(/\B(?=(\d{3})+(?!\d))/gu, ',')
  if (bytes >= 1_000_000) {
    return `${(bytes / 1_000_000).toFixed(1)} MB (${exact} bytes)`
  }
  if (bytes >= 1000) {
    return `${(bytes / 1000).toFixed(1)} KB (${exact} bytes)`
  }
  return `${exact} bytes`
}

export interface SimulatorReadiness {
  readonly ready: boolean
  readonly message: string
}

export const simulatorReadiness = (platform: DevicePlatform, support: PlatformSupport, devices: ReadonlyArray<Device>): SimulatorReadiness => {
  const label = platformLabel(platform)
  if (!support.available) {
    return { ready: false, message: support.reason ?? `${label} support was not detected.` }
  }
  const listed = devices.filter(device => device.platform === platform)
  const readyMessage = platform === 'ios' ? 'Xcode and iOS Simulator are available.' : 'The Android SDK is available.'
  if (listed.some(device => device.physical)) {
    return { ready: true, message: readyMessage }
  }
  if (support.listIncomplete && listed.length > 0) {
    return { ready: true, message: readyMessage }
  }
  const reason = support.reason?.trim() ?? ''
  if (reason !== '') {
    return { ready: false, message: reason }
  }
  if (listed.length > 0) {
    return { ready: true, message: readyMessage }
  }
  if (support.listIncomplete) {
    return { ready: false, message: `No ${label} devices were listed because device discovery reported a problem.` }
  }
  return {
    ready: false,
    message:
      platform === 'ios'
        ? 'Xcode is installed, but no iOS Simulator is available. Install a runtime in Xcode Settings → Components.'
        : 'The Android SDK is installed, but no Android device was found. Connect a phone with USB debugging on, or create a virtual device in Android Studio → Device Manager.',
  }
}

export interface SetupStatus {
  readonly tone: 'pending' | 'ready'
  readonly text: string
}

export const hubStatus = (input: { readonly state: DeviceCockpitState; readonly hubInstalled: boolean; readonly refreshing: boolean }): SetupStatus | null => {
  const hub = input.state.tools.hub
  if (hub._tag === 'installing') {
    return { tone: 'pending', text: hub.step.toLowerCase().startsWith('updating') ? 'Updating device hub…' : 'Installing device hub…' }
  }
  if (hub._tag === 'failed') {
    return null
  }
  if (input.state.service.state === 'installing') {
    return { tone: 'pending', text: 'Installing device hub…' }
  }
  if (input.state.service.state === 'starting' || (input.state.service.state === 'idle' && input.hubInstalled && input.refreshing)) {
    return { tone: 'pending', text: 'Starting device hub…' }
  }
  if (input.state.service.state === 'ready' && input.hubInstalled) {
    return { tone: 'ready', text: 'Device hub is ready.' }
  }
  return null
}

export const agentStatus = (input: {
  readonly state: DeviceCockpitState
  readonly agentInstalled: boolean
  readonly agentAccess: boolean
}): SetupStatus | null => {
  if (!input.agentAccess) {
    return null
  }
  const agent = input.state.tools.agent
  if (agent._tag === 'installing') {
    return { tone: 'pending', text: agent.step.toLowerCase().startsWith('updating') ? 'Updating agent access…' : 'Installing agent tools…' }
  }
  if (agent._tag === 'failed') {
    return null
  }
  if (input.state.service.state === 'installing') {
    return { tone: 'pending', text: 'Installing agent tools…' }
  }
  if (input.state.service.state === 'starting') {
    return { tone: 'pending', text: 'Starting agent tools…' }
  }
  if (input.state.service.state === 'ready' && input.agentInstalled) {
    return { tone: 'ready', text: 'Agent tools are ready.' }
  }
  return null
}

export const hostFailureText = (detail: string | null) => ({
  message: detail === null || detail === '' ? 'Device support could not start.' : detail,
  recovery: 'Check the host connection and network access, then retry. Your device settings are saved.',
})

export const agentAccessNotice = 'Screenshots go to the agent’s model provider, and the agent can tap, type and change settings on the device.'

export const agentAccessStopWarning =
  'Turning this off stops normal agent use of devices. It is not a security lock: an agent with a free shell on this computer can get around it.'

export const toolInstalled = (tool: DeviceToolName, state: DeviceCockpitState, entry: DeviceToolPlanEntry | undefined): boolean =>
  state.tools[tool]._tag === 'installed' || entry?.installed === true

const anyToolInstalling = (state: DeviceCockpitState): boolean => deviceToolNames.some(tool => state.tools[tool]._tag === 'installing')

export const setupIsBusy = (
  state: DeviceCockpitState,
  input: {
    readonly saving: boolean
    readonly refreshing: boolean
    readonly awaitingInstall: DeviceToolName | null
    readonly cancelling: DeviceToolName | null
  },
): boolean => input.saving || input.refreshing || input.awaitingInstall !== null || input.cancelling !== null || anyToolInstalling(state)

export const hasPhysicalAndroidPhone = (devices: ReadonlyArray<Device>): boolean => devices.some(device => device.platform === 'android' && device.physical)
