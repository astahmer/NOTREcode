import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** What a failed `jj` command's stderr says went wrong, as far as its first error line tells. */
export const JjFailureCause = Schema.Literals(['immutable', 'missing-revision', 'conflicted-bookmark', 'stale-working-copy', 'other'])
export type JjFailureCause = typeof JjFailureCause.Type

/** A jj command failed; `stderr` is jj's message and `hint` says what to check. */
export class JjCommandFailed extends Schema.TaggedError<JjCommandFailed>()('JjCommandFailed', {
  command: Schema.String,
  /** `-1` when JJ never ran (spawn failure or timeout); otherwise its exit code. */
  exitCode: Schema.Int,
  stderr: Schema.String,
  hint: Schema.String,
  /** What `stderr` says went wrong (`explainJjStderr`), when jj ran and said so. */
  kind: Schema.optionalKey(JjFailureCause),
  /** jj's own first error line, which a page shows before `hint`. */
  message: Schema.optionalKey(Schema.String),
}) {}

/** A git command failed; `stderr` is git's message and `hint` says what to check. */
export class GitCommandFailed extends Schema.TaggedError<GitCommandFailed>()('GitCommandFailed', {
  command: Schema.String,
  /** `-1` when git never ran (spawn failure or timeout); otherwise its exit code. */
  exitCode: Schema.Int,
  stderr: Schema.String,
  hint: Schema.String,
}) {}

export class WorkspaceNotFound extends Schema.TaggedError<WorkspaceNotFound>()('WorkspaceNotFound', {
  thread: Schema.String,
  hint: Schema.String,
}) {}

/** A workspace is recorded but its directory is gone (deleted by hand, or the disk moved). */
export class WorkspaceMissingDirectory extends Schema.TaggedError<WorkspaceMissingDirectory>()('WorkspaceMissingDirectory', {
  thread: Schema.String,
  path: Schema.String,
  hint: Schema.String,
}) {}

export class WorkspaceStorageFailure extends Schema.TaggedError<WorkspaceStorageFailure>()('WorkspaceStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const ThreadId = Schema.String.annotate({ description: 'The thread this workspace is isolated for.' })
const Behind = Schema.optionalKey(Schema.Int)
const CommandError = Schema.Union([WorkspaceNotFound, WorkspaceMissingDirectory, WorkspaceStorageFailure, JjCommandFailed, GitCommandFailed])

export const workspacesChanges = defineOperation({
  id: 'workspaces.changes',
  kind: 'query',
  exposure: ['default'],
  description:
    "What a thread workspace holds, in figures: its name, the base it branched from, its bookmark (null when none or several), the revisions it has to land (non-empty ones above its base that the base does not already hold under a new commit id), how many the base gained since (`behind`, left out at 0; nothing is fetched), the files it changed against its base and whether any revision is conflicted. What the context column's Changes card shows. While another command holds jj for over a second, the figures come from the last recording and `late` says how old they can be. Read-only: it never changes the repository.",
  input: Schema.Struct({ thread: ThreadId }),
  output: Schema.Struct({
    workspace: Schema.String,
    base: Schema.String,
    branch: Schema.NullOr(Schema.String),
    /** Revisions above the base with a content change: what Land integrates. */
    ahead: Schema.Int,
    behind: Behind,
    /** Files changed against the base, working copy included. */
    files: Schema.Int,
    conflicted: Schema.Boolean,
    /**
     * Set when jj was too busy to record the folder in time, so the figures are from its last recording. `minutes`: how
     * old they can be, at most; null when this server has not read the folder fresh yet. `age`: the same in two words,
     * for a line that has room for no more.
     */
    late: Schema.optionalKey(Schema.Struct({ minutes: Schema.NullOr(Schema.Int), age: Schema.String })),
  }),
  error: CommandError,
})
