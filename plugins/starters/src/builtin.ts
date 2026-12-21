import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect, Schema } from 'effect'

/** What `plugins.builtin.starters.config` holds: nothing yet, and a Schema so the entry is configurable like any other. */
const StartersConfig = Schema.Struct({})

/**
 * Three starter tasks for an empty thread (VISION §2.14), from the project the installation runs for: its README,
 * package scripts, test files and open TODOs. Off by default: a new thread's composer draws no suggestion row above it,
 * and an owner who wants the rows turns the plugin on (`plugins.builtin.starters.enabled`).
 */
export const startersBuiltin = {
  id: 'starters',
  description:
    'Three starter tasks for an empty thread, derived from the project this installation runs for: its README, package scripts, test files and open TODOs. Each task is a title and the prompt picking it puts in the composer; nothing is sent.',
  enabledByDefault: false,
  config: StartersConfig,
  manifest: { tags: ['ui', 'agents'] as const, area: 'general' as const, capabilities: { operations: ['starters.list'], permissions: ['fs'] as const } },
  load: async () => {
    const [{ startersPlugin }, { startersExposureEntries }] = await Promise.all([import('./plugin.ts'), import('./exposures.ts')])
    const plugin = startersPlugin()
    return [
      definePlugin({
        id: 'starters',
        version: plugin.version,
        operations: plugin.operations ?? [],
        setup: Effect.gen(function* () {
          const active = yield* (yield* PluginControl).active

          return [...(yield* plugin.setup), ...(active.builtin.includes('mcp') ? [exposeTools({ name: 'starters', entries: startersExposureEntries })] : [])]
        }),
      }),
    ]
  },
}
