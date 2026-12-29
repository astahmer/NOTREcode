/* oxlint-disable antislop/no-export-bag -- the agent-device launch helpers are shared by the command runner, the launcher script generator and their tests; a namespace class would only wrap the message builders. */
import { deviceCockpitPluginName } from './device-cockpit-identity.ts'
import type { DevicePlatform } from './device-values.ts'

export const agentDeviceVersion = '0.22.0'
export const agentDeviceNoUpdateNotifier = '1'

export const agentManagedCommands: ReadonlySet<string> = new Set(['connect', 'disconnect', 'auth', 'daemon'])

export const agentValueFlags: ReadonlySet<string> = new Set([
  '--activity',
  '--android-device-allowlist',
  '--app',
  '--app-url',
  '--appium-version',
  '--artifact',
  '--artifacts-dir',
  '--aws-app-arn',
  '--aws-device-arn',
  '--aws-interaction-mode',
  '--aws-project-arn',
  '--aws-region',
  '--baseline',
  '--bearer-token',
  '--bundle-url',
  '--button',
  '--capture-backend',
  '--config',
  '--count',
  '--crop-on',
  '--custom-network',
  '--daemon-auth-token',
  '--daemon-base-url',
  '--daemon-server-mode',
  '--daemon-transport',
  '--delay-ms',
  '--depth',
  '--device',
  '--device-baseline',
  '--device-mode',
  '--device-needs',
  '--device-orientation',
  '--dsym',
  '--duration-ms',
  '--env',
  '--form',
  '--fps',
  `--from`,
  '--geo-location',
  '--header',
  '--hold-ms',
  '--host',
  '--image-tag',
  '--include',
  '--interval-ms',
  '--ios-simulator-device-set',
  '--ios-xctest-derived-data-path',
  '--ios-xctest-env-dir',
  '--ios-xctestrun-file',
  '--jitter-px',
  '--keyframes',
  '--kind',
  '--language',
  '--launch-args',
  '--launch-console',
  '--launch-url',
  '--lease-backend',
  '--lease-id',
  '--level',
  '--listen-host',
  '--locale',
  '--max-minutes',
  '--max-passes',
  '--max-steps',
  '--max-usd',
  '--metro-host',
  '--metro-kind',
  '--metro-port',
  '--needs',
  '--network-profile',
  '--on-error',
  '--os',
  '--os-version',
  '--out',
  '--pattern',
  '--pause-ms',
  '--pick',
  '--pixel-density',
  '--pixels',
  '--plan-digest',
  '--platform',
  '--pointer-count',
  '--port',
  '--probe-timeout-ms',
  '--project-root',
  '--provider',
  '--provider-app',
  '--provider-appium-version',
  '--provider-build',
  '--provider-custom-network',
  '--provider-device-orientation',
  '--provider-device-type',
  '--provider-geo-location',
  '--provider-language',
  '--provider-locale',
  '--provider-network-hosts',
  '--provider-network-profile',
  '--provider-os-version',
  '--provider-project',
  '--provider-session',
  '--provider-session-name',
  '--provider-timezone',
  '--proxy-base-url',
  '--public-base-url',
  '--public-origin',
  '--quality',
  '--reason',
  '--record-as',
  '--remote-config',
  '--report-junit',
  '--reporter',
  '--retention-ms',
  '--retries',
  '--run-id',
  '--runtime-file',
  '--scale',
  '--scope',
  '--screen-mask',
  '--search-path',
  '--serial',
  '--session',
  '--session-isolation',
  '--session-lock',
  '--settle-quiet',
  '--shard-all',
  '--shard-split',
  '--startup-timeout-ms',
  '--state-dir',
  '--status-host',
  '--steps',
  '--steps-file',
  '--surface',
  '--target',
  '--target-app',
  '--template',
  '--tenant',
  '--threshold',
  '--timeout',
  '--timezone',
  '--ttl-ms',
  '--udid',
  '--until',
  '--vendor',
  '--wait',
  '-b',
  '-d',
  '-e',
  '-s',
])

export interface AgentBoundArgument {
  readonly flag: string
  readonly value: string
}

export const agentBoundArguments = (input: {
  readonly deviceId: string
  readonly platform: DevicePlatform
  readonly configPath: string
  readonly session: string
}): ReadonlyArray<AgentBoundArgument> => [
  { flag: '--platform', value: input.platform },
  input.platform === 'ios' ? { flag: '--udid', value: input.deviceId } : { flag: '--serial', value: input.deviceId },
  { flag: '--config', value: input.configPath },
  { flag: '--session', value: input.session },
]

export const agentSessionName = async (threadId: string, deviceId: string): Promise<string> => {
  const encoded = new TextEncoder().encode(JSON.stringify([threadId, deviceId]))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded)
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return `cockpit-${hex.slice(0, 24)}`
}

export const agentCallDeviceOpenMessage = 'Call device_open first and run the agent-device command it returns.'

export const agentStaleRuntimeMessage = `This agent-device command is out of date because ${deviceCockpitPluginName} moved or updated its runtime. Call device_open again for a fresh one.`

export const agentSessionOverMessage = `This agent-device command has ended because its device session is over. Call device_open again if you still need the device.`

export const agentSandboxBlockedMessage = `${deviceCockpitPluginName} could not reach the local device daemon because the network sandbox is blocking localhost. Run this command outside the sandbox.`

export const agentDaemonUnreachableMessage = `${deviceCockpitPluginName} could not reach the local device daemon. It may have stopped; call device_open again for a fresh command. If this command runs in a sandbox, run it outside the sandbox.`

export const agentManagedCommandMessage = (name: string): string =>
  `${deviceCockpitPluginName} manages this command's connection to the device, so \`${name}\` is not available through it.`

export const agentDeviceCommandMessage = (): string =>
  `${deviceCockpitPluginName} manages device claims for this agent session: the local claims belong to ${deviceCockpitPluginName}, not to the host, so \`device\` is not available through this command. If a command fails with DEVICE_IN_USE, quote that error instead of changing claims.`
