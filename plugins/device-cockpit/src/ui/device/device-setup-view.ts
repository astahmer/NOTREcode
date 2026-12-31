import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { switchControl } from '@notrecode/web-plugin/switch'
import type { DeviceCockpitSettings } from '../../domain/device-settings.ts'
import type { DeviceCockpitState } from '../../domain/device-state.ts'
import type { DeviceToolName, DeviceToolPlan } from '../../domain/device-tools.ts'
import type { SetupStatus, SimulatorReadiness, SetupStep } from '../../domain/device-setup.ts'
import { agentAccessNotice, formatBytes, hostFailureText, setupSteps, toolPackageName } from '../../domain/device-setup.ts'
import { css } from '@notrecode/design/css'
import { DeviceSetupMessage } from './device-setup-message.ts'
import type { DeviceToolFailureRecord } from './device-setup-message.ts'
import type { DeviceSetupModel } from './device-setup.ts'

const styles = {
  layer: dialogClasses.layer,
  backdrop: dialogClasses.backdrop,
  sheet: css.class({
    position: 'relative',
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    width: '100%',
    maxWidth: '576px',
    maxHeight: 'min(90dvh, 720px)',
    overflowY: 'hidden',
    padding: 3,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'palette',
    color: 'fg',
    textAlign: 'left',
    phone: {
      maxWidth: '100%',
      maxHeight: '88dvh',
      padding: 2,
      borderRadius: 'lg',
      alignSelf: 'flex-end',
    },
  }),
  head: css.class({ flex: 'none', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1 }),
  headText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  title: css.class({ margin: 0, color: 'fg', fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug' }),
  description: css.class({ margin: 0, color: 'fg-muted', fontSize: 'base', lineHeight: 'tight' }),
  steps: css.class({
    flex: 'none',
    display: 'grid',
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    gap: 0.5,
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-muted',
  }),
  stepButton: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 0.75,
    borderWidth: 0,
    borderRadius: 'xl',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _disabled: { cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { justifyContent: 'center' },
  }),
  stepCircle: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '20px',
    height: '20px',
    borderRadius: 'round',
    fontSize: '2xs',
    fontWeight: 'semibold',
    lineHeight: 'none',
  }),
  stepCircleDone: css.class({ backgroundColor: 'accent', color: 'accent-fg' }),
  stepCircleCurrent: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  stepCircleLater: css.class({ backgroundColor: 'bg-muted', color: 'fg-subtle' }),
  stepLabel: css.class({
    fontSize: 'base',
    fontWeight: 'medium',
    color: 'fg',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    phone: { display: 'none' },
  }),
  stepLabelLater: css.class({ color: 'fg-subtle' }),
  body: css.class({
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  }),
  stepContent: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  switchRow: css.class({ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 2 }),
  switchText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  heading: css.class({ margin: 0, color: 'fg', fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'snug' }),
  text: css.class({ margin: 0, color: 'fg-muted', fontSize: 'base', lineHeight: 'tight' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: '2xs', lineHeight: 'base' }),
  status: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, margin: 0, color: 'fg-muted', fontSize: '2xs', lineHeight: 'base' }),
  statusReady: css.class({ color: 'success-ink' }),
  statusIcon: css.class({ width: '14px', height: '14px' }),
  dot: css.class({ display: 'inline-block', flex: 'none', width: '8px', height: '8px', borderRadius: 'round', backgroundColor: 'accent' }),
  cards: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  card: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1.25,
    paddingBlock: 1.5,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    backgroundColor: 'bg-raised',
  }),
  cardIcon: css.class({ marginTop: 0.25, color: 'fg-muted' }),
  cardIconReady: css.class({ color: 'success' }),
  cardText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  cardTitle: css.class({ color: 'fg', fontSize: 'base', fontWeight: 'medium' }),
  cardMessage: css.class({ color: 'fg-muted', fontSize: '2xs', lineHeight: 'base' }),
  actions: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }),
  consent: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.25,
    paddingBlock: 1.5,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    backgroundColor: 'bg-muted',
    fontSize: '2xs',
    lineHeight: 'base',
  }),
  consentTitle: css.class({ margin: 0, color: 'fg', fontSize: 'base', fontWeight: 'medium' }),
  details: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0 }),
  detailRow: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  detailLabel: css.class({ flex: 'none', width: '64px', color: 'fg-muted' }),
  detailValue: css.class({ minWidth: 0, color: 'fg', overflowWrap: 'anywhere' }),
  mono: css.class({ fontFamily: 'mono', fontSize: '2xs' }),
  progress: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 }),
  progressTrack: css.class({ width: '100%', height: '6px', overflow: 'hidden', borderRadius: 'full', backgroundColor: 'border' }),
  progressFill: css.class({ height: '100%', borderRadius: 'full', backgroundColor: 'accent' }),
  failure: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'danger',
    borderRadius: 'lg',
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    fontSize: '2xs',
    lineHeight: 'base',
  }),
  failureText: css.class({ margin: 0 }),
  alert: css.class({ margin: 0, color: 'danger-ink', fontSize: '2xs', lineHeight: 'base' }),
  alertBox: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'danger',
    borderRadius: 'lg',
    backgroundColor: 'danger-subtle',
  }),
  footer: css.class({
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 1,
    phone: { flexDirection: 'column-reverse', alignItems: 'stretch' },
  }),
  footerButton: css.class({ phone: { width: '100%' } }),
  hidden: css.class({ display: 'none' }),
} as const

const stepCircleClass = (step: SetupStep, current: SetupStep, done: boolean): string =>
  done ? styles.stepCircleDone : step === current ? styles.stepCircleCurrent : styles.stepCircleLater

const statusView = (h: Html.H<DeviceSetupMessage>, status: SetupStatus) =>
  h.p
    .attr('role', 'status')
    .class(classes(styles.status, status.tone === 'ready' && styles.statusReady))
    .children(
      status.tone === 'ready'
        ? h.span.class(classes(iconMasks.check, styles.statusIcon)).attr('aria-hidden', 'true')
        : h.span.class(styles.dot).attr('aria-hidden', 'true'),
      status.text,
    )

const alertView = (
  h: Html.H<DeviceSetupMessage>,
  options: {
    readonly message: string
    readonly recovery?: string | undefined
    readonly retryLabel?: string | undefined
    readonly onRetry?: DeviceSetupMessage | undefined
    readonly disabled?: boolean | undefined
  },
) =>
  h.div
    .attr('role', 'alert')
    .class(styles.alertBox)
    .children(
      h.p.class(styles.alert).children(options.message),
      options.recovery !== undefined && h.p.class(styles.alert).children(options.recovery),
      options.onRetry !== undefined &&
        h.button
          .attr('type', 'button')
          .attr('aria-label', options.retryLabel ?? 'Retry')
          .attr('disabled', options.disabled === true ? '' : undefined)
          .class(buttonClasses.secondarySm)
          .on('click', options.onRetry)
          .children('Retry'),
    )

const progressView = (
  h: Html.H<DeviceSetupMessage>,
  options: {
    readonly label: string
    readonly step: string
    readonly percent: number
    readonly cancelling: boolean
    readonly onCancel: DeviceSetupMessage
  },
) =>
  h.div.class(styles.progress).children(
    h.div
      .attr('role', 'progressbar')
      .attr('aria-label', `Installing ${options.label}`)
      .attr('aria-valuemin', '0')
      .attr('aria-valuemax', '100')
      .attr('aria-valuenow', String(options.percent))
      .class(styles.progressTrack)
      .children(h.div.class(styles.progressFill).style({ width: `${Math.max(0, Math.min(100, options.percent))}%` })),
    h.p.attr('role', 'status').class(styles.status).children(`${options.step} · ${options.percent}%`),
    h.div.class(styles.actions).children(
      h.button
        .attr('type', 'button')
        .attr('aria-label', `Stop installing ${options.label}`)
        .attr('disabled', options.cancelling ? '' : undefined)
        .class(buttonClasses.secondarySm)
        .on('click', options.onCancel)
        .children(options.cancelling ? 'Stopping…' : 'Stop'),
    ),
  )

const consentDetails = (h: Html.H<DeviceSetupMessage>, entry: NonNullable<DeviceToolPlan['tools'][number]>) =>
  h.div
    .class(styles.details)
    .children(
      h.div
        .class(styles.detailRow)
        .children(
          h.span.class(styles.detailLabel).children('What'),
          h.span.class(classes(styles.detailValue, styles.mono)).children(`${toolPackageName(entry.name)} ${entry.version}`),
        ),
      h.div
        .class(styles.detailRow)
        .children(h.span.class(styles.detailLabel).children('From'), h.span.class(classes(styles.detailValue, styles.mono)).children(entry.source)),
      h.div
        .class(styles.detailRow)
        .children(h.span.class(styles.detailLabel).children('Size'), h.span.class(styles.detailValue).children(formatBytes(entry.sizeBytes))),
      h.div
        .class(styles.detailRow)
        .children(h.span.class(styles.detailLabel).children('Saved to'), h.span.class(classes(styles.detailValue, styles.mono)).children(entry.destination)),
    )

interface ToolConsentInput {
  readonly tool: DeviceToolName
  readonly label: string
  readonly plan: DeviceToolPlan | null
  readonly planFailure: string | null
  readonly state: DeviceCockpitState
  readonly awaitingInstall: DeviceToolName | null
  readonly cancelling: DeviceToolName | null
  readonly actionFailure: DeviceToolFailureRecord | null
  readonly retryPlan: DeviceSetupMessage
}

/** Where one tool's download stands: its plan entry, whether it installs now, and the failure it ended with. */
const consentPhase = (input: ToolConsentInput) => {
  const entry = input.plan?.tools.find(candidate => candidate.name === input.tool)
  const progress = input.state.tools[input.tool]
  const installing = input.awaitingInstall === input.tool || progress._tag === 'installing'
  let failed: DeviceToolFailureRecord | null = null
  if (input.awaitingInstall !== input.tool) {
    if (progress._tag === 'failed') {
      failed = { tool: input.tool, code: progress.code, message: progress.message, hint: progress.hint }
    } else if (input.actionFailure?.tool === input.tool) {
      failed = input.actionFailure
    }
  }

  return { entry, progress, installing, failed, ready: entry !== undefined && !installing && failed === null }
}

/** The download a step shows, waiting for its yes: the footer's row carries its button, not the details box. */
interface PendingDownload {
  readonly tool: DeviceToolName
  readonly label: string
}

const toolConsent = (h: Html.H<DeviceSetupMessage>, input: ToolConsentInput) => {
  const { entry, progress, installing, failed } = consentPhase(input)

  return h.div
    .attr('data-device-tool-consent', input.tool)
    .class(styles.consent)
    .children(
      h.p.class(styles.consentTitle).children(`Download ${input.label}`),
      entry === undefined
        ? input.planFailure === null
          ? h.p.attr('role', 'status').class(styles.note).children('Reading download details…')
          : alertView(h, { message: input.planFailure, retryLabel: 'Retry reading download details', onRetry: input.retryPlan })
        : h.div.children(
            consentDetails(h, entry),
            installing
              ? progressView(h, {
                  label: input.label,
                  step: progress._tag === 'installing' ? progress.step : 'Starting the install',
                  percent: progress._tag === 'installing' ? progress.percent : 0,
                  cancelling: input.cancelling === input.tool,
                  onCancel: DeviceSetupMessage.PressedCancelTool({ tool: input.tool }),
                })
              : failed !== null
                ? h.div
                    .attr('role', 'alert')
                    .class(styles.failure)
                    .children(
                      h.p.class(styles.failureText).children(failed.message),
                      h.p.class(styles.failureText).children(failed.hint),
                      h.div.class(styles.actions).children(
                        h.button
                          .attr('type', 'button')
                          .attr('aria-label', `Retry installing ${input.label}`)
                          .class(buttonClasses.primarySm)
                          .on('click', DeviceSetupMessage.PressedInstallTool({ tool: input.tool }))
                          .children('Retry'),
                      ),
                    )
                : null,
          ),
    )
}

const SimulatorCards = (h: Html.H<DeviceSetupMessage>, readiness: { readonly ios: SimulatorReadiness; readonly android: SimulatorReadiness }) =>
  h.div.class(styles.cards).children(
    ...[
      { platform: 'ios' as const, label: 'iOS', readiness: readiness.ios },
      { platform: 'android' as const, label: 'Android', readiness: readiness.android },
    ].map(({ platform, label, readiness }) =>
      h.div
        .key(platform)
        .attr('data-simulator-card', platform)
        .class(styles.card)
        .children(
          h.span
            .attr('aria-hidden', 'true')
            .class(classes(readiness.ready ? iconMasks.check : iconMasks.alert, styles.cardIcon, readiness.ready && styles.cardIconReady))
            .children(),
          h.div
            .class(styles.cardText)
            .children(
              h.span.class(styles.cardTitle).children(label),
              h.span.attr('data-simulator-message', platform).class(styles.cardMessage).children(readiness.message),
            ),
        ),
    ),
  )

export interface DeviceSetupViewInput {
  readonly model: DeviceSetupModel
  readonly settings: DeviceCockpitSettings | null
  readonly plan: DeviceToolPlan | null
  readonly hubInstalled: boolean
  readonly agentInstalled: boolean
  readonly helperInstalled: boolean
  readonly busy: boolean
  readonly hubReady: boolean
  readonly hubStatus: SetupStatus | null
  readonly agentStatus: SetupStatus | null
  readonly phonePresent: boolean
  readonly readiness: { readonly ios: SimulatorReadiness; readonly android: SimulatorReadiness }
  readonly warning: string
}

export const DeviceSetupView = (h: Html.H<DeviceSetupMessage>, input: DeviceSetupViewInput) => {
  const { model } = input
  if (model.hidden) {
    return h.span.attr('hidden', '').attr('data-device-setup-hidden', '').class(styles.hidden)
  }
  const closeButton = h.button
    .attr('type', 'button')
    .attr('aria-label', 'Close')
    .attr('disabled', input.busy ? '' : undefined)
    .class(dialogClasses.close)
    .on('click', DeviceSetupMessage.PressedClose())
    .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true'))

  const header = h.div
    .class(styles.head)
    .children(
      h.div
        .class(styles.headText)
        .children(
          h.h2.attr('id', 'device-setup-title').class(styles.title).children('Set up devices'),
          h.p
            .attr('id', 'device-setup-description')
            .class(styles.description)
            .children('Review what runs on this environment before using simulators and emulators.'),
        ),
      closeButton,
    )

  if (input.settings === null) {
    const failure = model.settings._tag === 'Failure' ? model.settings.failure : null
    return h.div.class(styles.layer).children(
      h.div.class(styles.backdrop),
      h.div
        .attr('role', 'dialog')
        .attr('aria-modal', 'true')
        .attr('aria-labelledby', 'device-setup-title')
        .attr('aria-describedby', 'device-setup-description')
        .attr('data-device-setup', '')
        .class(styles.sheet)
        .children(
          header,
          h.div
            .attr('data-device-setup-body', '')
            .class(styles.body)
            .children(
              failure === null
                ? h.p.attr('role', 'status').class(styles.status).children('Loading device setup…')
                : alertView(h, {
                    message: failure.message,
                    retryLabel: 'Retry reading device settings',
                    onRetry: DeviceSetupMessage.PressedRetrySettings(),
                  }),
            ),
        ),
    )
  }

  const settings = input.settings
  const planFailure = model.plan._tag === 'Failure' && model.plan.previous === null ? model.plan.failure.message : null
  const consentFor = (tool: DeviceToolName, label: string): ToolConsentInput => ({
    tool,
    label,
    plan: input.plan,
    planFailure,
    state: model.state,
    awaitingInstall: model.awaitingInstall,
    cancelling: model.cancelling,
    actionFailure: model.actionFailure,
    retryPlan: DeviceSetupMessage.PressedRetryPlan(),
  })
  /** The step's download waiting for its yes, if its details box shows one. */
  const pendingOf = (shown: boolean, tool: DeviceToolName, label: string): PendingDownload | null =>
    shown && consentPhase(consentFor(tool, label)).ready ? { tool, label } : null
  const steps = h.div
    .attr('role', 'list')
    .attr('aria-label', 'Setup progress')
    .class(styles.steps)
    .children(
      setupSteps.map(({ step, label }) => {
        const done = step < model.step
        const current = step === model.step
        const locked = step > model.step || input.busy
        return h.div
          .key(String(step))
          .attr('role', 'listitem')
          .children(
            h.button
              .attr('type', 'button')
              .attr('aria-label', `${label}, step ${step + 1}`)
              .attr('aria-current', current ? 'step' : undefined)
              .attr('disabled', locked ? '' : undefined)
              .class(styles.stepButton)
              .on('click', DeviceSetupMessage.PressedStep({ step }))
              .children(
                h.span
                  .attr('aria-hidden', 'true')
                  .class(classes(styles.stepCircle, stepCircleClass(step, model.step, done)))
                  .children(done ? h.span.class(iconMasks.check) : String(step + 1)),
                h.span.class(classes(styles.stepLabel, !current && !done && styles.stepLabelLater)).children(label),
              ),
          )
      }),
    )

  const hubOn = settings.useDevices || model.hubRequested
  const hubInstalling = model.awaitingInstall === 'hub' || model.state.tools.hub._tag === 'installing'
  const hubFailed = model.state.tools.hub._tag === 'failed' || model.actionFailure?.tool === 'hub' ? true : false
  const showHubConsent = !input.hubInstalled && (hubOn || hubInstalling || hubFailed)

  const hostFailed = settings.useDevices && model.state.service.state === 'failed' && input.hubInstalled ? hostFailureText(model.state.service.detail) : null

  const stepZero = h.div
    .attr('data-setup-step', '0')
    .class(styles.stepContent)
    .children(
      h.div.class(styles.switchRow).children(
        h.div
          .class(styles.switchText)
          .children(
            h.h3.class(styles.heading).children('Enable the device hub'),
            h.p.class(styles.text).children('Enable this environment to open simulators and emulators, whether they run here or on a remote machine.'),
          ),
        switchControl(h, {
          id: 'device-setup-hub',
          label: 'Enable device hub',
          checked: hubOn,
          onToggle: DeviceSetupMessage.PressedToggleHub(),
          disabled: input.busy || model.saving,
          showLabel: false,
        }),
      ),
      input.hubStatus !== null && statusView(h, input.hubStatus),
      model.settingsError !== null &&
        alertView(h, {
          message: model.settingsError,
          retryLabel: 'Retry saving device settings',
          onRetry: DeviceSetupMessage.PressedRetrySave(),
          disabled: input.busy || model.retrySave === null,
        }),
      model.stateWatchError !== null &&
        alertView(h, {
          message: `The device state could not be followed: ${model.stateWatchError}`,
          retryLabel: 'Retry following device state',
          onRetry: DeviceSetupMessage.PressedRetryStateWatch(),
        }),
      hostFailed !== null &&
        alertView(h, {
          message: hostFailed.message,
          recovery: hostFailed.recovery,
          retryLabel: 'Retry starting the device hub',
          onRetry: DeviceSetupMessage.PressedRetryRefresh(),
          disabled: input.busy,
        }),
      showHubConsent && toolConsent(h, consentFor('hub', 'the device hub')),
    )

  const helperCard =
    input.phonePresent && settings.useDevices && input.hubInstalled
      ? input.helperInstalled
        ? h.div
            .attr('data-device-helper-ready', '')
            .class(styles.card)
            .children(
              h.span.attr('aria-hidden', 'true').class(classes(iconMasks.check, styles.cardIcon, styles.cardIconReady)),
              h.div
                .class(styles.cardText)
                .children(
                  h.span.class(styles.cardTitle).children('Android phone helper'),
                  h.span.class(styles.cardMessage).children('Android phone helper is ready.'),
                ),
            )
        : toolConsent(h, consentFor('androidPhoneHelper', 'the Android phone helper'))
      : null

  const stepOne = h.div
    .attr('data-setup-step', '1')
    .class(styles.stepContent)
    .children(
      h.div
        .class(styles.switchText)
        .children(
          h.h3.class(styles.heading).children('Check simulator support'),
          h.p.class(styles.text).children('You can use either platform. Fixing a missing platform does not block the other one.'),
        ),
      SimulatorCards(h, input.readiness),
      h.div.class(styles.actions).children(
        h.button
          .attr('type', 'button')
          .attr('disabled', input.busy || !settings.useDevices || !input.hubInstalled ? '' : undefined)
          .class(buttonClasses.secondarySm)
          .on('click', DeviceSetupMessage.PressedCheckAgain())
          .children(input.model.refreshing ? 'Checking…' : 'Check again'),
      ),
      model.refreshError !== null &&
        alertView(h, {
          message: model.refreshError,
          retryLabel: 'Retry refreshing devices',
          onRetry: DeviceSetupMessage.PressedRetryRefresh(),
          disabled: input.busy,
        }),
      helperCard,
    )

  const showAgentConsent =
    settings.agentAccess &&
    (!input.agentInstalled ||
      model.awaitingInstall === 'agent' ||
      model.state.tools.agent._tag === 'installing' ||
      model.state.tools.agent._tag === 'failed' ||
      model.actionFailure?.tool === 'agent')

  const stepTwo = h.div
    .attr('data-setup-step', '2')
    .class(styles.stepContent)
    .children(
      h.div.class(styles.switchRow).children(
        h.div.class(styles.switchText).children(h.h3.class(styles.heading).children('Allow agent control'), h.p.class(styles.text).children(agentAccessNotice)),
        switchControl(h, {
          id: 'device-setup-agent',
          label: 'Allow agents to control devices',
          checked: settings.agentAccess,
          onToggle: DeviceSetupMessage.PressedToggleAgent(),
          disabled: input.busy || model.saving || !settings.useDevices || !input.hubReady,
          showLabel: false,
        }),
      ),
      input.agentStatus !== null && statusView(h, input.agentStatus),
      model.settingsError !== null &&
        alertView(h, {
          message: model.settingsError,
          retryLabel: 'Retry saving device settings',
          onRetry: DeviceSetupMessage.PressedRetrySave(),
          disabled: input.busy || model.retrySave === null,
        }),
      h.p.class(styles.note).children(input.warning),
      h.p.class(styles.note).children('Leave this off to keep manual device controls without giving agents access.'),
      showAgentConsent && toolConsent(h, consentFor('agent', 'agent tools')),
    )

  const body = model.step === 0 ? stepZero : model.step === 1 ? stepOne : stepTwo
  const backLabel = model.step === 0 ? 'Cancel' : 'Back'
  const forwardLabel = model.step === 2 ? (model.saving ? 'Saving…' : 'Done') : 'Continue'
  const forwardDisabled = input.busy || !input.hubReady || input.settings === null
  const helperShown = input.phonePresent && settings.useDevices && input.hubInstalled && !input.helperInstalled
  const pending =
    model.step === 0
      ? pendingOf(showHubConsent, 'hub', 'the device hub')
      : model.step === 1
        ? pendingOf(helperShown, 'androidPhoneHelper', 'the Android phone helper')
        : pendingOf(showAgentConsent, 'agent', 'agent tools')
  // A step whose download must finish first offers that download as its main button; an optional one sits beside Continue.
  const downloadButton =
    pending !== null &&
    h.button
      .attr('type', 'button')
      .attr('aria-label', `Download and install ${pending.label}`)
      .attr('disabled', input.busy ? '' : undefined)
      .class(classes(forwardDisabled ? buttonClasses.primary : buttonClasses.secondary, styles.footerButton))
      .on('click', DeviceSetupMessage.PressedInstallTool({ tool: pending.tool }))
      .children('Download and install')

  const footer = h.div
    .attr('data-device-setup-footer', '')
    .class(styles.footer)
    .children(
      h.button
        .attr('type', 'button')
        .attr('disabled', input.busy ? '' : undefined)
        .class(classes(buttonClasses.secondary, styles.footerButton))
        .on('click', model.step === 0 ? DeviceSetupMessage.PressedClose() : DeviceSetupMessage.PressedBack())
        .children(backLabel),
      downloadButton,
      (pending === null || !forwardDisabled) &&
        h.button
          .attr('type', 'button')
          .attr('disabled', forwardDisabled ? '' : undefined)
          .class(classes(buttonClasses.primary, styles.footerButton))
          .on('click', model.step === 2 ? DeviceSetupMessage.PressedDone() : DeviceSetupMessage.PressedContinue())
          .children(forwardLabel),
    )

  return h.div
    .class(classes(styles.layer, phoneTargets))
    .children(
      h.div.class(styles.backdrop),
      h.div
        .attr('role', 'dialog')
        .attr('aria-modal', 'true')
        .attr('aria-labelledby', 'device-setup-title')
        .attr('aria-describedby', 'device-setup-description')
        .attr('data-device-setup', '')
        .class(styles.sheet)
        .children(header, steps, h.div.attr('data-device-setup-body', '').class(styles.body).children(body), footer),
    )
}
