import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { switchControl } from '@notrecode/web-plugin/switch'
import { agentAccessNotice } from '../../domain/device-setup.ts'
import type { DeviceCockpitState } from '../../domain/device-state.ts'
import type { DeviceToolName, DeviceToolPlan } from '../../domain/device-tools.ts'
import { css } from '@notrecode/design/css'
import { DeviceSettingsMessage } from './device-settings-message.ts'
import type { DeviceSettingsModel, ProjectAccessRow } from './device-settings-model.ts'
import { pendingWordOf, projectAccessRows, toolInlineLabels, toolPlanEntry, toolProgressOf, toolTitles } from './device-settings-model.ts'

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, color: 'fg' }),
  row: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 4,
    paddingBlock: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    phone: { flexDirection: 'column', alignItems: 'stretch', gap: 1.5 },
  }),
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, flex: '1 1 0', minWidth: 0 }),
  titleLine: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  title: css.class({ margin: 0, color: 'fg', fontSize: 'base', fontWeight: 'medium', lineHeight: 'snug' }),
  description: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', lineHeight: 'base' }),
  note: css.class({ margin: 0, marginTop: 0.5, color: 'fg-muted', fontSize: 'xs', lineHeight: 'base' }),
  control: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 1,
    flex: 'none',
    flexWrap: 'wrap',
    minHeight: '32px',
    phone: { justifyContent: 'flex-start', minHeight: 0 },
  }),
  status: css.class({ color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap' }),
  versionButton: css.class({
    display: 'inline',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'accent',
    font: 'inherit',
    fontSize: 'xs',
    textDecoration: 'underline',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  toolDetails: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    marginTop: 1,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    fontSize: 'xs',
    lineHeight: 'base',
  }),
  detailRow: css.class({ display: 'flex', alignItems: 'baseline', gap: 1.5, minWidth: 0 }),
  detailKey: css.class({ flex: 'none', minWidth: '112px', color: 'fg-muted' }),
  detailValue: css.class({ minWidth: 0, color: 'fg', fontFamily: 'mono', overflowWrap: 'anywhere' }),
  detailNote: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', lineHeight: 'base' }),
  toolError: css.class({ margin: 0, color: 'danger-ink', fontSize: 'xs', lineHeight: 'base' }),
  projectBlock: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0,
    paddingBottom: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  projectHeading: css.class({ margin: 0, paddingTop: 1.5, paddingBottom: 0.5, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  projectRow: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 2,
    paddingBlock: 1,
    phone: { flexDirection: 'column', alignItems: 'stretch', gap: 1 },
  }),
  projectMain: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 0' }),
  projectName: css.class({ margin: 0, color: 'fg', fontSize: 'sm', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  projectPath: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontFamily: 'mono', overflowWrap: 'anywhere' }),
  projectState: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  projectControl: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1, flex: 'none', flexWrap: 'wrap' }),
  error: css.class({ margin: 0, paddingBlock: 1, color: 'danger-ink', fontSize: 'sm', lineHeight: 'base' }),
  loading: css.class({ margin: 0, paddingBlock: 2, color: 'fg-muted', fontSize: 'sm' }),
  errorBox: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1, paddingBlock: 1.5 }),
}

const versionTrigger = (h: Html.H<DeviceSettingsMessage>, options: { tools: DeviceToolPlan | null; openTool: DeviceToolName | null }, tool: DeviceToolName) => {
  const entry = toolPlanEntry(options.tools, tool)
  const title = toolTitles[tool]
  const expanded = options.openTool === tool
  return h.button
    .key(`version-${tool}`)
    .attr('type', 'button')
    .attr('data-tool-version', tool)
    .attr('aria-label', entry === null ? `${title}: version unknown. Show details` : `${title}: version ${entry.version}. Show details`)
    .attr('aria-expanded', String(expanded))
    .attr('aria-controls', `device-tool-${tool}`)
    .class(styles.versionButton)
    .on('click', DeviceSettingsMessage.ClickedToolDetails({ tool }))
    .children(entry === null ? 'Version unknown' : `v${entry.version}`)
}

const detailRow = (h: Html.H<DeviceSettingsMessage>, key: string, value: string) =>
  h.div.key(key).class(styles.detailRow).children(h.span.class(styles.detailKey).children(key), h.span.class(styles.detailValue).children(value))

const toolDetails = (
  h: Html.H<DeviceSettingsMessage>,
  options: { tools: DeviceToolPlan | null; state: DeviceCockpitState | null; openTool: DeviceToolName | null },
  tool: DeviceToolName,
) => {
  if (options.openTool !== tool) {
    return []
  }
  const entry = toolPlanEntry(options.tools, tool)
  const progress = toolProgressOf(options.state, tool)
  const title = toolTitles[tool]
  return [
    h.div
      .key(`details-${tool}`)
      .attr('id', `device-tool-${tool}`)
      .attr('role', 'group')
      .attr('aria-label', `${title} details`)
      .class(styles.toolDetails)
      .children(
        entry === null
          ? [h.p.key('unchecked').class(styles.detailNote).children('Versions have not been checked.')]
          : [
              detailRow(h, 'Required', entry.version),
              detailRow(h, 'Installed', progress._tag === 'installed' ? `v${entry.version}` : 'None'),
              ...(progress._tag === 'installing' ? [detailRow(h, 'Status', `${progress.step} (${progress.percent}%)`)] : []),
              ...(progress._tag === 'missing' ? [detailRow(h, 'Status', 'Not installed')] : []),
              ...(progress._tag === 'failed'
                ? [h.p.key('failure').attr('role', 'alert').class(styles.toolError).children(`${progress.message} ${progress.hint}`)]
                : []),
              h.p
                .key('footer')
                .class(styles.detailNote)
                .children(tool === 'androidPhoneHelper' ? 'Downloaded only after you accept it.' : 'Tools update automatically on this host when needed.'),
            ],
      ),
  ]
}

const pendingStatus = (h: Html.H<DeviceSettingsMessage>, word: string) =>
  word === '' ? [] : [h.span.key('pending').attr('role', 'status').class(styles.status).children(word)]

const projectRow = (h: Html.H<DeviceSettingsMessage>, options: { disabled: boolean }, row: ProjectAccessRow, index: number) =>
  h.div
    .key(row.path)
    .attr('data-project', row.path)
    .attr('data-project-overridden', String(row.overridden))
    .class(styles.projectRow)
    .children(
      h.div
        .class(styles.projectMain)
        .children(
          h.p.class(styles.projectName).children(row.name),
          row.name === row.path ? [] : h.p.class(styles.projectPath).children(row.path),
          h.p.class(styles.projectState).children(row.overridden ? 'Overridden for this project' : 'Inherited from Agents can use devices'),
        ),
      h.div.class(styles.projectControl).children(
        switchControl(h, {
          id: `device-project-access-${index}`,
          label: `Agent device access for ${row.path}`,
          checked: row.checked,
          onToggle: DeviceSettingsMessage.ToggledProjectAccess({ project: row.path }),
          disabled: options.disabled,
          showLabel: false,
        }),
        ...(row.overridden
          ? [
              h.button
                .key('reset')
                .attr('type', 'button')
                .attr('data-action', 'reset-project')
                .attr('data-tip', 'Reset to inherited value')
                .attr('aria-label', `Reset Agents can use devices for ${row.path} to default`)
                .class(buttonClasses.ghostSm)
                .disabled(options.disabled)
                .on('click', DeviceSettingsMessage.ResetProjectAccess({ project: row.path }))
                .children('Reset'),
            ]
          : []),
      ),
    )

export const DeviceSettingsContent = (h: Html.H<DeviceSettingsMessage>, model: DeviceSettingsModel) => {
  if (model.settings === null) {
    return model.loadError === ''
      ? h.p.attr('role', 'status').class(styles.loading).children('Reading device settings…')
      : h.div
          .class(styles.errorBox)
          .children(
            h.p.attr('role', 'alert').class(styles.error).children(model.loadError),
            h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', DeviceSettingsMessage.ClickedRetry()).children('Retry'),
          )
  }
  const settings = model.settings
  const busy = model.saving !== ''
  const projects = projectAccessRows(settings, model.projects)
  const toolOptions = { tools: model.tools, state: model.state, openTool: model.openTool }
  const devicePending = pendingWordOf(model.state, 'hub', settings.agentAccess)
  const agentPending = pendingWordOf(model.state, 'agent', settings.agentAccess)

  return h.div
    .attr('data-settings-devices', '')
    .attr('aria-busy', String(busy))
    .class(styles.section)
    .children(
      model.error === '' ? [] : h.p.attr('role', 'alert').class(styles.error).children(model.error),
      model.saveError === '' ? [] : h.p.attr('role', 'alert').class(styles.error).children(model.saveError),
      h.div
        .attr('data-setting-row', 'use-devices')
        .class(styles.row)
        .children(
          h.div
            .class(styles.main)
            .children(
              h.div.class(styles.titleLine).children(h.p.class(styles.title).children('Use devices')),
              h.p
                .class(styles.description)
                .children(
                  'Open simulators and emulators in the Device panel. Hub: ',
                  versionTrigger(h, toolOptions, 'hub'),
                  ' ',
                  toolInlineLabels.androidPhoneHelper,
                  ': ',
                  versionTrigger(h, toolOptions, 'androidPhoneHelper'),
                  ...pendingStatus(h, devicePending),
                ),
              ...toolDetails(h, toolOptions, 'hub'),
              ...toolDetails(h, toolOptions, 'androidPhoneHelper'),
            ),
          h.div.class(styles.control).children(
            switchControl(h, {
              id: 'device-use-devices',
              label: 'Device hub',
              checked: settings.useDevices,
              onToggle: DeviceSettingsMessage.ToggledUseDevices(),
              disabled: busy,
              showLabel: false,
            }),
          ),
        ),
      h.div
        .attr('data-setting-row', 'agent-access')
        .class(styles.row)
        .children(
          h.div
            .class(styles.main)
            .children(
              h.div.class(styles.titleLine).children(h.p.class(styles.title).children('Agents can use devices')),
              h.p
                .class(styles.description)
                .children(agentAccessNotice, ' agent-device ', versionTrigger(h, toolOptions, 'agent'), ...pendingStatus(h, agentPending)),
              h.p
                .class(styles.description)
                .children('Not a security lock: it stops normal agent use, but an agent with a free shell on this machine can get around it.'),
              ...toolDetails(h, toolOptions, 'agent'),
            ),
          h.div.class(styles.control).children(
            switchControl(h, {
              id: 'device-agent-access',
              label: 'Agent device access',
              checked: settings.agentAccess,
              onToggle: DeviceSettingsMessage.ToggledAgentAccess(),
              disabled: busy || !settings.useDevices,
              showLabel: false,
            }),
          ),
        ),
      projects.length === 0
        ? []
        : h.div
            .key('projects')
            .attr('data-project-access', '')
            .class(styles.projectBlock)
            .children(
              h.h3.class(styles.projectHeading).children('Per project'),
              ...projects.map((row, index) => projectRow(h, { disabled: busy || !settings.useDevices }, row, index)),
            ),
      h.div
        .attr('data-setting-row', 'auto-show-floating')
        .class(styles.row)
        .children(
          h.div
            .class(styles.main)
            .children(
              h.div.class(styles.titleLine).children(h.p.class(styles.title).children('Auto-show floating preview')),
              h.p.class(styles.description).children('Show the floating preview when an agent opens a device.'),
            ),
          h.div.class(styles.control).children(
            switchControl(h, {
              id: 'device-auto-show-floating',
              label: 'Auto-show floating preview',
              checked: settings.autoShowFloating,
              onToggle: DeviceSettingsMessage.ToggledAutoShowFloating(),
              disabled: busy,
              showLabel: false,
            }),
            ...(settings.autoShowFloating
              ? []
              : [
                  h.button
                    .key('reset-auto-show')
                    .attr('type', 'button')
                    .attr('data-action', 'reset-auto-show-floating')
                    .attr('aria-label', 'Reset auto-show floating preview to default')
                    .class(buttonClasses.ghostSm)
                    .disabled(busy)
                    .on('click', DeviceSettingsMessage.ResetAutoShowFloating())
                    .children('Reset'),
                ]),
          ),
        ),
    )
}
