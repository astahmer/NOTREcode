import { Schema } from 'effect'

export const DeviceToolName = Schema.Literals(['hub', 'agent', 'androidPhoneHelper'])
export type DeviceToolName = typeof DeviceToolName.Type

export const deviceToolNames: ReadonlyArray<DeviceToolName> = ['hub', 'agent', 'androidPhoneHelper']

export const DeviceToolFailureCode = Schema.Literals(['no-network', 'no-npm', 'disk-full', 'wrong-checksum', 'cancelled', 'other'])
export type DeviceToolFailureCode = typeof DeviceToolFailureCode.Type

export const DeviceToolFailureCodeValues: ReadonlyArray<DeviceToolFailureCode> = ['no-network', 'no-npm', 'disk-full', 'wrong-checksum', 'cancelled', 'other']

export const DeviceToolPlanEntry = Schema.Struct({
  name: DeviceToolName,
  version: Schema.NonEmptyString,
  source: Schema.NonEmptyString,
  sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  destination: Schema.NonEmptyString,
  installed: Schema.Boolean,
})
export type DeviceToolPlanEntry = typeof DeviceToolPlanEntry.Type

export const DeviceToolPlan = Schema.Struct({ tools: Schema.Array(DeviceToolPlanEntry) })
export type DeviceToolPlan = typeof DeviceToolPlan.Type

export const DeviceToolInstallResult = Schema.Struct({ tool: DeviceToolName, alreadyInstalled: Schema.Boolean })
export type DeviceToolInstallResult = typeof DeviceToolInstallResult.Type

export const DeviceToolCancelResult = Schema.Struct({ cancelled: Schema.Boolean })
export type DeviceToolCancelResult = typeof DeviceToolCancelResult.Type

const DeviceToolFailure = Schema.Struct({
  code: DeviceToolFailureCode,
  message: Schema.NonEmptyString,
  hint: Schema.NonEmptyString,
})
type DeviceToolFailure = typeof DeviceToolFailure.Type

export const DeviceToolProgress = Schema.Union([
  Schema.TaggedStruct('missing', {}),
  Schema.TaggedStruct('installing', { step: Schema.NonEmptyString, percent: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })) }),
  Schema.TaggedStruct('installed', {}),
  Schema.TaggedStruct('failed', { code: DeviceToolFailureCode, message: Schema.NonEmptyString, hint: Schema.NonEmptyString }),
])
export type DeviceToolProgress = typeof DeviceToolProgress.Type

export const DeviceToolProgresses = Schema.Struct({
  hub: DeviceToolProgress,
  agent: DeviceToolProgress,
  androidPhoneHelper: DeviceToolProgress,
})
export type DeviceToolProgresses = typeof DeviceToolProgresses.Type

export const missingDeviceToolProgresses: DeviceToolProgresses = {
  hub: { _tag: 'missing' },
  agent: { _tag: 'missing' },
  androidPhoneHelper: { _tag: 'missing' },
}

export interface DeviceToolSpec {
  readonly version: string
  readonly source: string
  readonly sizeBytes: number
  readonly folder: string
  readonly entry: string
  readonly checksumSha256?: string
}

const HUB_FOLDER = 'tools/expo-device-hub-0.26.1'

export const deviceToolSpecs = {
  hub: {
    version: '0.26.1',
    source: 'https://registry.npmjs.org/expo-device-hub/-/expo-device-hub-0.26.1.tgz',
    sizeBytes: 39_185_346,
    folder: HUB_FOLDER,
    entry: 'node_modules/expo-device-hub/dist/server/cli.mjs',
  },
  agent: {
    version: '0.22.0',
    source: 'https://registry.npmjs.org/agent-device/-/agent-device-0.22.0.tgz',
    sizeBytes: 5_428_822,
    folder: 'tools/agent-device-0.22.0',
    entry: 'node_modules/agent-device/bin/agent-device.mjs',
  },
  androidPhoneHelper: {
    version: '4.0',
    source: 'https://github.com/Genymobile/scrcpy/releases/download/v4.0/scrcpy-server-v4.0',
    sizeBytes: 732_226,
    folder: `${HUB_FOLDER}/node_modules/expo-device-hub/vendor/serve-emu/vendor`,
    entry: 'scrcpy-server-v4.0',
    checksumSha256: '84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a',
  },
} satisfies Readonly<Record<DeviceToolName, DeviceToolSpec>>

const toolLabel = {
  hub: 'the device hub',
  agent: 'agent-device',
  androidPhoneHelper: 'the Android phone helper',
} satisfies Readonly<Record<DeviceToolName, string>>

export const deviceToolFailure = (tool: DeviceToolName, code: DeviceToolFailureCode): Extract<DeviceToolProgress, { readonly _tag: 'failed' }> => {
  const label = toolLabel[tool]
  switch (code) {
    case 'no-network':
      return {
        _tag: 'failed',
        code,
        message: `No network: ${label} could not be downloaded.`,
        hint: 'Check this computer’s network connection, then press Install again. Nothing was installed.',
      }
    case 'no-npm':
      return {
        _tag: 'failed',
        code,
        message: `npm was not found, so ${label} could not be installed.`,
        hint: 'Install Node.js 24 with npm beside node, then press Install again.',
      }
    case 'disk-full':
      return {
        _tag: 'failed',
        code,
        message: `Not enough disk space to install ${label}.`,
        hint: 'Free some space on this computer, then press Install again.',
      }
    case 'wrong-checksum':
      return {
        _tag: 'failed',
        code,
        message: `The download for ${label} did not match its checksum, so nothing was installed.`,
        hint: 'Check this computer’s network connection and try again.',
      }
    case 'cancelled':
      return {
        _tag: 'failed',
        code,
        message: `Installing ${label} was cancelled.`,
        hint: 'Press Install again when you are ready.',
      }
    case 'other':
      return {
        _tag: 'failed',
        code,
        message: `Installing ${label} failed.`,
        hint: 'Read the message above, then press Install again.',
      }
  }
}
