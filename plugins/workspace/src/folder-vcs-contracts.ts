import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestSummary } from './pull-request-contracts.ts'

/**
 * The safe git actions of a thread that works directly in its project folder, with no workspace of its own: what the
 * folder holds (`folder.status`), a commit of exactly the files the person saw (`folder.commit`), a push that never forces
 * (`folder.push`) and a pull request of the pushed branch (`folder.pullRequest`). Git and jj alike.
 *
 * They are separate from `workspaces.remove` and `workspaces.land` on purpose: none of them removes, rebases or lands
 * anything, and a thread that has its own workspace is refused with the workspace's own next step, so no fallback can ever
 * reach the person's project folder through the workspace operations.
 */

const mutates = 'Writes the project folder: runs only when the person asked for it.'

const Thread = Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
  description: 'The thread that works directly in its project folder (it has no workspace of its own).',
})

/** What happened to one changed file, in the folder's working copy against its last commit. */
export const FolderFileChange = Schema.Literals(['added', 'modified', 'deleted', 'renamed', 'untracked', 'conflicted'])
export type FolderFileChange = typeof FolderFileChange.Type

export const FolderFile = Schema.Struct({
  /** Relative to the repository root, with `/` separators. */
  path: Schema.String,
  change: FolderFileChange,
  /** The path it had before a rename; null otherwise. */
  from: Schema.NullOr(Schema.String),
})
export type FolderFile = typeof FolderFile.Type

/** A git operation left half done in the folder: every write waits until the person finishes or stops it. */
export const FolderBusy = Schema.Literals(['rebase', 'merge', 'cherry-pick', 'revert', 'bisect'])
export type FolderBusy = typeof FolderBusy.Type

/** `clean` has nothing to commit, `changes` can be committed, `conflicts` and `busy` refuse every write. */
export const FolderState = Schema.Literals(['clean', 'changes', 'conflicts', 'busy'])
export type FolderState = typeof FolderState.Type

export const FolderStatus = Schema.Struct({
  /** The repository root the thread's folder is in. */
  root: Schema.String,
  vcs: Schema.Literals(['git', 'jj']),
  /** The checked-out branch (git) or the single bookmark of the working copy's parent (jj); null when there is none. */
  branch: Schema.NullOr(Schema.String),
  /** Where the branch pushes, as `<remote>/<branch>`; null before its first push. */
  upstream: Schema.NullOr(Schema.String),
  /** Commits the branch has that its upstream lacks, and the reverse; 0 without an upstream. */
  ahead: Schema.Int,
  behind: Schema.Int,
  files: Schema.Array(FolderFile),
  state: FolderState,
  busy: Schema.NullOr(FolderBusy),
  /** The one next step when the state refuses writes or the branch cannot be pushed as it is; null otherwise. */
  hint: Schema.NullOr(Schema.String),
})
export type FolderStatus = typeof FolderStatus.Type

/** Why a folder action refused, and the one next step that unblocks it. */
export class FolderRefused extends Schema.TaggedError<FolderRefused>()('FolderRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const folderStatus = defineOperation({
  id: 'folder.status',
  kind: 'query',
  exposure: ['default'],
  description:
    'What the project folder of a thread that has no workspace holds: its branch, how far it is ahead of and behind its upstream, each changed file, and whether a conflict or a half-done rebase, merge, cherry-pick, revert or bisect blocks writing (with the next step). Git and jj. It answers within a second with what is known: `known` with the status and when git or jj gave it (`checkedAt`), or `unknown` (not known yet) on a first read the programs have not answered; the read goes on behind the answer, so asking again shortly gets it. Read-only.',
  input: Schema.Struct({ thread: Thread }),
  output: Schema.Struct({
    /** The project folder the thread works in. */
    folder: Schema.String,
    /** `unknown` until git or jj first answered for this folder; `status` is null then. */
    state: Schema.Literals(['known', 'unknown']),
    /** When git or jj gave this status (epoch milliseconds); null while unknown. */
    checkedAt: Schema.NullOr(Schema.Int),
    status: Schema.NullOr(FolderStatus),
  }),
  error: FolderRefused,
})

export const folderCommit = defineOperation({
  id: 'folder.commit',
  kind: 'mutation',
  asksAs: 'commits the project folder',
  exposure: ['admin'],
  description: `Commits the changed files of a thread's project folder with a message, on its current branch (jj: the working copy's changes become a commit and the branch's bookmark moves onto it). \`files\` is the list \`folder.status\` showed the person: when the folder's changes differ from it, nothing is committed and the refusal says to look again. Refused during a conflict or a half-done git operation, and for a thread that has its own workspace. Requires \`confirm: true\`. ${mutates}`,
  input: Schema.Struct({
    thread: Thread,
    message: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(10_000)).annotate({ description: 'The commit message.' }),
    files: Schema.Array(Schema.String.check(Schema.isNonEmpty()))
      .check(Schema.isMinLength(1))
      .annotate({ description: 'Every changed file, as `folder.status` listed them: the commit takes exactly these.' }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: the commit becomes part of the project’s history.' }),
  }),
  output: Schema.Struct({
    /** The new commit's id. */
    commit: Schema.String,
    branch: Schema.NullOr(Schema.String),
    files: Schema.Array(Schema.String),
  }),
  error: FolderRefused,
})

export const folderPush = defineOperation({
  id: 'folder.push',
  kind: 'mutation',
  asksAs: 'publishes a branch',
  exposure: ['admin'],
  description: `Pushes the current branch of a thread's project folder to its upstream, or to \`origin\` under the same name on its first push (git sets it as the upstream). Never forced: a remote branch that moved elsewhere refuses, with the fetch to run first. Refused during a conflict or a half-done git operation, and for a thread that has its own workspace. Requires \`confirm: true\`. ${mutates}`,
  input: Schema.Struct({
    thread: Thread,
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: everyone with access to the remote sees what is pushed.' }),
  }),
  output: Schema.Struct({
    branch: Schema.String,
    /** `<remote>/<branch>` it now tracks. */
    upstream: Schema.String,
    /** What git or jj printed. */
    output: Schema.String,
  }),
  error: FolderRefused,
})

export const folderPullRequest = defineOperation({
  id: 'folder.pullRequest',
  kind: 'mutation',
  asksAs: 'opens a pull request',
  exposure: ['admin'],
  description: `Opens a pull request (GitHub, or a GitLab merge request) for the pushed branch of a thread's project folder, through the forge token this installation configures. The branch must be pushed with nothing left to push; a branch that already has an open pull request is refused with its address. The description defaults to the repository's pull request template. Requires \`confirm: true\`. ${mutates}`,
  input: Schema.Struct({
    thread: Thread,
    title: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(256)).annotate({ description: 'Pull request title.' }),
    body: Schema.optionalKey(Schema.String).annotate({
      description: 'Pull request description, markdown. Defaults to the repository pull request template on the branch, else empty.',
    }),
    base: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))).annotate({
      description: 'Branch the pull request merges into. Defaults to the remote’s default branch, else `main`.',
    }),
    confirm: Schema.Literal(true).annotate({
      description: 'Must be true: opening a pull request is visible to everyone with repository access and cannot be undone from here.',
    }),
  }),
  output: PullRequestSummary,
  error: FolderRefused,
})

export const folderOperations = [folderStatus, folderCommit, folderPush, folderPullRequest] as const
