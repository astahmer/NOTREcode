import { BestOfOptions } from './contracts.ts'

/**
 * Best-of-N (`bestof.*`). Off by default: a batch spends N model turns and N workspaces on one task, so it loads once
 * the installation asks for it (`plugins.builtin.best-of.enabled: true`). It ranks the attempts it produced and never
 * lands or merges one: the person picks, then `landing.enqueue` or `bestof.discard` follows.
 */
export const bestOfBuiltin = {
  id: 'best-of',
  description: 'Fan one task out to N attempts, each in its own workspace off one base; compare changed files, checks and cost side by side, keep one.',
  enabledByDefault: false,
  config: BestOfOptions,
  manifest: {
    tags: ['agents', 'vcs'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads', 'runs', 'workspace'] },
    capabilities: { operations: ['bestof.*'] },
  },
  load: async (config: BestOfOptions) => {
    const { bestOfPlugin } = await import('./plugin.ts')
    return [bestOfPlugin(config)]
  },
}
