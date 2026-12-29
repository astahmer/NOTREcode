import { CliReplOptions } from './contracts.ts'

/**
 * The `cli-repl` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). On by
 * default: `notre`, `notre repl`, `-c` and `--resume` open it, and it adds no operation and no table. It drives turns
 * (agent-loop), threads and runs, lists models and reads `@` mentions and `!` commands through the tools plugin.
 */
export const cliReplBuiltin = {
  id: 'cli-repl',
  description: 'The terminal REPL: `notre`, `notre repl`, `-c` and `--resume`, with slash commands, `@` mentions, `!` shell commands and the thread picker.',
  enabledByDefault: true,
  config: CliReplOptions,
  manifest: {
    tags: ['agents'] as const,
    area: 'general' as const,
    name: 'Terminal REPL',
    requires: { plugins: ['agent-loop', 'threads', 'runs', 'models', 'tools'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async () => {
    const { cliReplPlugin } = await import('./plugin.ts')
    return [cliReplPlugin]
  },
}
