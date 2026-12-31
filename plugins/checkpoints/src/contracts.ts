import { defineOperation } from '@notrecode/kernel/operation'
import { ThreadNotFound, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const mutates = 'Mutates the workspace or creates a thread: runs only when the person asked for this change.'

/**
 * `jj`: the checkpoint records JJ metadata only (operation, change and commit id); JJ keeps the file contents.
 * `repos`: the thread workspace spans several repositories (or one git repository): each member's commit id is recorded
 * per repository, and a rewind restores all of them in one action.
 * `blobs`: content-addressed file snapshots in SQLite, for a project without a workspace.
 */
const CheckpointKind = Schema.Literals(['jj', 'repos', 'blobs'])

/** One repository's state in a checkpoint: what a file rewind restores, per member repository. */
export const CheckpointRepo = Schema.Struct({
  name: Schema.String,
  project: Schema.String,
  workspacePath: Schema.String,
  vcs: Schema.Literals(['jj', 'git']),
  /** `jj op log` id; null for git, which has no operation log. */
  operationId: Schema.NullOr(Schema.String),
  /** The working-copy change id (jj) or the commit hash (git), for naming the revision. */
  changeId: Schema.NullOr(Schema.String),
  /** The immutable commit id `checkpoints.rewind` restores from. */
  commitId: Schema.NullOr(Schema.String),
})
export type CheckpointRepo = typeof CheckpointRepo.Type

/** One per-turn safety net: what the thread and its workspace looked like when a turn started. */
export const Checkpoint = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  /** Seq of the last message in the thread before the turn: a conversation rewind forks the thread at this point. */
  messageSeq: Count,
  /** The `agent.turn` run whose start recorded this checkpoint; null for a manual `checkpoints.create`. */
  runId: Schema.NullOr(Schema.String),
  kind: CheckpointKind,
  /** The project repository the workspace belongs to (`null` for the blob fallback). */
  project: Schema.NullOr(Schema.String),
  /** Absolute path of the directory the checkpoint covers. */
  workspacePath: Schema.NullOr(Schema.String),
  /** `jj op log -n1 --no-graph -T id` in the workspace at capture time. */
  jjOperationId: Schema.NullOr(Schema.String),
  /** The working-copy change id at capture time. Stable across rewrites, so the UI can still name the revision. */
  jjChangeId: Schema.NullOr(Schema.String),
  /** The immutable working-copy commit id at capture time: what `checkpoints.rewind` restores file content from. */
  jjCommitId: Schema.NullOr(Schema.String),
  /** The member repositories of a workspace that spans several (or one git repository); empty for a single JJ workspace. */
  repos: Schema.Array(CheckpointRepo),
  /** Files covered by the checkpoint: 0 for a JJ or repos checkpoint (its content lives in the repository). */
  fileCount: Count,
  /** Bytes covered by the checkpoint: 0 for a JJ checkpoint. */
  byteCount: Count,
  /** The capture hit a limit and left files out; a file rewind of such a checkpoint is refused rather than lossy. */
  truncated: Schema.Boolean,
  label: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
})
export type Checkpoint = typeof Checkpoint.Type

export const FileChange = Schema.Struct({
  path: Schema.String,
  change: Schema.Literals(['added', 'modified', 'removed']),
})
export type FileChange = typeof FileChange.Type

/** One file of a `checkpoints.diff`: how it changed and, from the unified patch, its line counts. */
export const DiffFile = Schema.Struct({
  path: Schema.String,
  change: Schema.Literals(['added', 'modified', 'removed']),
  /** Lines the patch adds; null when it has no section for this file (a binary file, a file too large to line-diff, or a patch cut before it). */
  additions: Schema.NullOr(Count),
  /** Lines the patch removes; null under the same conditions as `additions`. */
  deletions: Schema.NullOr(Count),
})
export type DiffFile = typeof DiffFile.Type

export class CheckpointNotFound extends Schema.TaggedError<CheckpointNotFound>()('CheckpointNotFound', {
  checkpointId: Schema.String,
  hint: Schema.String,
}) {}

/** `checkpoints.diff` got no baseline, two baselines, or a `since` naming neither or both of message and turn. */
export class CheckpointDiffInvalid extends Schema.TaggedError<CheckpointDiffInvalid>()('CheckpointDiffInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Nothing was checkpointed at or before the message or turn asked for. */
export class CheckpointSinceUnavailable extends Schema.TaggedError<CheckpointSinceUnavailable>()('CheckpointSinceUnavailable', {
  /** Which kind of reference could not be resolved. */
  since: Schema.Literals(['message', 'turn']),
  /** The message id or run id that was given. */
  reference: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `files` and `conversation` are both false: there is nothing to undo. */
export class CheckpointNothingToRewind extends Schema.TaggedError<CheckpointNothingToRewind>()('CheckpointNothingToRewind', {
  checkpointId: Schema.String,
  hint: Schema.String,
}) {}

/** A blob checkpoint hit a limit, so restoring it would delete files it never recorded. */
export class CheckpointTreeTruncated extends Schema.TaggedError<CheckpointTreeTruncated>()('CheckpointTreeTruncated', {
  checkpointId: Schema.String,
  hint: Schema.String,
}) {}

/** The checkpoint names no usable workspace: no JJ workspace, and no `workspace.root` to snapshot. */
export class CheckpointWorkspaceUnavailable extends Schema.TaggedError<CheckpointWorkspaceUnavailable>()('CheckpointWorkspaceUnavailable', {
  threadId: Schema.String,
  hint: Schema.String,
}) {}

/** A `jj` command failed; `stderr` is JJ's message and `hint` says what to check. */
export class CheckpointRepoFailed extends Schema.TaggedError<CheckpointRepoFailed>()('CheckpointRepoFailed', {
  command: Schema.String,
  exitCode: Schema.Int,
  stderr: Schema.String,
  hint: Schema.String,
}) {}

/** A file could not be read or written during a fallback snapshot or restore. */
export class CheckpointIoFailure extends Schema.TaggedError<CheckpointIoFailure>()('CheckpointIoFailure', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class CheckpointStorageFailure extends Schema.TaggedError<CheckpointStorageFailure>()('CheckpointStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** No plugin contributes `threads.fork`, so the conversation half of a rewind cannot run. */
export class CheckpointForkUnavailable extends Schema.TaggedError<CheckpointForkUnavailable>()('CheckpointForkUnavailable', {
  threadId: Schema.String,
  hint: Schema.String,
}) {}

/** `threads.fork` failed or returned a shape this plugin does not understand. */
export class CheckpointForkFailed extends Schema.TaggedError<CheckpointForkFailed>()('CheckpointForkFailed', {
  threadId: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

const CaptureError = Schema.Union([
  CheckpointWorkspaceUnavailable,
  CheckpointRepoFailed,
  CheckpointIoFailure,
  CheckpointStorageFailure,
  ThreadNotFound,
  ThreadsStorageFailure,
])

const RewindError = Schema.Union([
  CheckpointNotFound,
  CheckpointNothingToRewind,
  CheckpointTreeTruncated,
  CheckpointWorkspaceUnavailable,
  CheckpointRepoFailed,
  CheckpointIoFailure,
  CheckpointStorageFailure,
  CheckpointForkUnavailable,
  CheckpointForkFailed,
  ThreadNotFound,
  ThreadsStorageFailure,
])

const DiffError = Schema.Union([
  CheckpointDiffInvalid,
  CheckpointSinceUnavailable,
  CheckpointNotFound,
  CheckpointStorageFailure,
  CheckpointWorkspaceUnavailable,
  CheckpointRepoFailed,
  CheckpointIoFailure,
  ThreadNotFound,
  ThreadsStorageFailure,
])

const CheckpointId = Schema.String.annotate({ description: 'A checkpoint id from checkpoints.list or checkpoints.create.' })
const ThreadId = Schema.String.annotate({ description: 'The thread the checkpoint belongs to.' })

export const checkpointsCreate = defineOperation({
  id: 'checkpoints.create',
  kind: 'mutation',
  description: `Records a manual checkpoint of a thread: the last message seq and the workspace it runs in (JJ metadata when the thread has a JJ workspace, one commit id per repository when it spans several, a bounded content-addressed file snapshot otherwise). Turns record one at their start; this is the explicit save point. Reads the project tree: runs only when the person asked. ${mutates}`,
  input: Schema.Struct({ threadId: ThreadId, label: Schema.optionalKey(Schema.String) }),
  output: Checkpoint,
  error: CaptureError,
})

export const checkpointsList = defineOperation({
  id: 'checkpoints.list',
  kind: 'query',
  exposure: ['ui'],
  description: "A thread's checkpoints, newest first: the rewind points the thread can return to.",
  input: Schema.Struct({ threadId: ThreadId, limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))) }),
  output: Schema.Array(Checkpoint),
  error: CheckpointStorageFailure,
})

export const CheckpointDiffResult = Schema.Struct({
  checkpointId: Schema.String,
  threadId: Schema.String,
  /** Seq of the baseline checkpoint's last message. */
  messageSeq: Count,
  /** Files whose content differs from the checkpoint, with how they changed and their line counts. */
  files: Schema.Array(DiffFile),
  /** More files changed than one page reports (500); narrow the work or rewind. */
  truncated: Schema.Boolean,
  /** The unified (`--git`) patch from the baseline to now, cut at a file boundary past `maxBytes`; a blob checkpoint diffs its recorded blobs against the files now. */
  patch: Schema.String,
  /** The patch hit the byte bound, a file was too large to line-diff, or the runner's output bound; the files past it carry no patch section. */
  patchTruncated: Schema.Boolean,
  conversation: Schema.Struct({
    /** Messages posted after the checkpoint, capped at 500; `truncated` says more exist. */
    newMessages: Count,
    /** The thread's newest seq, or null when nothing arrived after the checkpoint. */
    latestSeq: Schema.NullOr(Count),
    truncated: Schema.Boolean,
  }),
})
export type CheckpointDiffResult = typeof CheckpointDiffResult.Type

/** The baseline of a diff: the checkpoint taken at or before one message, or at the start of one agent turn. */
const DiffSince = Schema.Struct({
  /** A message id in `threadId`: resolves to the checkpoint taken at or before its seq (the turn it started). */
  message: Schema.optionalKey(Schema.String).annotate({
    description: 'Message id: start from the checkpoint taken at or before its seq (the turn it started). Needs threadId.',
  }),
  /** An `agent.turn` run id: resolves to the checkpoint recorded at its start. */
  turn: Schema.optionalKey(Schema.String).annotate({ description: 'agent.turn run id: start from the checkpoint recorded at its start.' }),
}).annotate({ description: 'Exactly one of message or turn.' })

export const checkpointsDiff = defineOperation({
  id: 'checkpoints.diff',
  kind: 'query',
  exposure: ['ui'],
  description:
    'What changed since a checkpoint, a message or an agent turn: the changed files with line counts, the bounded unified patch, and the messages posted after it. `since` resolves to the checkpoint taken at or before that message (the turn it started) or turn; `maxBytes` bounds the patch. Read-only.',
  input: Schema.Struct({
    checkpointId: Schema.optionalKey(CheckpointId),
    /** The thread a `since.message` belongs to; required with `since.message` (the CLI falls back to NOTRE_THREAD_ID). */
    threadId: Schema.optionalKey(ThreadId),
    since: Schema.optionalKey(DiffSince),
    maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 5_000_000 }))).annotate({
      description: 'Bound of the returned patch in bytes; default 60000. The jj/git runner keeps at most 64 KiB of output.',
    }),
  }),
  output: CheckpointDiffResult,
  error: DiffError,
})

/** One repository's file rewind inside a multi-repo workspace. */
export const RepoRewind = Schema.Struct({
  name: Schema.String,
  restored: Count,
  removed: Count,
  conflicted: Schema.Boolean,
})

export const FileRewind = Schema.Struct({
  threadId: Schema.String,
  kind: CheckpointKind,
  workspacePath: Schema.String,
  /** Files whose content was restored (modified since the checkpoint, or deleted after it). */
  restored: Count,
  /** Files that appeared after the checkpoint and were removed. */
  removed: Count,
  /** JJ (or git) reports the working copy conflicted after the restore; resolve it with `jj st` / `git status`. */
  conflicted: Schema.Boolean,
  /** Per member repository of a `repos` checkpoint; empty otherwise. */
  repos: Schema.Array(RepoRewind),
})

export type FileRewind = typeof FileRewind.Type

export const ConversationRewind = Schema.Struct({
  sourceThreadId: Schema.String,
  /** The new thread created by `threads.fork`; the source thread keeps every message. */
  threadId: Schema.String,
  /** The fork holds the source's messages with seq <= this. */
  messageSeq: Count,
})

export type ConversationRewind = typeof ConversationRewind.Type

export const RewindResult = Schema.Struct({
  checkpointId: Schema.String,
  files: Schema.NullOr(FileRewind),
  conversation: Schema.NullOr(ConversationRewind),
})
export type RewindResult = typeof RewindResult.Type

export const checkpointsRewind = defineOperation({
  id: 'checkpoints.rewind',
  kind: 'mutation',
  asksAs: 'goes back to a checkpoint',
  exposure: ['admin'],
  description: `Returns a thread to a checkpoint. \`files\` restores the workspace (JJ: the working copy to the recorded commit; several repositories: every member in one call; fallback: writes the recorded blobs back and removes files added later); \`conversation\` forks the thread at the checkpoint's message seq (needs \`threads.fork\`), the source thread keeps its history. Requires \`confirm: true\`; nothing is deleted without it. ${mutates}`,
  input: Schema.Struct({
    checkpointId: CheckpointId,
    files: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Restore the workspace. Default false.' }),
    conversation: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Fork the thread at the checkpoint. Default false.' }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: a rewind deletes the files and messages written after the checkpoint.' }),
    /** Title of the forked thread; defaults to `Rewind: <source title>`. */
    newThreadTitle: Schema.optionalKey(Schema.String),
  }),
  output: RewindResult,
  error: RewindError,
})

export const checkpointOperations = [checkpointsCreate, checkpointsList, checkpointsDiff, checkpointsRewind] as const
