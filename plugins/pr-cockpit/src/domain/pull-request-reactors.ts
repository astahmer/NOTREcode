import { Schema } from 'effect'
import { ReactionContent } from './pull-request-activity.ts'

export const ReactionReactors = Schema.Struct({
  content: ReactionContent,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  names: Schema.Array(Schema.NonEmptyString),
})
export type ReactionReactors = typeof ReactionReactors.Type

export const PullRequestReactors = Schema.Struct({
  reactions: Schema.Array(ReactionReactors),
})
export type PullRequestReactors = typeof PullRequestReactors.Type

export const reactionSignatureOf = (
  reactions: ReadonlyArray<{ readonly content: ReactionContent; readonly count: number; readonly viewerHasReacted: boolean }>,
): string =>
  reactions
    .toSorted((left, right) => left.content.localeCompare(right.content))
    .map(reaction => `${reaction.content}:${reaction.count}:${reaction.viewerHasReacted}`)
    .join('|')
