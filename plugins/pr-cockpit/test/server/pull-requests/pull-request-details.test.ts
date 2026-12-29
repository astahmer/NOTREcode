import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import type { ProjectRef } from '../../../src/domain/forge-repository.ts'
import { PullRequestTarget } from '../../../src/domain/pull-request-target.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import {
  makePullRequestActivity,
  makePullRequestCheck,
  makePullRequestCommit,
  makePullRequestDetail,
  makePullRequestFile,
  makePullRequestListEntry,
  makePullRequestTarget,
  makePullRequestTimeline,
  makeRepositoryRef,
  makeReviewThread,
  makeTimelineCommit,
} from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { GraphqlReplay } from '../../support/replaying-github-port.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'
import { ForgeRateLimits, makeForgeRateLimits } from '../../../src/server/forge/forge-rate-limits.ts'
import { makeForgeRegistry, ForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import type { ForgeStrategy } from '../../../src/server/forge/forge-strategy.ts'
import { ProjectDirectory } from '../../../src/server/projects/project-directory.ts'
import { Repositories } from '../../../src/server/repositories/repositories.ts'
import { makePullRequestDetails } from '../../../src/server/pull-requests/pull-request-details.ts'
import { makePullRequestList, PullRequestList } from '../../../src/server/pull-requests/pull-request-list.ts'
import { makeRefetchSignals, RefetchSignals } from '../../../src/server/pull-requests/refetch-signals.ts'

const octoRepo = makeRepositoryRef()
const project: ProjectRef = { path: '/work/octo-repo', name: 'octo-repo' }
const target = makePullRequestTarget(7)
const openDetail = makePullRequestDetail({ number: 7, title: 'Add the merge queue', checksState: 'pending' })

const makeHarness = (forges: ReadonlyArray<{ readonly strategy: ForgeStrategy }>) =>
  Effect.gen(function* () {
    const refetchSignals = yield* makeRefetchSignals
    const registry = makeForgeRegistry(forges.map(forge => forge.strategy))
    const pullRequestList = yield* makePullRequestList.pipe(
      Effect.provideService(Repositories, Repositories.of({ originOf: () => Effect.succeed(octoRepo) })),
      Effect.provideService(ForgeRegistry, registry),
      Effect.provideService(RefetchSignals, refetchSignals),
      Effect.provideService(ForgeRateLimits, yield* makeForgeRateLimits),
    )
    const service = yield* makePullRequestDetails.pipe(
      Effect.provideService(ForgeRegistry, registry),
      Effect.provideService(RefetchSignals, refetchSignals),
      Effect.provideService(PullRequestList, pullRequestList),
    )

    const nextSignals = (count: number) =>
      Effect.gen(function* () {
        const follower = yield* refetchSignals.signals.pipe(Stream.take(count), Stream.runCollect, Effect.forkScoped)
        yield* Effect.yieldNow

        return follower
      })
    const list = pullRequestList
      .list({})
      .pipe(Effect.provideService(ProjectDirectory, ProjectDirectory.of({ listProjects: Effect.succeed({ projects: [project], workingFolders: [] }) })))
    return { service, nextSignals, list }
  })

const forgeWith = (options: Partial<Parameters<typeof makeInMemoryForgeStrategy>[0]> = {}) =>
  makeInMemoryForgeStrategy({ viewer: 'ada', forgeName: 'Example forge', details: [openDetail], ...options })

describe('PullRequestDetails.detail', () => {
  it.effect('answers the pull request in full, with the forge’s name and capabilities', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const forge = forgeWith({ capabilities: { actions: ['merge'], mergeMethods: ['rebase'] } })
      const { service } = yield* makeHarness([forge])

      const output = yield* service.detail(target)

      expect(output).toEqual({
        _tag: 'Found',
        detail: openDetail,
        forgeName: 'Example forge',
        capabilities: { actions: ['merge'], mergeMethods: ['rebase'] },
        fetchedAt: expect.objectContaining({ epochMilliseconds: Date.UTC(2026, 11, 13, 12, 0, 0) }),
      })
      expect(forge.detailReads()).toEqual([target])
    }),
  )

  it.effect('answers each way a read can fail as an outcome: not found, sign-in required, a failed forge, an unsupported host', () =>
    Effect.gen(function* () {
      const host = ForgeHost.make('github.com')
      const missing = yield* makeHarness([forgeWith({ details: [] })])
      const signedOut = yield* makeHarness([
        forgeWith({ viewer: new ForgeSignInRequired({ host, reason: 'signed-out', message: 'Nobody is signed in.', hint: 'Run `gh auth login`.' }) }),
      ])
      const failing = yield* makeHarness([forgeWith({ viewer: new ForgeRequestFailed({ host, message: 'Example forge answered 502' }) })])
      const unsupported = PullRequestTarget.make({ ...target, host: ForgeHost.make('forge.example') })

      expect(yield* missing.service.detail(target)).toMatchObject({ _tag: 'NotFound', message: expect.stringContaining('github.com/octo-org/octo-repo#7') })
      expect(yield* signedOut.service.detail(target)).toEqual({
        _tag: 'SignInRequired',
        host: 'github.com',
        forgeName: 'Example forge',
        reason: 'signed-out',
        message: 'Nobody is signed in.',
        hint: 'Run `gh auth login`.',
      })
      expect(yield* failing.service.detail(target)).toEqual({
        _tag: 'ForgeRequestFailed',
        host: 'github.com',
        forgeName: 'Example forge',
        message: 'Example forge answered 502',
      })
      expect(yield* missing.service.detail(unsupported)).toEqual({
        _tag: 'UnsupportedHost',
        host: 'forge.example',
        message: 'No forge PR Cockpit knows serves forge.example',
      })
      expect(yield* missing.service.checks(unsupported)).toMatchObject({ _tag: 'UnsupportedHost' })
    }),
  )

  it.effect('shares an open pull request’s detail for 60 seconds, whatever case its repository is written in', () =>
    Effect.gen(function* () {
      const forge = forgeWith()
      const { service } = yield* makeHarness([forge])

      yield* service.detail(target)
      yield* service.detail(PullRequestTarget.make({ ...target, repository: 'Octo-Org/Octo-Repo' }))
      yield* TestClock.adjust('59 seconds')
      yield* service.detail(target)
      expect(forge.detailReads()).toHaveLength(1)

      yield* TestClock.adjust('2 seconds')
      yield* service.detail(target)
      expect(forge.detailReads()).toHaveLength(2)
    }),
  )

  it.effect('shares a merged pull request’s detail for 10 minutes', () =>
    Effect.gen(function* () {
      const forge = forgeWith({ details: [makePullRequestDetail({ number: 7, state: 'merged', mergedAt: '2026-12-12T10:00:00Z' })] })
      const { service } = yield* makeHarness([forge])

      yield* service.detail(target)
      yield* TestClock.adjust('9 minutes')
      yield* service.detail(target)
      expect(forge.detailReads()).toHaveLength(1)

      yield* TestClock.adjust('2 minutes')
      yield* service.detail(target)
      expect(forge.detailReads()).toHaveLength(2)
    }),
  )

  it.effect('never shares a failed read: the next read asks the forge again', () =>
    Effect.gen(function* () {
      const forge = forgeWith({ details: [] })
      const { service } = yield* makeHarness([forge])

      yield* service.detail(target)
      yield* service.detail(target)

      expect(forge.detailReads()).toHaveLength(2)
    }),
  )
})

describe('PullRequestDetails.checks', () => {
  it.effect('answers every check on the head commit with their rollup, shared for 15 seconds', () =>
    Effect.gen(function* () {
      const failing = makePullRequestCheck({ name: 'unit', status: 'failure' })
      const forge = forgeWith({ checks: [{ pullRequest: target, checks: [makePullRequestCheck(), failing] }] })
      const { service } = yield* makeHarness([forge])

      const output = yield* service.checks(target)
      yield* TestClock.adjust('14 seconds')
      yield* service.checks(target)

      expect(output).toMatchObject({ _tag: 'Found', checks: { headSha: openDetail.headSha, rollup: 'failing', checks: [makePullRequestCheck(), failing] } })
      expect(forge.checksReads()).toHaveLength(1)

      yield* TestClock.adjust('2 seconds')
      yield* service.checks(target)
      expect(forge.checksReads()).toHaveLength(2)
    }),
  )
})

describe('PullRequestDetails.invalidate', () => {
  it.effect('forgets one pull request’s detail and checks, and signals that pull request only', () =>
    Effect.gen(function* () {
      const other = makePullRequestDetail({ number: 8 })
      const forge = forgeWith({ details: [openDetail, other] })
      const harness = yield* makeHarness([forge])
      yield* harness.service.detail(target)
      yield* harness.service.checks(target)
      yield* harness.service.detail(makePullRequestTarget(8))
      const follower = yield* harness.nextSignals(1)

      const { invalidatedAt } = yield* harness.service.invalidate(Option.some(target))
      yield* harness.service.detail(target)
      yield* harness.service.checks(target)
      yield* harness.service.detail(makePullRequestTarget(8))

      expect(forge.detailReads().map(read => read.number)).toEqual([7, 8, 7])
      expect(forge.checksReads()).toHaveLength(2)
      expect(yield* Fiber.join(follower)).toEqual([{ reason: 'invalidated', at: invalidatedAt, pullRequest: target }])
    }),
  )

  it.effect('forgets every shared answer, the list’s included, and signals everything, when no pull request is named', () =>
    Effect.gen(function* () {
      const forge = forgeWith({ pullRequests: [makePullRequestListEntry({ number: 7 })] })
      const harness = yield* makeHarness([forge])
      yield* harness.list
      yield* harness.service.detail(target)
      const follower = yield* harness.nextSignals(1)

      const { invalidatedAt } = yield* harness.service.invalidate(Option.none())
      yield* harness.list
      yield* harness.service.detail(target)

      expect(forge.searches()).toHaveLength(2)
      expect(forge.detailReads()).toHaveLength(2)
      expect(yield* Fiber.join(follower)).toEqual([{ reason: 'invalidated', at: invalidatedAt }])
    }),
  )
})

describe('PullRequestDetails.files', () => {
  it.effect('answers the changed files, shared for 60 seconds and read again once the pull request is seen to change', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile()
      const forge = forgeWith({ files: [{ pullRequest: target, files: [file] }] })
      const { service } = yield* makeHarness([forge])
      yield* service.detail(target)

      expect(yield* service.files(target)).toMatchObject({ _tag: 'Found', files: { files: [file], truncated: false } })
      yield* service.files(target)
      expect(forge.filesReads()).toHaveLength(1)

      yield* TestClock.adjust('61 seconds')
      yield* service.files(target)
      expect(forge.filesReads()).toHaveLength(2)

      forge.updateDetail({ ...openDetail, headSha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567' })
      yield* service.detail(target)
      yield* service.files(target)
      expect(forge.filesReads()).toHaveLength(3)

      yield* service.invalidate(Option.some(target))
      yield* service.files(target)
      expect(forge.filesReads()).toHaveLength(4)
    }),
  )

  it.effect('drops the cached files of the old base when a fresh detail names another base', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const file = makePullRequestFile()
      const forge = forgeWith({ files: [{ pullRequest: target, files: [file] }] })
      const { service } = yield* makeHarness([forge])
      yield* service.detail(target)
      yield* TestClock.adjust('50 seconds')
      yield* service.files(target)
      expect(forge.filesReads()).toHaveLength(1)

      forge.updateDetail({ ...openDetail, baseBranch: 'develop' })
      yield* TestClock.adjust('11 seconds')
      yield* service.detail(target)
      yield* service.files(target)
      expect(forge.filesReads()).toHaveLength(2)
    }),
  )

  it.effect('reads a later page against its shown head, answers HeadMoved for another head and caches each page apart', () =>
    Effect.gen(function* () {
      const pushed = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
      const files = Array.from({ length: 30 }, (_, index) => makePullRequestFile({ path: `f${index}.ts` }))
      const forge = forgeWith({ files: [{ pullRequest: target, files }] })
      const { service } = yield* makeHarness([forge])

      expect(yield* service.files(target)).toMatchObject({ _tag: 'Found', files: { files, truncated: false } })
      expect(yield* service.files({ ...target, page: 4, expectedHeadSha: openDetail.headSha })).toMatchObject({
        _tag: 'Found',
        files: { files: [], truncated: false },
      })
      yield* service.files({ ...target, page: 4, expectedHeadSha: openDetail.headSha })
      expect(forge.filesReads()).toHaveLength(2)

      forge.updateDetail({ ...openDetail, headSha: pushed })
      const moved = yield* service.files({ ...target, page: 5, expectedHeadSha: openDetail.headSha })
      expect(moved).toMatchObject({ _tag: 'HeadMoved', headSha: pushed })
      expect(moved).toHaveProperty('fetchedAt')
    }),
  )

  it.effect('answers a missing pull request and an unsupported host as outcomes', () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness([forgeWith({ details: [] })])

      expect(yield* service.files(target)).toMatchObject({ _tag: 'NotFound' })
      expect(yield* service.files(PullRequestTarget.make({ ...target, host: ForgeHost.make('forge.example') }))).toMatchObject({ _tag: 'UnsupportedHost' })
    }),
  )
})

describe('PullRequestDetails.commits', () => {
  const olderSha = '1234567890abcdef1234567890abcdef12345678'

  it.effect('answers the commits shared for 60 seconds, and drops them when the pull request changed or is refreshed', () =>
    Effect.gen(function* () {
      const older = makePullRequestCommit({ sha: olderSha, message: 'Earlier commit' })
      const newer = makePullRequestCommit()
      const forge = forgeWith({ commits: [{ pullRequest: target, commits: [older, newer] }] })
      const { service } = yield* makeHarness([forge])

      const first = yield* service.commits(target)
      yield* service.detail(target)
      yield* service.commits(target)

      expect(first).toMatchObject({
        _tag: 'Found',
        commits: { headSha: openDetail.headSha, commits: [older, newer], truncated: false },
      })
      expect(first).toHaveProperty('fetchedAt')
      expect(forge.commitsReads()).toHaveLength(1)

      yield* TestClock.adjust('59 seconds')
      yield* service.commits(target)
      expect(forge.commitsReads()).toHaveLength(1)

      yield* TestClock.adjust('2 seconds')
      yield* service.commits(target)
      expect(forge.commitsReads()).toHaveLength(2)

      const pushed = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
      forge.updateDetail({ ...openDetail, headSha: pushed })
      yield* service.detail(target)
      expect(yield* service.commits(target)).toMatchObject({ _tag: 'Found', commits: { headSha: pushed } })
      expect(forge.commitsReads()).toHaveLength(3)

      yield* service.invalidate(Option.some(target))
      expect(yield* service.commits(target)).toMatchObject({ _tag: 'Found', commits: { headSha: pushed } })
      expect(forge.commitsReads()).toHaveLength(4)
    }),
  )

  it.effect('does not keep failed commits reads, and answers an unsupported host', () =>
    Effect.gen(function* () {
      const forge = forgeWith({ details: [] })
      const { service } = yield* makeHarness([forge])

      expect(yield* service.commits(target)).toMatchObject({ _tag: 'NotFound' })
      expect(yield* service.commits(target)).toMatchObject({ _tag: 'NotFound' })
      expect(forge.commitsReads()).toHaveLength(2)
      expect(yield* service.commits(PullRequestTarget.make({ ...target, host: ForgeHost.make('forge.example') }))).toEqual({
        _tag: 'UnsupportedHost',
        host: 'forge.example',
        message: 'No forge PR Cockpit knows serves forge.example',
      })
    }),
  )
})

describe('PullRequestDetails.commitFiles', () => {
  const olderSha = '1234567890abcdef1234567890abcdef12345678'

  it.effect('answers one commit’s files shared for 60 seconds, keeps them on a new push, and drops them on an explicit refresh', () =>
    Effect.gen(function* () {
      const file = makePullRequestFile()
      const commit = { ...makePullRequestCommit(), parentSha: olderSha, files: [file] }
      const forge = forgeWith({ commits: [{ pullRequest: target, commits: [commit] }] })
      const { service } = yield* makeHarness([forge])
      const input = { pullRequest: target, sha: commit.sha }

      const first = yield* service.commitFiles(input)
      yield* service.detail(target)
      yield* service.commitFiles(input)

      expect(first).toMatchObject({
        _tag: 'Found',
        commitFiles: { sha: commit.sha, parentSha: olderSha, isMerge: false, files: [file], truncated: false },
      })
      expect(first).toHaveProperty('fetchedAt')
      expect(forge.commitFilesReads()).toHaveLength(1)

      yield* TestClock.adjust('59 seconds')
      yield* service.commitFiles(input)
      expect(forge.commitFilesReads()).toHaveLength(1)

      yield* TestClock.adjust('2 seconds')
      yield* service.commitFiles(input)
      expect(forge.commitFilesReads()).toHaveLength(2)

      forge.updateDetail({ ...openDetail, headSha: '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567' })
      yield* service.detail(target)
      expect(yield* service.commitFiles(input)).toMatchObject({ _tag: 'Found', commitFiles: { sha: commit.sha } })
      expect(forge.commitFilesReads()).toHaveLength(2)

      yield* service.invalidate(Option.some(target))
      yield* service.commitFiles(input)
      expect(forge.commitFilesReads()).toHaveLength(3)

      yield* service.invalidate(Option.none())
      yield* service.commitFiles(input)
      expect(forge.commitFilesReads()).toHaveLength(4)
    }),
  )

  it.effect('caches a later page of commit files apart from the first read', () =>
    Effect.gen(function* () {
      const commit = { ...makePullRequestCommit(), parentSha: olderSha, files: [makePullRequestFile()] }
      const forge = forgeWith({ commits: [{ pullRequest: target, commits: [commit] }] })
      const { service } = yield* makeHarness([forge])

      expect(yield* service.commitFiles({ pullRequest: target, sha: commit.sha })).toMatchObject({ _tag: 'Found' })
      expect(yield* service.commitFiles({ pullRequest: target, sha: commit.sha, page: 4 })).toMatchObject({
        _tag: 'Found',
        commitFiles: { sha: commit.sha, files: [], truncated: false },
      })
      yield* service.commitFiles({ pullRequest: target, sha: commit.sha, page: 4 })
      expect(forge.commitFilesReads()).toHaveLength(2)
    }),
  )

  it.effect('answers commit not found as its own outcome, keeps pull request not found apart, and does not keep failures', () =>
    Effect.gen(function* () {
      const commit = makePullRequestCommit()
      const forge = forgeWith({ commits: [{ pullRequest: target, commits: [commit] }] })
      const { service } = yield* makeHarness([forge])
      const missingSha = 'ffffffffffffffffffffffffffffffffffffffff'

      const missingCommit = yield* service.commitFiles({ pullRequest: target, sha: missingSha })
      expect(missingCommit).toMatchObject({ _tag: 'CommitNotFound', message: expect.stringContaining('no commit') })
      yield* service.commitFiles({ pullRequest: target, sha: missingSha })
      expect(forge.commitFilesReads()).toHaveLength(2)

      expect(yield* service.commitFiles({ pullRequest: makePullRequestTarget(99), sha: missingSha })).toMatchObject({ _tag: 'NotFound' })
      expect(
        yield* service.commitFiles({
          pullRequest: PullRequestTarget.make({ ...target, host: ForgeHost.make('forge.example') }),
          sha: missingSha,
        }),
      ).toEqual({
        _tag: 'UnsupportedHost',
        host: 'forge.example',
        message: 'No forge PR Cockpit knows serves forge.example',
      })
    }),
  )

  it.effect('answers a missing commit, an unreachable pull request and a too-large diff from GitHub as their own outcomes', () =>
    Effect.gen(function* () {
      const noCommitSha = '1111111111111111111111111111111111111111'
      const goneSha = '2222222222222222222222222222222222222222'
      const tooLargeSha = '3333333333333333333333333333333333333333'
      const restFailure = (status: number, refusal?: string) => ({
        _tag: 'Failure' as const,
        error: new GitHubRequestFailed({ host: target.host, status, message: `answered ${status}`, ...(refusal === undefined ? null : { refusal }) }),
      })
      const replaying = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: () => ({ _tag: 'Failure', error: new GitHubRequestFailed({ host: target.host, status: null, message: 'unexpected query' }) }),
        answerRest: request => {
          if (request.path.includes(goneSha) || request.path.includes('/pulls/7/files')) {
            return restFailure(404)
          }
          if (request.path.includes(noCommitSha)) {
            return restFailure(422, `No commit found for SHA: ${noCommitSha}`)
          }
          if (request.path.includes(tooLargeSha)) {
            return restFailure(422, 'The diff is too large')
          }
          return restFailure(500)
        },
      })
      const strategy = yield* makeGitHubStrategy(replaying.port)
      const { service } = yield* makeHarness([{ strategy }])

      expect(yield* service.commitFiles({ pullRequest: target, sha: noCommitSha })).toMatchObject({
        _tag: 'CommitNotFound',
        message: expect.stringContaining('no longer shows'),
      })
      expect(yield* service.commitFiles({ pullRequest: target, sha: tooLargeSha })).toMatchObject({
        _tag: 'ForgeRequestFailed',
        host: 'github.com',
        forgeName: 'GitHub',
        message: expect.stringContaining('answered 422'),
      })
      const goneCommit = yield* service.commitFiles({ pullRequest: target, sha: goneSha })
      const goneFiles = yield* service.files(target)
      expect(goneCommit).toMatchObject({ _tag: 'NotFound', message: 'GitHub shows no pull request github.com/octo-org/octo-repo#7' })
      expect(goneCommit).toEqual(goneFiles)
    }),
  )
})

describe('PullRequestDetails consistency signals', () => {
  it.effect('signals a pull request changed, and has the list read the forge again, when a fresh detail differs from the last', () =>
    Effect.gen(function* () {
      const forge = forgeWith({ pullRequests: [makePullRequestListEntry({ number: 7 })] })
      const harness = yield* makeHarness([forge])
      yield* harness.service.detail(target)
      yield* harness.list
      const follower = yield* harness.nextSignals(2)

      forge.updateDetail({ ...openDetail, checksState: 'failing' })
      yield* harness.service.invalidate(Option.some(target))
      yield* harness.service.detail(target)
      yield* harness.list

      expect(yield* Fiber.join(follower)).toEqual([
        { reason: 'invalidated', at: expect.anything(), pullRequest: target },
        { reason: 'pull-request-changed', at: expect.anything(), pullRequest: target },
      ])
      expect(forge.searches()).toHaveLength(2)
    }),
  )

  it.effect('signals nothing on a first read, nor when a fresh read finds the same facts', () =>
    Effect.gen(function* () {
      const forge = forgeWith()
      const harness = yield* makeHarness([forge])
      const follower = yield* harness.nextSignals(1)

      yield* harness.service.detail(target)
      yield* TestClock.adjust('61 seconds')
      yield* harness.service.detail(target)
      yield* harness.service.invalidate(Option.some(target))

      expect(yield* Fiber.join(follower)).toEqual([expect.objectContaining({ reason: 'invalidated' })])
    }),
  )

  it.effect('signals a pull request changed when its checks roll up differently than at the last read', () =>
    Effect.gen(function* () {
      const forge = forgeWith({ checks: [{ pullRequest: target, checks: [makePullRequestCheck({ status: 'pending' })] }] })
      const harness = yield* makeHarness([forge])
      yield* harness.service.checks(target)
      const follower = yield* harness.nextSignals(1)

      forge.updateChecks(target, [makePullRequestCheck({ status: 'success' })])
      yield* TestClock.adjust('16 seconds')
      yield* harness.service.checks(target)

      expect(yield* Fiber.join(follower)).toEqual([{ reason: 'pull-request-changed', at: expect.anything(), pullRequest: target }])
    }),
  )
})

describe('PullRequestDetails.timeline', () => {
  it.effect('answers the newest events and an earlier page, shared for 60 seconds, and drops them when the pull request changed or is refreshed', () =>
    Effect.gen(function* () {
      const newest = makePullRequestTimeline({
        events: [makeTimelineCommit({ id: 'c2', committedAt: '2026-12-12T09:00:00Z' })],
        hasEarlier: true,
        earlierCursor: 'cursor-1',
      })
      const older = makePullRequestTimeline({
        events: [makeTimelineCommit({ id: 'c1', committedAt: '2026-12-11T09:00:00Z' })],
      })
      const forge = forgeWith({
        timelines: [{ pullRequest: target, timeline: before => (before === null ? newest : older) }],
      })
      const { service } = yield* makeHarness([forge])

      const first = yield* service.timeline({ pullRequest: target, before: null })
      yield* service.detail(target)
      yield* service.timeline({ pullRequest: target, before: null })

      expect(first).toMatchObject({ _tag: 'Found', timeline: newest })
      expect(first).toHaveProperty('fetchedAt')
      expect(yield* service.timeline({ pullRequest: target, before: 'cursor-1' })).toMatchObject({ _tag: 'Found', timeline: older })
      expect(forge.timelineReads().map(read => read.before)).toEqual([null, 'cursor-1'])
      expect(forge.commitsReads()).toEqual([])

      yield* TestClock.adjust('59 seconds')
      yield* service.timeline({ pullRequest: target, before: null })
      expect(forge.timelineReads()).toHaveLength(2)

      yield* TestClock.adjust('2 seconds')
      yield* service.timeline({ pullRequest: target, before: null })
      expect(forge.timelineReads()).toHaveLength(3)

      const pushed = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
      forge.updateDetail({ ...openDetail, headSha: pushed })
      yield* service.detail(target)
      yield* service.timeline({ pullRequest: target, before: null })
      expect(forge.timelineReads()).toHaveLength(4)

      yield* service.invalidate(Option.some(target))
      yield* service.timeline({ pullRequest: target, before: 'cursor-1' })
      expect(forge.timelineReads()).toHaveLength(5)
    }),
  )

  it.effect('does not keep a failed timeline read, answers an unsupported host, and names a missing pull request', () =>
    Effect.gen(function* () {
      const failing = forgeWith({
        failTimeline: () => new ForgeRequestFailed({ host: ForgeHost.make('github.com'), message: 'answered 502' }),
      })
      const { service } = yield* makeHarness([failing])

      expect(yield* service.timeline({ pullRequest: target, before: null })).toMatchObject({
        _tag: 'ForgeRequestFailed',
        host: 'github.com',
        forgeName: 'Example forge',
        message: 'answered 502',
      })
      yield* service.timeline({ pullRequest: target, before: null })
      expect(failing.timelineReads()).toHaveLength(2)
      expect(yield* service.timeline({ pullRequest: PullRequestTarget.make({ ...target, host: ForgeHost.make('forge.example') }), before: null })).toEqual({
        _tag: 'UnsupportedHost',
        host: 'forge.example',
        message: 'No forge PR Cockpit knows serves forge.example',
      })
      const missing = yield* makeHarness([forgeWith({ details: [] })])
      expect(yield* missing.service.timeline({ pullRequest: target, before: null })).toMatchObject({ _tag: 'NotFound' })
    }),
  )
})

type ActivityConnectionSpec = {
  readonly ids: ReadonlyArray<string>
  readonly next?: string | null
  readonly total?: number
}

interface ActivityReplaySpec {
  readonly head?: string
  readonly comments?: ActivityConnectionSpec | null
  readonly reviews?: ActivityConnectionSpec | null
  readonly threads?: ActivityConnectionSpec | null
}

const remarkNode = (id: string) => ({
  id,
  body: `Body of ${id}`,
  createdAt: '2026-12-13T10:00:00Z',
  lastEditedAt: null,
  url: `https://github.com/octo-org/octo-repo/pull/7#${id}`,
  isMinimized: false,
  author: { login: 'grace', avatarUrl: 'https://avatars.example/grace' },
  reactionGroups: [],
})
const commentNode = (id: string) => ({ ...remarkNode(id), viewerDidAuthor: false, viewerCanUpdate: true })
const reviewNode = (id: string, head: string) => ({
  ...remarkNode(id),
  state: 'APPROVED',
  submittedAt: '2026-12-13T12:00:00Z',
  commit: { oid: head },
  viewerDidAuthor: false,
})
const threadNode = (id: string) => ({
  id,
  path: 'src/queue.ts',
  diffSide: 'RIGHT',
  line: 12,
  startLine: null,
  isResolved: false,
  isOutdated: false,
  viewerCanReply: true,
  viewerCanResolve: true,
  viewerCanUnresolve: false,
  firstComment: { nodes: [{ diffHunk: '@@ -10,2 +10,3 @@\n+const open = true' }] },
  comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ ...commentNode(`${id}-comment`), state: 'SUBMITTED' }] },
})
const connection = <Node>(spec: ActivityConnectionSpec, node: (id: string) => Node) => ({
  totalCount: spec.total ?? spec.ids.length,
  pageInfo: { hasNextPage: (spec.next ?? null) !== null, endCursor: spec.next ?? null },
  nodes: spec.ids.map(node),
})
const activityReplay = (spec: ActivityReplaySpec = {}): GraphqlReplay => {
  const head = spec.head ?? openDetail.headSha
  const comments = spec.comments === null ? null : (spec.comments ?? { ids: [] })
  const reviews = spec.reviews === null ? null : (spec.reviews ?? { ids: [] })
  const threads = spec.threads === null ? null : (spec.threads ?? { ids: [] })
  const pullRequest = {
    id: 'PR_kwDOAbCdEf5xYz12',
    headRefOid: head,
    locked: false,
    viewerDidAuthor: false,
    reactionGroups: [],
    ...(comments === null ? null : { comments: connection(comments, commentNode) }),
    ...(reviews === null ? null : { reviews: connection(reviews, id => reviewNode(id, head)) }),
    ...(threads === null ? null : { reviewThreads: connection(threads, threadNode) }),
  }
  return {
    _tag: 'Answer',
    data: { repository: { viewerPermission: 'WRITE', isArchived: false, pullRequest } },
  }
}

const firstActivityVariables = {
  owner: 'octo-org',
  name: 'octo-repo',
  number: 7,
  withComments: true,
  withReviews: true,
  withThreads: true,
  commentsAfter: null,
  reviewsAfter: null,
  threadsAfter: null,
}

const activityServer = (answers: Array<GraphqlReplay> = []) =>
  Effect.gen(function* () {
    let next = 0
    const port = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: () =>
        answers[next++] ?? {
          _tag: 'Failure' as const,
          error: new GitHubRequestFailed({ host: target.host, status: 500, message: 'No GitHub answer was prepared' }),
        },
    })
    const strategy = yield* makeGitHubStrategy(port.port)
    const harness = yield* makeHarness([{ strategy }])

    return { ...harness, port, answers }
  })

const fiveThreadPages = (head: string, total: number) =>
  Array.from({ length: 5 }, (_, index) =>
    activityReplay({
      head,
      threads: { ids: [`t${index + 1}`], next: `t${index + 1}`, total },
    }),
  )

describe('PullRequestDetails.activity', () => {
  it.effect('keeps today’s five-page read and requests when depth is left out', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const server = yield* activityServer(fiveThreadPages(openDetail.headSha, 100))

      const answer = yield* server.service.activity(target)

      expect(server.port.graphqlCalls()).toHaveLength(5)
      expect(server.port.graphqlCalls()[0]?.variables).toEqual(firstActivityVariables)
      expect(answer).toMatchObject({
        _tag: 'Found',
        activity: {
          truncated: true,
          commentsTruncated: false,
          threadsTruncated: true,
          reviewsTruncated: false,
          threadsTotalCount: 100,
        },
        fetchedAt: expect.objectContaining({ epochMilliseconds: Date.UTC(2026, 11, 13, 12, 0, 0) }),
      })
      yield* server.service.activity(target)
      expect(server.port.graphqlCalls()).toHaveLength(5)
    }),
  )

  it.effect('reads ten pages from scratch when depth is 2 with nothing cached for depth 1', () =>
    Effect.gen(function* () {
      const pages = Array.from({ length: 10 }, (_, index) =>
        activityReplay({
          threads: { ids: [`t${index + 1}`], next: index < 9 ? `t${index + 1}` : null, total: 10 },
        }),
      )
      const server = yield* activityServer(pages)

      const answer = yield* server.service.activity({ ...target, depth: 2 })

      expect(server.port.graphqlCalls()).toHaveLength(10)
      expect(server.port.graphqlCalls()[0]?.variables).toEqual(firstActivityVariables)
      expect(answer).toMatchObject({
        _tag: 'Found',
        activity: { threadsTruncated: false, threadsTotalCount: 10 },
      })
      if (answer._tag === 'Found') {
        expect(answer.activity.threads.map(({ id }) => id)).toEqual(pages.map((_, index) => `t${index + 1}`))
      }
    }),
  )

  it.effect('continues depth 2 from the cached depth 1 with only the following pages and the kinds that have more', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const firstPages = [
        activityReplay({
          comments: { ids: ['c1'], total: 1 },
          reviews: { ids: ['r1'], next: 'r1', total: 2 },
          threads: { ids: ['t1'], next: 't1', total: 6 },
        }),
        activityReplay({
          comments: null,
          reviews: { ids: ['r2'], total: 2 },
          threads: { ids: ['t2'], next: 't2', total: 6 },
        }),
        activityReplay({ comments: null, reviews: null, threads: { ids: ['t3'], next: 't3', total: 6 } }),
        activityReplay({ comments: null, reviews: null, threads: { ids: ['t4'], next: 't4', total: 6 } }),
        activityReplay({ comments: null, reviews: null, threads: { ids: ['t5'], next: 't5', total: 6 } }),
      ]
      const server = yield* activityServer(firstPages)
      const shallow = yield* server.service.activity(target)
      expect(server.port.graphqlCalls()).toHaveLength(5)
      expect(shallow).toMatchObject({ _tag: 'Found', activity: { threadsTruncated: true } })

      server.answers.push(activityReplay({ comments: null, reviews: null, threads: { ids: ['t6'], total: 6 } }))
      yield* TestClock.adjust('10 seconds')
      const deep = yield* server.service.activity({ ...target, depth: 2 })

      expect(server.port.graphqlCalls()).toHaveLength(6)
      expect(server.port.graphqlCalls()[5]?.variables).toEqual({
        owner: 'octo-org',
        name: 'octo-repo',
        number: 7,
        withComments: false,
        withReviews: false,
        withThreads: true,
        commentsAfter: null,
        reviewsAfter: null,
        threadsAfter: 't5',
      })
      expect(deep).toMatchObject({
        _tag: 'Found',
        activity: {
          truncated: false,
          threadsTruncated: false,
          commentsTruncated: false,
          reviewsTruncated: false,
          commentsTotalCount: 1,
          reviewsTotalCount: 2,
          threadsTotalCount: 6,
        },
        fetchedAt: expect.objectContaining({ epochMilliseconds: Date.UTC(2026, 11, 13, 12, 0, 0) }),
      })
      if (deep._tag === 'Found') {
        expect(deep.activity.comments.map(({ id }) => id)).toEqual(['c1'])
        expect(deep.activity.reviews.map(({ id }) => id)).toEqual(['r1', 'r2'])
        expect(deep.activity.threads.map(({ id }) => id)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6'])
        expect(Object.keys(deep.activity)).not.toContain('cursors')
      }
    }),
  )

  it.effect('fails a deeper read when one of its pages fails and keeps the cached depth before it', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const server = yield* activityServer(fiveThreadPages(openDetail.headSha, 10))
      const shallow = yield* server.service.activity(target)
      expect(server.port.graphqlCalls()).toHaveLength(5)

      server.answers.push(activityReplay({ comments: null, reviews: null, threads: { ids: ['t6'], next: 't6', total: 10 } }), {
        _tag: 'Failure',
        error: new GitHubRequestFailed({ host: target.host, status: 500, message: 'GitHub answered 500' }),
      })
      const failed = yield* server.service.activity({ ...target, depth: 2 })

      expect(server.port.graphqlCalls()).toHaveLength(7)
      expect(failed).toMatchObject({ _tag: 'ForgeRequestFailed', host: 'github.com', message: 'GitHub answered 500' })
      const again = yield* server.service.activity(target)
      expect(server.port.graphqlCalls()).toHaveLength(7)
      expect(again).toEqual(shallow)
    }),
  )

  it.effect('reads everything again and stamps the fresh read when the head commit moves between the two parts', () =>
    Effect.gen(function* () {
      const oldHead = openDetail.headSha
      const newHead = '1234567890abcdef1234567890abcdef12345678'
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const server = yield* activityServer(fiveThreadPages(oldHead, 6))
      yield* server.service.activity(target)
      expect(server.port.graphqlCalls()).toHaveLength(5)

      server.answers.push(
        activityReplay({ head: newHead, comments: null, reviews: null, threads: { ids: ['probe'], total: 1 } }),
        activityReplay({
          head: newHead,
          comments: { ids: ['c-new'], total: 1 },
          threads: { ids: ['fresh'], total: 1 },
        }),
      )
      yield* TestClock.adjust('10 seconds')
      const deep = yield* server.service.activity({ ...target, depth: 2 })

      expect(server.port.graphqlCalls()).toHaveLength(7)
      expect(server.port.graphqlCalls()[5]?.variables).toMatchObject({
        withComments: false,
        withReviews: false,
        withThreads: true,
        threadsAfter: 't5',
      })
      expect(server.port.graphqlCalls()[6]?.variables).toEqual(firstActivityVariables)
      expect(deep).toMatchObject({
        _tag: 'Found',
        activity: { headSha: newHead, threadsTotalCount: 1, commentsTotalCount: 1 },
        fetchedAt: expect.objectContaining({ epochMilliseconds: Date.UTC(2026, 11, 13, 12, 0, 10) }),
      })
      if (deep._tag === 'Found') {
        expect(deep.activity.threads.map(({ id }) => id)).toEqual(['fresh'])
        expect(deep.activity.comments.map(({ id }) => id)).toEqual(['c-new'])
      }
    }),
  )

  it.effect('never serves a continued answer past 60 seconds from its oldest part, and reads the whole depth again then', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const server = yield* activityServer(fiveThreadPages(openDetail.headSha, 6))
      yield* server.service.activity(target)
      expect(server.port.graphqlCalls()).toHaveLength(5)

      server.answers.push(activityReplay({ comments: null, reviews: null, threads: { ids: ['t6'], total: 6 } }))
      yield* TestClock.adjust('30 seconds')
      const continued = yield* server.service.activity({ ...target, depth: 2 })
      expect(server.port.graphqlCalls()).toHaveLength(6)
      expect(continued).toMatchObject({
        _tag: 'Found',
        fetchedAt: expect.objectContaining({ epochMilliseconds: Date.UTC(2026, 11, 13, 12, 0, 0) }),
      })

      yield* TestClock.adjust('29 seconds')
      yield* server.service.activity({ ...target, depth: 2 })
      expect(server.port.graphqlCalls()).toHaveLength(6)

      yield* TestClock.adjust('1 second')
      server.answers.push(
        ...Array.from({ length: 10 }, (_, index) =>
          activityReplay({
            threads: { ids: [`n${index + 1}`], next: index < 9 ? `n${index + 1}` : null, total: 10 },
          }),
        ),
      )
      const fresh = yield* server.service.activity({ ...target, depth: 2 })
      expect(server.port.graphqlCalls()).toHaveLength(16)
      expect(server.port.graphqlCalls()[6]?.variables).toEqual(firstActivityVariables)
      expect(fresh).toMatchObject({
        _tag: 'Found',
        fetchedAt: expect.objectContaining({ epochMilliseconds: Date.UTC(2026, 11, 13, 12, 1, 0) }),
      })
      if (fresh._tag === 'Found') {
        expect(fresh.activity.threads.map(({ id }) => id)).toEqual(Array.from({ length: 10 }, (_, index) => `n${index + 1}`))
      }
    }),
  )

  it.effect('drops every depth of the conversation on invalidation and on a pull request change, whatever the repository case', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 13, 12, 0, 0))
      const forge = forgeWith({
        activities: [
          {
            pullRequest: target,
            activity: makePullRequestActivity({
              threads: [makeReviewThread()],
              truncated: true,
              threadsTruncated: true,
              threadsTotalCount: 2,
            }),
          },
        ],
      })
      const { service } = yield* makeHarness([forge])

      yield* service.activity(target)
      yield* service.activity({ ...target, depth: 2 })
      yield* service.activity({ ...target, depth: 2 })
      expect(forge.activityRequests().map(entry => [entry.depth, entry.continued])).toEqual([
        [1, false],
        [2, true],
      ])

      yield* service.invalidate(Option.some(PullRequestTarget.make({ ...target, repository: 'Octo-Org/Octo-Repo' })))
      yield* service.activity(target)
      yield* service.activity({ ...target, depth: 2 })
      expect(forge.activityReads()).toHaveLength(4)

      yield* service.detail(target)
      forge.updateDetail({ ...openDetail, headSha: '1234567890abcdef1234567890abcdef12345678' })
      yield* service.readFreshDetail(target)
      yield* service.activity(target)
      yield* service.activity({ ...target, depth: 2 })
      expect(forge.activityReads()).toHaveLength(6)
    }),
  )
})
