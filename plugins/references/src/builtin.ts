import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect, Path } from 'effect'
import { ReferencesOptions, operations } from './contracts.ts'

/**
 * The `references` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Off until enabled (plans/22-dsh-ports.md); its clones directory defaults under the installation home.
 */
export const referencesBuiltin = {
  id: 'references',
  description: 'References: named outside directories and git clones attached to a thread as read-only material in its instructions.',
  enabledByDefault: false,
  config: ReferencesOptions,
  manifest: {
    tags: ['agents', 'vcs'] as const,
    area: 'models' as const,
    name: 'References',
    capabilities: { operations: ['references.*'], permissions: ['fs', 'process'] as const },
  },
  load: async (config: ReferencesOptions) => {
    const { referencesPlugin } = await import('./plugin.ts')
    return [
      definePlugin({
        id: 'references',
        version: '0.1.0',
        operations,
        setup: Effect.gen(function* () {
          const control = yield* PluginControl
          const path = yield* Path.Path
          return yield* referencesPlugin({ clonesDirectory: path.join(control.home, 'references'), ...config }).setup
        }),
      }),
    ]
  },
}
