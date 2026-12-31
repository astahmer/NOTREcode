import { defineOperation } from '@notrecode/kernel/operation'
import { PullRequestChecks, PullRequestRow } from '@notrecode/workspace/repository-pull-request-contracts'
import { Schema } from 'effect'

/** Which part of a project's overview a read answers. */
export const SummaryPart = Schema.Literals(['threads', 'reviews', 'pullRequests', 'history', 'checks'])
export type SummaryPart = typeof SummaryPart.Type

const ProjectPath = Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
  description: 'Absolute path of a project folder on the server.',
})

const ThreadState = Schema.Literals(['idle', 'working', 'waiting', 'failed'])

const ThreadItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: ThreadState,
})

const ThreadsPartValue = Schema.TaggedStruct('Threads', {
  working: Schema.Int,
  waiting: Schema.Int,
  failed: Schema.Int,
  /** Ids of every thread waiting on a person, so a view can drop the ones a review line already names. */
  waitingIds: Schema.Array(Schema.String),
  /**
   * Up to three threads per state that a view can need (waiting, failed, working; attention first), so a view that
   * drops the ones a review line already names still sees the ones left; a title is empty when titles cannot be read.
   */
  items: Schema.Array(ThreadItem).check(Schema.isMaxLength(9)),
})
export type ThreadsPart = typeof ThreadsPartValue.Type

const NewestReview = Schema.Struct({
  reviewId: Schema.String,
  threadId: Schema.String,
  title: Schema.String,
  files: Schema.Int,
  /** Commit ids the review thread's workspace sits at; empty when no workspace source tells. */
  commits: Schema.Array(Schema.String),
})

const ReviewsPartValue = Schema.TaggedStruct('Reviews', {
  waiting: Schema.Int,
  newest: Schema.NullOr(NewestReview),
  /** True when the read filled its page, so more reviews may wait than `waiting` counts. */
  capped: Schema.Boolean,
  /** Ids of every thread with a pending review read, so a waiting-thread line can leave those out. */
  threadIds: Schema.Array(Schema.String),
})
export type ReviewsPart = typeof ReviewsPartValue.Type

const PullRequestsPartValue = Schema.TaggedStruct('PullRequests', {
  open: Schema.Int,
  failing: Schema.Int,
  newest: Schema.Array(PullRequestRow).check(Schema.isMaxLength(3)),
  /** The read filled its page: `open` and `failing` count that page, and there may be more. */
  capped: Schema.Boolean,
})
export type PullRequestsPart = typeof PullRequestsPartValue.Type

const LastRevision = Schema.Struct({
  commitId: Schema.String,
  shortId: Schema.String,
  description: Schema.String,
  at: Schema.Int,
  author: Schema.String,
  /** Bookmarks on the revision, so a pull request on an open branch can be told by its head. */
  bookmarks: Schema.Array(Schema.String),
})

const HistoryPartValue = Schema.TaggedStruct('History', {
  last: Schema.NullOr(LastRevision),
  fetchedAt: Schema.NullOr(Schema.Int),
})
export type HistoryPart = typeof HistoryPartValue.Type

const UnknownReason = Schema.Literals(['off', 'denied', 'failed', 'noToken', 'notRepository', 'noRemote'])

export const UnknownPartValue = Schema.TaggedStruct('Unknown', {
  reason: UnknownReason,
  message: Schema.String,
  hint: Schema.String,
})
export type UnknownPart = typeof UnknownPartValue.Type

/** One pull request's checks facts, enough for an Overview to match a revision by commit or open head bookmark. */
const CheckRow = Schema.Struct({
  headCommit: Schema.NullOr(Schema.String),
  mergeCommit: Schema.NullOr(Schema.String),
  head: Schema.String,
  /** True when the pull request is open (a closed or merged one matches by commit alone). */
  open: Schema.Boolean,
  checks: PullRequestChecks,
})
export type CheckRow = typeof CheckRow.Type

const ChecksPartValue = Schema.TaggedStruct('Checks', {
  rows: Schema.Array(CheckRow),
})
export type ChecksPart = typeof ChecksPartValue.Type

export const PartValue = Schema.Union([ThreadsPartValue, ReviewsPartValue, PullRequestsPartValue, HistoryPartValue, ChecksPartValue, UnknownPartValue])
export type PartValue = typeof PartValue.Type

export const projectsSummary = defineOperation({
  id: 'projects.summary',
  kind: 'query',
  exposure: ['admin'],
  description:
    "One part of a project's overview for up to 50 projects in one call: `threads` counts working, waiting and failed threads and names up to three per state that need attention; `reviews` counts the pending reviews waiting for a decision, names the newest with its thread's commits and says when the read was capped; `pullRequests` counts open pull requests and failing checks, carries the newest three and says when the read was capped; `history` gives the last revision with its bookmarks and when the repository last fetched; `checks` lists each pull request's commit, head bookmark, open flag and checks rollup so the overview can match a revision. A source whose plugin is off, whose operation the caller's grant lacks, or that fails answers Unknown with the reason and the next step, never zero; one project's failure never fails the answer. Read-only.",
  input: Schema.Struct({
    part: SummaryPart.annotate({ description: 'Which part to read for every project.' }),
    projects: Schema.Array(ProjectPath)
      .check(Schema.isMinLength(1), Schema.isMaxLength(50))
      .annotate({ description: 'Project folder paths to summarise, answered in the order given (1 to 50).' }),
  }),
  output: Schema.Struct({
    part: SummaryPart,
    rows: Schema.Array(
      Schema.Struct({
        project: ProjectPath,
        value: PartValue,
      }),
    ),
  }),
})
