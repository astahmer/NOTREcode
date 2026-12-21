import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

export const WorkspaceConfig = Schema.Struct({
  autoWorkspace: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Give every new thread its own workspace before its first turn runs. Default off.',
  }),
  /**
   * thread.pullRequest.open and thread.pullRequest.list. Unset keeps them off: publishing a pull request spends the user's
   * token and is visible to everyone with repository access. secret is a secret:ALIAS reference the server resolves; the
   * token itself never appears in configuration.
   */
  pullRequests: Schema.optionalKey(
    Schema.Struct({
      secret: Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
        [settingKindKey]: 'secret',
        description: 'A secret:ALIAS reference the server resolves (for example secret:GITHUB). Required to publish.',
      }),
      apiBase: Schema.optionalKey(Schema.String).annotate({ description: 'GitHub API origin. Defaults to https://api.github.com.' }),
    }),
  ).annotate({ description: 'Publish a thread workspace branch as a pull request. Off unless a token reference is set.' }),
})
export type WorkspaceConfig = typeof WorkspaceConfig.Type

/**
 * The `workspace` built-in entry, as data. Without a project each thread's workspace comes from its own folder: only
 * the automatic workspace needs the project.
 */
export const workspaceBuiltin = {
  id: 'workspace',
  description: 'One workspace per thread, a jj workspace or a git worktree; file and shell tools resolve inside it. The VCS graph of each thread’s folder.',
  enabledByDefault: true,
  config: WorkspaceConfig,
  threadSettings: ['autoWorkspace'],
  manifest: {
    area: 'general' as const,
    tags: ['vcs'] as const,
    requires: { plugins: ['threads', 'tools'] },
    capabilities: { operations: ['workspaces.*', 'vcs.*', 'thread.*', 'projects.*'] },
  },
  notificationKinds: async () => (await import('./notification.ts')).workspaceNotificationKinds,
  load: async (config: WorkspaceConfig) => {
    const { workspaceEntryPlugin } = await import('./builtin-plugins.ts')
    return [workspaceEntryPlugin(config)]
  },
}
