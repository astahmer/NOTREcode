import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ThreadPullRequestBadge } from '../domain/current-pull-request.ts'
import { ForgeCapabilities } from '../domain/forge-capabilities.ts'
import { ForgeHost } from '../domain/forge-repository.ts'
import { ForgeSignIn } from '../domain/forge-sign-in.ts'
import { PullRequestTarget } from '../domain/pull-request-target.ts'
import { PullRequestLinkSource, ThreadId, ThreadPullRequestLink } from '../domain/thread-pull-request-link.ts'

export class PrCockpitThreadLinksUnavailable extends Schema.TaggedError<PrCockpitThreadLinksUnavailable, { readonly brand: unique symbol }>()(
  'PrCockpitThreadLinksUnavailable',
  { message: Schema.String, hint: Schema.String },
) {}

const LinkedPullRequestForge = Schema.Struct({
  forgeName: Schema.String,
  capabilities: ForgeCapabilities,
})
type LinkedPullRequestForge = typeof LinkedPullRequestForge.Type

export const ThreadPullRequestEntry = Schema.Struct({
  link: ThreadPullRequestLink,
  forge: Schema.NullOr(LinkedPullRequestForge),
})
export type ThreadPullRequestEntry = typeof ThreadPullRequestEntry.Type

export const CurrentThreadPullRequest = Schema.Struct({
  pullRequest: PullRequestTarget,
  otherOpenCount: Schema.Int,
})
export type CurrentThreadPullRequest = typeof CurrentThreadPullRequest.Type

export const ThreadPullRequestsOutput = Schema.TaggedUnion({
  Listed: {
    threadId: ThreadId,
    entries: Schema.Array(ThreadPullRequestEntry),
    current: Schema.NullOr(CurrentThreadPullRequest),
    signIn: Schema.Array(ForgeSignIn),
  },
  ThreadNotFound: { message: Schema.String },
})
export type ThreadPullRequestsOutput = typeof ThreadPullRequestsOutput.Type

export const prCockpitThreadsPullRequests = defineOperation({
  id: 'prCockpit.threads.pullRequests',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The pull requests linked to one NOTREcode thread for the PR Cockpit thread panel: each link (found from the thread’s branch or linked by hand) with the last facts read from its forge, the current pull request, and the forges that need a sign-in. Read-only.',
  input: Schema.Struct({ threadId: ThreadId }),
  output: ThreadPullRequestsOutput,
  error: PrCockpitThreadLinksUnavailable,
})

export const LinkThreadPullRequestInput = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String.annotate({ description: 'A pull request’s web address, or its number (`#42`, `42`) in the thread’s project repository.' }),
})
export type LinkThreadPullRequestInput = typeof LinkThreadPullRequestInput.Type

export const LinkThreadPullRequestOutput = Schema.TaggedUnion({
  Linked: { link: ThreadPullRequestLink, revived: Schema.Boolean },
  AlreadyLinked: { link: ThreadPullRequestLink, message: Schema.String },
  InvalidText: { message: Schema.String },
  UnsupportedHost: { host: ForgeHost, message: Schema.String },
  NoProjectRepository: { message: Schema.String },
  PullRequestNotFound: { message: Schema.String },
  SignInRequired: ForgeSignIn.fields,
  ForgeRequestFailed: { host: ForgeHost, forgeName: Schema.String, message: Schema.String },
  ThreadNotFound: { message: Schema.String },
})
export type LinkThreadPullRequestOutput = typeof LinkThreadPullRequestOutput.Type

export const prCockpitThreadsLinkPullRequest = defineOperation({
  id: 'prCockpit.threads.linkPullRequest',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Links a pull request to a NOTREcode thread for PR Cockpit, from its web address or its number in the thread’s project repository (the parent repository first when the project is a fork), after reading it from its forge; answers the link, or why it refused. Runs only when the person asked.',
  input: LinkThreadPullRequestInput,
  output: LinkThreadPullRequestOutput,
  error: PrCockpitThreadLinksUnavailable,
})

export const UnlinkThreadPullRequestInput = Schema.Struct({ threadId: ThreadId, pullRequest: PullRequestTarget })
export type UnlinkThreadPullRequestInput = typeof UnlinkThreadPullRequestInput.Type

export const UnlinkThreadPullRequestOutput = Schema.TaggedUnion({
  Unlinked: { source: PullRequestLinkSource },
  NotLinked: { message: Schema.String },
})
export type UnlinkThreadPullRequestOutput = typeof UnlinkThreadPullRequestOutput.Type

export const prCockpitThreadsUnlinkPullRequest = defineOperation({
  id: 'prCockpit.threads.unlinkPullRequest',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Removes a pull request from a NOTREcode thread in PR Cockpit: deletes a link made by hand, dismisses one found from the thread’s branch so it is not found again. Runs only when the person asked.',
  input: UnlinkThreadPullRequestInput,
  output: UnlinkThreadPullRequestOutput,
  error: PrCockpitThreadLinksUnavailable,
})

const ThreadBadgeEntry = Schema.Struct({ threadId: ThreadId, badge: ThreadPullRequestBadge })

export const ThreadPullRequestBadgesEvent = Schema.TaggedUnion({
  Snapshot: { badges: Schema.Array(ThreadBadgeEntry) },
  Changed: { threadId: ThreadId, badge: Schema.NullOr(ThreadPullRequestBadge) },
})
export type ThreadPullRequestBadgesEvent = typeof ThreadPullRequestBadgesEvent.Type

export const prCockpitThreadsPullRequestBadges = defineOperation({
  id: 'prCockpit.threads.pullRequestBadges',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'Follow every NOTREcode thread’s linked pull request badge for PR Cockpit’s row badges, thread header and thread panel: a snapshot (thread → current pull request, aggregate state, checks, other open ones), then a change per thread. One stream for every row: its input is always `{}`. While anyone follows it, PR Cockpit keeps linked pull requests fresh and finds pull requests from thread branches. Read-only.',
  input: Schema.Struct({}),
  output: ThreadPullRequestBadgesEvent,
  error: PrCockpitThreadLinksUnavailable,
  onGenerationChange: 'restart',
})
