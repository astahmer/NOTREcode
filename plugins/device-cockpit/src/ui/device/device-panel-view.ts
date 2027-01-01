import { statusDot } from '@notrecode/web-plugin/status-dot'
import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import type { DeviceCockpitState } from '../../domain/device-state.ts'
import type { Device } from '../../domain/device-values.ts'
import { css } from '@notrecode/design/css'
import { deviceIcons } from './device-icons.ts'
import {
  androidEmptyHint,
  bootingBannerText,
  deviceDescription,
  deviceGroups,
  deviceMeta,
  devicePanelTitle,
  incompleteWarning,
  isStoppable,
  runningNonPhysical,
  stoppingKey,
  targetSnapshot,
  unavailableNotes,
} from './device-list.ts'
import type { DeviceTarget } from './device-list.ts'
import { emitDeviceFloatingRequest } from './device-floating-requests.ts'
import { DevicePanelMessage } from './device-panel-message.ts'
import { DeviceSetup } from './device-setup-slot.ts'
import { DeviceWorkspace } from './device-workspace.ts'

export interface DevicePanelViewState {
  readonly restored: boolean
  readonly threadId: string | null
  readonly target: DeviceTarget | null
  readonly state: DeviceCockpitState | null
  readonly connectionError: string | null
  readonly refreshing: boolean
  readonly pendingOpen: DeviceTarget | null
  readonly stopping: ReadonlyArray<string>
  readonly operationError: string | null
  readonly stopError: string | null
  readonly dismissedWarning: string | null
  readonly warningDetailsOpen: boolean
  readonly deviceName: string
}

const styles = {
  root: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minHeight: 0,
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'base',
  }),
  headerInset: css.class({
    flex: 'none',
    paddingInline: 2.5,
    backgroundColor: 'bg',
    '[data-wb-dock] &': { backgroundColor: 'bg-sidebar' },
  }),
  body: css.class({
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingBlock: 4,
    paddingInline: 2.5,
  }),
  column: css.class({
    width: '100%',
    maxWidth: '576px',
    marginInline: 'auto',
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
  }),
  columnCentered: css.class({ alignItems: 'center' }),
  notices: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  notice: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderRadius: 'lg',
    fontSize: '2xs',
    lineHeight: 'base',
  }),
  noticeDanger: css.class({ backgroundColor: 'danger-subtle', borderColor: 'danger', color: 'danger-ink' }),
  noticeWarning: css.class({ backgroundColor: 'warning-subtle', borderColor: 'warning', color: 'fg-muted' }),
  noticeInfo: css.class({ backgroundColor: 'bg-muted', borderColor: 'border', color: 'fg-muted' }),
  noticeIcon: css.class({ marginTop: 0.25 }),
  noticeBody: css.class({ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.5 }),
  noticeText: css.class({ margin: 0, maxHeight: '64px', overflowY: 'auto' }),
  noticeActions: css.class({ flex: 'none', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5 }),
  warningDetails: css.class({
    margin: 0,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: '2xs',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    maxHeight: '120px',
    overflowY: 'auto',
  }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  groupHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, margin: 0, color: 'fg', fontSize: 'base', fontWeight: 'medium' }),
  groupIcon: css.class({ color: 'fg-muted' }),
  groupList: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    backgroundColor: 'bg-raised',
    overflow: 'hidden',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    padding: 1.5,
    '&:not(:first-child)': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  rowIconBox: css.class({
    flex: 'none',
    width: '32px',
    height: '32px',
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
  }),
  rowMain: css.class({ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 0.25 }),
  rowName: css.class({ color: 'fg', fontSize: 'base', fontWeight: 'medium', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  rowMeta: css.class({ color: 'fg-muted', fontSize: '2xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  rowActions: css.class({ flex: 'none', display: 'flex', alignItems: 'center', gap: 1 }),
  actionButton: css.class({ gap: 0.5 }),
  stopButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    minWidth: '28px',
    height: '28px',
    padding: 0,
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    backgroundColor: 'bg-raised',
    color: 'fg',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:disabled': { opacity: 0.5, cursor: 'not-allowed' },
  }),
  spinner: statusDot.accent,
  footer: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  footerCentered: css.class({ justifyContent: 'center' }),
  loadingHost: css.class({
    flex: 1,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1.5,
    paddingBlock: 3,
    paddingInline: 2.5,
    textAlign: 'center',
  }),
  loadingTile: css.class({
    width: '48px',
    height: '48px',
    borderRadius: 'xl',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  }),
  loadingName: css.class({ margin: 0, color: 'fg', fontSize: 'base', fontWeight: 'medium' }),
  loadingDesc: css.class({ margin: 0, color: 'fg-muted', fontSize: '2xs' }),
  loadingMessage: css.class({ display: 'flex', alignItems: 'center', gap: 1, margin: 0, color: 'fg-muted', fontSize: 'base' }),
  track: css.class({ display: 'flex', gap: 0.5, width: '96px', height: '4px' }),
  trackSegment: css.class({ flex: 1, borderRadius: 'full', backgroundColor: 'bg-muted' }),
  trackActive: css.class({ flex: 1, borderRadius: 'full', backgroundColor: 'accent' }),
  errorText: css.class({ margin: 0, color: 'danger-ink', fontSize: 'base', maxWidth: '420px' }),
  booting: css.class({
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: '2xs',
  }),
  hint: css.class({ margin: 0, color: 'fg-muted', fontSize: '2xs' }),
  centerBody: css.class({
    flex: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingBlock: 4,
    paddingInline: 2.5,
    display: 'flex',
    flexDirection: 'column',
  }),
  centerColumn: css.class({
    width: '100%',
    maxWidth: '576px',
    marginInline: 'auto',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 2,
  }),
  slotWrap: css.class({ flex: 1, minHeight: 0, display: 'flex', minWidth: 0 }),
  screenColumn: css.class({ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }),
} as const

const Spinner = (h: Html.H<DevicePanelMessage>, busy: boolean) =>
  busy ? h.span.attr('aria-hidden', 'true').attr('data-device-spinner', '').class(styles.spinner) : null

const RetryButton = (h: Html.H<DevicePanelMessage>, onPress: DevicePanelMessage) =>
  h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', onPress).children('Retry')

const LoadingState = (h: Html.H<DevicePanelMessage>, options: { readonly name: string; readonly description?: string | undefined; readonly message: string }) =>
  h.div
    .attr('role', 'status')
    .attr('data-device-loading', '')
    .class(styles.loadingHost)
    .children(
      h.span.attr('aria-hidden', 'true').class(styles.loadingTile).children(h.span.class(deviceIcons.smartphoneLarge)),
      h.p.class(styles.loadingName).children(options.name),
      !(options.description === undefined || options.description === '') && h.p.class(styles.loadingDesc).children(options.description),
      h.p.class(styles.loadingMessage).children(Spinner(h, true), options.message),
      h.div
        .attr('role', 'progressbar')
        .attr('aria-label', 'Step 1 of 2: open device')
        .attr('aria-valuemin', '1')
        .attr('aria-valuemax', '2')
        .attr('aria-valuenow', '1')
        .class(styles.track)
        .children(h.span.class(styles.trackActive), h.span.class(styles.trackSegment)),
    )

const LoadErrorView = (h: Html.H<DevicePanelMessage>, message: string) =>
  h.div
    .attr('role', 'alert')
    .attr('data-device-load-error', '')
    .class(styles.loadingHost)
    .children(
      h.span.attr('aria-hidden', 'true').class(styles.loadingTile).children(h.span.class(deviceIcons.smartphoneLarge)),
      h.p.class(styles.errorText).children(message),
      RetryButton(h, DevicePanelMessage.ClickedRetryLoad()),
    )

const EmptyState = (h: Html.H<DevicePanelMessage>, options: { readonly text: string; readonly focusable?: boolean | undefined }) =>
  PanelParts.empty(h, { marker: 'data-device-empty-view', title: options.text, icon: deviceIcons.smartphoneLarge }).attr(
    'tabindex',
    options.focusable === true ? '0' : undefined,
  )

const Notice = (
  h: Html.H<DevicePanelMessage>,
  options: {
    readonly kind: 'operation' | 'stop'
    readonly text: string
    readonly onDismiss: DevicePanelMessage
  },
) =>
  h.div
    .attr('role', 'alert')
    .attr('data-device-notice', options.kind)
    .class(classes(styles.notice, styles.noticeDanger))
    .children(
      h.span.class(classes(iconMasks.alert, styles.noticeIcon)).attr('aria-hidden', 'true'),
      h.div.class(styles.noticeBody).children(h.p.class(styles.noticeText).children(options.text)),
      h.div
        .class(styles.noticeActions)
        .children(
          h.button
            .attr('type', 'button')
            .attr('aria-label', 'Dismiss device error')
            .attr('data-tip', 'Dismiss device error')
            .class(buttonClasses.ghostSm)
            .on('click', options.onDismiss)
            .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
        ),
    )

const warningActions = (h: Html.H<DevicePanelMessage>, state: DeviceCockpitState, refreshing: boolean) => {
  const warning = incompleteWarning(state)
  if (warning === null) {
    return null
  }
  return h.div
    .attr('role', 'status')
    .attr('data-device-warning', '')
    .class(classes(styles.notice, styles.noticeWarning))
    .children(
      h.span.class(classes(iconMasks.alert, styles.noticeIcon)).attr('aria-hidden', 'true'),
      h.div.class(styles.noticeBody).children(
        h.p.class(styles.noticeText).children(warning.text),
        h.div.class(styles.noticeActions).children(
          h.button
            .attr('type', 'button')
            .attr('aria-label', 'Retry device discovery on this environment')
            .attr('disabled', refreshing ? '' : undefined)
            .class(buttonClasses.ghostSm)
            .on('click', DevicePanelMessage.ClickedRefresh())
            .children(refreshing ? 'Retrying…' : 'Retry'),
          h.button.attr('type', 'button').class(buttonClasses.ghostSm).on('click', DevicePanelMessage.ToggledWarningDetails()).children('Details'),
          h.button
            .attr('type', 'button')
            .attr('aria-label', 'Dismiss device warning for this environment')
            .attr('data-tip', 'Dismiss device warning for this environment')
            .class(buttonClasses.ghostSm)
            .on('click', DevicePanelMessage.DismissedWarning({ signature: warning.signature }))
            .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
        ),
      ),
    )
}

const DeviceRow = (
  h: Html.H<DevicePanelMessage>,
  options: {
    readonly device: Device
    readonly pendingOpen: DeviceTarget | null
    readonly stopping: ReadonlyArray<string>
  },
) => {
  const { device } = options
  const key = stoppingKey(device.platform, device.id)
  const opening = options.pendingOpen?.platform === device.platform && options.pendingOpen.deviceId === device.id
  const stopping = options.stopping.includes(key)
  const canStop = isStoppable(device)
  const stopDisabled = stopping || opening
  const openDisabled = options.pendingOpen !== null || stopping
  return h.li
    .key(device.id)
    .attr('data-device-row', device.id)
    .attr('data-device-platform', device.platform)
    .attr('data-device-booted', String(device.booted))
    .class(styles.row)
    .children(
      h.span.attr('aria-hidden', 'true').class(styles.rowIconBox).children(h.span.class(deviceIcons.smartphone)),
      h.div
        .class(styles.rowMain)
        .children(
          h.span.class(styles.rowName).attr('data-device-name', '').children(device.name),
          h.span.class(styles.rowMeta).attr('data-device-meta', '').children(deviceMeta(device)),
        ),
      h.div.class(styles.rowActions).children(
        canStop &&
          h.button
            .attr('type', 'button')
            .attr('aria-label', `Power off ${device.name}`)
            .attr('data-tip', 'Power off')
            .attr('data-device-stop', device.id)
            .attr('disabled', stopDisabled ? '' : undefined)
            .class(styles.stopButton)
            .on('click', DevicePanelMessage.ClickedStop({ platform: device.platform, deviceId: device.id }))
            .children(stopping ? Spinner(h, true) : h.span.class(deviceIcons.square).attr('aria-hidden', 'true')),
        h.button
          .attr('type', 'button')
          .attr('aria-label', `${device.booted ? 'Open' : 'Start'} ${device.name}`)
          .attr('data-device-open', device.id)
          .attr('disabled', openDisabled ? '' : undefined)
          .class(classes(buttonClasses.secondarySm, styles.actionButton))
          .on('click', DevicePanelMessage.ClickedOpen({ platform: device.platform, deviceId: device.id }))
          .children(
            opening ? Spinner(h, true) : h.span.class(device.booted ? deviceIcons.arrowUpRight : deviceIcons.play).attr('aria-hidden', 'true'),
            h.span.children(device.booted ? 'Open' : 'Start'),
          ),
      ),
    )
}

const footerRow = (
  h: Html.H<DevicePanelMessage>,
  state: DeviceCockpitState,
  options: { readonly refreshing: boolean; readonly stopping: ReadonlyArray<string>; readonly centered: boolean },
) => {
  const stoppable = runningNonPhysical(state.devices)
  const allStopping = stoppable.length > 0 && stoppable.every(device => options.stopping.includes(stoppingKey(device.platform, device.id)))
  return h.div
    .attr('data-device-footer', '')
    .class(classes(styles.footer, options.centered && styles.footerCentered))
    .children(
      h.button
        .attr('type', 'button')
        .attr('disabled', options.refreshing ? '' : undefined)
        .class(buttonClasses.secondarySm)
        .on('click', DevicePanelMessage.ClickedRefresh())
        .children('Refresh devices'),
      stoppable.length !== 0 &&
        h.button
          .attr('type', 'button')
          .attr('disabled', allStopping || options.refreshing ? '' : undefined)
          .class(buttonClasses.secondarySm)
          .on('click', DevicePanelMessage.ClickedStopAll())
          .children('Power off all devices'),
    )
}

const ListBody = (h: Html.H<DevicePanelMessage>, view: DevicePanelViewState, state: DeviceCockpitState) => {
  const warning = incompleteWarning(state)
  const warningVisible = warning !== null && view.dismissedWarning !== warning.signature
  const groups = deviceGroups(state.devices)
  const empty = state.devices.length === 0
  const booting = bootingBannerText(state, view.threadId ?? '')
  const unavailable = unavailableNotes(state)
  const androidHint = androidEmptyHint(state)
  return h.div
    .attr('data-device-list', '')
    .class(styles.body)
    .children(
      h.div.class(classes(styles.column, empty && styles.columnCentered, phoneTargets)).children(
        (warningVisible || view.operationError !== null || view.stopError !== null || booting !== null || unavailable.length > 0) &&
          h.div
            .class(styles.notices)
            .children(
              view.operationError !== null &&
                Notice(h, { kind: 'operation', text: view.operationError, onDismiss: DevicePanelMessage.DismissedOperationError() }),
              view.stopError !== null && Notice(h, { kind: 'stop', text: view.stopError, onDismiss: DevicePanelMessage.DismissedStopError() }),
              warningVisible &&
                warning !== null &&
                h.div
                  .class(styles.noticeBody)
                  .children(
                    warningActions(h, state, view.refreshing),
                    view.warningDetailsOpen && h.pre.attr('data-device-warning-detail', '').class(styles.warningDetails).children(warning.detail),
                  ),
              booting !== null && h.p.attr('role', 'status').attr('data-device-booting', '').class(styles.booting).children(booting),
              ...unavailable.map(note => h.p.attr('role', 'status').attr('data-device-unavailable', note.platform).class(styles.hint).children(note.text)),
            ),
        empty && EmptyState(h, { text: 'No simulator or emulator found on this machine.' }),
        ...groups.map(group =>
          h.section
            .attr('aria-labelledby', `device-group-${group.platform}`)
            .attr('data-device-group', group.platform)
            .class(styles.group)
            .children(
              h.h2
                .attr('id', `device-group-${group.platform}`)
                .class(styles.groupHead)
                .children(h.span.class(classes(deviceIcons.smartphone, styles.groupIcon)).attr('aria-hidden', 'true'), h.span.children(group.heading)),
              h.ul
                .class(styles.groupList)
                .children(...group.devices.map(device => DeviceRow(h, { device, pendingOpen: view.pendingOpen, stopping: view.stopping }))),
            ),
        ),
        androidHint !== null && h.p.attr('data-device-android-hint', '').class(styles.hint).children(androidHint),
        footerRow(h, state, { refreshing: view.refreshing, stopping: view.stopping, centered: empty }),
      ),
    )
}

export const DevicePanelView = (h: Html.H<DevicePanelMessage>, view: DevicePanelViewState) => {
  const header = h.div
    .attr('data-device-header', '')
    .class(styles.headerInset)
    .children(PanelParts.header(h, { title: devicePanelTitle(view.target, view.deviceName) }))
  if (!view.restored) {
    return h.main
      .attr('data-device-cockpit', 'device')
      .class(styles.root)
      .children(header, PanelParts.loading(h, { label: 'Loading the Device panel' }))
  }
  if (view.threadId === null) {
    return h.main
      .attr('data-device-cockpit', 'device')
      .class(styles.root)
      .children(
        header,
        PanelParts.empty(h, {
          icon: panelIcons.box,
          title: 'Open beside a thread',
          text: 'Open Device from a thread header to see that thread’s devices.',
          marker: 'data-device-no-thread',
        }),
      )
  }
  if (view.connectionError !== null) {
    return h.main.attr('data-device-cockpit', 'device').class(styles.root).children(header, LoadErrorView(h, view.connectionError))
  }
  const state = view.state
  if (state === null) {
    return h.main
      .attr('data-device-cockpit', 'device')
      .class(styles.root)
      .children(header, LoadingState(h, { name: 'Devices', message: 'Finding devices…' }))
  }
  const setup = DeviceSetup(h, { threadId: view.threadId, state })
  if (state.service.state === 'installing' || state.service.state === 'starting') {
    return h.main
      .attr('data-device-cockpit', 'device')
      .class(styles.root)
      .children(
        header,
        LoadingState(h, {
          name: 'Devices',
          message: state.service.detail ?? (state.service.state === 'installing' ? 'Installing device support…' : 'Starting device support…'),
        }),
        setup,
      )
  }
  if (state.service.state === 'failed') {
    return h.main
      .attr('data-device-cockpit', 'device')
      .class(styles.root)
      .children(
        header,
        h.div
          .attr('data-device-failed', '')
          .class(styles.centerBody)
          .children(
            h.div
              .class(styles.centerColumn)
              .children(
                EmptyState(h, { text: state.service.detail ?? 'The device hub failed to start.', focusable: true }),
                footerRow(h, state, { refreshing: view.refreshing, stopping: view.stopping, centered: true }),
              ),
          ),
        setup,
      )
  }
  if (state.service.state === 'idle') {
    return h.main
      .attr('data-device-cockpit', 'device')
      .class(styles.root)
      .children(header, LoadingState(h, { name: 'Devices', message: 'Finding devices…' }), setup)
  }
  if (state.service.state !== 'disabled' && view.target !== null) {
    const snapshot = targetSnapshot(state, view.threadId, view.target)
    if (snapshot.session !== undefined && snapshot.device !== undefined) {
      const device = snapshot.device
      const session = snapshot.session
      const threadId = view.threadId
      const floatDeviceId = session.openedAs ?? session.deviceId
      return h.main
        .attr('data-device-cockpit', 'device')
        .attr('data-device-target', device.id)
        .class(styles.root)
        .children(
          header,
          h.div
            .attr('data-device-screen', '')
            .class(styles.slotWrap)
            .children(
              h.div.class(styles.screenColumn).children(
                DeviceWorkspace(h, {
                  key: device.id,
                  props: {
                    threadId,
                    deviceId: device.id,
                    platform: device.platform,
                    deviceName: device.name,
                    deviceDescription: deviceDescription(device),
                    onFloat: () => {
                      emitDeviceFloatingRequest({
                        _tag: 'float',
                        threadId,
                        platform: device.platform,
                        deviceId: floatDeviceId,
                        name: device.name,
                        version: device.version,
                      })
                    },
                  },
                  onEmit: {
                    ClosePanelRequested: () => DevicePanelMessage.RequestedClosePanel(),
                  },
                }),
              ),
            ),
          setup,
        )
    }
    if (snapshot.starting !== undefined) {
      return h.main
        .attr('data-device-cockpit', 'device')
        .class(styles.root)
        .children(
          header,
          LoadingState(h, {
            name: snapshot.starting.name,
            description: snapshot.device === undefined ? undefined : deviceDescription(snapshot.device),
            message: 'Starting device…',
          }),
          setup,
        )
    }
    if (view.pendingOpen !== null && view.pendingOpen.platform === view.target.platform && view.pendingOpen.deviceId === view.target.deviceId) {
      return h.main
        .attr('data-device-cockpit', 'device')
        .class(styles.root)
        .children(
          header,
          LoadingState(h, {
            name: snapshot.device?.name ?? (view.deviceName === '' ? 'Devices' : view.deviceName),
            description: snapshot.device === undefined ? undefined : deviceDescription(snapshot.device),
            message: snapshot.device?.booted === true ? 'Opening device…' : 'Starting device…',
          }),
          setup,
        )
    }
  }
  return h.main
    .attr('data-device-cockpit', 'device')
    .class(styles.root)
    .children(header, ListBody(h, view, state), setup)
}
