import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect } from 'effect'
import { ApprovedCommandConfig } from './settings.ts'

/**
 * The `approved-command` built-in entry, as data. Off by default: it reaches other machines and a person must be at the
 * Mac to approve, so nothing runs until someone sets a machine up.
 */
export const approvedCommandBuiltin = {
  id: 'approved-command',
  description:
    'Asks one listed service on a named machine to restart, and it runs once after you confirm it by fingerprint on your Mac: it saves typing the administrator password and shows the exact command first.',
  enabledByDefault: false,
  config: ApprovedCommandConfig,
  manifest: {
    tags: ['remote', 'integrations'] as const,
    area: 'advanced' as const,
    name: 'Approved command',
    capabilities: {
      operations: ['approvedCommand.*'],
      permissions: ['process', 'fs', 'net'] as const,
    },
  },
  load: async (config: typeof ApprovedCommandConfig.Type) => {
    const [{ approvedCommandOperations, approvedCommandPlugin, installationPrograms }, exposures] = await Promise.all([
      import('./plugin.ts'),
      import('./exposures.ts'),
    ])
    const exposure = whenLoaded(exposeTools({ name: 'approved-command', entries: exposures.approvedCommandExposures }))
    return [
      definePlugin({
        id: 'approved-command',
        version: '1.0.0',
        operations: approvedCommandOperations,
        // Where this installation keeps everything is read here, in the generation's own scope, not in `load`.
        setup: Effect.gen(function* () {
          const plugin = approvedCommandPlugin(config, yield* installationPrograms)
          return yield* Effect.map(plugin.setup, contributions => [...contributions, exposure])
        }),
      }),
    ]
  },
}
