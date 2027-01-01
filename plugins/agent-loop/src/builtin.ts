import { AgentLoopSettings, agentsLoosen, discordReplyProfile, roleProfiles } from './settings-contracts.ts'
import { ThreadSettings } from './thread-settings.ts'

/**
 * The `agent-loop` built-in entry, as data. The role profiles and the Discord profile join the configured agents, each
 * unless a configured agent of its id replaces it; a role names the default agent's model (Use for new threads), shown as its own in the
 * Agents panel, until a save there gives it another.
 */
export const agentLoopBuiltin = {
  id: 'agent-loop',
  description: 'The built-in agent: it runs a thread’s turns on the model you pick.',
  enabledByDefault: true,
  // Every server surface turns it on (`ServerStarts`); the distribution ships it off.
  startsOnServer: 'always' as const,
  config: AgentLoopSettings,
  threadSettings: ThreadSettings.fields,
  machineSettings: ['modeByFolder'],
  pageSettings: ['modelRoute'],
  threadOnlySettings: ThreadSettings.threadOnlyFields,
  personLoosens: { agents: agentsLoosen },
  manifest: {
    area: 'models' as const,
    tags: ['agents'] as const,
    requires: { plugins: ['runs', 'threads', 'models'] },
    capabilities: { operations: ['agent.*', 'questions.*', 'turns.*', 'context.*'] },
  },
  notificationKinds: async () => {
    const { questionNotificationKinds, routeNotificationKinds } = await import('./notification.ts')
    return [...questionNotificationKinds, ...routeNotificationKinds]
  },
  load: async (config: AgentLoopSettings) => {
    const { agentLoopPlugin } = await import('./plugin.ts')
    const configured = config.agents ?? []
    // The start model is Use for new threads (`modelRoute`); a retired `defaultModel` option still reads as it.
    const startModel = config.modelRoute?.model ?? config.defaultModel
    const builtIns = [...roleProfiles.map(role => (startModel === undefined ? role : { ...role, model: startModel })), discordReplyProfile]
    const agents = [...configured, ...builtIns.filter(builtIn => !configured.some(agent => agent.id === builtIn.id))]
    return [agentLoopPlugin({ ...config, agents })]
  },
}
