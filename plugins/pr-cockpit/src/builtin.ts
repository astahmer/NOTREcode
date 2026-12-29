import { Schema } from 'effect'

/**
 * The `pr-cockpit` built-in entry, as data: pull requests across the projects' repositories in one panel, each thread's
 * linked pull requests, and the row badge. Off by default: it reads GitHub on its own with the person's `gh` login.
 * Enable it with `notre plugins enable pr-cockpit`; it needs the threads and workspace operations it reads.
 */
export const prCockpitBuiltin = {
  id: 'pr-cockpit',
  description: 'Pull requests across the repositories of your NOTREcode projects, in one panel, and the pull requests of each thread.',
  enabledByDefault: false,
  config: Schema.Struct({}),
  manifest: {
    name: 'PR Cockpit',
    tags: ['vcs', 'ui', 'integrations'] as const,
    area: 'general' as const,
    requires: { plugins: ['threads', 'workspace'] },
    capabilities: { operations: ['prCockpit.*'], permissions: ['process'] as const },
  },
  load: async () => {
    const { prCockpitPlugin } = await import('./index.ts')
    return [prCockpitPlugin]
  },
}
