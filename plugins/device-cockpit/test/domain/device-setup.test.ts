import { describe, expect, it } from '@effect/vitest'
import { defaultDeviceCockpitSettings } from '../../src/domain/device-settings.ts'
import {
  agentAccessStopWarning,
  agentStatus,
  formatBytes,
  hasPhysicalAndroidPhone,
  hostFailureText,
  hubStatus,
  setupIsBusy,
  setupIsNeeded,
  simulatorReadiness,
  toolDisplayName,
  toolInstalled,
  toolPackageName,
} from '../../src/domain/device-setup.ts'
import { initialDeviceCockpitState } from '../../src/domain/device-state.ts'
import type { DeviceCockpitState } from '../../src/domain/device-state.ts'
import { deviceToolNames, missingDeviceToolProgresses } from '../../src/domain/device-tools.ts'
import type { DeviceToolProgress } from '../../src/domain/device-tools.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'

const devices = [
  { id: asDeviceId('sim-1'), platform: 'ios' as const, name: 'iPhone', version: '1', booted: true, physical: false },
  { id: asDeviceId('emu-1'), platform: 'android' as const, name: 'Pixel', version: '1', booted: false, physical: false },
  { id: asDeviceId('phone-1'), platform: 'android' as const, name: 'Phone', version: '1', booted: true, physical: true },
]

const stateWithHub = (hub: DeviceToolProgress, service: DeviceCockpitState['service']['state'] = 'ready'): DeviceCockpitState => ({
  ...initialDeviceCockpitState(),
  service: { state: service, detail: service === 'failed' ? 'The device hub is not installed.' : null },
  tools: { ...missingDeviceToolProgresses, hub },
})

describe('device setup rules', () => {
  it('needs setup until onboarding is complete and devices are on', () => {
    const complete = { ...defaultDeviceCockpitSettings, onboardingCompleted: true, useDevices: true }
    expect(setupIsNeeded(defaultDeviceCockpitSettings, null)).toBe(true)
    expect(setupIsNeeded({ ...defaultDeviceCockpitSettings, onboardingCompleted: false, useDevices: true }, null)).toBe(true)
    expect(setupIsNeeded({ ...defaultDeviceCockpitSettings, onboardingCompleted: true, useDevices: false }, null)).toBe(true)
    expect(setupIsNeeded(complete, null)).toBe(false)
  })

  it('also needs setup when the known hub state is missing or failed, but not while unknown or during a normal start', () => {
    const complete = { ...defaultDeviceCockpitSettings, onboardingCompleted: true, useDevices: true }
    const installed = stateWithHub({ _tag: 'installed' })
    expect(setupIsNeeded(complete, installed)).toBe(false)
    expect(setupIsNeeded(complete, stateWithHub({ _tag: 'installing', step: 'Downloading packages', percent: 20 }))).toBe(false)
    expect(setupIsNeeded(complete, stateWithHub({ _tag: 'missing' }))).toBe(true)
    expect(setupIsNeeded(complete, stateWithHub({ _tag: 'failed', code: 'no-network', message: 'No network.', hint: 'Try again.' }))).toBe(true)
    expect(setupIsNeeded(complete, stateWithHub({ _tag: 'missing' }, 'failed'))).toBe(true)
    expect(setupIsNeeded(complete, stateWithHub({ _tag: 'missing' }, 'starting'))).toBe(false)
    expect(setupIsNeeded(complete, stateWithHub({ _tag: 'missing' }, 'installing'))).toBe(false)
    expect(setupIsNeeded(complete, stateWithHub({ _tag: 'installed' }, 'starting'))).toBe(false)
  })

  it('names tools and formats download sizes with exact bytes', () => {
    expect(deviceToolNames.map(toolDisplayName)).toEqual(['Device hub', 'Agent tools', 'Android phone helper'])
    expect(deviceToolNames.map(toolPackageName)).toEqual(['expo-device-hub', 'agent-device', 'scrcpy-server'])
    expect(formatBytes(7_340_032)).toBe('7.3 MB (7,340,032 bytes)')
    expect(formatBytes(72_704)).toBe('72.7 KB (72,704 bytes)')
    expect(formatBytes(512)).toBe('512 bytes')
  })

  it('gives each simulator platform a ready message a person can act on', () => {
    expect(simulatorReadiness('ios', { available: true, reason: null, listIncomplete: false }, devices)).toEqual({
      ready: true,
      message: 'Xcode and iOS Simulator are available.',
    })
    expect(simulatorReadiness('android', { available: true, reason: null, listIncomplete: false }, devices)).toEqual({
      ready: true,
      message: 'The Android SDK is available.',
    })
  })

  it('uses the host reason, or a plain missing-support sentence when there is none', () => {
    expect(simulatorReadiness('ios', { available: false, reason: 'iOS Simulators need macOS with Xcode.', listIncomplete: false }, devices)).toEqual({
      ready: false,
      message: 'iOS Simulators need macOS with Xcode.',
    })
    expect(simulatorReadiness('android', { available: false, reason: null, listIncomplete: false }, devices)).toEqual({
      ready: false,
      message: 'Android support was not detected.',
    })
  })

  it('explains an available platform with no devices and points to where to make one', () => {
    expect(
      simulatorReadiness(
        'ios',
        { available: true, reason: null, listIncomplete: false },
        devices.filter(device => device.platform !== 'ios'),
      ),
    ).toEqual({
      ready: false,
      message: 'Xcode is installed, but no iOS Simulator is available. Install a runtime in Xcode Settings → Components.',
    })
    expect(
      simulatorReadiness(
        'android',
        { available: true, reason: null, listIncomplete: false },
        devices.filter(device => device.platform !== 'android'),
      ),
    ).toEqual({
      ready: false,
      message:
        'The Android SDK is installed, but no Android device was found. Connect a phone with USB debugging on, or create a virtual device in Android Studio → Device Manager.',
    })
  })

  it('keeps listed devices ready when discovery reported an incomplete list', () => {
    expect(simulatorReadiness('ios', { available: true, reason: 'simctl timed out', listIncomplete: true }, devices)).toEqual({
      ready: true,
      message: 'Xcode and iOS Simulator are available.',
    })
    expect(simulatorReadiness('android', { available: true, reason: 'adb devices timed out', listIncomplete: true }, devices)).toEqual({
      ready: true,
      message: 'The Android SDK is available.',
    })
  })

  it('names a missing Android emulator or ffmpeg when only emulators or no devices are listed', () => {
    const emulatorOnly = devices.filter(device => device.platform === 'android' && !device.physical)
    const noAndroidDevices = devices.filter(device => device.platform !== 'android')
    const missingReasons = [
      "The Android Emulator program is missing from /fake/sdk. Install it in Android Studio's SDK Manager.",
      'Android emulator video needs working ffmpeg, but it was not found on PATH, in /opt/homebrew/bin, or in /usr/local/bin.',
    ]
    for (const reason of missingReasons) {
      expect(simulatorReadiness('android', { available: true, reason, listIncomplete: false }, emulatorOnly)).toEqual({
        ready: false,
        message: reason,
      })
      expect(simulatorReadiness('android', { available: true, reason, listIncomplete: false }, noAndroidDevices)).toEqual({
        ready: false,
        message: reason,
      })
    }
  })

  it('accepts a connected Android phone without the emulator program or ffmpeg', () => {
    const phoneOnly = devices.filter(device => device.platform === 'android' && device.physical)
    for (const reason of [
      "The Android Emulator program is missing from /fake/sdk. Install it in Android Studio's SDK Manager.",
      'Android emulator video needs working ffmpeg.',
    ]) {
      expect(simulatorReadiness('android', { available: true, reason, listIncomplete: false }, phoneOnly)).toEqual({
        ready: true,
        message: 'The Android SDK is available.',
      })
    }
  })

  it('calls out incomplete discovery when a platform lists no devices', () => {
    expect(
      simulatorReadiness(
        'ios',
        { available: true, reason: null, listIncomplete: true },
        devices.filter(device => device.platform !== 'ios'),
      ),
    ).toEqual({ ready: false, message: 'No iOS devices were listed because device discovery reported a problem.' })
    expect(
      simulatorReadiness(
        'android',
        { available: true, reason: null, listIncomplete: true },
        devices.filter(device => device.platform !== 'android'),
      ),
    ).toEqual({ ready: false, message: 'No Android devices were listed because device discovery reported a problem.' })
  })

  it('reports hub progress, starting and ready from the service and tool state', () => {
    expect(
      hubStatus({
        state: { ...initialDeviceCockpitState(), tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installing', step: 'Installing hub', percent: 10 } } },
        hubInstalled: false,
        refreshing: false,
      }),
    ).toEqual({ tone: 'pending', text: 'Installing device hub…' })
    expect(
      hubStatus({
        state: {
          ...initialDeviceCockpitState(),
          service: { state: 'idle', detail: null },
          tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installed' } },
        },
        hubInstalled: true,
        refreshing: true,
      }),
    ).toEqual({ tone: 'pending', text: 'Starting device hub…' })
    expect(
      hubStatus({
        state: {
          ...initialDeviceCockpitState(),
          service: { state: 'ready', detail: null },
          tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installed' } },
        },
        hubInstalled: true,
        refreshing: false,
      }),
    ).toEqual({ tone: 'ready', text: 'Device hub is ready.' })
    expect(hubStatus({ state: initialDeviceCockpitState(), hubInstalled: false, refreshing: false })).toBeNull()
  })

  it('reports agent tools ready only when agent access is on and the tools are installed', () => {
    const readyState = {
      ...initialDeviceCockpitState(),
      service: { state: 'ready' as const, detail: null },
      tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installed' as const }, agent: { _tag: 'installed' as const } },
    }
    expect(agentStatus({ state: readyState, agentInstalled: true, agentAccess: true })).toEqual({ tone: 'ready', text: 'Agent tools are ready.' })
    expect(agentStatus({ state: readyState, agentInstalled: true, agentAccess: false })).toBeNull()
    expect(
      agentStatus({
        state: { ...readyState, tools: { ...readyState.tools, agent: { _tag: 'installing', step: 'Installing agent', percent: 40 } } },
        agentInstalled: false,
        agentAccess: true,
      }),
    ).toEqual({ tone: 'pending', text: 'Installing agent tools…' })
  })

  it('keeps the host failure guidance and the honest agent-access warning', () => {
    expect(hostFailureText(null)).toEqual({
      message: 'Device support could not start.',
      recovery: 'Check the host connection and network access, then retry. Your device settings are saved.',
    })
    expect(hostFailureText('The hub exited.')).toMatchObject({ message: 'The hub exited.' })
    expect(agentAccessStopWarning).toMatch(/^Turning this off stops normal agent use of devices\./)
    expect(agentAccessStopWarning).toContain('free shell')
    expect(agentAccessStopWarning).toContain('get around it')
  })

  it('counts an install, save or refresh as busy, and finds a physical Android phone', () => {
    expect(setupIsBusy(initialDeviceCockpitState(), { saving: false, refreshing: false, awaitingInstall: null, cancelling: null })).toBe(false)
    expect(setupIsBusy(initialDeviceCockpitState(), { saving: true, refreshing: false, awaitingInstall: null, cancelling: null })).toBe(true)
    expect(setupIsBusy(initialDeviceCockpitState(), { saving: false, refreshing: false, awaitingInstall: 'hub', cancelling: null })).toBe(true)
    expect(
      setupIsBusy(
        { ...initialDeviceCockpitState(), tools: { ...missingDeviceToolProgresses, agent: { _tag: 'installing', step: 'Installing agent', percent: 5 } } },
        { saving: false, refreshing: false, awaitingInstall: null, cancelling: null },
      ),
    ).toBe(true)
    expect(hasPhysicalAndroidPhone(devices)).toBe(true)
    expect(hasPhysicalAndroidPhone(devices.filter(device => !device.physical))).toBe(false)
  })

  it('takes an installed plan entry as installed until the state reports progress for that tool', () => {
    const entry = {
      name: 'hub' as const,
      version: '0.26.1',
      source: 'https://example.test/hub.tgz',
      sizeBytes: 10,
      destination: '/tmp/hub',
      installed: true,
    }
    expect(toolInstalled('hub', initialDeviceCockpitState(), entry)).toBe(true)
    expect(toolInstalled('hub', initialDeviceCockpitState(), { ...entry, installed: false })).toBe(false)
    expect(
      toolInstalled(
        'hub',
        { ...initialDeviceCockpitState(), tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installed' } } },
        { ...entry, installed: false },
      ),
    ).toBe(true)
  })
})
