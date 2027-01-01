import { definePlugin } from '@notrecode/kernel/plugin'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, type Schema } from 'effect'
import { ExternalHooksSettings, operations } from './contracts.ts'

/**
 * The `external-hooks` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Claude Code / Codex `hooks.json` handlers as typed contributions (PreToolUse → admit and prepare, PostToolUse →
 * finalize or observe, UserPromptSubmit → prepare on messages.send, SessionStart and Stop → observers). Off by default:
 * each handler spawns a process per matching call. Enabling it, or listing `sources`, turns it on. Its
 * `external-hooks/command` block reaches compositions either way: a composition that uses it is a person's approval.
 */
export const externalHooksBuiltin = {
  id: 'external-hooks',
  description: 'Run Claude Code and Codex hooks.json handlers unchanged, each approved by a person.',
  enabledByDefault: false,
  enabledWhen: (config: Schema.Json) => typeof config === 'object' && config !== null && ('sources' in config || 'hooks' in config),
  config: ExternalHooksSettings,
  personSettings: ['enabled', 'sources', 'hooks'],
  manifest: {
    tags: ['integrations'] as const,
    area: 'plugins' as const,
    name: 'External hooks',
    capabilities: { operations: ['hooks.*'], permissions: ['fs', 'process'] as const },
  },
  offers: async () => [(await import('./block.ts')).commandHookOffer],
  load: async (settings: ExternalHooksSettings) => {
    const { externalHooksPlugin } = await import('./plugin.ts')
    // One plugin object for the process: its run history and rewrite cache outlive generation refreshes.
    let plugin: ReturnType<typeof externalHooksPlugin> | undefined
    return [
      definePlugin({
        id: 'external-hooks',
        version: '0.1.0',
        operations,
        setup: Effect.gen(function* () {
          const config = yield* RuntimeConfig
          const control = yield* PluginControl
          plugin ??= externalHooksPlugin({ home: config.home, project: config.project, projectTrusted: control.projectTrusted, settings })
          return yield* plugin.setup
        }),
      }),
    ]
  },
}
