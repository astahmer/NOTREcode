import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { DeviceCockpitSettings } from '../src/domain/device-settings.ts'
import type { DeviceToolProgresses } from '../src/domain/device-tools.ts'

type PlatformSupportFixture = {
  readonly available: boolean
  readonly reason: string | null
  readonly listIncomplete: boolean
}

type DeviceFixture = {
  readonly id: string
  readonly platform: 'ios' | 'android'
  readonly name: string
  readonly version: string
  readonly booted: boolean
  readonly physical: boolean
}

type SessionFixture = {
  readonly threadId: string
  readonly deviceId: string
  readonly platform: 'ios' | 'android'
  readonly openedAt: number
  readonly openedBy: 'person' | 'agent'
  readonly openedAs?: string
}

type ServiceFixture = {
  readonly state: 'disabled' | 'idle' | 'installing' | 'starting' | 'ready' | 'failed'
  readonly detail: string | null
}

type StateFixtureOverrides = {
  readonly revision?: number
  readonly service?: ServiceFixture
  readonly platforms?: { readonly ios: PlatformSupportFixture; readonly android: PlatformSupportFixture }
  readonly devices?: ReadonlyArray<DeviceFixture>
  readonly starting?: ReadonlyArray<{ readonly threadId: string; readonly deviceId: string; readonly platform: 'ios' | 'android'; readonly name: string }>
  readonly sessions?: ReadonlyArray<SessionFixture>
  readonly tools?: DeviceToolProgresses
}

/**
 * The Device Cockpit panels (`plugins/device-cockpit/src/ui/device-panel.ts`,
 * `plugins/device-cockpit/src/ui/settings.ts`): setup before consent, setup while a tool installs, an empty device
 * list, a failed device hub, the device list with running and stopped devices, an open iPhone with its live test
 * picture, and Settings › Devices with agent access, on a desktop and on a phone. Every value is invented: the device is
 * `iPhone 17`, the project is `example`, and the live picture is the repository's test pattern.
 */

const iphoneId = '00000000-0000-4000-8000-000000000001'
const ipadId = '00000000-0000-4000-8000-000000000002'
const pixelId = '00000000-0000-4000-8000-000000000003'
const pixelPhoneId = '00000000-0000-4000-8000-000000000004'
const threadId = 't1'
const project = { path: '/work/example', name: 'example' }
const at = 1_796_490_000_000

const devices: ReadonlyArray<DeviceFixture> = [
  { id: iphoneId, platform: 'ios', name: 'iPhone 17', version: 'iOS 26.0', booted: true, physical: false },
  { id: ipadId, platform: 'ios', name: 'iPad Air', version: 'iOS 26.0', booted: false, physical: false },
  { id: pixelId, platform: 'android', name: 'Pixel 9', version: 'Android 16', booted: false, physical: false },
  { id: pixelPhoneId, platform: 'android', name: 'Pixel 9 Phone', version: 'Android 16', booted: true, physical: true },
]

const availablePlatforms = {
  ios: { available: true, reason: null, listIncomplete: false },
  android: { available: true, reason: null, listIncomplete: false },
}

const offPlatforms = {
  ios: { available: false, reason: 'Devices are off.', listIncomplete: false },
  android: { available: false, reason: 'Devices are off.', listIncomplete: false },
}

const installedTools = {
  hub: { _tag: 'installed' },
  agent: { _tag: 'installed' },
  androidPhoneHelper: { _tag: 'installed' },
} satisfies DeviceToolProgresses

const missingTools = {
  hub: { _tag: 'missing' },
  agent: { _tag: 'missing' },
  androidPhoneHelper: { _tag: 'missing' },
} satisfies DeviceToolProgresses

const toolPlan = (installed: boolean) => ({
  tools: [
    {
      name: 'hub',
      version: '0.26.1',
      source: 'https://registry.npmjs.org/expo-device-hub/-/expo-device-hub-0.26.1.tgz',
      sizeBytes: 39_185_346,
      destination: '/example/notrecode/plugins/device-cockpit/data/tools/expo-device-hub-0.26.1',
      installed,
    },
    {
      name: 'agent',
      version: '0.22.0',
      source: 'https://registry.npmjs.org/agent-device/-/agent-device-0.22.0.tgz',
      sizeBytes: 5_428_822,
      destination: '/example/notrecode/plugins/device-cockpit/data/tools/agent-device-0.22.0',
      installed,
    },
    {
      name: 'androidPhoneHelper',
      version: '4.0',
      source: 'https://github.com/Genymobile/scrcpy/releases/download/v4.0/scrcpy-server-v4.0',
      sizeBytes: 732_226,
      destination: '/example/notrecode/plugins/device-cockpit/data/tools/expo-device-hub-0.26.1/node_modules/expo-device-hub/vendor/serve-emu/vendor',
      installed,
    },
  ],
})

const settings = (over: Partial<DeviceCockpitSettings> = {}): DeviceCockpitSettings => ({
  useDevices: true,
  agentAccess: false,
  projectAgentAccess: {},
  autoShowFloating: true,
  onboardingCompleted: true,
  ...over,
})

const readyService = { state: 'ready', detail: null } satisfies ServiceFixture

const state = (over: StateFixtureOverrides = {}) => ({
  revision: 4,
  service: readyService,
  platforms: availablePlatforms,
  devices,
  starting: [],
  sessions: [],
  tools: installedTools,
  ...over,
})

const readyState = state()
const readySettings = settings()
const readyPlan = toolPlan(true)

const settingsRead = (value: ReturnType<typeof settings>) => ({
  operation: 'deviceCockpit.settings.read',
  reply: { ok: true as const, output: value },
})

const toolsPlan = (plan: ReturnType<typeof toolPlan>) => ({
  operation: 'deviceCockpit.tools.plan',
  reply: { ok: true as const, output: plan },
})

const stateWatch = (value: ReturnType<typeof state>) => ({
  operation: 'deviceCockpit.state.watch',
  reply: { ok: true as const, output: value },
})

const panel = (value: ReturnType<typeof state>, panelSettings = readySettings, plan = readyPlan) => [
  stateWatch(value),
  settingsRead(panelSettings),
  toolsPlan(plan),
]

const openSession: SessionFixture = {
  threadId,
  deviceId: iphoneId,
  platform: 'ios',
  openedAt: at,
  openedBy: 'person',
}

const liveState = state({
  sessions: [openSession],
  revision: 5,
})

const detail = {
  deviceId: iphoneId,
  platform: 'ios',
  foregroundApp: 'com.example.app',
  appearance: 'dark',
  textSize: 'default',
  reduceMotion: false,
  increaseContrast: false,
  reduceTransparency: false,
  showBorders: false,
  voiceOver: false,
  networkEnabled: null,
  liquidGlass: 'clear',
  colorFilter: 'none',
  orientation: 'portrait',
  location: null,
  fold: { shape: null, stance: null, posture: null },
}

const liveFixtures = [
  ...panel(liveState),
  { operation: 'deviceCockpit.detail.read', reply: { ok: true as const, output: detail } },
  { operation: 'deviceCockpit.foreground.watch', reply: { ok: true as const, output: { appId: 'com.example.app' } } },
  {
    operation: 'deviceCockpit.live.ticket',
    reply: {
      ok: true as const,
      output: { ticket: 'live_example', viewerId: 'viewer_example', expiresAt: at + 10_000, maxStreamMs: 60_000, media: 'jpeg' },
    },
  },
]

const settingsFixtures = [
  settingsRead(settings({ agentAccess: true })),
  toolsPlan(readyPlan),
  stateWatch(readyState),
  {
    operation: 'projects.list',
    reply: {
      ok: true as const,
      output: {
        projects: [
          {
            path: project.path,
            name: project.name,
            addedAt: at - 86_400_000,
            lastUsedAt: at,
            threads: 1,
            position: null,
            image: null,
            imageSource: null,
            pinnedAt: null,
            archivedAt: null,
          },
        ],
      },
    },
  },
]

export default defineScenes({
  plugin: 'device-cockpit',
  scenes: [
    {
      id: 'device-cockpit-empty',
      label: 'No simulator or emulator was found',
      state: 'empty',
      viewport: 'desktop',
      fixtures: panel(state({ devices: [] })),
    },
    {
      id: 'device-cockpit-loading',
      label: 'Setting up the device hub while its packages install',
      state: 'loading',
      viewport: 'desktop',
      fixtures: panel(
        state({
          service: { state: 'disabled', detail: null },
          platforms: offPlatforms,
          devices: [],
          tools: { ...missingTools, hub: { _tag: 'installing', step: 'Downloading packages', percent: 65 } },
        }),
        settings({ onboardingCompleted: false }),
        toolPlan(false),
      ),
    },
    {
      id: 'device-cockpit-error',
      label: 'The device hub did not start',
      state: 'error',
      viewport: 'desktop',
      fixtures: panel(
        state({
          service: { state: 'failed', detail: 'The device hub did not start.' },
          platforms: offPlatforms,
          devices: [],
        }),
      ),
    },
    {
      id: 'device-cockpit-populated',
      label: 'Running and stopped simulators and Android devices',
      state: 'populated',
      viewport: 'desktop',
      fixtures: panel(readyState),
    },
    {
      id: 'device-cockpit-setup',
      label: 'First-use setup before agreeing to download the device hub',
      state: 'populated',
      viewport: 'desktop',
      fixtures: panel(
        state({
          service: { state: 'disabled', detail: null },
          platforms: offPlatforms,
          devices: [],
          tools: missingTools,
        }),
        settings({ onboardingCompleted: false }),
        toolPlan(false),
      ),
    },
    {
      id: 'device-cockpit-live',
      label: 'An open iPhone 17 with its live test picture',
      state: 'populated',
      viewport: 'desktop',
      fixtures: liveFixtures,
    },
    {
      id: 'device-cockpit-settings',
      label: 'Settings › Devices with agent access on',
      state: 'populated',
      viewport: 'desktop',
      fixtures: settingsFixtures,
    },
    {
      id: 'device-cockpit-phone',
      label: 'Running and stopped devices on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: panel(readyState),
    },
    {
      id: 'device-cockpit-settings-phone',
      label: 'Settings › Devices with agent access on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: settingsFixtures,
    },
  ],
})
