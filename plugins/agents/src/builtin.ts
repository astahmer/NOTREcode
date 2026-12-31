import { AgentsOptions } from './options.ts'

export { AgentsOptions }

/**
 * The `agents` built-in entry, as data (the runtime builds it with its own `builtin()`, `distribution-entries.ts`). On by
 * default: it adds six operations, two small tables and the Agents panel, and spends nothing until someone saves an
 * agent or a turn starts. It needs the agent loop (whose agents it edits) with the runs its turns are, and the config
 * built-in (which writes them).
 */
export const agentsBuiltin = {
  id: 'agents',
  description: 'The agent list: saved @handles with a name, glyph, colour, brief, model and tool preset, and the threads each one ran in.',
  enabledByDefault: true,
  config: AgentsOptions,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    name: 'Agents',
    requires: { plugins: ['agent-loop', 'runs', 'config'] },
    capabilities: { operations: ['agents.save', 'agents.remove', 'agents.enable', 'agents.threads', 'agents.events', 'agents.templates'] },
  },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async (config: AgentsOptions) => {
    const { agentsPlugin } = await import('./index.ts')
    return [agentsPlugin(config)]
  },
}
