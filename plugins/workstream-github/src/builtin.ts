import { WorkstreamGithubOptions } from './contracts.ts'

/**
 * The `workstream-github` built-in entry, as data. Off by default: it writes to a real repository, so a person turns it
 * on and names the repository (`plugins.builtin['workstream-github'].config.repo`).
 */
export const workstreamGithubBuiltin = {
  id: 'workstream-github',
  description:
    'Projects the work files onto GitHub Issues (a phase owns a milestone, a plan an issue whose body is its task list) and reads GitHub pull requests: the Pull requests page and the code viewer.',
  enabledByDefault: false,
  config: WorkstreamGithubOptions,
  manifest: {
    tags: ['collaboration'] as const,
    area: 'general' as const,
    name: 'GitHub',
    requires: { plugins: ['workstream'] },
    capabilities: {
      operations: ['workstream.*', 'vcs.pullRequest.refs', 'vcs.pullRequest.list', 'leftovers.scan', 'leftovers.reap'],
      permissions: ['process', 'net'],
    },
  },
  load: async (config: WorkstreamGithubOptions) => {
    // Through the package name, not './plugin.ts': a core build leaves the package external, and its plugin code
    // imports @notrecode/workstream, @notrecode/backlog and @notrecode/workspace, which such a build does not carry.
    const { workstreamGithubPlugin } = await import('@notrecode/workstream-github')
    return [workstreamGithubPlugin(config)]
  },
}
