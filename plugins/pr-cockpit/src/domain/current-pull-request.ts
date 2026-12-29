import { Schema } from 'effect'
import { PullRequestTarget } from './pull-request-target.ts'
import { ChecksState } from './pull-request.ts'
import type { ThreadPullRequestLink } from './thread-pull-request-link.ts'

type LinkFacts = Pick<ThreadPullRequestLink, 'pullRequest' | 'linkedAt' | 'snapshot'>

export interface CurrentPullRequest<L extends LinkFacts> {
  readonly link: L
  readonly otherOpenCount: number
}

const isOpen = (link: LinkFacts): boolean => link.snapshot?.state === 'open'

const lastChangedMillis = (link: LinkFacts): number => (link.snapshot === null ? link.linkedAt.epochMilliseconds : link.snapshot.updatedAt.epochMilliseconds)

const byLastChangedDescending = <L extends LinkFacts>(links: ReadonlyArray<L>): ReadonlyArray<L> =>
  links.toSorted((left, right) => lastChangedMillis(right) - lastChangedMillis(left))

// oxlint-disable-next-line antislop/no-export-bag -- the thread link summary seam: the server link operations, the thread pull request panels and badge tests share the current pick, ordering and aggregate state helpers
export const currentPullRequestOf = <L extends LinkFacts>(links: ReadonlyArray<L>): CurrentPullRequest<L> | null => {
  const open = byLastChangedDescending(links.filter(isOpen))
  const [newestOpen] = open
  if (newestOpen !== undefined) {
    return { link: newestOpen, otherOpenCount: open.length - 1 }
  }
  const [newest] = byLastChangedDescending(links)
  return newest === undefined ? null : { link: newest, otherOpenCount: 0 }
}

export const AggregatePullRequestState = Schema.Literals(['draft', 'open', 'merged', 'closed', 'unknown'])
export type AggregatePullRequestState = typeof AggregatePullRequestState.Type

export const aggregatePullRequestState = (links: ReadonlyArray<LinkFacts>): AggregatePullRequestState | null => {
  if (links.length === 0) {
    return null
  }
  const snapshots = links.flatMap(link => (link.snapshot === null ? [] : [link.snapshot]))
  if (snapshots.length === 0) {
    return 'unknown'
  }
  const open = snapshots.filter(snapshot => snapshot.state === 'open')
  if (open.length > 0) {
    return open.every(snapshot => snapshot.isDraft) ? 'draft' : 'open'
  }
  return snapshots.every(snapshot => snapshot.state === 'merged') ? 'merged' : 'closed'
}

export const ThreadPullRequestBadge = Schema.Struct({
  pullRequest: PullRequestTarget,
  title: Schema.NullOr(Schema.String),
  state: AggregatePullRequestState,
  isDraft: Schema.Boolean,
  checksState: Schema.NullOr(ChecksState),
  otherOpenCount: Schema.Int,
})
export type ThreadPullRequestBadge = typeof ThreadPullRequestBadge.Type

export const threadPullRequestBadgeOf = (links: ReadonlyArray<LinkFacts>): ThreadPullRequestBadge | null => {
  const current = currentPullRequestOf(links)
  const state = aggregatePullRequestState(links)
  if (current === null || state === null) {
    return null
  }
  const { snapshot } = current.link
  return {
    pullRequest: current.link.pullRequest,
    title: snapshot?.title ?? null,
    state,
    isDraft: snapshot?.isDraft ?? false,
    checksState: snapshot?.checksState ?? null,
    otherOpenCount: current.otherOpenCount,
  }
}

export const orderThreadPullRequestLinks = <L extends LinkFacts>(links: ReadonlyArray<L>): ReadonlyArray<L> => {
  const current = currentPullRequestOf(links)?.link
  const rest = byLastChangedDescending(links.filter(link => link !== current))
  return [...(current === undefined ? [] : [current]), ...rest.filter(isOpen), ...rest.filter(link => !isOpen(link))]
}
