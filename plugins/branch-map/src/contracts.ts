import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Where each agent's branch stands, ordered by how much it needs the person: waiting on a question, conflicted, in the
 * landing queue, an agent working on it (the live states), then idle and landed (parked).
 */
export const BranchState = Schema.Literals(['question', 'conflict', 'landing', 'working', 'idle', 'landed'])
export type BranchState = typeof BranchState.Type

export const liveStates: ReadonlySet<BranchState> = new Set(['question', 'conflict', 'landing', 'working'])

/** Lower needs the person sooner: the order of `BranchState`. */
export const stateRank = (state: BranchState): number => BranchState.literals.indexOf(state)

/** One revision of a branch that main does not hold yet, newest first. */
export const BranchRevision = Schema.Struct({
  changeId: Schema.String,
  /** The shortest unique change-id prefix, what a person types. */
  uniquePrefix: Schema.String,
  commitId: Schema.String,
  /** The description's first line; empty when it has none. */
  title: Schema.String,
  /** Author time, epoch ms. */
  at: Schema.Number,
  conflict: Schema.Boolean,
  empty: Schema.Boolean,
})
export type BranchRevision = typeof BranchRevision.Type

const BranchThread = Schema.Struct({ id: Schema.String, title: Schema.String })

export const Branch = Schema.Struct({
  /** The tip revision's change id: stable while the agent amends, unique in the map. */
  id: Schema.String,
  /** The local bookmark at the tip, else the workspace's name or its thread's title. */
  name: Schema.String,
  kind: Schema.Literals(['bookmark', 'workspace']),
  /** The branch this one is stacked on; `null` when it leaves main. */
  parent: Schema.NullOr(Schema.String),
  /** When it left its parent (its oldest revision's time) and its newest revision's time, epoch ms. */
  forkAt: Schema.Number,
  tipAt: Schema.Number,
  state: BranchState,
  /** The agent's conversation whose workspace this branch is; `null` for a bookmark no thread holds. */
  thread: Schema.NullOr(BranchThread),
  /** The open question the agent waits on the person for; `null` when none. */
  question: Schema.NullOr(Schema.String),
  revisions: Schema.Array(BranchRevision),
})
export type Branch = typeof Branch.Type

/**
 * One source the map is read from, and whether it answered. `unavailable` means the plugin that owns it is off or failed:
 * the states it decides are unknown, never "none" (unknown is not absent).
 */
export const BranchSource = Schema.Struct({
  source: Schema.Literals(['vcs', 'runs', 'questions', 'landing']),
  state: Schema.Literals(['ok', 'unavailable']),
  message: Schema.NullOr(Schema.String),
})
export type BranchSource = typeof BranchSource.Type

/** Where the local trunk stands against its remote: the revisions local main holds that the remote does not, and the reverse. */
export const TrunkSync = Schema.Struct({
  /** The remote trunk's name (`main@origin`). */
  remote: Schema.String,
  ahead: Schema.Int,
  behind: Schema.Int,
  /** When local main's head was written (epoch ms), so the map puts it on main; `null` when the read did not list it. */
  at: Schema.NullOr(Schema.Number),
  /** The same for the remote trunk's head. */
  remoteAt: Schema.NullOr(Schema.Number),
})
export type TrunkSync = typeof TrunkSync.Type

export const BranchMapSnapshot = Schema.Struct({
  root: Schema.String,
  /** The trunk's bookmark (`main`). */
  trunk: Schema.String,
  /** The commit a branch's changes are counted from, the remote trunk's head first; `null` when the read lists neither. */
  trunkCommit: Schema.NullOr(Schema.String),
  /** `null` when the repository has no remote trunk or the count did not answer: unknown, never "in sync". */
  trunkSync: Schema.NullOr(TrunkSync),
  branches: Schema.Array(Branch),
  sources: Schema.Array(BranchSource),
  /** More revisions than one read lists: the oldest branches may be cut. */
  truncated: Schema.Boolean,
  /** Parked branches whose newest revision is older than the window were left out. */
  windowDays: Schema.Int,
  readAt: Schema.Number,
})
export type BranchMapSnapshot = typeof BranchMapSnapshot.Type

export class BranchMapUnavailable extends Schema.TaggedError<BranchMapUnavailable>()('BranchMapUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const branchMapRead = defineOperation({
  id: 'branchMap.read',
  kind: 'query',
  description:
    "Every agent's branch in a jj repository as one map: each branch's bookmark or workspace, the branch it is stacked on, its revisions main does not hold yet, its thread, and its state — waiting on a question, conflicted, landing, working, idle or landed — from `vcs.log`, `runs.list`, `questions.list` and `landing.queue`. A source that did not answer is reported, never read as empty. It shows recorded revisions: an edit appears once any jj command records it, and the read itself records nothing. Read-only.",
  input: Schema.Struct({
    root: Schema.optionalKey(Schema.String).annotate({ description: 'A project folder; defaults to the thread’s project, else the server’s.' }),
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'Read the branches of this thread’s project.' }),
    windowDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 90 }))).annotate({
      description: 'Leave out inactive branches untouched for longer than this many days; the configured window (14) by default.',
    }),
  }),
  output: BranchMapSnapshot,
  error: BranchMapUnavailable,
})

/** How many branches stand in each live state, and how many are parked: the Branch map card's one glance. */
export const BranchMapCounts = Schema.Struct({
  root: Schema.String,
  question: Schema.Int,
  conflict: Schema.Int,
  landing: Schema.Int,
  working: Schema.Int,
  live: Schema.Int,
  parked: Schema.Int,
  /** The states that hold a branch, the one that needs the person soonest first, parked last: the card's rows. */
  states: Schema.Array(Schema.Struct({ label: Schema.String, mark: Schema.Literals(['waiting', 'failed', 'running', 'idle']), branches: Schema.Int })),
  readAt: Schema.Number,
})
export type BranchMapCounts = typeof BranchMapCounts.Type

export const branchMapCounts = defineOperation({
  id: 'branchMap.counts',
  kind: 'query',
  description:
    'How many branches on the Branch map wait on a question, are conflicted, landing or worked on, and how many are inactive. Answers from the last read for 30 seconds and reads again behind it. An edit counts once any jj command records it. Read-only.',
  input: Schema.Struct({
    root: Schema.optionalKey(Schema.String).annotate({ description: 'A project folder; defaults to the thread’s project, else the server’s.' }),
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'Count the branches of this thread’s project.' }),
  }),
  output: BranchMapCounts,
  error: BranchMapUnavailable,
})
