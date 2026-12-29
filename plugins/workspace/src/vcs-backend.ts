import type { Effect } from 'effect'
import type { GitCommandFailed, JjCommandFailed, Revision, WorkspaceIoFailure, WorkspacePathChange, WorkspaceRevisionMissing } from './contracts.ts'
import type { VcsFileChange } from './vcs-contracts.ts'

/** A backend call's failures: the VCS's own command error, plus a working copy with no revision to record. */
type VcsBackendError = JjCommandFailed | GitCommandFailed

/** The repository a backend call reads: its worktree, and the base its work is measured against. */
interface VcsRepository {
  /** Absolute path of the worktree or jj workspace. */
  readonly cwd: string
  /** The revision or branch the workspace branched from. */
  readonly base: string
}

/** One revision a snapshot recorded: its change id (git's is its commit id) and the description it was given. */
interface VcsSnapshot {
  readonly changeId: string
  readonly description: string
}

/** A working copy against its base: its own revisions above it (newest first), and how many `base` holds that it does not. */
export interface RevisionsAgainstBase {
  readonly revisions: ReadonlyArray<Revision>
  readonly behind: number
}

/**
 * The VCS verbs a thread workspace runs over one repository, whichever VCS it is. `jj.ts` and `git.ts` each implement this
 * seam in their own file, so a caller reads a status, a patch, a log, a snapshot, the changed paths or the tracked paths
 * without asking which VCS the repository is.
 *
 * A workspace's lifecycle stays with its own backend: creating a jj workspace, rebasing onto a base bookmark and stacking
 * threads have no git counterpart (a git thread gets a worktree on a branch), so those keep their per-VCS code and only
 * the read-and-record half both backends genuinely share lives here.
 */
export interface VcsBackend {
  readonly vcs: 'jj' | 'git'
  /** The working copy in the VCS's own words: one line per path and its summary line. */
  readonly status: (repo: VcsRepository) => Effect.Effect<string, VcsBackendError>
  /** The working copy against `base`, untracked files included, as a `--git` patch. */
  readonly diff: (repo: VcsRepository) => Effect.Effect<string, VcsBackendError>
  /** One revision's change against its parent, as a `--git` patch (the Review panel's per-revision diff). */
  readonly revisionDiff: (repo: { readonly cwd: string }, revision: string) => Effect.Effect<string, VcsBackendError>
  /** Records the working copy as one revision; `null` when there was nothing to record. */
  readonly snapshot: (options: { readonly cwd: string; readonly message: string }) => Effect.Effect<VcsSnapshot, VcsBackendError | WorkspaceRevisionMissing>
  /** The revisions above `base`, newest first, and how many `base` gained since: what the clone knows, never a fetch. */
  readonly log: (repo: VcsRepository, options?: { readonly ignoreWorkingCopy?: boolean }) => Effect.Effect<RevisionsAgainstBase, VcsBackendError>
  /**
   * The change ids among `revisions` that `base` already holds under a new commit id with the same change (`log` still
   * lists them): `makeLandedCopies`' rule.
   */
  readonly landedCopies: (repo: VcsRepository, revisions: ReadonlyArray<Revision>) => Effect.Effect<ReadonlySet<string>, VcsBackendError>
  /**
   * Whether every path the work above `base` changed already reads the same at `base`: work a land queue rewrote or
   * squashed into the base is no longer pending, though `log` still lists it. False whenever that cannot be shown.
   */
  readonly reachedBase: (repo: VcsRepository, options?: { readonly ignoreWorkingCopy?: boolean }) => Effect.Effect<boolean, VcsBackendError>
  /** The working copy's own identity: its change id and its commit id. */
  readonly revision: (repo: { readonly cwd: string }) => Effect.Effect<{ readonly changeId: string; readonly commitId: string }, VcsBackendError>
  /**
   * What changed since the working copy left `base` (its fork point), working copy and untracked files included, as a
   * display list. `at` counts at that commit instead, so a caller that keeps the answer knows which work it belongs to;
   * git, whose edits are in no commit, has none to pass.
   */
  readonly changedFiles: (
    repo: VcsRepository,
    options?: { readonly ignoreWorkingCopy?: boolean; readonly at?: string | undefined },
  ) => Effect.Effect<ReadonlyArray<VcsFileChange>, VcsBackendError>
  /** The same change exactly as the VCS names it: a rename keeps both endpoints. */
  readonly exactChangedFiles: (repo: { readonly cwd: string }, from: string) => Effect.Effect<ReadonlyArray<WorkspacePathChange>, VcsBackendError>
  /** Every tracked path in the repository and the root they are relative to; a listing the output bound cut short is a refusal. */
  readonly trackedFiles: (repo: {
    readonly project: string
  }) => Effect.Effect<{ readonly root: string; readonly tracked: ReadonlySet<string> }, VcsBackendError | WorkspaceIoFailure>
}

/**
 * The line a bounded command output leads with once it printed more than its bound (`… (N bytes dropped)`). A tracked-file
 * listing that carries it is not a list of every tracked path, so nothing may read it as "the rest are untracked".
 */
export const truncatedListing = '… ('
