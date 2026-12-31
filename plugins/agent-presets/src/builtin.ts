import { AgentPresetsOptions } from './plugin-options.ts'

/**
 * Read in each call, so changing the default or hiding a preset loads no plugin again and nothing that runs notices
 * (`BuiltinPlugin.liveSettings`).
 */
const liveSettings = ['preset', 'disabled'] as const

/**
 * The `agent-presets` built-in entry, as data: named roles (prompt, model, tool policy, stricter approvals) chosen per
 * thread or as the default. On by default: it costs nothing until a thread or the installation chooses a preset, and a
 * thread without one runs exactly as before. Its `preset` setting takes a thread value, which is how a thread chooses
 * its preset.
 */
export const agentPresetsBuiltin = {
  id: 'agent-presets',
  description: 'Agent presets: named roles (prompt, model, tool policy, stricter permissions) chosen per thread or as the default.',
  enabledByDefault: true,
  config: AgentPresetsOptions,
  personSettings: ['enabled', 'preset', 'presets', 'disabled'],
  personAsks: {
    preset: 'Ask for it with agentPresets.set: the person sees the change on a card and answers there.',
    presets: 'Ask for it with agentPresets.create, agentPresets.update or agentPresets.remove: the person sees the change on a card and answers there.',
    disabled: 'Ask for it with agentPresets.disable or agentPresets.enable: the person sees the change on a card and answers there.',
  },
  threadSettings: ['preset'],
  liveSettings,
  manifest: { tags: ['agents'] as const, area: 'models' as const, name: 'Agent presets', capabilities: { operations: ['agentPresets.*'] } },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: Omit<AgentPresetsOptions, (typeof liveSettings)[number]>) => {
    const { agentPresetsPlugin } = await import('./plugin.ts')
    return [agentPresetsPlugin(config)]
  },
}
