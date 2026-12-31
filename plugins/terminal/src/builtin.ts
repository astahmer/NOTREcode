import { Schema } from 'effect'
import { TerminalAppId } from './terminal-app.ts'

/**
 * The `terminal` built-in entry, as data: a login shell on a pseudo-terminal the processes supervisor owns (survives
 * reloads and restarts), owner only. On with `processes`: nothing runs until a person opens a terminal.
 */
const TerminalSettings = Schema.Struct({
  app: Schema.optionalKey(TerminalAppId).annotate({
    description:
      'The terminal app Open in <app> starts, when this machine has it: ghostty, terminal or iterm. Default Ghostty when it is installed, else Terminal.',
  }),
})

export const terminalBuiltin = {
  id: 'terminal',
  description: 'A terminal panel: a shell in the thread’s workspace, owned by the processes supervisor so it survives reloads and restarts. Owner only.',
  enabledByDefault: true,
  // Every server surface turns it on (`ServerStarts`); the distribution ships it off.
  startsOnServer: 'always' as const,
  config: TerminalSettings,
  manifest: { area: 'general' as const, tags: ['ui'] as const, requires: { plugins: ['processes'] } },
  load: async (config: typeof TerminalSettings.Type) => {
    const { terminalPlugin } = await import('./index.ts')
    return [terminalPlugin(config)]
  },
}
