import { ComputeSettings } from './settings.ts'

/**
 * The `compute` built-in entry, as data. Off by default (it spends money or machine time) and hosted where the fleet
 * coordinator is, whose operations it calls. A provider adapter's entry requires it, so enabling one adapter enables it.
 */
export const computeBuiltin = {
  id: 'compute',
  description: 'On-demand workers for the fleet: start, list, fork and release machines through the providers you enable.',
  enabledByDefault: false,
  profiles: ['server'] as const,
  exposes: ['compute.providers', 'compute.list', 'compute.get'],
  config: ComputeSettings,
  manifest: {
    tags: ['remote'] as const,
    area: 'advanced' as const,
    name: 'Compute',
    requires: { plugins: ['fleet'] },
    capabilities: { operations: ['compute.*'] },
  },
  load: async (config: ComputeSettings) => {
    const { computePlugin } = await import('./plugin.ts')
    return [computePlugin(config)]
  },
}
