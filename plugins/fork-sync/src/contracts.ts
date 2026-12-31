import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export class ForkSyncFailed extends Schema.TaggedError<ForkSyncFailed>()('ForkSyncFailed', { message: Schema.String, hint: Schema.String }) {}

/**
 * What the checkout notrecode runs from is: a `fork` (its own remote plus an upstream one, GitHub's fork), a `clone` of
 * upstream itself, a `local` checkout with no remote, or `none` (a release or npm install, where the plugin is off).
 */
export const ForkKind = Schema.Literals(['fork', 'clone', 'local', 'none'])
export type ForkKind = typeof ForkKind.Type

export const ForkRemote = Schema.Struct({ name: Schema.String, url: Schema.String })
export type ForkRemote = typeof ForkRemote.Type

/** A Conventional Commit's kind as the changelog groups it; `security` wins over the type it was written with. */
export const ChangeKind = Schema.Literals(['security', 'feat', 'fix', 'perf', 'other'])
export type ChangeKind = typeof ChangeKind.Type

/** One revision upstream has and the fork does not, newest first. */
export const UpstreamRevision = Schema.Struct({
  commit: Schema.String,
  short: Schema.String,
  subject: Schema.String,
  author: Schema.String,
  /** Commit time, epoch milliseconds. */
  at: Schema.Int,
  kind: ChangeKind,
  /** A person using NOTREcode notices it (`feat`, `fix`, `perf`, `security`). */
  visible: Schema.Boolean,
})
export type UpstreamRevision = typeof UpstreamRevision.Type

/** Why a sync is worth it now: a release, a security fix, or enough user-visible changes. */
export const SyncReason = Schema.Struct({ kind: Schema.Literals(['release', 'security', 'changes']), text: Schema.String })
export type SyncReason = typeof SyncReason.Type

export const ForkStatus = Schema.Struct({
  kind: ForkKind,
  /** The checkout watched; `null` with `kind: none`. */
  checkout: Schema.NullOr(Schema.Struct({ directory: Schema.String, vcs: Schema.Literals(['git', 'jj']), head: Schema.String })),
  remotes: Schema.Array(ForkRemote),
  /** The upstream followed: `present` says whether the checkout already has it as a remote. */
  upstream: Schema.Struct({ remote: Schema.String, url: Schema.String, branch: Schema.String, present: Schema.Boolean }),
  /** Whether upstream's branch was ever fetched here: without it, ahead and behind are unknown, not zero. */
  fetched: Schema.Boolean,
  /** Revisions the fork has that upstream does not, and the reverse, as last fetched. */
  ahead: Schema.Int,
  behind: Schema.Int,
  /** Where the fork and upstream last met (short id). */
  base: Schema.NullOr(Schema.String),
  /** Release tags upstream has since that base, newest first. */
  releases: Schema.Array(Schema.String),
  /** What changed upstream since the base, newest first, at most 200; `behind` counts them all. */
  changes: Schema.Array(UpstreamRevision),
  userVisible: Schema.Int,
  /** Whether now is a good time to sync, and why. */
  due: Schema.Boolean,
  reasons: Schema.Array(SyncReason),
  /** The next step in the person's words when there is nothing to compare yet (no upstream remote, never fetched). */
  next: Schema.NullOr(Schema.String),
  /** The commands that sync by hand. */
  commands: Schema.Array(Schema.String),
})
export type ForkStatus = typeof ForkStatus.Type

export const SyncMethod = Schema.Literals(['up-to-date', 'fast-forward', 'merge', 'rebase'])
export type SyncMethod = typeof SyncMethod.Type

export const SyncPreview = Schema.Struct({
  /** `merge` for git (GitHub's Update branch), `rebase` for jj, `fast-forward` when the fork has nothing of its own. */
  method: SyncMethod,
  ahead: Schema.Int,
  behind: Schema.Int,
  /** Files upstream changed since the base, and whether the dependencies changed (`pnpm install` then runs). */
  files: Schema.Int,
  installs: Schema.Boolean,
  /** Files both sides changed in ways that do not merge: a sync with any refuses and these are what to resolve by hand. */
  conflicts: Schema.Array(Schema.String),
  /** Why the sync cannot run now, with what to do; `null` when it can. */
  blocked: Schema.NullOr(Schema.String),
  /** The commands the sync runs, in order. */
  plan: Schema.Array(Schema.String),
})
export type SyncPreview = typeof SyncPreview.Type

export const SyncDone = Schema.Struct({
  method: SyncMethod,
  /** The fork's revision before and after, short, and how many upstream revisions it took in. */
  from: Schema.String,
  to: Schema.String,
  count: Schema.Int,
  /** What finishes the sync: install the dependencies when they changed, then restart the server. */
  next: Schema.Array(Schema.String),
  status: ForkStatus,
})
export type SyncDone = typeof SyncDone.Type

export const forkStatus = defineOperation({
  id: 'fork.status',
  kind: 'query',
  description:
    'Whether the NOTREcode checkout this installation runs from is a fork, a clone of upstream or a local checkout; how far it is ahead of and behind upstream as last fetched; the releases and changes upstream landed since they met, grouped as a changelog; and whether now is a good time to sync (a release, a security fix, or enough changes a person can see). Never fetches. Changes nothing.',
  input: Schema.Struct({}),
  output: ForkStatus,
  error: ForkSyncFailed,
})

export const forkFetch = defineOperation({
  id: 'fork.fetch',
  kind: 'mutation',
  description:
    'Fetch upstream notrecode into the checkout (adding the upstream remote from the configured URL when it has none), then answer what `fork.status` answers. Touches only remote refs, never the working copy. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: ForkStatus,
  error: ForkSyncFailed,
})

export const forkPreview = defineOperation({
  id: 'fork.preview',
  kind: 'query',
  description:
    'What `fork.sync` would do, without doing it: merge (git) or rebase (jj) onto the fetched upstream branch, the files both sides changed that would conflict, whether the dependencies change, and the commands it would run. Changes nothing.',
  input: Schema.Struct({}),
  output: SyncPreview,
  error: ForkSyncFailed,
})

export const forkSync = defineOperation({
  id: 'fork.sync',
  kind: 'mutation',
  description:
    'Bring the fork up to date with the fetched upstream branch: a merge for a git checkout (a fast-forward when the fork has nothing of its own), a rebase of the working copy for a jj checkout. Refuses local edits and any conflict `fork.preview` finds, with the files and the commands to sync by hand. Pushes nothing and restarts nothing. Requires confirm: true. Only a person may sync; runs only when the person asked.',
  input: Schema.Struct({ confirm: Schema.Literal(true).annotate({ description: 'Must be true: the sync rewrites the checkout the server runs from.' }) }),
  output: SyncDone,
  error: ForkSyncFailed,
})

export const operations = [forkStatus, forkFetch, forkPreview, forkSync] as const
