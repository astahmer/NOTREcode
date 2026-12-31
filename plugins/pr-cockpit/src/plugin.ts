import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Context, Duration, Effect, FileSystem, Layer, Option, Schema, Stream } from 'effect'
import { prCockpitForgesList } from './contracts/forges-list-contract.ts'
import { prCockpitOperations } from './contracts/pr-cockpit-operations.ts'
import { prCockpitProjectsList } from './contracts/projects-list-contract.ts'
import { prCockpitPullRequestsRunAction } from './contracts/pull-request-action-contract.ts'
import { prCockpitPullRequestsActivity, prCockpitPullRequestsThreadComments } from './contracts/pull-request-activity-contract.ts'
import { prCockpitPullRequestsReactors } from './contracts/pull-request-reactors-contract.ts'
import { prCockpitPullRequestsChecks } from './contracts/pull-request-checks-contract.ts'
import { prCockpitPullRequestsCommitFiles, prCockpitPullRequestsCommits } from './contracts/pull-request-commits-contract.ts'
import { prCockpitPullRequestsDetail } from './contracts/pull-request-detail-contract.ts'
import { prCockpitPullRequestsFiles } from './contracts/pull-request-files-contract.ts'
import { prCockpitPullRequestsFilterOptions } from './contracts/pull-request-filter-options-contract.ts'
import { prCockpitPullRequestsChangedImage, prCockpitPullRequestsImage } from './contracts/pull-request-image-contract.ts'
import { prCockpitPullRequestsTimeline } from './contracts/pull-request-timeline-contract.ts'
import { prCockpitPullRequestsFileText } from './contracts/pull-request-file-text-contract.ts'
import { prCockpitPullRequestsFileDiff } from './contracts/pull-request-file-diff-contract.ts'
import { prCockpitPullRequestsChangeLabels, prCockpitPullRequestsLabelCandidates } from './contracts/pull-request-label-contracts.ts'
import { prCockpitPullRequestsLinkedThreads } from './contracts/pull-request-linked-threads-contract.ts'
import { prCockpitPullRequestsList } from './contracts/pull-request-list-contract.ts'
import { prCockpitPullRequestsInvalidate, prCockpitPullRequestsRefetchSignals } from './contracts/pull-request-refresh-contracts.ts'
import { prCockpitPullRequestsReviewerCandidates, prCockpitPullRequestsWriteReview } from './contracts/pull-request-review-contracts.ts'
import { prCockpitPullRequestsWritingCompletion } from './contracts/writing-completion-contract.ts'
import { prCockpitPullRequestsStartThread } from './contracts/pull-request-start-thread-contract.ts'
import { prCockpitPullRequestsEditText } from './contracts/pull-request-text-edit-contract.ts'
import { prCockpitPullRequestsSetFileViewed, prCockpitPullRequestsViewedFiles } from './contracts/pull-request-viewed-files-contract.ts'
import { prCockpitReviewRequestCount } from './contracts/review-request-count-contract.ts'
import {
  prCockpitThreadsLinkPullRequest,
  prCockpitThreadsPullRequestBadges,
  prCockpitThreadsPullRequests,
  prCockpitThreadsUnlinkPullRequest,
} from './contracts/thread-pull-requests-contracts.ts'
import { ThreadId } from './domain/thread-pull-request-link.ts'
import { type ForgeStrategy, forgeStrategyOf, prCockpitForgeHosts } from './forge/forge.ts'
import { ForgeRegistry, makeLazyForgeRegistry } from './server/forge/forge-registry.ts'
import { codeHostMessage, CodeHostGuidance } from './server/forge/code-host-guidance.ts'
import { listForgeSummaries } from './server/forge/forge-summaries.ts'
import { describeWireError } from './server/kernel/describe-wire-error.ts'
import { layerPrCockpitServer } from './server/pr-cockpit-server.ts'
import { makeKernelProjectDirectory, ProjectDirectory } from './server/projects/project-directory.ts'
import type { DiskFolders } from './server/projects/project-directory.ts'
import { PullRequestActions } from './server/pull-requests/pull-request-actions.ts'
import { PullRequestDetails } from './server/pull-requests/pull-request-details.ts'
import { PullRequestFilterChoices } from './server/pull-requests/pull-request-filter-choices.ts'
import { PullRequestLabels } from './server/pull-requests/pull-request-labels.ts'
import { readPullRequestChangedImage } from './server/pull-requests/pull-request-changed-image.ts'
import { readPullRequestFileText } from './server/pull-requests/pull-request-file-text.ts'
import { readPullRequestFileDiff } from './server/pull-requests/pull-request-file-diff.ts'
import { readPullRequestImage } from './server/pull-requests/pull-request-image.ts'
import { readWritingCompletion } from './server/pull-requests/writing-completion.ts'
import { PullRequestList } from './server/pull-requests/pull-request-list.ts'
import { PullRequestReviews } from './server/pull-requests/pull-request-reviews.ts'
import { PullRequestTextEdits } from './server/pull-requests/pull-request-text-edits.ts'
import { PullRequestThreadStart } from './server/pull-requests/pull-request-thread-start.ts'
import { PullRequestViewedFiles } from './server/pull-requests/pull-request-viewed-files.ts'
import { RefetchSignals } from './server/pull-requests/refetch-signals.ts'
import { ThreadLinkSweep } from './server/thread-links/thread-link-sweep.ts'
import { readableBadges } from './server/thread-links/thread-pull-request-badges.ts'
import { ThreadPullRequests } from './server/thread-links/thread-pull-requests.ts'
import { makeKernelThreadDirectory, ThreadDirectory } from './server/threads/thread-directory.ts'
import { makeKernelThreadWorkspaces, ThreadWorkspaces } from './server/workspaces/thread-workspaces.ts'
import { prCockpitForgeExposures, prCockpitViewExposures } from './exposures.ts'
import { prCockpitUiContributions } from './ui-metadata.ts'

const withCallerProjects = Effect.fnUntraced(function* <A, E>(disk: DiskFolders, read: Effect.Effect<A, E, ProjectDirectory>): Effect.fn.Return<A, E, Kernel> {
  const kernel = yield* Kernel
  return yield* Effect.provideService(read, ProjectDirectory, makeKernelProjectDirectory(kernel, disk))
})

const withCallerThreads = Effect.fnUntraced(function* <A, E>(read: Effect.Effect<A, E, ThreadDirectory>): Effect.fn.Return<A, E, Kernel> {
  const kernel = yield* Kernel
  return yield* Effect.provideService(read, ThreadDirectory, makeKernelThreadDirectory(kernel))
})

const withCallerWorkspaces = Effect.fnUntraced(function* <A, E>(
  disk: DiskFolders,
  run: Effect.Effect<A, E, ProjectDirectory | ThreadDirectory | ThreadWorkspaces>,
): Effect.fn.Return<A, E, Kernel> {
  const kernel = yield* Kernel
  return yield* run.pipe(
    Effect.provideService(ProjectDirectory, makeKernelProjectDirectory(kernel, disk)),
    Effect.provideService(ThreadDirectory, makeKernelThreadDirectory(kernel)),
    Effect.provideService(ThreadWorkspaces, makeKernelThreadWorkspaces(kernel)),
  )
})

const decodePurgedThreads = Schema.decodeUnknownOption(Schema.Struct({ purged: Schema.Array(ThreadId) }))

export const prCockpitPlugin = definePlugin({
  id: 'pr-cockpit',
  version: '0.1.0',
  operations: prCockpitOperations,
  setup: Effect.gen(function* () {
    const kernelHandle = yield* KernelHandle
    const disk = yield* FileSystem.FileSystem
    const readForges = Effect.flatMap(kernelHandle.ready, kernel =>
      kernel.invoke(prCockpitForgeHosts, {}).pipe(
        Effect.map(descriptors => descriptors.map(descriptor => forgeStrategyOf(descriptor, kernel))),
        Effect.tapError(error => Effect.logWarning(`PR Cockpit code hosts unreadable: ${describeWireError(error)}`)),
        Effect.orElseSucceed((): ReadonlyArray<ForgeStrategy> => []),
      ),
    )
    const guidance = yield* Effect.cachedWithTTL(
      Effect.flatMap(kernelHandle.ready, kernel => CodeHostGuidance.read(kernel)),
      Duration.seconds(30),
    )
    const noCodeHostMessage = codeHostMessage(
      Effect.flatMap(kernelHandle.ready, kernel => kernel.invoke(prCockpitForgeHosts, {})),
      guidance,
    )
    const registry = makeLazyForgeRegistry(readForges, noCodeHostMessage)
    const pluginThreads = makeKernelThreadDirectory({
      invokeEncoded: (operationId, input) => Effect.flatMap(kernelHandle.ready, kernel => kernel.invokeEncoded(operationId, input)),
    })
    const services = yield* Layer.build(
      layerPrCockpitServer.pipe(Layer.provide(Layer.succeed(ThreadDirectory, pluginThreads)), Layer.provide(Layer.succeed(ForgeRegistry, registry))),
    )
    const pullRequestList = Context.get(services, PullRequestList)
    const refetchSignals = Context.get(services, RefetchSignals)
    const pullRequestDetails = Context.get(services, PullRequestDetails)
    const pullRequestFilterChoices = Context.get(services, PullRequestFilterChoices)
    const pullRequestLabels = Context.get(services, PullRequestLabels)
    const pullRequestActions = Context.get(services, PullRequestActions)
    const pullRequestReviews = Context.get(services, PullRequestReviews)
    const pullRequestTextEdits = Context.get(services, PullRequestTextEdits)
    const pullRequestViewedFiles = Context.get(services, PullRequestViewedFiles)
    const threadPullRequests = Context.get(services, ThreadPullRequests)
    const threadLinkSweep = Context.get(services, ThreadLinkSweep)
    const pullRequestThreadStart = Context.get(services, PullRequestThreadStart)

    yield* threadPullRequests.forgetDeletedThreads.pipe(
      Effect.provideService(ThreadDirectory, pluginThreads),
      Effect.tapError(error => Effect.logWarning('PR Cockpit thread links: deleted threads not reconciled', error.message)),
      Effect.ignore,
      Effect.forkScoped,
    )

    return [
      contribute(prCockpitForgeHosts).impl({ name: 'registry', strength: 'default', run: () => Effect.succeed([]) }),
      contribute(prCockpitPullRequestsList).impl({ name: 'pr-cockpit', run: input => withCallerProjects(disk, pullRequestList.list(input)) }),
      contribute(prCockpitPullRequestsFilterOptions).impl({
        name: 'pr-cockpit',
        run: input => withCallerProjects(disk, pullRequestFilterChoices.options(input)),
      }),
      contribute(prCockpitReviewRequestCount).impl({ name: 'pr-cockpit', run: () => withCallerProjects(disk, pullRequestList.reviewRequestCount) }),
      contribute(prCockpitPullRequestsDetail).impl({ name: 'pr-cockpit', run: input => pullRequestDetails.detail(input) }),
      contribute(prCockpitPullRequestsLabelCandidates).impl({ name: 'pr-cockpit', run: input => pullRequestLabels.labelCandidates(input) }),
      contribute(prCockpitPullRequestsChangeLabels).impl({ name: 'pr-cockpit', run: input => pullRequestLabels.changeLabels(input) }),
      contribute(prCockpitPullRequestsChecks).impl({ name: 'pr-cockpit', run: input => pullRequestDetails.checks(input) }),
      contribute(prCockpitPullRequestsFiles).impl({ name: 'pr-cockpit', run: input => pullRequestDetails.files(input) }),
      contribute(prCockpitPullRequestsCommits).impl({ name: 'pr-cockpit', run: input => pullRequestDetails.commits(input) }),
      contribute(prCockpitPullRequestsTimeline).impl({ name: 'pr-cockpit', run: input => pullRequestDetails.timeline(input) }),
      contribute(prCockpitPullRequestsCommitFiles).impl({ name: 'pr-cockpit', run: input => pullRequestDetails.commitFiles(input) }),
      contribute(prCockpitPullRequestsViewedFiles).impl({ name: 'pr-cockpit', run: input => pullRequestViewedFiles.viewedFiles(input) }),
      contribute(prCockpitPullRequestsSetFileViewed).impl({ name: 'pr-cockpit', run: input => pullRequestViewedFiles.setFileViewed(input) }),
      contribute(prCockpitPullRequestsActivity).impl({ name: 'pr-cockpit', run: input => pullRequestDetails.activity(input) }),
      contribute(prCockpitPullRequestsThreadComments).impl({ name: 'pr-cockpit', run: input => pullRequestReviews.threadComments(input) }),
      contribute(prCockpitPullRequestsReactors).impl({ name: 'pr-cockpit', run: input => pullRequestDetails.reactors(input) }),
      contribute(prCockpitPullRequestsImage).impl({ name: 'pr-cockpit', run: input => readPullRequestImage(registry, input) }),
      contribute(prCockpitPullRequestsChangedImage).impl({ name: 'pr-cockpit', run: input => readPullRequestChangedImage(registry, input) }),
      contribute(prCockpitPullRequestsFileText).impl({ name: 'pr-cockpit', run: input => readPullRequestFileText(registry, input) }),
      contribute(prCockpitPullRequestsFileDiff).impl({ name: 'pr-cockpit', run: input => readPullRequestFileDiff(registry, input) }),
      contribute(prCockpitPullRequestsReviewerCandidates).impl({ name: 'pr-cockpit', run: input => pullRequestReviews.reviewerCandidates(input) }),
      contribute(prCockpitPullRequestsWritingCompletion).impl({ name: 'pr-cockpit', run: input => readWritingCompletion(registry, input) }),
      contribute(prCockpitPullRequestsWriteReview).impl({ name: 'pr-cockpit', run: input => pullRequestReviews.write(input) }),
      contribute(prCockpitPullRequestsEditText).impl({ name: 'pr-cockpit', run: input => pullRequestTextEdits.edit(input) }),
      contribute(prCockpitPullRequestsRunAction).impl({ name: 'pr-cockpit', run: input => pullRequestActions.run(input) }),
      contribute(prCockpitPullRequestsLinkedThreads).impl({
        name: 'pr-cockpit',
        run: input => withCallerThreads(threadPullRequests.linkedThreads(input)),
      }),
      contribute(prCockpitPullRequestsStartThread).impl({
        name: 'pr-cockpit',
        run: input => withCallerWorkspaces(disk, pullRequestThreadStart.start(input.pullRequest)),
      }),
      contribute(prCockpitForgesList).impl({ name: 'pr-cockpit', run: () => listForgeSummaries(registry) }),
      contribute(prCockpitProjectsList).impl({
        name: 'pr-cockpit',
        run: () =>
          withCallerProjects(
            disk,
            Effect.flatMap(ProjectDirectory, directory => directory.listProjects),
          ),
      }),
      contribute(prCockpitPullRequestsInvalidate).impl({
        name: 'pr-cockpit',
        run: input => pullRequestDetails.invalidate(Option.fromUndefinedOr(input.pullRequest)),
      }),
      contribute(prCockpitPullRequestsRefetchSignals).impl({ name: 'pr-cockpit', run: () => refetchSignals.signals }),
      contribute(prCockpitThreadsPullRequests).impl({ name: 'pr-cockpit', run: input => withCallerThreads(threadPullRequests.list(input.threadId)) }),
      contribute(prCockpitThreadsLinkPullRequest).impl({ name: 'pr-cockpit', run: input => withCallerThreads(threadPullRequests.link(input)) }),
      contribute(prCockpitThreadsUnlinkPullRequest).impl({ name: 'pr-cockpit', run: input => threadPullRequests.unlink(input) }),
      contribute(prCockpitThreadsPullRequestBadges).impl({
        name: 'pr-cockpit',
        run: () => Stream.unwrap(Effect.map(Kernel, kernel => readableBadges(threadLinkSweep.followedBadgeFeed, makeKernelThreadDirectory(kernel)))),
      }),
      // `threads.watch` reports archiving, never a deletion.
      contributeEach({
        select: operation => operation.id === 'threads.delete',
        build: () => ({
          phase: 'observe',
          name: 'pr-cockpit-forget-purged-thread-links',
          tap: event =>
            event._tag !== 'Succeeded'
              ? Effect.void
              : Option.match(decodePurgedThreads(event.output), {
                  onNone: () => Effect.void,
                  onSome: answer =>
                    Effect.forEach(answer.purged, threadPullRequests.forgetThread, { discard: true }).pipe(
                      Effect.tapError(error => Effect.logWarning('PR Cockpit thread links: a deleted thread’s links were not removed', error.message)),
                      Effect.ignore,
                    ),
                }),
        }),
      }),
      whenLoaded(exposeTools({ name: 'pr-cockpit', entries: [...prCockpitViewExposures, ...prCockpitForgeExposures] })),
      contributeUi({ plugin: 'pr-cockpit', entries: prCockpitUiContributions }),
    ]
  }),
})
