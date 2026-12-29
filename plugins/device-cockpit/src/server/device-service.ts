import { Context, Effect, Layer, Stream } from 'effect'
import type {
  CloseDeviceRequest,
  CloseDeviceResult,
  DeviceActionRequest,
  DeviceTargetRequest,
  OpenDeviceRequest,
  ShutDownDeviceRequest,
  ShutDownDeviceResult,
} from '../domain/device-agent.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import type { DeviceDetail } from '../domain/device-detail.ts'
import { DeviceOperationFailed, LiveInputRefused, LiveTicketRefused, devicesOffError } from '../domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import type { AccessibilitySnapshot, DeviceEventLog, DeviceForegroundApp } from '../domain/device-info.ts'
import type { LiveInputAck, LiveInputBatch } from '../domain/device-input.ts'
import type { LiveTicket, LiveTicketRequest } from '../domain/device-live.ts'
import type { DeviceCockpitSettings, DeviceCockpitSettingsPatch } from '../domain/device-settings.ts'
import { applySettingsPatch, defaultDeviceCockpitSettings } from '../domain/device-settings.ts'
import type { DeviceServiceStatus } from '../domain/device-service.ts'
import { offDeviceServiceStatus } from '../domain/device-service.ts'
import type { DeviceCockpitState, DeviceSession, OpenedBy } from '../domain/device-state.ts'
import { initialDeviceCockpitState } from '../domain/device-state.ts'
import { deviceToolNames, deviceToolSpecs } from '../domain/device-tools.ts'
import type { DeviceToolName, DeviceToolPlan, DeviceToolProgresses } from '../domain/device-tools.ts'
import type { AgentCommandsShape } from './agent-commands.ts'
import type { DeviceToolsShape } from './device-tools.ts'

export interface OpenServiceRequest extends OpenDeviceRequest {
  readonly openedBy: OpenedBy
}

export interface DeviceServiceShape {
  readonly status: Effect.Effect<DeviceServiceStatus>
  readonly state: Effect.Effect<DeviceCockpitState>
  readonly watchState: Stream.Stream<DeviceCockpitState>
  readonly refresh: Effect.Effect<DeviceCockpitState, DeviceCockpitOperationError>
  readonly open: (input: OpenServiceRequest) => Effect.Effect<DeviceSession, DeviceCockpitOperationError>
  readonly close: (input: CloseDeviceRequest) => Effect.Effect<CloseDeviceResult, DeviceCockpitOperationError>
  readonly shutDown: (input: ShutDownDeviceRequest) => Effect.Effect<ShutDownDeviceResult, DeviceCockpitOperationError>
  readonly detail: (input: DeviceTargetRequest) => Effect.Effect<DeviceDetail, DeviceCockpitOperationError>
  readonly action: (input: DeviceActionRequest) => Effect.Effect<DeviceDetail, DeviceCockpitOperationError>
  readonly screenshot: (input: DeviceTargetRequest) => Effect.Effect<Uint8Array, DeviceCockpitOperationError>
  readonly accessibility: (input: DeviceTargetRequest) => Effect.Effect<AccessibilitySnapshot, DeviceCockpitOperationError>
  readonly eventLog: (input: DeviceTargetRequest) => Stream.Stream<DeviceEventLog, DeviceCockpitOperationError>
  readonly foregroundApp: (input: DeviceTargetRequest) => Stream.Stream<DeviceForegroundApp, DeviceCockpitOperationError>
  readonly readSettings: Effect.Effect<DeviceCockpitSettings>
  readonly saveSettings: (patch: DeviceCockpitSettingsPatch) => Effect.Effect<DeviceCockpitSettings, DeviceCockpitOperationError>
  readonly liveTicket: (input: LiveTicketRequest) => Effect.Effect<LiveTicket, DeviceCockpitOperationError>
  readonly liveVideo: (ticket: string) => Stream.Stream<Uint8Array, DeviceCockpitOperationError>
  readonly liveInput: (input: LiveInputBatch) => Effect.Effect<LiveInputAck, DeviceCockpitOperationError>
  readonly tools: DeviceToolsShape
  readonly agentCommands: AgentCommandsShape
  readonly stop?: Effect.Effect<void>
}

export class DeviceService extends Context.Service<DeviceService, DeviceServiceShape>()(`${deviceCockpitPluginId}/server/DeviceService`) {}

const offToolPlan = (): DeviceToolPlan => ({
  tools: deviceToolNames.map(name => ({
    name,
    version: deviceToolSpecs[name].version,
    source: deviceToolSpecs[name].source,
    sizeBytes: deviceToolSpecs[name].sizeBytes,
    destination: `not known while the device service is off (${deviceToolSpecs[name].folder})`,
    installed: false,
  })),
})

const makeOffTools = (): DeviceToolsShape => {
  const progress: DeviceToolProgresses = {
    hub: { _tag: 'missing' },
    agent: { _tag: 'missing' },
    androidPhoneHelper: { _tag: 'missing' },
  }
  const unavailable = Effect.fail(new DeviceOperationFailed({ message: 'The device service is off, so outside tools cannot be installed.' }))
  return {
    plan: Effect.succeed(offToolPlan()),
    install: (_tool: DeviceToolName) => unavailable,
    cancel: (_tool: DeviceToolName) => unavailable,
    changes: Stream.concat(Stream.succeed(progress), Stream.never),
    entryPath: () => Effect.succeed(null),
  }
}

const makeOffAgentCommands = (): AgentCommandsShape => {
  const unavailable = Effect.fail(new DeviceOperationFailed({ message: 'The device service is off, so no agent command is available.' }))
  return {
    active: Effect.succeed([]),
    create: () => unavailable,
    endForThread: () => Effect.succeed([]),
    endForDevice: () => Effect.succeed([]),
    endForSession: () => Effect.succeed([]),
    endAll: Effect.succeed([]),
  }
}

const offLiveInputFail = (_input: LiveInputBatch): Effect.Effect<LiveInputAck, DeviceCockpitOperationError> =>
  Effect.fail(new LiveInputRefused({ reason: 'unknown-viewer', message: 'No live viewer is active.' }))

const makeDeviceService = (status: DeviceServiceStatus = offDeviceServiceStatus): DeviceServiceShape => {
  let settings = defaultDeviceCockpitSettings
  const state = initialDeviceCockpitState()
  const failDevicesOff = Effect.fail(devicesOffError())
  const failDevicesOffStream = Stream.fail(devicesOffError())
  const tools = makeOffTools()
  const agentCommands = makeOffAgentCommands()
  const targetFail = <A>(_input: DeviceTargetRequest): Effect.Effect<A, DeviceCockpitOperationError> => failDevicesOff
  return {
    status: Effect.succeed(status),
    state: Effect.succeed(state),
    watchState: Stream.concat(Stream.succeed(state), Stream.never),
    refresh: failDevicesOff,
    open: () => failDevicesOff,
    close: () =>
      Effect.succeed({
        closedSessions: 0,
        poweredOff: false,
      }),
    shutDown: () => failDevicesOff,
    detail: input => targetFail(input),
    action: (_input: DeviceActionRequest) => failDevicesOff,
    screenshot: input => targetFail(input),
    accessibility: input => targetFail(input),
    eventLog: () => failDevicesOffStream,
    foregroundApp: () => failDevicesOffStream,
    readSettings: Effect.sync(() => settings),
    saveSettings: patch =>
      Effect.sync(() => {
        settings = applySettingsPatch(settings, patch)
        return settings
      }),
    liveTicket: () => failDevicesOff,
    liveVideo: () => Stream.fail(new LiveTicketRefused({ reason: 'unknown', message: 'No live video ticket can be used while the device service is off.' })),
    liveInput: offLiveInputFail,
    tools,
    agentCommands,
  }
}

export const layerDeviceService = Layer.succeed(DeviceService, makeDeviceService())
