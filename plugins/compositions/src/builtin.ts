import { definePlugin } from '@notrecode/kernel/plugin'
import { Contributions } from '@notrecode/runtime-contracts/contributions'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Schema } from 'effect'
import { offeredBlocks } from './blocks.ts'
import { operations } from './contracts.ts'

/**
 * The `compositions` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Compositions (`operations.configure`, `compositions.*`): the installation's versioned composition, JSON/YAML files under
 * `<home>/compositions` and a trusted project's `.notrecode/compositions`, agent proposals a person approves. On by default:
 * configuring an operation is itself an operation. It is the runtime's only `arrangers` entry (`contributionArrangers`).
 * Other packages' blocks arrive through `offeredBlocks`, so this package imports none of them.
 */
export const compositionsBuiltin = {
  id: 'compositions',
  description:
    'Configure how operations compose as data (operations.configure): versioned compositions with history, comparison, rollback, files and agent proposals.',
  enabledByDefault: true,
  config: Schema.Struct({}),
  personSettings: ['enabled'],
  manifest: {
    tags: ['experimental'] as const,
    area: 'plugins' as const,
    name: 'Compositions',
    // `operations.list` and `operations.explain` are what its Operations panel reads (the runtime's registry, not this
    // plugin's): declared so the panel's sandboxed frame is granted them (`plugins.list` → calls).
    capabilities: {
      operations: ['operations.configure', 'operations.options', 'compositions.*'],
      permissions: ['fs', 'process'] as const,
      access: { operations: ['operations.explain', 'operations.list'] },
    },
  },
  load: async () => {
    const { compositionsPlugin } = await import('./plugin.ts')
    return [
      definePlugin({
        id: 'compositions',
        version: '0.1.0',
        operations,
        setup: Effect.gen(function* () {
          const config = yield* RuntimeConfig
          const control = yield* PluginControl
          const cwd = config.project ?? config.home
          const offered = yield* (yield* Contributions).offered(offeredBlocks)
          return yield* compositionsPlugin({
            home: config.home,
            project: config.project,
            projectTrusted: control.projectTrusted,
            blocks: offered.map(make => make({ cwd })),
          }).setup
        }),
      }),
    ]
  },
}
