import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { CheckoutVcs } from '../domain/pull-request-branch-checkout.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { ThreadId } from '../domain/thread-pull-request-link.ts'
import { pullRequestReadFailures } from './pull-request-read-outcomes.ts'

export const StartPullRequestThreadOutput = Schema.TaggedUnion({
  Started: {
    threadId: ThreadId,
    title: Schema.String,
    project: Schema.String,
    vcs: CheckoutVcs,
    base: Schema.String,
    workspacePath: Schema.String,
    linkFailure: Schema.NullOr(Schema.String),
  },
  NoCheckout: { message: Schema.String },
  StartFailed: { message: Schema.String },
  ...pullRequestReadFailures,
})
export type StartPullRequestThreadOutput = typeof StartPullRequestThreadOutput.Type

export const prCockpitPullRequestsStartThread = defineOperation({
  id: 'prCockpit.pullRequests.startThread',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Starts a NOTREcode thread on an open pull request’s branch for the PR Cockpit Pull request panel: picks the project whose `origin` holds the branch, fetches `origin`, creates the thread with its own new workspace from the branch (`workspaces.startThread`), and links the pull request to it. Runs only when the person asked, from a PR Cockpit panel.',
  input: Schema.Struct({ pullRequest: PullRequestTarget }),
  output: StartPullRequestThreadOutput,
})
