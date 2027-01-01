import { Schema } from 'effect'

/**
 * `installation.doctor` (`notre doctor`): the installation's health checks with a recovery hint on every warning. On by
 * default: it costs nothing until called, and its module is imported only when enabled. Its `tools` check reads the
 * `@notrecode/toolchain` library, so it still reports when the toolchain built-in is off.
 */
export const doctorBuiltin = {
  id: 'doctor',
  description:
    'Check the installation and say how to fix each problem: home, database, config, plugins, trust, last known good build, AI accounts, background failures, database size, developer tools.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  manifest: {
    tags: ['observability'] as const,
    area: 'advanced' as const,
    capabilities: { operations: ['installation.doctor', 'installation.feedback'], permissions: ['fs', 'process'] as const },
  },
  load: async () => {
    const { doctorPlugin } = await import('./plugin.ts')
    return [doctorPlugin]
  },
}
