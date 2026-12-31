import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect } from 'effect'
import { HostOpenOptions } from './settings.ts'

/**
 * The `host-open` built-in entry, as data (the runtime builds it with its own `builtin()`, `distribution-entries.ts`). On
 * by default: setup resolves the state file's directory and nothing else, and detection runs only when the page's header
 * asks for the editor list or a person opens one. The plugin stays lazily imported.
 */
export const hostOpenBuiltin = {
  id: 'host-open',
  description:
    "The thread header's Open in editor picker: the editors installed on the machine notrecode runs on, and one button to open the thread's workspace in the preferred one.",
  enabledByDefault: true,
  config: HostOpenOptions,
  manifest: {
    tags: ['ui', 'integrations'] as const,
    area: 'general' as const,
    name: 'Open in editor',
    capabilities: { operations: ['machine.editors', 'machine.open', 'machine.openUrl'] },
    permissions: ['fs', 'process'] as const,
  },
  load: async (config: HostOpenOptions) => {
    const [{ makeHostOpenPlugin }, exposures] = await Promise.all([import('./plugin.ts'), import('./exposures.ts')])
    const plugin = makeHostOpenPlugin(config)
    const exposure = whenLoaded(exposeTools({ name: 'host-open', entries: exposures.hostOpenExposureEntries }))
    return [
      definePlugin({
        id: plugin.id,
        version: plugin.version,
        operations: plugin.operations ?? [],
        setup: Effect.map(plugin.setup, contributions => [...contributions, exposure]),
      }),
    ]
  },
}
