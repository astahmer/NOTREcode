import { Record, Schema } from 'effect'

export const DeviceCockpitSettings = Schema.Struct({
  useDevices: Schema.Boolean,
  agentAccess: Schema.Boolean,
  projectAgentAccess: Schema.Record(Schema.String, Schema.Boolean),
  autoShowFloating: Schema.Boolean,
  onboardingCompleted: Schema.Boolean,
})
export type DeviceCockpitSettings = typeof DeviceCockpitSettings.Type

export const defaultDeviceCockpitSettings: DeviceCockpitSettings = {
  useDevices: false,
  agentAccess: false,
  projectAgentAccess: {},
  autoShowFloating: true,
  onboardingCompleted: false,
}

export const DeviceCockpitSettingsPatch = Schema.Struct({
  useDevices: Schema.optionalKey(Schema.Boolean),
  agentAccess: Schema.optionalKey(Schema.Boolean),
  projectAgentAccess: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
  autoShowFloating: Schema.optionalKey(Schema.Boolean),
  onboardingCompleted: Schema.optionalKey(Schema.Boolean),
})
export type DeviceCockpitSettingsPatch = typeof DeviceCockpitSettingsPatch.Type

export const applySettingsPatch = (current: DeviceCockpitSettings, patch: DeviceCockpitSettingsPatch): DeviceCockpitSettings => {
  const useDevices = patch.useDevices ?? current.useDevices
  const agentAccess = useDevices ? (patch.agentAccess ?? current.agentAccess) : false
  const onboardingCompleted = patch.useDevices === true ? true : (patch.onboardingCompleted ?? current.onboardingCompleted)
  const projectAgentAccess = patch.projectAgentAccess ?? current.projectAgentAccess
  return {
    useDevices,
    agentAccess,
    projectAgentAccess: useDevices ? projectAgentAccess : Record.filter(projectAgentAccess, allowed => !allowed),
    autoShowFloating: patch.autoShowFloating ?? current.autoShowFloating,
    onboardingCompleted,
  }
}

const AgentAccessRefusalReason = Schema.Literals(['devices-off', 'agent-access-off', 'unknown-project'])
type AgentAccessRefusalReason = typeof AgentAccessRefusalReason.Type

export type AgentAccessDecision = { readonly allowed: true } | { readonly allowed: false; readonly reason: AgentAccessRefusalReason }

export const decideAgentAccess = (settings: DeviceCockpitSettings, projectId: string | null): AgentAccessDecision => {
  if (!settings.useDevices) {
    return { allowed: false, reason: 'devices-off' }
  }
  if (projectId !== null) {
    const projectChoice = settings.projectAgentAccess[projectId]
    if (projectChoice !== undefined) {
      return projectChoice ? { allowed: true } : { allowed: false, reason: 'agent-access-off' }
    }
  } else if (Object.keys(settings.projectAgentAccess).length > 0) {
    return { allowed: false, reason: 'unknown-project' }
  }
  return settings.agentAccess ? { allowed: true } : { allowed: false, reason: 'agent-access-off' }
}
