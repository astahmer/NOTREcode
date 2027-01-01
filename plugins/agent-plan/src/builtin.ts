import { AgentPlanOptions } from './contracts.ts'

/** The `agent-plan` built-in entry, as data. On by default, like the todo tool of Claude Code and Codex. */
export const agentPlanBuiltin = {
  id: 'agent-plan',
  description: "Agent plans: a thread’s steps, with step N of M and their timing in the thread header.",
  enabledByDefault: true,
  config: AgentPlanOptions,
  manifest: { tags: ['agents'] as const, area: 'models' as const, name: 'Agent plan', capabilities: { operations: ['todos.*'] } },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: AgentPlanOptions) => {
    const { agentPlanPlugin } = await import('./plugin.ts')
    return [agentPlanPlugin(config)]
  },
}
