import type { DeviceCockpitOperationError } from './device-errors.ts'
import { AgentAccessOff, agentAccessOffError, devicesOffError } from './device-errors.ts'
import { decideAgentAccess } from './device-settings.ts'
import type { DeviceCockpitSettings } from './device-settings.ts'

export const deviceAgentAccessRefusal = (settings: DeviceCockpitSettings, projectId: string | null): DeviceCockpitOperationError | null => {
  const decision = decideAgentAccess(settings, projectId)
  if (decision.allowed) {
    return null
  }
  switch (decision.reason) {
    case 'devices-off':
      return devicesOffError()
    case 'unknown-project':
      return new AgentAccessOff({
        message:
          'Agent access to devices is off because this project is unknown. Ask the person to turn on Agents can use devices for this project in Device settings. This stops normal agent use; an agent with a free shell can get around it.',
      })
    case 'agent-access-off':
      return agentAccessOffError()
  }
}

export const deviceAgentToolsVisible = (settings: DeviceCockpitSettings, projectId: string | null): boolean => decideAgentAccess(settings, projectId).allowed
