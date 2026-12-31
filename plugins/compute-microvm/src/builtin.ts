import { MicrovmSettings } from './options.ts'

/** The `compute-microvm` built-in entry, as data: providers `microvm` (hosts you own) and `microvm-cloud` (when `cloud` is set). */
export const computeMicrovmBuiltin = {
  id: 'compute-microvm',
  description: 'Compute providers `microvm` (microVMs or isolated containers on machines you own) and `microvm-cloud` (Microsandbox managed cloud).',
  enabledByDefault: false,
  profiles: ['server'] as const,
  exposes: ['compute.microvm.probe'],
  config: MicrovmSettings,
  manifest: {
    tags: ['remote'] as const,
    area: 'advanced' as const,
    name: 'MicroVM compute',
    requires: { plugins: ['compute'] },
    capabilities: { operations: ['compute.microvm.*'], permissions: ['process', 'net', 'secrets'] as const },
  },
  load: async (config: MicrovmSettings) => {
    const { microvmBuiltinPlugins } = await import('@notrecode/compute-microvm/builtin-plugins')
    return microvmBuiltinPlugins(config)
  },
}
