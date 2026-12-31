import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Schema } from 'effect'

const ToolchainSettings = Schema.Struct({
  toolchainUpgrade: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Let `notre toolchain upgrade <tool> --apply` run the package manager step it previews (never sudo, never a shell). Default false: it only previews, because the step changes this machine's own tools.",
  }),
})
type ToolchainSettings = typeof ToolchainSettings.Type

/**
 * `toolchain.*` (`notre toolchain …`): the developer tools this host is held to, the plan for raising one, and the
 * preview or run of that step. On by default: it costs nothing until called, and its module is imported only when enabled.
 * The doctor's `tools` check reads the same `Toolchain` table without needing this built-in.
 */
export const toolchainBuiltin = {
  id: 'toolchain',
  description:
    'Check the developer tools this machine is held to (node, pnpm, git, jj) against their floors, plan how a package manager would update one, and preview or run the update.',
  enabledByDefault: true,
  config: ToolchainSettings,
  manifest: {
    tags: ['observability'] as const,
    area: 'advanced' as const,
    capabilities: { operations: ['toolchain.*'], permissions: ['fs', 'process'] as const },
  },
  load: async (settings: ToolchainSettings) => {
    const { toolchainExposures, toolchainOperations, toolchainPlugin } = await import('./plugin.ts')
    return [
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
