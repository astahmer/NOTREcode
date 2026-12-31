import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import { Effect, Schema } from 'effect'
import { StarterScreens } from './screens.ts'

/** What `plugins.builtin.starters.config` holds. */
const StartersConfig = Schema.Struct({
  screens: Schema.optionalKey(StarterScreens).annotate({
    title: 'Where they show',
    description:
      '`phone` (default): above the composer of a new thread on a phone, read by your own page only. `everywhere`: on a wide page and in the terminal too, and `starters.list` becomes a tool for agents, MCP and the command line (`starters`). `none`: no starter task is drawn anywhere; the read stays.',
  }),
})
type StartersConfig = typeof StartersConfig.Type

/**
 * Three starter tasks for an empty thread (VISION §2.14), from its project: the README, package scripts, test files and
 * open TODOs. On by default for a phone's new thread, where typing costs most: the read is bounded, and costs no token,
 * model or process. A wide page and the terminal draw none until `screens` says `everywhere`; `none` draws none on any
 * screen.
 */
export const startersBuiltin = {
  id: 'starters',
  description:
    'Three starter tasks for an empty thread, derived from its project: the README, package scripts, test files and open TODOs. Each task is a title and the prompt picking it puts in the composer; nothing is sent.',
  enabledByDefault: true,
  config: StartersConfig,
  manifest: { tags: ['ui', 'agents'] as const, area: 'general' as const, capabilities: { operations: ['starters.list'], permissions: ['fs'] as const } },
  load: async (config: StartersConfig) => {
    const [{ startersPlugin }, { startersExposureEntries, startersPageOnlyEntries }] = await Promise.all([import('./plugin.ts'), import('./exposures.ts')])
    const screens = config.screens ?? 'phone'
    const plugin = startersPlugin({ screens })
    return [
      definePlugin({
        id: 'starters',
        version: plugin.version,
        operations: plugin.operations ?? [],
        setup: Effect.gen(function* () {
          const active = yield* (yield* PluginControl).active

          return [
            ...(yield* plugin.setup),
            ...(active.builtin.includes('mcp')
              ? [exposeTools({ name: 'starters', entries: screens === 'everywhere' ? startersExposureEntries : startersPageOnlyEntries })]
              : []),
          ]
        }),
      }),
    ]
  },
}
