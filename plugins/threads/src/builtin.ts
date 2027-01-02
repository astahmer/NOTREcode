import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect } from 'effect'
import { entries as catalogRows } from './exposures.ts'
import { ThreadsConfig, threadsOptionsOf } from './settings.ts'

/** The `threads` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). */
export const threadsBuiltin = {
  id: 'threads',
  description: 'Threads, messages and presence.',
  enabledByDefault: true,
  config: ThreadsConfig,
  threadSettings: ['autoArchive'],
  pageSettings: [
    'edgeBands',
    'listDisplay',
    'listSort',
    'newPageHeading',
    'newPageMark',
    'newPageQuestion',
    'newPageTint',
    'newPageWidth',
    'phoneHeader',
    'snoozePresets',
    'projectTiles',
  ],
  manifest: {
    tags: ['collaboration'] as const,
    area: 'general' as const,
    capabilities: { operations: ['threads.*', 'messages.*', 'projects.*'] },
  },
  // Imported lazily: presence's XState machine stays out of the CLI's shared chunk.
  load: async (config: ThreadsConfig) => {
    const { makeThreadsPlugin } = await import('./plugin.ts')
    const options = threadsOptionsOf(config)
    // `projects.*` reads the installation's own participant as local, like artifacts' `path` sources.
    return [
      definePlugin({
        ...makeThreadsPlugin(options),
        setup: Effect.gen(function* () {
          const runtime = yield* RuntimeConfig
          const control = yield* PluginControl
          const contributions = yield* makeThreadsPlugin({
            ...options,
            installation: runtime.participant,
            serverProject: control.project ?? undefined,
          }).setup
          // The harness catalog's thread rows belong to the plugin that impls them (composition wave 6c); the entry is
          // imported lazily, so the plugin module every threads test loads gains no exposure-contract edge (G15).

          return [...contributions, whenLoaded(exposeTools({ name: 'threads-catalog', defaults: true, entries: catalogRows }))]
        }),
      }),
    ]
  },
}
