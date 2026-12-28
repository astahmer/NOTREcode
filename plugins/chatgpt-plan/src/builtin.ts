import { Schema } from 'effect'

/** The `chatgpt-plan` built-in entry, as data. Off by default: nothing of the plugin is loaded until a person turns it on. */
export const chatgptPlanBuiltin = {
  id: 'chatgpt-plan',
  description: 'Run the built-in agent on your ChatGPT plan, with OpenAI’s own sign-in for other apps. Off by default.',
  enabledByDefault: false,
  personSettings: ['enabled'],
  config: Schema.Struct({}),
  manifest: {
    area: 'models' as const,
    tags: ['integrations'] as const,
    requires: { plugins: ['runs', 'threads', 'models', 'agent-loop'] },
    capabilities: { operations: ['chatgptPlan.*'] },
  },
  load: async () => [(await import('./plugin.ts')).chatgptPlanPlugin()],
}
