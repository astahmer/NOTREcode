import { Schema } from 'effect'

const InstructionsConfig = Schema.Struct({
  nativeRules: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Native turns also read the global rules file of the agent CLI whose model they run on (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, ~/.config/opencode/AGENTS.md). Default true.',
    default: true,
  }),
  globalRules: Schema.optionalKey(Schema.Union([Schema.String, Schema.Literal(false)])).annotate({
    description: 'The shared rules file every agent reads. Default ~/.agents/AGENTS.md; another path moves it; false turns it off.',
  }),
  environment: Schema.optionalKey(Schema.Boolean).annotate({
    title: 'Environment block',
    description:
      'Tell every agent the model, the CLI or provider that serves it, the reasoning effort and the workspace it runs in: at most five lines at the end of its instructions, and the same bytes on every turn while those hold. Off by default, because it adds text to every turn; a fact nobody knows is left out.',
    default: false,
  }),
})

/** The `instructions` built-in entry, as data: it reads the project's files, so a boot without a project leaves it off. */
export const instructionsBuiltin = {
  id: 'instructions',
  description: 'Finds the project’s AGENTS.md, CLAUDE.md and rule files for its agents.',
  enabledByDefault: true,
  // Every server surface that serves a project turns it on (`ServerStarts`): it reads the project's tree.
  startsOnServer: 'with-project' as const,
  config: InstructionsConfig,
  manifest: { area: 'general' as const, tags: ['agents'] as const },
  load: async (config: typeof InstructionsConfig.Type) => {
    const { instructionsPlugin } = await import('./index.ts')
    const base = { nativeRules: config.nativeRules ?? true, environment: config.environment ?? false }
    if (config.globalRules === undefined) return [instructionsPlugin(base)]
    return [instructionsPlugin({ ...base, globalRules: config.globalRules })]
  },
}
