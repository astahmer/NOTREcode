import { Effect } from 'effect'
import type { Scope } from 'effect'
import {
  prCockpitThreadsLinkPullRequest,
  prCockpitThreadsPullRequestBadges,
  prCockpitThreadsPullRequests,
  prCockpitThreadsUnlinkPullRequest,
} from '../../../src/contracts/thread-pull-requests-contracts.ts'
import { makeThreadLinksTestServer } from '../thread-links-test-server.ts'
import type { ThreadLinksTestServer, ThreadLinksTestServerOptions } from '../thread-links-test-server.ts'
import { answerOperation, makeFakeKernelClient, streamOperation } from './fake-kernel-client.ts'
import type { FakeKernelClient } from './fake-kernel-client.ts'

export const makeThreadLinksKernel = (
  options: ThreadLinksTestServerOptions,
): Effect.Effect<{ readonly client: FakeKernelClient; readonly server: ThreadLinksTestServer }, never, Scope.Scope> =>
  Effect.gen(function* () {
    const server = yield* makeThreadLinksTestServer(options)

    const client = makeFakeKernelClient([
      answerOperation(prCockpitThreadsPullRequests, input => server.provideDirectory(server.threadPullRequests.list(input.threadId))),
      answerOperation(prCockpitThreadsLinkPullRequest, input => server.provideDirectory(server.threadPullRequests.link(input))),
      answerOperation(prCockpitThreadsUnlinkPullRequest, input => server.threadPullRequests.unlink(input)),
      streamOperation(prCockpitThreadsPullRequestBadges, () => server.sweep.followedBadgeFeed),
    ])
    return { client, server }
  })
