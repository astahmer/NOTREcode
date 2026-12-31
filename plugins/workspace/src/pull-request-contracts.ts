import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

const ThreadId = Schema.String.annotate({ description: 'The thread whose workspace publishes the pull request.' })

const Ref = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({
  description: 'A branch name on the GitHub repository (no refs/heads/ prefix).',
})
const Title = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(256)).annotate({ description: 'Pull request title.' })
const Base = Schema.optionalKey(Ref).annotate({
  description: 'Branch the pull request merges into. Defaults to the base the thread workspace branched from.',
})

/** One pull request as the forge reports it, reduced to what a thread shows: no body, no author, no diff. */
export const PullRequestSummary = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  title: Schema.String,
  url: Schema.String,
  state: Schema.Literals(['open', 'closed']),
  head: Schema.String,
  base: Schema.String,
})
export type PullRequestSummary = typeof PullRequestSummary.Type

/** Why publishing or listing refused, and the one next step that unblocks it. */
export class PullRequestRefused extends Schema.TaggedError<PullRequestRefused>()('PullRequestRefused', {
  message: Schema.String,
  /** The one next step in the user's words: a command, a config key, or the pull request already open. */
  hint: Schema.String,
  /** What is missing, for a caller that tells these apart; absent when the forge or the repository refused otherwise. */
  reason: Schema.optionalKey(Schema.Literals(['noToken', 'notRepository', 'noRemote', 'notFound'])),
}) {}

/** The alias a `secret:ALIAS` reference names, for a hint that names the command. */
export const pullRequestAlias = (ref: string) => (ref.startsWith('secret:') ? ref.slice('secret:'.length) : ref)

export const threadPullRequestOpen = defineOperation({
  id: 'thread.pullRequest.open',
  kind: 'mutation',
  asksAs: 'opens a pull request',
  exposure: ['admin'],
  description:
    'Publishes a thread workspace branch as a GitHub pull request and returns it. Runs only when the person asked: it creates a pull request on their repository and spends their GitHub token. Requires `confirm: true`. Refuses an unconfigured secret, a missing GitHub remote, uncommitted changes, a branch that is not pushed, and a branch that already has an open pull request. Never pushes, never opens a second pull request.',
  input: Schema.Struct({
    thread: ThreadId,
    repository: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'Member repository name inside a multi-repository workspace.' }),
    title: Title,
    body: Schema.optionalKey(Schema.String).annotate({
      description: 'Pull request body, markdown. Defaults to the repository pull request template on the published branch, else empty.',
    }),
    head: Schema.optionalKey(Ref).annotate({ description: 'Branch to publish. Defaults to the workspace current bookmark.' }),
    base: Base,
    confirm: Schema.Literal(true).annotate({
      description: 'Must be true: opening a pull request is visible to everyone with repository access and cannot be undone from here.',
    }),
  }),
  output: PullRequestSummary,
  error: PullRequestRefused,
})

export const threadPullRequestList = defineOperation({
  id: 'thread.pullRequest.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'The pull requests GitHub holds for a thread workspace repository, optionally only one branch ones. Read-only: it uses the configured token but changes nothing.',
  input: Schema.Struct({
    thread: ThreadId,
    head: Schema.optionalKey(Ref).annotate({ description: 'Only this branch pull requests. Defaults to every branch of the repository.' }),
    state: Schema.optionalKey(Schema.Literals(['open', 'closed', 'all'])).annotate({ description: 'Pull request state filter. Defaults to all.' }),
  }),
  output: Schema.Struct({ pullRequests: Schema.Array(PullRequestSummary) }),
  error: PullRequestRefused,
})
