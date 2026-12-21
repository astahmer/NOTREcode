import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Schema } from 'effect'

/**
 * Backup and restore of a whole installation (`installation.backup`, `installation.restorePreview`,
 * `installation.restore`). On by default: it costs nothing until called, and its module is imported only when enabled.
 * The installation's own paths come from the runtime's services at setup.
 */
export const backupBuiltin = {
  id: 'backup',
  description: 'Back up the installation (database, config, plugins, lockfile, trust, optionally artifacts) to one archive, and restore it.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  manifest: {
    tags: ['storage'] as const,
    area: 'data' as const,
    capabilities: { operations: ['installation.backup', 'installation.restore*'], permissions: ['fs'] as const },
  },
  load: async () => {
    const [{ backupPlugin }, { backupOperations }] = await Promise.all([import('./backup-plugin.ts'), import('./backup-contracts.ts')])
    return [
      definePlugin({
        id: 'backup',
        version: '0.1.0',
        operations: backupOperations,
        setup: Effect.gen(function* () {
          const config = yield* RuntimeConfig
          const active = yield* (yield* PluginControl).active
          return yield* backupPlugin({
            home: config.home,
            dataDir: config.dataDir,
            sqlite: config.sqlite,
            // `tools.exposed` belongs to the mcp built-in; marking without it would target an operation this generation lacks.
            expose: active.builtin.includes('mcp'),
          }).setup
        }),
      }),
    ]
  },
}
