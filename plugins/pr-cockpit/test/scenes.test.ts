import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { ForgeHost } from '../src/domain/forge-repository.ts'
import { PullRequestNumber } from '../src/domain/pull-request.ts'
import { PullRequestTarget } from '../src/domain/pull-request-target.ts'
import { ThreadId } from '../src/domain/thread-pull-request-link.ts'
import { prCockpitPullRequestsActivity } from '../src/contracts/pull-request-activity-contract.ts'
import { prCockpitPullRequestsChecks } from '../src/contracts/pull-request-checks-contract.ts'
import { prCockpitPullRequestsDetail } from '../src/contracts/pull-request-detail-contract.ts'
import { prCockpitPullRequestsFiles } from '../src/contracts/pull-request-files-contract.ts'
import { prCockpitPullRequestsLinkedThreads } from '../src/contracts/pull-request-linked-threads-contract.ts'
import { prCockpitPullRequestsList } from '../src/contracts/pull-request-list-contract.ts'
import { prCockpitPullRequestsViewedFiles } from '../src/contracts/pull-request-viewed-files-contract.ts'
import { prCockpitPullRequestsTimeline } from '../src/contracts/pull-request-timeline-contract.ts'
import { prCockpitProjectsList } from '../src/contracts/projects-list-contract.ts'
import { prCockpitThreadsPullRequestBadges, prCockpitThreadsPullRequests } from '../src/contracts/thread-pull-requests-contracts.ts'
import scenes from '../ui/scenes.ts'

const target = PullRequestTarget.make({ host: ForgeHost.make('github.com'), repository: 'example/billing', number: PullRequestNumber.make(42) })

const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the PR Cockpit scenes', () => {
  it('declares the entry states plus phone viewports, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/pr-cockpit/ui/scenes.ts', scenes }]), [
      'pr-cockpit-badge',
      'pr-cockpit-badge-phone',
      'pr-cockpit-detail-discussion',
      'pr-cockpit-detail-files',
      'pr-cockpit-detail-phone',
      'pr-cockpit-list-empty',
      'pr-cockpit-list-error',
      'pr-cockpit-list-loading',
      'pr-cockpit-list-phone',
      'pr-cockpit-list-populated',
      'pr-cockpit-thread-links',
      'pr-cockpit-thread-links-phone',
    ])
  })

  it.effect('the populated list answers decode as the projects and pull request list operations', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('pr-cockpit-list-populated')
      const projects = yield* kernel.client.invoke(prCockpitProjectsList, {})
      const listed = yield* kernel.client.invoke(prCockpitPullRequestsList, {})

      assert.lengthOf(projects.projects, 2)
      assert.strictEqual(listed._tag, 'Listed')
      if (listed._tag === 'Listed') assert.lengthOf(listed.entries, 5)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the populated detail scenes decode as the pull request detail operations', () =>
    Effect.gen(function* () {
      for (const id of ['pr-cockpit-detail-discussion', 'pr-cockpit-detail-files']) {
        const kernel = kernelFor(id)
        assert.strictEqual((yield* kernel.client.invoke(prCockpitPullRequestsDetail, target))._tag, 'Found')
        assert.strictEqual((yield* kernel.client.invoke(prCockpitPullRequestsChecks, target))._tag, 'Found')
        yield* kernel.client.invoke(prCockpitPullRequestsLinkedThreads, target)
        assert.strictEqual((yield* kernel.client.invoke(prCockpitPullRequestsActivity, target))._tag, 'Found')
        assert.deepStrictEqual(kernel.refusedCalls(), [], id)
      }
      const discussion = kernelFor('pr-cockpit-detail-discussion')
      assert.strictEqual((yield* discussion.client.invoke(prCockpitPullRequestsTimeline, { pullRequest: target, before: null }))._tag, 'Found')
      assert.deepStrictEqual(discussion.refusedCalls(), [])

      const files = kernelFor('pr-cockpit-detail-files')
      assert.strictEqual((yield* files.client.invoke(prCockpitPullRequestsFiles, target))._tag, 'Found')
      assert.strictEqual((yield* files.client.invoke(prCockpitPullRequestsViewedFiles, { ...target, afterWrite: 0 }))._tag, 'Found')
      assert.deepStrictEqual(files.refusedCalls(), [])
    }),
  )

  it.effect('the populated thread scenes decode as the thread pull request queries and badge stream', () =>
    Effect.gen(function* () {
      const links = kernelFor('pr-cockpit-thread-links')
      assert.strictEqual((yield* links.client.invoke(prCockpitThreadsPullRequests, { threadId: ThreadId.make('thread-1') }))._tag, 'Listed')
      const [linksSnapshot] = yield* Stream.runCollect(Stream.take(links.client.stream(prCockpitThreadsPullRequestBadges, {}), 1))
      assert.strictEqual(linksSnapshot?._tag, 'Snapshot')
      assert.deepStrictEqual(links.refusedCalls(), [])

      const badge = kernelFor('pr-cockpit-badge')
      const [badgeSnapshot] = yield* Stream.runCollect(Stream.take(badge.client.stream(prCockpitThreadsPullRequestBadges, {}), 1))
      assert.strictEqual(badgeSnapshot?._tag, 'Snapshot')
      assert.deepStrictEqual(badge.refusedCalls(), [])
    }),
  )
})
