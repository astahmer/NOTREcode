import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Schema, Stream } from 'effect'
import { deviceCockpitPluginId } from '../../domain/device-cockpit-identity.ts'
import type { DeviceCockpitSettingsPatch } from '../../domain/device-settings.ts'
import { DeviceCockpitState, initialDeviceCockpitState } from '../../domain/device-state.ts'
import type { DeviceToolName } from '../../domain/device-tools.ts'
import { DeviceToolPlan, deviceToolFailure } from '../../domain/device-tools.ts'
import {
  agentAccessStopWarning,
  agentStatus,
  hasPhysicalAndroidPhone,
  hubStatus,
  setupIsBusy,
  setupIsNeeded,
  simulatorReadiness,
  toolInstalled,
} from '../../domain/device-setup.ts'
import type { SetupStep } from '../../domain/device-setup.ts'
import { DeviceCockpitSettings } from '../../domain/device-settings.ts'
import {
  cancelDeviceTool,
  deviceSetupStateChanges,
  DeviceSetupUnreadable,
  installDeviceTool,
  readDeviceSetupSettings,
  readDeviceToolPlan,
  refreshDeviceSetupState,
  saveDeviceSetupSettings,
} from '../queries/device-setup.ts'
import { answeredWith, failedWith, latestValueOf, readingAnswer, RemoteAnswer } from '../queries/remote-answer.ts'
import { DeviceToolFailureRecord, DeviceSetupMessage, SetupRetrySave, SetupSaveIntent } from './device-setup-message.ts'
import { DEVICE_RECONNECT_DELAY_MS } from './device-reconnect.ts'
import { DeviceSetupView } from './device-setup-view.ts'

const DeviceSetupEvents = UiSchema.TaggedEnum({})

export const DeviceSetupProps = Schema.Struct({
  threadId: Schema.NullOr(Schema.String),
  state: DeviceCockpitState,
})
export type DeviceSetupProps = typeof DeviceSetupProps.Type

export const DeviceSetupModel = Schema.Struct({
  hidden: Schema.Boolean,
  step: Schema.Literals([0, 1, 2]),
  settings: RemoteAnswer(DeviceCockpitSettings, DeviceSetupUnreadable),
  plan: RemoteAnswer(DeviceToolPlan, DeviceSetupUnreadable),
  state: DeviceCockpitState,
  hubRequested: Schema.Boolean,
  saving: Schema.Boolean,
  savingIntent: Schema.NullOr(SetupSaveIntent),
  refreshing: Schema.Boolean,
  refreshRequested: Schema.Boolean,
  awaitingInstall: Schema.NullOr(Schema.Literals(['hub', 'agent', 'androidPhoneHelper'])),
  cancelling: Schema.NullOr(Schema.Literals(['hub', 'agent', 'androidPhoneHelper'])),
  actionFailure: Schema.NullOr(DeviceToolFailureRecord),
  settingsError: Schema.NullOr(Schema.String),
  refreshError: Schema.NullOr(Schema.String),
  retrySave: Schema.NullOr(SetupRetrySave),
  stateWatchEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  stateWatchError: Schema.NullOr(Schema.String),
  stateKnown: Schema.Boolean,
  stateReconnecting: Schema.Boolean,
  dismissed: Schema.Boolean,
})
export type DeviceSetupModel = typeof DeviceSetupModel.Type

const initialModel: DeviceSetupModel = {
  hidden: false,
  step: 0,
  settings: { _tag: 'Initial', waiting: false },
  plan: { _tag: 'Initial', waiting: false },
  state: initialDeviceCockpitState(),
  hubRequested: false,
  saving: false,
  savingIntent: null,
  refreshing: false,
  refreshRequested: false,
  awaitingInstall: null,
  cancelling: null,
  actionFailure: null,
  settingsError: null,
  refreshError: null,
  retrySave: null,
  stateWatchEpoch: 0,
  stateWatchError: null,
  stateKnown: false,
  stateReconnecting: false,
  dismissed: false,
}

export class ReadSetupSettings extends Command.Service<ReadSetupSettings>()(`${deviceCockpitPluginId}/ReadSetupSettings`, {
  args: {},
  success: DeviceSetupMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        readDeviceSetupSettings().pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: settings => DeviceSetupMessage.SucceededReadSettings({ settings }),
            onFailure: failure => DeviceSetupMessage.FailedReadSettings({ failure }),
          }),
        )
    }),
  )
}

export class ReadSetupPlan extends Command.Service<ReadSetupPlan>()(`${deviceCockpitPluginId}/ReadSetupPlan`, {
  args: {},
  success: DeviceSetupMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        readDeviceToolPlan().pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: plan => DeviceSetupMessage.SucceededReadPlan({ plan }),
            onFailure: failure => DeviceSetupMessage.FailedReadPlan({ failure }),
          }),
        )
    }),
  )
}

export class SaveSetupSettings extends Command.Service<SaveSetupSettings>()(`${deviceCockpitPluginId}/SaveSetupSettings`, {
  args: {
    patch: Schema.Struct({
      useDevices: Schema.optionalKey(Schema.Boolean),
      agentAccess: Schema.optionalKey(Schema.Boolean),
      projectAgentAccess: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
      autoShowFloating: Schema.optionalKey(Schema.Boolean),
      onboardingCompleted: Schema.optionalKey(Schema.Boolean),
    }),
    intent: SetupSaveIntent,
  },
  success: DeviceSetupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ patch, intent }) =>
        saveDeviceSetupSettings(patch).pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: settings => DeviceSetupMessage.SucceededSavedSettings({ settings, intent }),
            onFailure: failure => DeviceSetupMessage.FailedSavedSettings({ intent, message: failure.message }),
          }),
        )
    }),
  )
}

export class InstallSetupTool extends Command.Service<InstallSetupTool>()(`${deviceCockpitPluginId}/InstallSetupTool`, {
  args: { tool: Schema.Literals(['hub', 'agent', 'androidPhoneHelper']) },
  success: DeviceSetupMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ tool }) =>
        installDeviceTool(tool).pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: result => DeviceSetupMessage.ToolInstalled({ tool, alreadyInstalled: result.alreadyInstalled }),
            onFailure: error => DeviceSetupMessage.ToolInstallFailed({ tool: error.tool, code: error.code, message: error.message, hint: error.hint }),
          }),
        )
    }),
  )
}

export class CancelSetupTool extends Command.Service<CancelSetupTool>()(`${deviceCockpitPluginId}/CancelSetupTool`, {
  args: { tool: Schema.Literals(['hub', 'agent', 'androidPhoneHelper']) },
  success: DeviceSetupMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ tool }) =>
        cancelDeviceTool(tool).pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: result => DeviceSetupMessage.ToolCancelFinished({ tool, cancelled: result.cancelled }),
            onFailure: failure => DeviceSetupMessage.ToolCancelFailed({ tool, message: failure.message }),
          }),
        )
    }),
  )
}

export class RefreshSetupState extends Command.Service<RefreshSetupState>()(`${deviceCockpitPluginId}/RefreshSetupState`, {
  args: {},
  success: DeviceSetupMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        refreshDeviceSetupState().pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: state => DeviceSetupMessage.RefreshedState({ state }),
            onFailure: failure => DeviceSetupMessage.RefreshFailed({ message: failure.message }),
          }),
        )
    }),
  )
}

export class WaitBeforeStateReconnect extends Command.Service<WaitBeforeStateReconnect>()(`${deviceCockpitPluginId}/WaitBeforeSetupStateReconnect`, {
  args: {},
  success: DeviceSetupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => Effect.sleep(Duration.millis(DEVICE_RECONNECT_DELAY_MS)).pipe(Effect.as(DeviceSetupMessage.StateReconnectWatch()))),
  )
}

const planEntry = (plan: DeviceToolPlan | null, tool: DeviceToolName) => plan?.tools.find(entry => entry.name === tool)

const hubInstalled = (model: DeviceSetupModel): boolean => toolInstalled('hub', model.state, planEntry(latestValueOf(model.plan), 'hub'))
const agentInstalled = (model: DeviceSetupModel): boolean => toolInstalled('agent', model.state, planEntry(latestValueOf(model.plan), 'agent'))
const helperInstalled = (model: DeviceSetupModel): boolean =>
  toolInstalled('androidPhoneHelper', model.state, planEntry(latestValueOf(model.plan), 'androidPhoneHelper'))

const isBusy = (model: DeviceSetupModel): boolean =>
  setupIsBusy(model.state, {
    saving: model.saving,
    refreshing: model.refreshing,
    awaitingInstall: model.awaitingInstall,
    cancelling: model.cancelling,
  })

const hubReady = (model: DeviceSetupModel): boolean => model.state.service.state === 'ready' && hubInstalled(model)

const markPlanInstalled = (plan: DeviceToolPlan, tool: DeviceToolName): DeviceToolPlan => ({
  ...plan,
  tools: plan.tools.map(entry => (entry.name === tool ? { ...entry, installed: true } : entry)),
})

const applyPlanInstalled = (model: DeviceSetupModel, tool: DeviceToolName): DeviceSetupModel => {
  const plan = latestValueOf(model.plan)
  return plan === null ? model : { ...model, plan: answeredWith(markPlanInstalled(plan, tool)) }
}

const withAutoRefresh = (model: DeviceSetupModel) => {
  if (model.hidden || model.refreshing || model.refreshRequested) {
    return { model, refresh: false }
  }
  const settings = latestValueOf(model.settings)
  const plan = latestValueOf(model.plan)
  if (settings === null || plan === null || !settings.useDevices || !hubInstalled(model)) {
    return { model, refresh: false }
  }
  if (model.state.service.state !== 'idle' && model.state.service.state !== 'disabled') {
    return { model, refresh: false }
  }
  return {
    model: { ...model, refreshing: true, refreshRequested: true, refreshError: null },
    refresh: true,
  }
}

const failureOf = (tool: DeviceToolName, code: 'cancelled' | 'other', message?: string): DeviceToolFailureRecord => {
  const failure = deviceToolFailure(tool, code)
  return { tool, code, message: message ?? failure.message, hint: failure.hint }
}

const nextStep = (step: SetupStep): SetupStep => (step === 0 ? 1 : 2)
const previousStep = (step: SetupStep): SetupStep => (step === 2 ? 1 : 0)

const DeviceSetupDef = Html.component({
  name: 'DeviceSetup',
  props: DeviceSetupProps,
  model: DeviceSetupModel,
  message: DeviceSetupMessage,
  events: DeviceSetupEvents,
})

const DeviceSetupDialogNoDeps = DeviceSetupDef.make({
  init: $ => $.set(initialModel).run(ReadSetupSettings.make(), ReadSetupPlan.make()),
  subscriptions: ({ model }) => {
    if (model.hidden) {
      const settings = latestValueOf(model.settings)
      if (model.dismissed || settings === null || !settings.useDevices || !settings.onboardingCompleted) {
        return []
      }
    }
    const name = model.stateWatchEpoch === 0 ? 'device-setup-state' : `device-setup-state-${model.stateWatchEpoch}`
    const stateSubscription = Subscription.make(
      name,
      deviceSetupStateChanges.pipe(
        Stream.map(state => DeviceSetupMessage.ReceivedState({ state })),
        Stream.catch(error => Stream.make(DeviceSetupMessage.StateStreamFailed({ message: error.message }))),
      ),
    )
    return model.hidden
      ? [stateSubscription]
      : [stateSubscription, HtmlSubscription.onDocument('keydown', ({ key }) => (key === 'Escape' ? DeviceSetupMessage.PressedClose() : undefined))]
  },
  update: {
    SucceededReadSettings: ($, { settings }) => {
      const needed = setupIsNeeded(settings, $.model.stateKnown ? $.model.state : null)
      const next: DeviceSetupModel = {
        ...$.model,
        settings: answeredWith(settings),
        settingsError: null,
        ...(needed ? null : { hidden: true }),
      }
      if (next.hidden) {
        return $.set(next)
      }
      const auto = withAutoRefresh(next)
      return auto.refresh ? $.set(auto.model).run(RefreshSetupState.make()) : $.set(auto.model)
    },
    FailedReadSettings: ($, { failure }) => $.evolve({ settings: failedWith($.model.settings, failure) }),
    SucceededReadPlan: ($, { plan }) => {
      const next: DeviceSetupModel = { ...$.model, plan: answeredWith(plan) }
      const auto = withAutoRefresh(next)
      return auto.refresh ? $.set(auto.model).run(RefreshSetupState.make()) : $.set(auto.model)
    },
    FailedReadPlan: ($, { failure }) => $.evolve({ plan: failedWith($.model.plan, failure) }),
    ReceivedState: ($, { state }) => {
      if (state.revision < $.model.state.revision) {
        return $.evolve({})
      }
      const next: DeviceSetupModel = { ...$.model, state, stateKnown: true, stateReconnecting: false, stateWatchError: null }
      const settings = latestValueOf(next.settings)
      const needed = settings !== null && setupIsNeeded(settings, state)
      const shown: DeviceSetupModel = needed && next.hidden && !next.dismissed ? { ...next, hidden: false, step: 0 } : next
      const auto = withAutoRefresh(shown)
      return auto.refresh ? $.set(auto.model).run(RefreshSetupState.make()) : $.set(auto.model)
    },
    StateStreamFailed: ($, { message }) => {
      if (!$.model.hidden || $.model.stateReconnecting) {
        return $.evolve({ stateWatchError: message })
      }
      return $.evolve({ stateWatchError: message, stateReconnecting: true }).run(WaitBeforeStateReconnect.make())
    },
    StateReconnectWatch: $ => $.evolve({ stateWatchEpoch: $.model.stateWatchEpoch + 1, stateReconnecting: false }),
    PressedRetrySettings: $ => $.evolve({ settings: readingAnswer($.model.settings) }).run(ReadSetupSettings.make()),
    PressedRetryPlan: $ => $.evolve({ plan: readingAnswer($.model.plan) }).run(ReadSetupPlan.make()),
    PressedRetryStateWatch: $ =>
      $.evolve({
        state: initialDeviceCockpitState(),
        stateKnown: false,
        stateReconnecting: false,
        stateWatchError: null,
        stateWatchEpoch: $.model.stateWatchEpoch + 1,
      }),
    PressedClose: $ => (isBusy($.model) ? $.evolve({}) : $.evolve({ hidden: true, dismissed: true })),
    PressedToggleHub: $ => {
      if (isBusy($.model)) {
        return $.evolve({})
      }
      const settings = latestValueOf($.model.settings)
      if (settings === null) {
        return $.evolve({})
      }
      if (settings.useDevices || $.model.hubRequested) {
        if (settings.useDevices) {
          const patch: DeviceCockpitSettingsPatch = { useDevices: false }
          return $.evolve({ saving: true, savingIntent: 'useDevices', settingsError: null, retrySave: { patch, intent: 'useDevices' } }).run(
            SaveSetupSettings.make({ patch, intent: 'useDevices' }),
          )
        }
        return $.evolve({ hubRequested: false, actionFailure: null })
      }
      if (hubInstalled($.model)) {
        const patch: DeviceCockpitSettingsPatch = { useDevices: true }
        return $.evolve({ saving: true, savingIntent: 'useDevices', settingsError: null, retrySave: { patch, intent: 'useDevices' } }).run(
          SaveSetupSettings.make({ patch, intent: 'useDevices' }),
        )
      }
      return $.evolve({ hubRequested: true, actionFailure: null })
    },
    PressedToggleAgent: $ => {
      if (isBusy($.model)) {
        return $.evolve({})
      }
      const settings = latestValueOf($.model.settings)
      if (settings === null || !settings.useDevices) {
        return $.evolve({})
      }
      const patch: DeviceCockpitSettingsPatch = { agentAccess: !settings.agentAccess }
      return $.evolve({ saving: true, savingIntent: 'agentAccess', settingsError: null, retrySave: { patch, intent: 'agentAccess' } }).run(
        SaveSetupSettings.make({ patch, intent: 'agentAccess' }),
      )
    },
    PressedInstallTool: ($, { tool }) => {
      if (isBusy($.model) || toolInstalled(tool, $.model.state, planEntry(latestValueOf($.model.plan), tool))) {
        return $.evolve({})
      }
      return $.evolve({ awaitingInstall: tool, actionFailure: null }).run(InstallSetupTool.make({ tool }))
    },
    PressedCancelTool: ($, { tool }) => {
      if ($.model.cancelling !== null) {
        return $.evolve({})
      }
      return $.evolve({ cancelling: tool }).run(CancelSetupTool.make({ tool }))
    },
    SucceededSavedSettings: ($, { settings, intent }) => {
      const base: DeviceSetupModel = {
        ...$.model,
        settings: answeredWith(settings),
        saving: false,
        savingIntent: null,
        settingsError: null,
        retrySave: null,
      }
      if (intent === 'done') {
        return $.set({ ...base, hidden: true, dismissed: true })
      }
      if (intent === 'useDevices') {
        const next: DeviceSetupModel = { ...base, hubRequested: false }
        if (settings.useDevices && hubInstalled(next)) {
          return $.set({ ...next, refreshing: true, refreshRequested: true, refreshError: null }).run(RefreshSetupState.make())
        }
        return $.set(next)
      }
      return $.set(base)
    },
    FailedSavedSettings: ($, { message }) => $.evolve({ saving: false, savingIntent: null, settingsError: message }),
    PressedRetrySave: $ => {
      const retry = $.model.retrySave
      if (retry === null || isBusy($.model)) {
        return $.evolve({})
      }
      return $.evolve({ saving: true, savingIntent: retry.intent, settingsError: null }).run(SaveSetupSettings.make(retry))
    },
    ToolInstalled: ($, { tool }) => {
      let next: DeviceSetupModel = applyPlanInstalled({ ...$.model, awaitingInstall: null, actionFailure: null }, tool)
      if (tool === 'hub') {
        const settings = latestValueOf(next.settings)
        if (settings !== null && !settings.useDevices && next.hubRequested) {
          const patch: DeviceCockpitSettingsPatch = { useDevices: true }
          next = { ...next, saving: true, savingIntent: 'useDevices', settingsError: null, retrySave: { patch, intent: 'useDevices' } }
          return $.set(next).run(SaveSetupSettings.make({ patch, intent: 'useDevices' }))
        }
        if (settings !== null && settings.useDevices) {
          return $.set({ ...next, refreshing: true, refreshRequested: true, refreshError: null }).run(RefreshSetupState.make())
        }
      }
      return $.set(next)
    },
    ToolInstallFailed: ($, { tool, code, message, hint }) => $.evolve({ awaitingInstall: null, actionFailure: { tool, code, message, hint } }),
    ToolCancelFinished: ($, { tool, cancelled }) =>
      $.evolve({
        cancelling: null,
        actionFailure: cancelled ? failureOf(tool, 'cancelled') : null,
      }),
    ToolCancelFailed: ($, { tool, message }) => $.evolve({ cancelling: null, actionFailure: failureOf(tool, 'other', message) }),
    RefreshedState: ($, { state }) => {
      if (state.revision < $.model.state.revision) {
        return $.evolve({ refreshing: false, refreshError: null })
      }
      const base: DeviceSetupModel = {
        ...$.model,
        state,
        stateKnown: true,
        stateReconnecting: false,
        refreshing: false,
        refreshError: null,
        stateWatchError: null,
      }
      const settings = latestValueOf(base.settings)
      const needed = settings !== null && setupIsNeeded(settings, state)
      return $.set(needed && base.hidden && !base.dismissed ? { ...base, hidden: false, step: 0 } : base)
    },
    RefreshFailed: ($, { message }) => $.evolve({ refreshing: false, refreshError: message }),
    PressedCheckAgain: $ => {
      const settings = latestValueOf($.model.settings)
      if (isBusy($.model) || settings === null || !settings.useDevices || !hubInstalled($.model)) {
        return $.evolve({})
      }
      return $.evolve({ refreshing: true, refreshRequested: true, refreshError: null }).run(RefreshSetupState.make())
    },
    PressedRetryRefresh: $ => {
      const settings = latestValueOf($.model.settings)
      if (isBusy($.model) || settings === null || !settings.useDevices || !hubInstalled($.model)) {
        return $.evolve({})
      }
      return $.evolve({ refreshing: true, refreshRequested: true, refreshError: null }).run(RefreshSetupState.make())
    },
    PressedContinue: $ => (isBusy($.model) || !hubReady($.model) || $.model.step === 2 ? $.evolve({}) : $.evolve({ step: nextStep($.model.step) })),
    PressedBack: $ => (isBusy($.model) || $.model.step === 0 ? $.evolve({}) : $.evolve({ step: previousStep($.model.step) })),
    PressedStep: ($, { step }) => (isBusy($.model) || step >= $.model.step ? $.evolve({}) : $.evolve({ step })),
    PressedDone: $ => {
      const settings = latestValueOf($.model.settings)
      if (isBusy($.model) || settings === null || !hubReady($.model)) {
        return $.evolve({})
      }
      const patch: DeviceCockpitSettingsPatch = { onboardingCompleted: true }
      return $.evolve({ saving: true, savingIntent: 'done', settingsError: null, retrySave: { patch, intent: 'done' } }).run(
        SaveSetupSettings.make({ patch, intent: 'done' }),
      )
    },
  },
  view: (h, model) =>
    DeviceSetupView(h, {
      model,
      settings: latestValueOf(model.settings),
      plan: latestValueOf(model.plan),
      hubInstalled: hubInstalled(model),
      agentInstalled: agentInstalled(model),
      helperInstalled: helperInstalled(model),
      busy: isBusy(model),
      hubReady: hubReady(model),
      hubStatus: hubStatus({ state: model.state, hubInstalled: hubInstalled(model), refreshing: model.refreshing }),
      agentStatus: agentStatus({
        state: model.state,
        agentInstalled: agentInstalled(model),
        agentAccess: latestValueOf(model.settings)?.agentAccess === true,
      }),
      phonePresent: hasPhysicalAndroidPhone(model.state.devices),
      readiness: {
        ios: simulatorReadiness('ios', model.state.platforms.ios, model.state.devices),
        android: simulatorReadiness('android', model.state.platforms.android, model.state.devices),
      },
      warning: agentAccessStopWarning,
    }),
})

export const DeviceSetupDialog = DeviceSetupDialogNoDeps.pipe(
  Component.provide(
    [
      ReadSetupSettings.layer,
      ReadSetupPlan.layer,
      SaveSetupSettings.layer,
      InstallSetupTool.layer,
      CancelSetupTool.layer,
      RefreshSetupState.layer,
      WaitBeforeStateReconnect.layer,
    ],
    { local: true },
  ),
)
