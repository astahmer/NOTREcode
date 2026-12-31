import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

export const WorkspaceConfig = Schema.Struct({
  autoWorkspace: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Give every new thread its own workspace before its first turn runs. Default off.',
  }),
  minFreeGb: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description:
      'Refuse a new workspace while the disk it goes on has less than this many GB free, so parallel threads cannot fill it. 0 never refuses. Default 6.',
  }),
  pool: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))).annotate({
      description:
        'How many spare workspaces a project keeps made ahead, by project folder (its absolute path, as `notre workspaces landing` prints it): a new thread takes one instead of waiting for a checkout and its setup, and the next is made in the background. Each takes the disk space of one workspace. None is made below 8 GB free or while a landing check runs. For a project that is one jj repository. Unset or 0 keeps none, and turning it off removes the unused ones.',
      default: {},
    }),
  ),
  /**
   * Reading and publishing pull requests, one token per forge: a GitHub token is never sent to a GitLab server, nor the
   * reverse. Unset keeps that forge off: publishing spends the user's token and is visible to everyone with repository
   * access. secret is a secret:ALIAS reference the server resolves; the token itself never appears in configuration.
   */
  pullRequests: Schema.optionalKey(
    Schema.Struct({
      github: Schema.optionalKey(
        Schema.Struct({
          secret: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty())).annotate({
            [settingKindKey]: 'secret',
            description: 'The GitHub token, as a secret:ALIAS reference the server resolves (for example secret:GITHUB). Sent to GitHub only.',
          }),
          apiBase: Schema.optionalKey(Schema.String).annotate({ description: 'GitHub API origin. Defaults to https://api.github.com.' }),
        }),
      ).annotate({ description: 'Pull requests of projects whose origin is on GitHub. Off unless a token reference is set.' }),
      gitlab: Schema.optionalKey(
        Schema.Struct({
          secret: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty())).annotate({
            [settingKindKey]: 'secret',
            description: 'The GitLab token, as a secret:ALIAS reference the server resolves (for example secret:GITLAB). Sent to GitLab only.',
          }),
          apiBase: Schema.optionalKey(Schema.String).annotate({
            description: 'GitLab API origin, for a self-hosted GitLab. Defaults to https://gitlab.com/api/v4.',
          }),
        }),
      ).annotate({ description: 'Pull requests of projects whose origin is on GitLab. Off unless a token reference is set.' }),
    }),
  ).annotate({ description: 'Read and publish pull requests, with one token per forge. Off unless a token reference is set.' }),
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
  // Every server surface turns it on (`ServerStarts`); the distribution ships it off.
  startsOnServer: 'always' as const,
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
