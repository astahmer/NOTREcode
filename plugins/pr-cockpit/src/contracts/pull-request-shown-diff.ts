import { Schema } from 'effect'
import { CommitSha } from '../domain/pull-request-commits.ts'

export const PullRequestShownDiff = Schema.TaggedUnion({
  AllChanges: { headSha: Schema.NullOr(CommitSha) },
  OneCommit: { sha: CommitSha, parentSha: Schema.NullOr(CommitSha) },
})
export type PullRequestShownDiff = typeof PullRequestShownDiff.Type
