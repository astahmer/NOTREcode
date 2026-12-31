import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { contribute, type EachContribution } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { DateTime, Effect, Option } from 'effect'
import { prCockpitOperations } from '../../src/contracts/pr-cockpit-operations.ts'
import { ForgeHost } from '../../src/domain/forge-repository.ts'
import { ForgeRateLimit } from '../../src/domain/forge-rate-limit.ts'
import { PullRequestAction } from '../../src/domain/pull-request-action.ts'
import { defaultPullRequestFilters } from '../../src/domain/pull-request-filters.ts'
import { PullRequestReviewWrite } from '../../src/domain/pull-request-review.ts'
import { PullRequestTextEdit } from '../../src/domain/pull-request-text-edit.ts'
import {
  ForgeDescriptor,
  ForgeRequestFailed,
  ForgeSignInRequired,
  type ForgeStrategy,
  forgeStrategyOf,
  prCockpitForgeChangeLabels,
  prCockpitForgeEditPullRequestText,
  prCockpitForgeHosts,
  prCockpitForgeOperations,
  prCockpitForgePullRequestViewedFiles,
  prCockpitForgeRunAction,
  prCockpitForgeRunReviewWrite,
  prCockpitForgeSetPullRequestFileViewed,
  prCockpitForgeViewer,
  registerForge,
} from '../../src/forge/forge.ts'
import { makePng } from '../support/image-fixtures.ts'
import { makeInMemoryForgeStrategy } from '../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeOptions } from '../support/in-memory-forge-strategy.ts'
import {
  FIXTURE_HEAD_SHA,
  makePullRequestActivity,
  makePullRequestCheck,
  makePullRequestComment,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestListEntry,
  makePullRequestTarget,
  makePullRequestTimeline,
  makeRepositoryRef,
  makeReviewThread,
  makeTimelineCommit,
} from '../support/pull-request-fixtures.ts'

const repository = makeRepositoryRef()
const parentRepository = makeRepositoryRef({ owner: 'upstream-org', name: 'octo-repo' })
const target = makePullRequestTarget(7)
const host = ForgeHost.make('github.com')
const baseSha = 'a'.repeat(40)
const mergeBaseSha = 'c'.repeat(40)
const imageBefore = makePng(24, 16)
const imageAfter = makePng(32, 20)
const imageAddress = 'https://example.test/logo.png'
const rateLimit = ForgeRateLimit.make({
  host,
  resource: 'graphql',
  limit: 5000,
  remaining: 4200,
  resetAt: DateTime.makeUnsafe('2026-12-13T12:00:00Z'),
})

const richOptions = (): InMemoryForgeOptions => {
  const detail = makePullRequestDetail({
    number: 7,
    title: 'Update docs',
    headSha: FIXTURE_HEAD_SHA,
    headBranch: 'feature-7',
    updatedAt: '2026-12-13T10:00:00Z',
    labels: [{ name: 'bug', color: 'd73a4a' }],
  })
  return {
    host: 'github.com',
    sshOnlyHosts: ['ssh.github.com'],
    forgeName: 'GitHub',
    capabilities: {
      actions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'revert', 'delete-branch'],
      mergeMethods: ['merge', 'squash', 'rebase'],
    },
    fileListLimit: 3000,
    viewer: 'ada',
    pullRequests: [
      makePullRequestListEntry({ number: 7, title: 'Update docs', updatedAt: '2026-12-13T10:00:00Z' }),
      makePullRequestListEntry({ number: 8, title: 'Other', updatedAt: '2026-12-13T09:00:00Z' }),
    ],
    forkParents: [{ fork: repository, parent: parentRepository }],
    rateLimit,
    details: [detail],
    checks: [{ pullRequest: target, checks: [makePullRequestCheck({ name: 'unit' })] }],
    files: [{ pullRequest: target, files: [makePullRequestFile()] }],
    commits: [
      {
        pullRequest: target,
        commits: [{ ...makePullRequestCommit({ sha: FIXTURE_HEAD_SHA }), parentSha: baseSha, files: [makePullRequestFile()] }],
      },
    ],
    timelines: [
      {
        pullRequest: target,
        timeline: makePullRequestTimeline({
          events: [makeTimelineCommit({ sha: FIXTURE_HEAD_SHA })],
          hasEarlier: true,
          earlierCursor: 'earlier-cursor',
        }),
      },
    ],
    viewedFiles: [{ pullRequest: target, states: { 'src/queue.ts': 'viewed' } }],
    activities: [
      {
        pullRequest: target,
        activity: makePullRequestActivity({
          comments: [makePullRequestComment({ id: 'comment-1' })],
          threads: [makeReviewThread({ id: 'thread-1' })],
        }),
      },
    ],
    laterThreadComments: [{ threadId: 'thread-1', comments: [makePullRequestComment({ id: 'later-comment' })] }],
    reactors: [
      {
        pullRequest: target,
        subjectId: 'comment-1',
        reactors: { reactions: [{ content: 'thumbs-up', count: 2, names: ['ada', 'grace'] }] },
      },
    ],
    images: [{ pullRequest: target, text: { _tag: 'Description' }, address: imageAddress, image: { mediaType: 'image/png', bytes: imageAfter } }],
    contents: [
      { repository, commit: mergeBaseSha, path: 'assets/logo.png', bytes: imageBefore },
      { repository, commit: FIXTURE_HEAD_SHA, path: 'assets/logo.png', bytes: imageAfter },
      { repository, commit: FIXTURE_HEAD_SHA, path: 'src/queue.ts', bytes: new TextEncoder().encode('export const queue = true\n') },
    ],
    baseShas: [{ pullRequest: target, baseSha }],
    mergeBases: [{ repository, baseSha, headSha: FIXTURE_HEAD_SHA, mergeBaseSha }],
    reviewerCandidates: [{ login: 'grace', kind: 'person', name: 'Grace Hopper', avatarUrl: null, isRequested: false }],
    labelCandidates: [{ name: 'docs', color: '0e8a16', description: 'Documentation' }],
    writingPeople: [{ login: 'grace', name: 'Grace Hopper' }],
    writingReferences: [{ number: 12, title: 'Fix queue', state: 'open' }],
    filterOptions: [
      {
        repository,
        authors: [{ login: 'ada', avatarUrl: 'https://avatars.example/ada' }],
        labels: [{ name: 'bug', color: 'd73a4a' }],
      },
    ],
  }
}

const forgeCorePlugin = (extra: ReadonlyArray<EachContribution> = []) =>
  definePlugin({
    id: 'forge-core',
    version: '1.0.0',
    operations: prCockpitForgeOperations,
    setup: Effect.succeed([contribute(prCockpitForgeHosts).impl({ name: 'registry', strength: 'default', run: () => Effect.succeed([]) }), ...extra]),
  })

const registeredForge = (options: InMemoryForgeOptions) =>
  Effect.gen(function* () {
    const direct = makeInMemoryForgeStrategy(options)
    const registered = makeInMemoryForgeStrategy(options)
    const kernel = yield* makeKernel([personOnlyPlugin, forgeCorePlugin(registerForge(registered.strategy))])
    const descriptors = yield* kernel.invoke(prCockpitForgeHosts, {})
    const descriptor = descriptors.find(entry => entry.host === registered.strategy.host)
    if (descriptor === undefined) {
      return yield* Effect.die(`no descriptor registered for ${registered.strategy.host}`)
    }

    return { direct, registered, kernel, bridged: forgeStrategyOf(descriptor, kernel) }
  })

const same = <A, E>(left: Effect.Effect<A, E>, right: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const expected = yield* left
    const actual = yield* right
    expect(actual).toEqual(expected)

    return expected
  })

describe('registerForge and forgeStrategyOf', () => {
  it.effect('answers every method the same as the strategy called directly', () =>
    Effect.gen(function* () {
      const { direct, bridged } = yield* registeredForge(richOptions())
      const image = { text: { _tag: 'Description' as const }, address: imageAddress }
      const changedImage = {
        shownDiff: { _tag: 'AllChanges' as const, headSha: FIXTURE_HEAD_SHA },
        path: 'assets/logo.png',
        previousPath: null,
        status: 'modified' as const,
      }
      const fileText = { shownDiff: { _tag: 'AllChanges' as const, headSha: FIXTURE_HEAD_SHA }, path: 'src/queue.ts' }
      const fileDiff = {
        shownDiff: { _tag: 'AllChanges' as const, headSha: FIXTURE_HEAD_SHA },
        path: 'src/queue.ts',
        previousPath: null,
        status: 'modified' as const,
        additions: 1,
        deletions: 1,
      }
      const request = {
        repositories: [repository],
        filters: defaultPullRequestFilters,
        limit: 1,
        after: Option.none<string>(),
      }

      const viewer = yield* same(direct.strategy.viewer, bridged.viewer)
      expect(viewer).toEqual({ login: 'ada' })

      const lookup = yield* same(direct.strategy.lookUpRepository(repository), bridged.lookUpRepository(repository))
      expect(lookup).toEqual({ _tag: 'Visible', forkParent: Option.some(parentRepository) })

      const page = yield* same(direct.strategy.listPullRequests(request), bridged.listPullRequests(request))
      expect(Option.isSome(page.cursor)).toBe(true)
      expect(Option.isSome(page.rateLimit)).toBe(true)
      expect(page.readEnds[0]?.end._tag).toBe('UpdatedAt')
      if (page.readEnds[0]?.end._tag === 'UpdatedAt') {
        expect(page.readEnds[0].end.updatedAt).toEqual(DateTime.makeUnsafe('2026-12-13T10:00:00Z'))
      }

      const filterOptions = yield* same(
        direct.strategy.pullRequestFilterOptions({ kind: 'labels', repositories: [repository], search: '', limit: 10 }),
        bridged.pullRequestFilterOptions({ kind: 'labels', repositories: [repository], search: '', limit: 10 }),
      )
      expect(Option.isSome(filterOptions.rateLimit)).toBe(true)

      yield* same(direct.strategy.pullRequestDetail(target), bridged.pullRequestDetail(target))
      yield* same(direct.strategy.labelCandidates(target), bridged.labelCandidates(target))
      yield* same(direct.strategy.changeLabels(target, { add: ['bug'], remove: [] }), bridged.changeLabels(target, { add: ['bug'], remove: [] }))
      yield* same(direct.strategy.pullRequestChecks(target), bridged.pullRequestChecks(target))
      yield* same(
        direct.strategy.pullRequestFiles(target, { page: 1, expectedHeadSha: FIXTURE_HEAD_SHA }),
        bridged.pullRequestFiles(target, { page: 1, expectedHeadSha: FIXTURE_HEAD_SHA }),
      )
      yield* same(direct.strategy.pullRequestCommits(target), bridged.pullRequestCommits(target))
      yield* same(direct.strategy.pullRequestTimeline(target, 'cursor-1'), bridged.pullRequestTimeline(target, 'cursor-1'))
      yield* same(
        direct.strategy.pullRequestCommitFiles(target, FIXTURE_HEAD_SHA, { page: 1 }),
        bridged.pullRequestCommitFiles(target, FIXTURE_HEAD_SHA, { page: 1 }),
      )
      yield* same(direct.strategy.pullRequestViewedFiles(target, { after: null }), bridged.pullRequestViewedFiles(target, { after: null }))
      yield* same(
        direct.strategy.setPullRequestFileViewed(target, { path: 'src/queue.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA }),
        bridged.setPullRequestFileViewed(target, { path: 'src/queue.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA }),
      )
      yield* same(
        direct.strategy.pullRequestForBranch({ repository, headRepository: repository, headBranch: 'feature-7' }),
        bridged.pullRequestForBranch({ repository, headRepository: repository, headBranch: 'feature-7' }),
      )

      const url = new URL('https://github.com/octo-org/octo-repo/pull/7')
      const targetFromUrl = yield* same(direct.strategy.pullRequestTargetFromUrl(url), bridged.pullRequestTargetFromUrl(url))
      expect(Option.isSome(targetFromUrl)).toBe(true)
      const noTarget = yield* same(
        direct.strategy.pullRequestTargetFromUrl(new URL('https://github.com/octo-org/octo-repo/issues/7')),
        bridged.pullRequestTargetFromUrl(new URL('https://github.com/octo-org/octo-repo/issues/7')),
      )
      expect(noTarget).toEqual(Option.none())

      yield* same(direct.strategy.runAction(target, PullRequestAction.cases.ready.make({})), bridged.runAction(target, PullRequestAction.cases.ready.make({})))
      yield* same(direct.strategy.pullRequestActivity(target, { depth: 2 }), bridged.pullRequestActivity(target, { depth: 2 }))
      yield* same(direct.strategy.reviewThreadComments(target, 'thread-1', ''), bridged.reviewThreadComments(target, 'thread-1', ''))
      yield* same(direct.strategy.pullRequestReactors(target, 'comment-1'), bridged.pullRequestReactors(target, 'comment-1'))
      yield* same(direct.strategy.pullRequestImage(target, image), bridged.pullRequestImage(target, image))
      yield* same(direct.strategy.pullRequestChangedImage(target, changedImage), bridged.pullRequestChangedImage(target, changedImage))
      yield* same(direct.strategy.pullRequestFileText(target, fileText), bridged.pullRequestFileText(target, fileText))
      yield* same(direct.strategy.pullRequestFileDiff(target, fileDiff), bridged.pullRequestFileDiff(target, fileDiff))
      yield* same(direct.strategy.reviewerCandidates(target, 'grace'), bridged.reviewerCandidates(target, 'grace'))
      yield* same(
        direct.strategy.writingCompletion(target, { kind: 'mention', search: '' }),
        bridged.writingCompletion(target, { kind: 'mention', search: '' }),
      )
      yield* same(
        direct.strategy.runReviewWrite(target, PullRequestReviewWrite.cases.Comment.make({ body: 'A comment' })),
        bridged.runReviewWrite(target, PullRequestReviewWrite.cases.Comment.make({ body: 'A comment' })),
      )
      yield* same(
        direct.strategy.editPullRequestText(target, PullRequestTextEdit.cases.Title.make({ title: 'Renamed', expectedTitle: 'Update docs' })),
        bridged.editPullRequestText(target, PullRequestTextEdit.cases.Title.make({ title: 'Renamed', expectedTitle: 'Update docs' })),
      )
    }),
  )

  it.effect('passes each tagged forge error through with its tag and fields', () =>
    Effect.gen(function* () {
      const signedOutError = new ForgeSignInRequired({ host, reason: 'signed-out', message: 'Nobody is signed in.', hint: 'Run `gh auth login`.' })
      const signedOut = yield* registeredForge({ viewer: signedOutError })
      const viewerRefusal = yield* Effect.flip(signedOut.bridged.viewer)
      expect(viewerRefusal).toEqual(signedOutError)
      expect(viewerRefusal._tag).toBe('ForgeSignInRequired')
      if (viewerRefusal._tag === 'ForgeSignInRequired') expect(viewerRefusal.reason).toBe('signed-out')

      const requestFailedError = new ForgeRequestFailed({
        host,
        message: 'Search broke',
        hint: 'Try again.',
        unknown: true,
      })
      const failed = yield* registeredForge({
        viewer: 'ada',
        failSearch: () => requestFailedError,
      })
      const searchRefusal = yield* Effect.flip(
        failed.bridged.listPullRequests({
          repositories: [repository],
          filters: defaultPullRequestFilters,
          limit: 10,
          after: Option.none<string>(),
        }),
      )
      expect(searchRefusal).toEqual(requestFailedError)
      expect(searchRefusal._tag).toBe('ForgeRequestFailed')
      if (searchRefusal._tag === 'ForgeRequestFailed') {
        expect(searchRefusal.unknown).toBe(true)
        expect(searchRefusal.hint).toBe('Try again.')
      }

      const missingDetail = yield* registeredForge({ viewer: 'ada', details: [] })
      const detailRefusal = yield* Effect.flip(missingDetail.bridged.pullRequestDetail(target))
      expect(detailRefusal).toEqual(yield* Effect.flip(missingDetail.direct.strategy.pullRequestDetail(target)))
      expect(detailRefusal._tag).toBe('ForgePullRequestNotFound')
      if (detailRefusal._tag === 'ForgePullRequestNotFound') {
        expect(detailRefusal.pullRequest).toEqual(target)
        expect(detailRefusal.message).toContain('shows no pull request')
      }

      const hiddenRepository = yield* registeredForge({ viewer: 'ada', hiddenRepositories: [repository] })
      const branchRequest = { repository, headRepository: repository, headBranch: 'feature-7' }
      const repositoryRefusal = yield* Effect.flip(hiddenRepository.bridged.pullRequestForBranch(branchRequest))
      expect(repositoryRefusal).toEqual(yield* Effect.flip(hiddenRepository.direct.strategy.pullRequestForBranch(branchRequest)))
      expect(repositoryRefusal._tag).toBe('ForgeRepositoryNotFound')
      if (repositoryRefusal._tag === 'ForgeRepositoryNotFound') {
        expect(repositoryRefusal.repository).toEqual(repository)
        expect(repositoryRefusal.message).toContain('shows no repository')
      }

      const noCommit = yield* registeredForge({
        viewer: 'ada',
        details: [makePullRequestDetail({ number: 7, headSha: FIXTURE_HEAD_SHA })],
        commits: [],
      })
      const commitRefusal = yield* Effect.flip(noCommit.bridged.pullRequestCommitFiles(target, FIXTURE_HEAD_SHA, { page: 1 }))
      expect(commitRefusal).toEqual(yield* Effect.flip(noCommit.direct.strategy.pullRequestCommitFiles(target, FIXTURE_HEAD_SHA, { page: 1 })))
      expect(commitRefusal._tag).toBe('ForgeCommitNotFound')
      if (commitRefusal._tag === 'ForgeCommitNotFound') {
        expect(commitRefusal.sha).toBe(FIXTURE_HEAD_SHA)
        expect(commitRefusal.pullRequest).toEqual(target)
      }
    }),
  )

  it.effect('reaches each host’s own strategy when two are registered', () =>
    Effect.gen(function* () {
      const first = makeInMemoryForgeStrategy({
        host: 'github.com',
        viewer: 'ada',
        forgeName: 'GitHub',
        details: [makePullRequestDetail({ number: 7, headSha: FIXTURE_HEAD_SHA })],
      })
      const second = makeInMemoryForgeStrategy({ host: 'ghe.example', sshOnlyHosts: ['ssh.ghe.example'], viewer: 'grace', forgeName: 'GitHub Enterprise' })
      const kernel = yield* makeKernel([personOnlyPlugin, forgeCorePlugin([...registerForge(first.strategy), ...registerForge(second.strategy)])])
      const hosts = yield* kernel.invoke(prCockpitForgeHosts, {})
      expect(hosts.map(entry => entry.host).toSorted()).toEqual(['ghe.example', 'github.com'])

      const firstDescriptor = hosts.find(entry => entry.host === first.strategy.host)
      const secondDescriptor = hosts.find(entry => entry.host === second.strategy.host)
      if (firstDescriptor === undefined || secondDescriptor === undefined) {
        return yield* Effect.die('registered hosts missing from prCockpit.forge.hosts')
      }
      expect(secondDescriptor.sshOnlyHosts).toEqual(second.strategy.sshOnlyHosts)

      const firstForge = forgeStrategyOf(firstDescriptor, kernel)
      const secondForge = forgeStrategyOf(secondDescriptor, kernel)
      expect(yield* firstForge.viewer).toEqual({ login: 'ada' })
      expect(yield* secondForge.viewer).toEqual({ login: 'grace' })

      const secondRepository = makeRepositoryRef({ host: 'ghe.example', owner: 'ghe-org', name: 'ghe-repo' })
      yield* secondForge.listPullRequests({
        repositories: [secondRepository],
        filters: defaultPullRequestFilters,
        limit: 10,
        after: Option.none<string>(),
      })
      expect(first.searches()).toEqual([])
      expect(second.searches()).toHaveLength(1)
      expect(first.detailReads()).toEqual([])
      yield* firstForge.pullRequestDetail(target)
      expect(first.detailReads()).toEqual([target])
      expect(second.detailReads()).toEqual([])
    }),
  )

  it.effect('answers [] with no host registered and turns an absent host call into ForgeRequestFailed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([personOnlyPlugin, forgeCorePlugin()])
      expect(yield* kernel.invoke(prCockpitForgeHosts, {})).toEqual([])

      const absent = makeInMemoryForgeStrategy({ host: 'absent.example', viewer: 'ada' }).strategy
      const descriptor = ForgeDescriptor.make({
        host: absent.host,
        sshOnlyHosts: absent.sshOnlyHosts,
        forgeName: absent.forgeName,
        capabilities: absent.capabilities,
        fileListLimit: absent.fileListLimit,
        links: absent.links,
      })
      const absentForge = forgeStrategyOf(descriptor, kernel)
      const kernelError = yield* Effect.flip(kernel.invoke(prCockpitForgeViewer, { host: absent.host }))
      const refusal = yield* Effect.flip(absentForge.viewer)
      expect(refusal._tag).toBe('ForgeRequestFailed')
      if (refusal._tag === 'ForgeRequestFailed') {
        expect(refusal.host).toBe(absent.host)
        expect(refusal.message).toBe(kernelError._tag === 'ResolutionError' ? kernelError.message : '')
        expect(refusal.hint).toBe(kernelError._tag === 'ResolutionError' ? kernelError.hint : undefined)
      }
    }),
  )

  it.effect('a host plugin boots without the core plugin', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada' })
      const hostOnly = definePlugin({
        id: 'host-only',
        version: '1.0.0',
        setup: Effect.succeed(registerForge(forge.strategy)),
      })
      const kernel = yield* makeKernel([hostOnly])
      expect(yield* kernel.operations).toHaveLength(0)
    }),
  )

  it.effect('turns a kernel refusal into ForgeRequestFailed with the original message and hint', () =>
    Effect.gen(function* () {
      const { kernel, bridged } = yield* registeredForge(richOptions())
      const input = { host, pullRequest: target, change: { add: ['bug'], remove: [] } }
      const invocation = {
        participant: { id: 'agent', kind: 'agent' as const },
        scope: {},
        correlationId: 'denied',
        channel: 'web' as const,
      }
      const directDenial = yield* Effect.flip(kernel.invoke(prCockpitForgeChangeLabels, input).pipe(withInvocation(invocation)))
      const refusal = yield* Effect.flip(bridged.changeLabels(target, input.change).pipe(withInvocation(invocation)))
      expect(refusal._tag).toBe('ForgeRequestFailed')
      if (refusal._tag === 'ForgeRequestFailed' && directDenial._tag === 'OperationDenied') {
        expect(refusal.host).toBe(host)
        expect(refusal.message).toBe(directDenial.reason)
        expect(refusal.hint).toBe(directDenial.hint)
      }
    }),
  )
})

const forgeMethodOperations = {
  viewer: 'prCockpit.forge.viewer',
  lookUpRepository: 'prCockpit.forge.lookUpRepository',
  listPullRequests: 'prCockpit.forge.listPullRequests',
  pullRequestFilterOptions: 'prCockpit.forge.pullRequestFilterOptions',
  pullRequestDetail: 'prCockpit.forge.pullRequestDetail',
  labelCandidates: 'prCockpit.forge.labelCandidates',
  changeLabels: 'prCockpit.forge.changeLabels',
  pullRequestChecks: 'prCockpit.forge.pullRequestChecks',
  pullRequestFiles: 'prCockpit.forge.pullRequestFiles',
  pullRequestCommits: 'prCockpit.forge.pullRequestCommits',
  pullRequestTimeline: 'prCockpit.forge.pullRequestTimeline',
  pullRequestCommitFiles: 'prCockpit.forge.pullRequestCommitFiles',
  pullRequestViewedFiles: 'prCockpit.forge.pullRequestViewedFiles',
  setPullRequestFileViewed: 'prCockpit.forge.setPullRequestFileViewed',
  pullRequestForBranch: 'prCockpit.forge.pullRequestForBranch',
  pullRequestTargetFromUrl: 'prCockpit.forge.pullRequestTargetFromUrl',
  runAction: 'prCockpit.forge.runAction',
  pullRequestActivity: 'prCockpit.forge.pullRequestActivity',
  reviewThreadComments: 'prCockpit.forge.reviewThreadComments',
  pullRequestReactors: 'prCockpit.forge.pullRequestReactors',
  pullRequestImage: 'prCockpit.forge.pullRequestImage',
  pullRequestChangedImage: 'prCockpit.forge.pullRequestChangedImage',
  pullRequestFileText: 'prCockpit.forge.pullRequestFileText',
  pullRequestFileDiff: 'prCockpit.forge.pullRequestFileDiff',
  reviewerCandidates: 'prCockpit.forge.reviewerCandidates',
  writingCompletion: 'prCockpit.forge.writingCompletion',
  runReviewWrite: 'prCockpit.forge.runReviewWrite',
  editPullRequestText: 'prCockpit.forge.editPullRequestText',
} satisfies Record<Exclude<keyof ForgeStrategy, keyof ForgeDescriptor>, string>

describe('the forge operation set', () => {
  it.effect('covers every ForgeStrategy method and is registered by the core plugin', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([forgeCorePlugin()])
      const forgeOperations = (yield* kernel.operations).filter(operation => operation.id.startsWith('prCockpit.forge.'))
      const ids = forgeOperations.map(operation => operation.id).toSorted()
      expect(ids).toEqual(['prCockpit.forge.hosts', ...Object.values(forgeMethodOperations)].toSorted())
      const coreIds = new Set(prCockpitOperations.map(operation => operation.id))
      for (const id of ids) expect(coreIds.has(id)).toBe(true)
    }),
  )

  it.effect('marks every method operation as an internal seam and keeps the five writes person-only', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([forgeCorePlugin()])
      const operations = yield* kernel.operations
      for (const operation of operations.filter(entry => entry.id.startsWith('prCockpit.forge.'))) {
        expect(operation.exposure).toBeUndefined()
        if (operation.id !== 'prCockpit.forge.hosts') expect(operation.seam).toBe(true)
      }
      const writes = [
        { method: 'changeLabels', personOnly: 'change the labels in PR Cockpit' },
        { method: 'setPullRequestFileViewed', personOnly: 'mark the file viewed or unviewed in PR Cockpit' },
        { method: 'runAction', personOnly: 'confirm the action on the pull request in PR Cockpit' },
        { method: 'runReviewWrite', personOnly: 'submit the comment or review action in PR Cockpit' },
        { method: 'editPullRequestText', personOnly: 'save the title or description in PR Cockpit' },
      ] as const
      for (const { method, personOnly } of writes) {
        const operation = operations.find(entry => entry.id === forgeMethodOperations[method])
        expect(operation?.kind).toBe('mutation')
        expect(operation?.personOnly).toBe(personOnly)
        expect(operation?.description).toContain('Runs only when the person asked.')
      }
    }),
  )

  it.effect('refuses the five writes to agents, automations, MCP callers and services, and lets a person write', () =>
    Effect.gen(function* () {
      const detail = makePullRequestDetail({ number: 7, title: 'Update docs', headSha: FIXTURE_HEAD_SHA, headBranch: 'feature-7' })
      const makeKernelFor = () => {
        const forge = makeInMemoryForgeStrategy({
          viewer: 'ada',
          forgeName: 'GitHub',
          details: [detail],
          activities: [
            {
              pullRequest: target,
              activity: makePullRequestActivity({ comments: [makePullRequestComment({ id: 'comment-1' })] }),
            },
          ],
          labelCandidates: [{ name: 'bug', color: 'd73a4a', description: null }],
        })
        return { forge, kernel: makeKernel([personOnlyPlugin, forgeCorePlugin(registerForge(forge.strategy))]) }
      }
      const web = { scope: {}, correlationId: 'write', channel: 'web' } as const
      const asParticipant = (kind: 'agent' | 'automation' | 'mcp' | 'service' | 'human') => ({
        ...web,
        participant: { id: 'caller', kind },
      })

      const changeLabelsInput = { host, pullRequest: target, change: { add: ['bug'], remove: [] } }
      {
        const { forge, kernel } = makeKernelFor()
        const k = yield* kernel
        const call = k.invoke(prCockpitForgeChangeLabels, changeLabelsInput)
        for (const kind of ['agent', 'automation', 'mcp', 'service'] as const) {
          const refusal = yield* Effect.flip(call.pipe(withInvocation(asParticipant(kind))))
          expect(refusal._tag).toBe('OperationDenied')
          expect(forge.labelChangeRuns()).toEqual([])
        }
        const result = yield* call.pipe(withInvocation(asParticipant('human')))
        expect(result).toEqual({ _tag: 'Done' })
        expect(forge.labelChangeRuns()).toEqual([{ pullRequest: target, change: changeLabelsInput.change }])
      }

      const setViewedInput = {
        host,
        pullRequest: target,
        write: { path: 'src/queue.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA },
      }
      {
        const { kernel } = makeKernelFor()
        const k = yield* kernel
        const call = k.invoke(prCockpitForgeSetPullRequestFileViewed, setViewedInput)
        for (const kind of ['agent', 'automation', 'mcp', 'service'] as const) {
          const refusal = yield* Effect.flip(call.pipe(withInvocation(asParticipant(kind))))
          expect(refusal._tag).toBe('OperationDenied')
        }
        const before = yield* k.invoke(prCockpitForgePullRequestViewedFiles, { host, pullRequest: target })
        expect(before.states['src/queue.ts']).toBeUndefined()
        const result = yield* call.pipe(withInvocation(asParticipant('human')))
        expect(result).toEqual({ _tag: 'Done' })
        const after = yield* k.invoke(prCockpitForgePullRequestViewedFiles, { host, pullRequest: target })
        expect(after.states['src/queue.ts']).toBe('viewed')
      }

      const runActionInput = { host, pullRequest: target, action: PullRequestAction.cases.ready.make({}) }
      {
        const { forge, kernel } = makeKernelFor()
        const k = yield* kernel
        const call = k.invoke(prCockpitForgeRunAction, runActionInput)
        for (const kind of ['agent', 'automation', 'mcp', 'service'] as const) {
          const refusal = yield* Effect.flip(call.pipe(withInvocation(asParticipant(kind))))
          expect(refusal._tag).toBe('OperationDenied')
          expect(forge.actionRuns()).toEqual([])
        }
        const result = yield* call.pipe(withInvocation(asParticipant('human')))
        expect(result).toEqual({ _tag: 'Done' })
        expect(forge.actionRuns()).toHaveLength(1)
      }

      const runReviewWriteInput = {
        host,
        pullRequest: target,
        write: PullRequestReviewWrite.cases.Comment.make({ body: 'A comment' }),
      }
      {
        const { forge, kernel } = makeKernelFor()
        const k = yield* kernel
        const call = k.invoke(prCockpitForgeRunReviewWrite, runReviewWriteInput)
        for (const kind of ['agent', 'automation', 'mcp', 'service'] as const) {
          const refusal = yield* Effect.flip(call.pipe(withInvocation(asParticipant(kind))))
          expect(refusal._tag).toBe('OperationDenied')
          expect(forge.reviewWrites()).toEqual([])
        }
        const result = yield* call.pipe(withInvocation(asParticipant('human')))
        expect(result).toEqual({ _tag: 'Done' })
        expect(forge.reviewWrites()).toHaveLength(1)
      }

      const editTextInput = {
        host,
        pullRequest: target,
        edit: PullRequestTextEdit.cases.Title.make({ title: 'Renamed', expectedTitle: 'Update docs' }),
      }
      {
        const { forge, kernel } = makeKernelFor()
        const k = yield* kernel
        const call = k.invoke(prCockpitForgeEditPullRequestText, editTextInput)
        for (const kind of ['agent', 'automation', 'mcp', 'service'] as const) {
          const refusal = yield* Effect.flip(call.pipe(withInvocation(asParticipant(kind))))
          expect(refusal._tag).toBe('OperationDenied')
          expect(forge.textEdits()).toEqual([])
        }
        const result = yield* call.pipe(withInvocation(asParticipant('human')))
        expect(result).toEqual({ _tag: 'Done' })
        expect(forge.textEdits()).toHaveLength(1)
      }
    }),
  )
})
