import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'
import { deviceAgentToolActivity, deviceAgentToolRowLabels } from '../domain/device-agent-presentation.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'

const row = (tool: keyof typeof deviceAgentToolRowLabels): UiDeclaration => ({
  _tag: 'ToolView',
  plugin: deviceCockpitPluginId,
  id: `${deviceCockpitPluginId}.tool.${tool}`,
  tool,
  label: deviceAgentToolRowLabels[tool],
  icon: 'monitor',
  activity: deviceAgentToolActivity,
})

export const deviceAgentToolViews: ReadonlyArray<UiDeclaration> = [row('device.list'), row('device.open'), row('device.screenshot'), row('device.close')]
