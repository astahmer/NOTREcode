import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect } from 'effect'
import { operations, PoliciesOptions } from './contracts.ts'

/**
 * The `policies` built-in entry, as data: deny, ask and allow rules (and, with `claudeSettings` on, Claude Code's
 * permission rules) that decide a call, whatever else the approval mode says. Off until enabled. It migrates its own
 * SQLite table and adds tools to every agent.
 */
export const policiesBuiltin = {
  id: 'policies',
  description: 'Permission policies: deny, ask or allow a call by tool and input; optionally read Claude Code’s permission rules (policies.list, check, save, remove).',
  enabledByDefault: false,
  config: PoliciesOptions,
  // Its rules decide calls whatever the mode.
  personSettings: ['enabled', 'rules', 'exempt', 'claudeSettings'],
  manifest: { tags: ['security'] as const, area: 'advanced' as const, name: 'Policies', capabilities: { operations: ['policies.*'] } },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: PoliciesOptions) => {
    const { policiesPlugin } = await import('./plugin.ts')
    return [
      definePlugin({
        id: 'policies',
        version: '0.2.0',
        operations,
        setup: Effect.gen(function* () {
          const runtime = yield* RuntimeConfig
          const control = yield* PluginControl
          const plugin = policiesPlugin(config, { project: runtime.project, projectTrusted: control.projectTrusted })
          return yield* plugin.setup
        }),
      }),
    ]
  },
}
