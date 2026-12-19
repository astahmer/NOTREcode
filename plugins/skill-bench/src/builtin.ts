import { Schema } from 'effect'

/**
 * The `skill-bench` built-in entry, as data. Off by default: a match spends tokens through evals, so it ships off until
 * someone turns it on (`notre plugins enable skill-bench`). It needs evals for the runs and models for the judge.
 */
export const skillBenchBuiltin = {
  id: 'skill-bench',
  description:
    'Skill bench: lint a skill for free, draft eval tasks for it, and play it against another version, another skill or no skill, judged blind in both orders.',
  enabledByDefault: false,
  config: Schema.Struct({}),
  manifest: {
    tags: ['agents', 'experimental'] as const,
    name: 'Skill bench',
    area: 'advanced' as const,
    requires: { plugins: ['models', 'evals', 'skills'] },
    capabilities: {
      operations: ['skillbench.*'],
      access: {
        operations: ['runtime.info', 'skills.get', 'models.list', 'models.invoke', 'evals.tasks', 'evals.estimate', 'evals.run'],
      },
    },
  },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { skillBenchPlugin } = await import('./index.ts')
    return [skillBenchPlugin()]
  },
}
