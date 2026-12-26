import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Revision, Workspace, WorkspaceRepoDiff } from '../contracts.ts'
import { Schema } from 'effect'
import { TextKit } from '@notrecode/runtime-contracts/text'

/** `workspaces.status` as this screen reads it: the workspace, its base, and the revisions above it. */
const WorkspaceStatus = Schema.Struct({
  workspace: Workspace,
  status: Schema.String,
  revisions: Schema.Array(Revision),
})

/** `workspaces.diff` as this screen reads it: the patch against the base, per member repository. */
const WorkspaceDiff = Schema.Struct({
  base: Schema.String,
  patch: Schema.String,
  truncated: Schema.Boolean,
  repos: Schema.Array(WorkspaceRepoDiff),
})

const RowKey = Schema.Struct({ thread: Schema.String })

const threadOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data).thread

/** The project a workspace belongs to: what Tab groups the rows by. */
const projectOf = (path: string) =>
  path
    .split('/')
    .filter(part => part.length > 0)
    .at(-1) ?? path

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> =>
  ScreenSpecs.decode(Schema.Array(Workspace), output).map(workspace => ({
    key: workspace.thread,
    label: `${workspace.name} · ${workspace.vcs}${workspace.repos.length === 0 ? '' : ` · ${workspace.repos.length} repos`}`,
    // A removal run of its own takes the folder apart: the row says so after the reload, so `x` again is not the next step.
    detail: `base ${workspace.base} · ${workspace.path}${workspace.removal === undefined ? '' : ' · being deleted'}`,
    section: projectOf(workspace.project),
    data: { thread: workspace.thread },
  }))

/** What a workspace is at: its base, the revisions it holds above it, and `jj status` of its working copy. */
const statusText = (output: Schema.Json): string => {
  const status = ScreenSpecs.decode(WorkspaceStatus, output)
  const count = status.revisions.length
  return [
    `${status.workspace.name} · base ${status.workspace.base} · ${TextKit.plural({ count: count, one: 'revision' })} above it`,
    ...(status.revisions.length === 0
      ? []
      : status.revisions.map(revision => `${revision.conflicted ? '✗' : '●'} ${revision.changeId} ${revision.description}`)),
    '',
    ...status.status.split('\n'),
  ].join('\n')
}

/** What a workspace changed against its base, per member repository. */
const diffText = (output: Schema.Json): string => {
  const diff = ScreenSpecs.decode(WorkspaceDiff, output)
  return [
    `diff against ${diff.base}${diff.truncated ? ' · cut, narrow the work' : ''}`,
    ...diff.patch.split('\n'),
    ...diff.repos.flatMap(repo => [`${repo.name} · against ${repo.base}${repo.truncated ? ' · cut, narrow the work' : ''}`, ...repo.patch.split('\n')]),
  ].join('\n')
}

/** Every thread workspace: its status with `s`, its patch with `d`, and `i` / `x` to land or remove it. */
const workspacesScreen: ScreenSpec = {
  id: 'workspaces',
  title: 'Workspaces',
  slash: 'workspaces',
  load: { operation: 'workspaces.list', input: () => ({}) },
  rows,
  actions: [
    {
      key: 's',
      label: 'Status',
      operation: 'workspaces.status',
      input: row => ({ thread: threadOf(row) }),
      confirm: false,
      after: 'result',
      format: statusText,
    },
    {
      key: 'd',
      label: 'Diff',
      operation: 'workspaces.diff',
      input: row => ({ thread: threadOf(row) }),
      confirm: false,
      after: 'result',
      format: diffText,
      patch: true,
    },
    {
      key: 'i',
      label: 'Land',
      operation: 'landing.enqueue',
      input: row => ({ source: 'thread', thread: threadOf(row) }),
      confirm: true,
      after: 'reload',
    },
    {
      key: 'x',
      label: 'Remove',
      operation: 'workspaces.remove',
      input: row => ({ thread: threadOf(row), confirm: true }),
      confirm: true,
      after: 'reload',
    },
  ],
}

export default workspacesScreen
