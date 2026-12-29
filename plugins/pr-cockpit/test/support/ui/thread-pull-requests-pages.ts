import type { ThreadPullRequestEntry } from '../../../src/contracts/thread-pull-requests-contracts.ts'
import { currentPullRequestOf, orderThreadPullRequestLinks } from '../../../src/domain/current-pull-request.ts'
import type { ForgeSignIn } from '../../../src/domain/forge-sign-in.ts'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import type { ThreadPullRequestLink } from '../../../src/domain/thread-pull-request-link.ts'
import type { ThreadPullRequestsPage } from '../../../src/ui/queries/list-thread-pull-requests.ts'
import { PAGE_RECEIVED_AT } from './pull-request-list-pages.ts'

const onGitHub = (link: ThreadPullRequestLink): ThreadPullRequestEntry => ({
  link,
  forge: { forgeName: 'GitHub', capabilities: { actions: ['merge', 'ready', 'close', 'reopen'], mergeMethods: ['merge', 'squash', 'rebase'] } },
})

export const makeListedThreadPage = (links: ReadonlyArray<ThreadPullRequestLink>, signIn: ReadonlyArray<ForgeSignIn> = []): ThreadPullRequestsPage => {
  const current = currentPullRequestOf(links)
  return {
    answer: {
      _tag: 'Listed',
      threadId: ThreadId.make('thread-1'),
      entries: orderThreadPullRequestLinks(links).map(onGitHub),
      current: current === null ? null : { pullRequest: current.link.pullRequest, otherOpenCount: current.otherOpenCount },
      signIn,
    },
    receivedAtMillis: PAGE_RECEIVED_AT,
  }
}

export const makeThreadNotFoundPage = (): ThreadPullRequestsPage => ({
  answer: { _tag: 'ThreadNotFound', message: 'NOTREcode has no thread thread-1: it may have been deleted.' },
  receivedAtMillis: PAGE_RECEIVED_AT,
})
