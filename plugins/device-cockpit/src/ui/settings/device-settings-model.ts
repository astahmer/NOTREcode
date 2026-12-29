/* oxlint-disable antislop/no-export-bag -- the device settings model's seam: the settings view, the island, the query layer and the tests read its rows, project-access changes and tool labels together. */
import { Schema } from 'effect'
import { DeviceCockpitSettings } from '../../domain/device-settings.ts'
import { DeviceCockpitState } from '../../domain/device-state.ts'
import { DeviceToolName, DeviceToolPlan, missingDeviceToolProgresses } from '../../domain/device-tools.ts'
import type { DeviceToolProgress } from '../../domain/device-tools.ts'

export const DeviceProject = Schema.Struct({ path: Schema.String, name: Schema.String })
export type DeviceProject = typeof DeviceProject.Type

export const DeviceSettingsModel = Schema.Struct({
  settings: Schema.NullOr(DeviceCockpitSettings),
  tools: Schema.NullOr(DeviceToolPlan),
  projects: Schema.Array(DeviceProject),
  state: Schema.NullOr(DeviceCockpitState),
  lastRevision: Schema.NullOr(Schema.Int),
  saving: Schema.Literals(['', 'useDevices', 'agentAccess', 'project', 'autoShowFloating']),
  readAgain: Schema.Boolean,
  loadError: Schema.String,
  error: Schema.String,
  saveError: Schema.String,
  stateWatchEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reconnecting: Schema.Boolean,
  openTool: Schema.NullOr(DeviceToolName),
})
export type DeviceSettingsModel = typeof DeviceSettingsModel.Type

export interface ProjectAccessRow {
  readonly path: string
  readonly name: string
  readonly overridden: boolean
  readonly checked: boolean
}

export const projectAccessRows = (settings: DeviceCockpitSettings, projects: ReadonlyArray<DeviceProject>): ReadonlyArray<ProjectAccessRow> => {
  const seen = new Set<string>()
  const rows: Array<ProjectAccessRow> = []
  const push = (path: string, name: string) => {
    if (path === '' || seen.has(path)) {
      return
    }
    seen.add(path)
    const choice = settings.projectAgentAccess[path]
    rows.push({
      path,
      name: name.trim() === '' ? path : name,
      overridden: choice !== undefined,
      checked: choice ?? settings.agentAccess,
    })
  }
  for (const project of projects) {
    push(project.path, project.name)
  }
  for (const path of Object.keys(settings.projectAgentAccess).toSorted((left, right) => left.localeCompare(right))) {
    push(path, path)
  }
  return rows
}

export const setProjectAccess = (choices: Readonly<Record<string, boolean>>, path: string, allowed: boolean) => ({
  ...choices,
  [path]: allowed,
})

export const resetProjectAccess = (choices: Readonly<Record<string, boolean>>, path: string) => {
  const next = { ...choices }
  delete next[path]
  return next
}

export const toolProgressOf = (state: DeviceCockpitState | null, tool: DeviceToolName): DeviceToolProgress => {
  if (state === null) {
    return missingDeviceToolProgresses[tool]
  }
  return state.tools[tool]
}

export const toolPlanEntry = (plan: DeviceToolPlan | null, tool: DeviceToolName) => plan?.tools.find(entry => entry.name === tool) ?? null

export const toolTitles = {
  hub: 'Device hub',
  agent: 'Agent device',
  androidPhoneHelper: 'Android phone helper',
} satisfies Readonly<Record<DeviceToolName, string>>

export const toolInlineLabels = {
  hub: 'Hub',
  agent: 'agent-device',
  androidPhoneHelper: 'Android phone helper',
} satisfies Readonly<Record<DeviceToolName, string>>

export const pendingWordOf = (state: DeviceCockpitState | null, tool: DeviceToolName, agentAccess: boolean): string => {
  if (state === null) {
    return ''
  }
  if (tool === 'agent') {
    if (toolProgressOf(state, 'agent')._tag === 'installing') {
      return 'Installing…'
    }
    if (!agentAccess) {
      return ''
    }
    if (state.service.state === 'installing') {
      return 'Installing…'
    }
    if (state.service.state === 'starting') {
      return 'Starting…'
    }
    return ''
  }
  if (state.service.state === 'installing') {
    return 'Installing…'
  }
  if (state.service.state === 'starting') {
    return 'Starting…'
  }
  if (toolProgressOf(state, tool)._tag === 'installing') {
    return 'Installing…'
  }
  return ''
}
