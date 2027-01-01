import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { ConfigStore } from '@notrecode/runtime-contracts/services'
import { Effect } from 'effect'
import { RunsConfig, runsOptionsOf } from './settings.ts'

/** Read in each call, so a change arms or disarms the automatic pool without reloading a plugin or restarting a stream. */
const liveSettings = ['minRunningTurns', 'pool'] as const

/** The `runs` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). */
export const runsBuiltin = {
  id: 'runs',
  description: 'Runs that survive restarts: journal, approvals and pinned plans.',
  enabledByDefault: true,
  config: RunsConfig,
  liveSettings,
  threadOnlySettings: ['goesFirst'],
  manifest: { tags: ['agents'] as const, area: 'models' as const },
  // Imported lazily: the run engine and its XState machine stay out of the CLI's shared chunk.
  load: async (config: Omit<RunsConfig, (typeof liveSettings)[number]>) => {
    const [{ runsPlugin }, { elsewhereProbeJobs }, { exposures }, { goesFirst }, { rightsOperations }, { rightsContributions }] = await Promise.all([
      import('./runs-plugin.ts'),
      import('./elsewhere-server.ts'),
      import('./exposures.ts'),
      import('./goes-first.ts'),
      import('./rights-contracts.ts'),
      import('./rights.ts'),
    ])
    const options = runsOptionsOf(config)
    // Built once for its metadata: the run engine only exists inside a setup, which is where the probe's stores are.
    const built = runsPlugin(options)
    return [
      definePlugin({
        id: built.id,
        version: built.version,
        operations: [...(built.operations ?? []), ...rightsOperations],
        setup: Effect.gen(function* () {
          // `runs.elsewhere` probes with the installation's own paired-server and enrolled-machine tokens: the jobs read
          // installation-scope records only, so no caller and no project can redirect one.
          const probes = { jobs: elsewhereProbeJobs({ store: yield* ConfigStore, secrets: yield* Secrets }) }
          // What every channel offers for these operations (an agent tool, an MCP tool, the generated `notre runs …`
          // command and a palette action) is contributed here rather than from `runs-plugin.ts`: the rows moved next
          // to their contracts (composition wave 6c), and this entry is lazy, so importing them from the plugin module
          // would put a new module into the graph every unit test that loads the runs plugin already pays for (G15).
          const contributions = yield* runsPlugin({ ...options, goesFirst, probes }).setup

          // `whenLoaded`: a generation without the mcp plugin has no `tools.exposed` to contribute to.
          return [...contributions, ...(yield* rightsContributions), whenLoaded(exposures)]
        }),
      }),
    ]
  },
}
