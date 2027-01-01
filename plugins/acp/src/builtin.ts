import { commandBuiltin } from '@notrecode/cli-plugin'
import { Schema } from 'effect'

const editor = commandBuiltin('acp', 'Serve editor sessions and run local agents over the Agent Client Protocol.')
const config = Schema.Struct({
  gemini: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Offer Gemini CLI as a local agent, with this machine’s login; it may incur model charges. Off by default.',
  }),
})

export const acpBuiltin = {
  id: editor.id,
  description: editor.description,
  enabledByDefault: editor.enabledByDefault,
  manifest: { ...editor.manifest, capabilities: { permissions: ['process' as const] } },
  config,
  load: async (settings: typeof config.Type) => {
    const plugins = editor.plugins()
    if (!settings.gemini) return plugins
    const { localAgentPlugin } = await import('@notrecode/agent-runtimes/external')
    const { geminiProtocol } = await import('./client.ts')
    return [...plugins, localAgentPlugin(geminiProtocol, 'Gemini CLI over ACP in the thread workspace.')]
  },
}
