import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { DiffFile, ReviewsFailure } from './contracts.ts'

/**
 * A thread's whole change set (`reviews.threadDiff`, `reviews.markViewed`): schemas and operations of their own, so the
 * page's thread panel — which imports `./contracts.ts` for `Review` — does not carry them; the Review panel's lazy island
 * (`plugins/reviews/src/ui/review.ts`) and the screens that read them load this module instead.
 */

/** Totals over a thread's change set: file count and added, removed and binary lines. */
const ThreadDiffStats = Schema.Struct({
  files: Schema.Int,
  additions: Schema.Int,
  deletions: Schema.Int,
  binary: Schema.Int,
})

/** One repository of a multi-repo thread workspace that holds changes. */
const ThreadDiffRepo = Schema.Struct({ name: Schema.String, base: Schema.String })

/**
 * One file of a thread's change set, with what a reviewer's Viewed mark needs: `hunkHash` is the hash of the file's
 * hunks, and `viewed` is true while the mark was set on this same hash. A later change of the file's diff is a new
 * hash, so it reads as not viewed again (GitHub's Viewed checkbox; dshfiles `diff-viewed`).
 */
const ThreadDiffFile = Schema.Struct({
  ...DiffFile.fields,
  hunkHash: Schema.String,
  viewed: Schema.Boolean,
})
type ThreadDiffFile = typeof ThreadDiffFile.Type

/** A thread's whole change set against the base its workspace branched from, grouped by file. */
export const ThreadDiff = Schema.Struct({
  threadId: Schema.String,
  /** The revision the workspace branched from; empty when the thread has none yet. */
  base: Schema.String,
  /** `jj`: the workspace against its base; `none`: no workspace yet (see `note`). */
  source: Schema.Literals(['jj', 'none']),
  files: Schema.Array(ThreadDiffFile),
  stats: ThreadDiffStats,
  /** One entry per member repository of a multi-repo workspace; empty for a single-repo project. */
  repos: Schema.Array(ThreadDiffRepo),
  truncated: Schema.Boolean,
  /** The revision this change set compares against its parent, when `revision` named one instead of the base. */
  revision: Schema.optionalKey(Schema.String),
  /** Why `source` is `none`: what to run to get a workspace, or that workspace is not loaded. */
  note: Schema.NullOr(Schema.String),
})
export type ThreadDiff = typeof ThreadDiff.Type

export const reviewsThreadDiff = defineOperation({
  id: 'reviews.threadDiff',
  kind: 'query',
  callsOthersById: ['workspaces.diff'],
  exposure: ['ui'],
  description:
    "A thread's whole changes against the base its workspace branched from, or one revision against its parent with `revision`: every file with its hunks, added and removed lines, renames and binary markers, and the totals. Read-only. A patch over `maxBytes` (default 60000) is cut at a file boundary and `truncated` is true.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'The thread whose workspace is reviewed.' }),
    revision: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'One revision (change id or commit id) to compare against its parent, instead of the thread’s whole changes against the base.',
    }),
    maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 5_000_000 }))),
  }),
  output: ThreadDiff,
  error: ReviewsFailure,
})

/** One file's Viewed mark as stored: the version of its change it was set on. */
const ViewedMark = Schema.Struct({ path: Schema.String, hunkHash: Schema.String, viewed: Schema.Boolean })
type ViewedMark = typeof ViewedMark.Type

export const reviewsMarkViewed = defineOperation({
  id: 'reviews.markViewed',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Marks files of a thread's changes as viewed (or not, with `viewed: false`) keyed by the hash of each file's hunks as `reviews.threadDiff` showed them (`hunkHash`). A file the agent changes again reads as not viewed. Runs only when the person asked.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'The thread whose changes are reviewed.' }),
    files: Schema.Array(
      Schema.Struct({
        path: Schema.NonEmptyString.annotate({ description: 'The file path as `reviews.threadDiff` lists it.' }),
        hunkHash: Schema.NonEmptyString.annotate({ description: "The file's `hunkHash` from `reviews.threadDiff`: the hash of the hunks being marked." }),
      }),
    )
      .check(Schema.isMinLength(1), Schema.isMaxLength(5_000))
      .annotate({ description: 'The files to mark, each with the version it was read at.' }),
    viewed: Schema.Boolean.annotate({ description: 'true marks the files viewed; false clears their marks.' }),
  }),
  output: Schema.Array(ViewedMark),
  error: ReviewsFailure,
})

/** The operations of a thread's change set, registered by `reviewsPlugin` next to the review ones. */
export const threadDiffOperations = [reviewsThreadDiff, reviewsMarkViewed]
