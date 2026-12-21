import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Schema } from 'effect'

const DoctorSettings = Schema.Struct({
  toolchainUpgrade: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Let `notre toolchain upgrade <tool> --apply` run the package manager step it previews (never sudo, never a shell). Default false: it only previews, because the step changes this machine's own tools.",
  }),
})
type DoctorSettings = typeof DoctorSettings.Type

/**
 * `installation.doctor` (`notre doctor`): the installation's health checks with a recovery hint on every warning, and the
 * `toolchain.*` operations behind its `tools` check. On by default: it costs nothing until called, and its modules are
 * imported only when enabled.
 */
export const doctorBuiltin = {
  id: 'doctor',
  description:
    'Check the installation and say how to fix each problem: home, database, config, plugins, trust, last known good build, AI accounts, background failures, database size, developer tools.',
  enabledByDefault: true,
  config: DoctorSettings,
  manifest: {
    tags: ['observability'] as const,
    area: 'advanced' as const,
    capabilities: { operations: ['installation.doctor', 'toolchain.*'], permissions: ['fs', 'process'] as const },
  },
  load: async (settings: DoctorSettings) => {
    const [{ doctorPlugin }, { toolchainExposures, toolchainOperations, toolchainPlugin }] = await Promise.all([
      import('./plugin.ts'),
      import('@notrecode/toolchain/plugin'),
    ])
    return [
      doctorPlugin,
      definePlugin({
        id: 'toolchain',
        version: '0.1.0',
        operations: toolchainOperations,
        setup: Effect.gen(function* () {
          const config = yield* RuntimeConfig
          const plugin = toolchainPlugin({ upgrades: settings.toolchainUpgrade ?? false, project: config.project })
          // `tools.exposed` belongs to the mcp built-in; marking without it would target an operation this generation lacks.
          const mcp = (yield* (yield* PluginControl).active).builtin.includes('mcp')

          return [...(yield* plugin.setup), ...(mcp ? [toolchainExposures] : [])]
        }),
      }),
    ]
  },
}
