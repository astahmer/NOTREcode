import { HetznerComputeOptions } from './options.ts'

/** The `compute-hetzner` built-in entry, as data: provider `hetzner`, a Hetzner Cloud server per machine. */
export const computeHetznerBuiltin = {
  id: 'compute-hetzner',
  description: 'Workers on Hetzner Cloud: one server per machine, billed by the hour to your API token.',
  enabledByDefault: false,
  profiles: ['server'] as const,
  config: HetznerComputeOptions,
  manifest: {
    tags: ['remote'] as const,
    area: 'advanced' as const,
    name: 'Hetzner compute',
    requires: { plugins: ['compute'] },
    capabilities: { operations: [], permissions: ['net', 'secrets'] as const },
  },
  load: async (config: HetznerComputeOptions) => {
    const { hetznerBuiltinPlugin } = await import('@notrecode/compute-hetzner/builtin-plugin')
    return [hetznerBuiltinPlugin(config)]
  },
}
