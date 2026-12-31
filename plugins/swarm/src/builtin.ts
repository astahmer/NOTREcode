import { SwarmOptions } from './contracts.ts'

/**
 * The `swarm` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Off by default: a swarm spends one model turn per task and a workspace each, so it loads only when an installation
 * asks for it (`plugins.builtin.swarm.enabled: true`). S3 accepts each layer on its claim, stacks it, runs the writing
 * join and lands the whole chain once; `swarm.plan` still spends nothing.
 */
export const swarmBuiltin = {
  id: 'swarm',
  description:
    'Plan, start, accept and land a DAG of cheap tasks over one shared prompt prefix, each owning exact files on its own workspace, under one review.',
  enabledByDefault: false,
  config: SwarmOptions,
  manifest: {
    tags: ['agents', 'vcs'] as const,
    area: 'models' as const,
    name: 'Swarm',
    // The plugins a swarm cannot work without. `backlog` and `workstream` are read only when a packet names an item or a
    // work id: each degrades with a refusal that names it instead of keeping the whole plugin — and its
    // `notre swarm …` commands — off every channel when it is not enabled.
    requires: { plugins: ['threads', 'runs', 'workspace', 'agent-loop'] },
    capabilities: { operations: ['swarm.*'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: SwarmOptions) => {
    const { swarmPlugin } = await import('./plugin.ts')
    return [swarmPlugin(config)]
  },
}
