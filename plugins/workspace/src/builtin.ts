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
  workspacesDirectory: Schema.optionalKey(Schema.Trim.check(Schema.isNonEmpty())).annotate({
    description: "Folder that holds each thread's workspace folder. Default: a `<project name>-threads` folder beside the project.",
  }),
  pool: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 }))).annotate({
      description:
        'How many spare workspaces a project keeps ready, by project folder (the absolute path `notre workspaces landing` prints): a new thread takes one instead of waiting for a checkout and its setup. Each costs the disk space of one workspace; none is made below 8 GB free or while a landing check runs. Only for a project that is one jj repository. Unset or 0 keeps none, and removes the unused ones.',
      default: {},
    }),
  ),
  folderActions: Schema.optionalKey(
    Schema.Struct({
      labels: Schema.optionalKey(
        Schema.Struct({
          commit: Schema.optionalKey(Schema.String).annotate({ description: 'The Commit button’s word. Default `Commit`.' }),
          push: Schema.optionalKey(Schema.String).annotate({ description: 'The Push button’s word. Default `Push`.' }),
          pullRequest: Schema.optionalKey(Schema.String).annotate({ description: 'The pull request button’s word. Default `Create PR`.' }),
        }),
      ).annotate({ description: 'Each button’s word; one left out keeps its own.' }),
      look: Schema.optionalKey(Schema.Literals(['bar', 'split'])).annotate({
        description:
          'How the actions are drawn: `bar` (the branch, its changes and one button per action in a row) or `split` (one button for the next step, Commit, Push or Create PR, and a menu with all three, for the thread details card). Default `bar`.',
      }),
    }),
  ).annotate({
    description:
      'The git actions of a thread that works in its project folder (shown where `web.regions` places `workspace.folder-git`): the words of its buttons and how they are drawn. Only the words and the look change, never what a button does or the confirmation it asks for.',
    default: {},
  }),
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
  description:
    'One workspace per thread (a jj workspace or a git worktree) where its file and shell tools work, and the history graph of each thread’s folder.',
  enabledByDefault: true,
  // Every server surface turns it on (`ServerStarts`); the distribution ships it off.
  startsOnServer: 'always' as const,
  config: WorkspaceConfig,
  threadSettings: ['autoWorkspace'],
  machineSettings: ['workspacesDirectory'],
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
