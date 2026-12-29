import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { COMPLETION_SEARCH_MAX_LENGTH, CompletionKind, WritingCompletion } from '../domain/writing-completion.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const WritingCompletionInput = Schema.Struct({
  pullRequest: PullRequestTarget,
  kind: CompletionKind,
  search: Schema.String.check(Schema.isMaxLength(COMPLETION_SEARCH_MAX_LENGTH)),
})
export type WritingCompletionInput = typeof WritingCompletionInput.Type

export const WritingCompletionOutput = Schema.TaggedUnion({
  Found: { completion: WritingCompletion },
  ...pullRequestReadFailures,
})
export type WritingCompletionOutput = typeof WritingCompletionOutput.Type

export const prCockpitPullRequestsWritingCompletion = defineOperation({
  id: 'prCockpit.pullRequests.writingCompletion',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Who or what a review comment can mention or reference, for the PR Cockpit writing field’s completions: up to eight people matching a search, or up to eight issues and pull requests of the repository, with the exact number first for digits and a title search for words. Reads the forge only when the field asks; a sign-in, not-found or forge failure outcome otherwise. Read-only.',
  input: WritingCompletionInput,
  output: WritingCompletionOutput,
})
