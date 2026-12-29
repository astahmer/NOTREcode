import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime, Deferred, Effect, Fiber, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { PullRequestListInput, PullRequestListOutput } from '../../../src/contracts/pull-request-list-contract.ts'
import { ForgeRateLimit } from '../../../src/domain/forge-rate-limit.ts'
import { ForgeHost, repositoryKey } from '../../../src/domain/forge-repository.ts'
import type { ProjectRef, RepositoryRef } from '../../../src/domain/forge-repository.ts'
import type { WorkingFolder } from '../../../src/domain/real-projects.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import type { InMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makePullRequestListEntry, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { ForgeRegistry, makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import { ForgeRequestFailed, ForgeSignInRequired } from '../../../src/server/forge/forge-strategy.ts'
import type { ForgeStrategy } from '../../../src/server/forge/forge-strategy.ts'
import { ForgeRateLimits, makeForgeRateLimits } from '../../../src/server/forge/forge-rate-limits.ts'
import { ProjectDirectory } from '../../../src/server/projects/project-directory.ts'
import { Repositories, RepositoryUnreadable } from '../../../src/server/repositories/repositories.ts'
import { makePullRequestList } from '../../../src/server/pull-requests/pull-request-list.ts'
import { makeRefetchSignals, RefetchSignals } from '../../../src/server/pull-requests/refetch-signals.ts'

const octoRepo = makeRepositoryRef()
const toolsRepo = makeRepositoryRef({ name: 'octo-tools' })
const projectA: ProjectRef = { path: '/work/octo-repo', name: 'octo-repo' }
const projectB: ProjectRef = { path: '/work/octo-repo-worktree', name: 'octo-repo-worktree' }
const projectTools: ProjectRef = { path: '/work/octo-tools', name: 'octo-tools' }

interface HarnessOptions {
  readonly projects: ReadonlyArray<ProjectRef>
  readonly workingFolders?: ReadonlyArray<WorkingFolder>
  readonly origins: Readonly<Record<string, RepositoryRef>>
  readonly forges: ReadonlyArray<InMemoryForgeStrategy>
}

const makeHarness = (options: HarnessOptions) =>
  Effect.gen(function* () {
    const refetchSignals = yield* makeRefetchSignals
    const repositories = Repositories.of({
      originOf: projectPath => {
        const origin = options.origins[projectPath]
        return origin === undefined
          ? Effect.fail(
              new RepositoryUnreadable({ projectPath, reason: 'not-a-repository', message: `Project folder is not a git repository: ${projectPath}` }),
            )
          : Effect.succeed(origin)
      },
    })
    const service = yield* makePullRequestList.pipe(
      Effect.provideService(Repositories, repositories),
      Effect.provideService(ForgeRegistry, makeForgeRegistry(options.forges.map(forge => forge.strategy))),
      Effect.provideService(RefetchSignals, refetchSignals),
      Effect.provideService(ForgeRateLimits, yield* makeForgeRateLimits),
    )

    const projectDirectory = ProjectDirectory.of({ listProjects: Effect.succeed({ projects: options.projects, workingFolders: options.workingFolders ?? [] }) })
    return {
      service,
      refetchSignals,
      list: (input: PullRequestListInput = {}) => service.list(input).pipe(Effect.provideService(ProjectDirectory, projectDirectory)),
      reviewRequestCount: () => service.reviewRequestCount.pipe(Effect.provideService(ProjectDirectory, projectDirectory)),
    }
  })

const listed = (output: PullRequestListOutput) => {
  if (output._tag !== 'Listed') {
    throw new Error(`Expected a Listed answer, got ${output._tag}`)
  }
  return output
}

const numbersOf = (output: PullRequestListOutput) => listed(output).entries.map(entry => entry.number)

const involvementsOf = (output: PullRequestListOutput) => Object.fromEntries(listed(output).entries.map(entry => [entry.number, entry.involvement]))

const searchedInvolvements = (forge: InMemoryForgeStrategy) => forge.searches().map(search => search.filters.involvement)

describe('PullRequestList.list', () => {
  it.effect("lists the pull requests of every project's repository, once per repository, in merge-readiness order", () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [
          makePullRequestListEntry({ number: 1, checksState: 'failing' }),
          makePullRequestListEntry({ number: 2, checksState: 'passing', reviewDecision: 'approved' }),
          makePullRequestListEntry({ number: 3, repository: toolsRepo, checksState: 'passing' }),
        ],
      })
      const harness = yield* makeHarness({
        projects: [projectA, projectB, projectTools],
        origins: { [projectA.path]: octoRepo, [projectB.path]: octoRepo, [projectTools.path]: toolsRepo },
        forges: [forge],
      })

      const output = listed(yield* harness.list())

      expect(output.entries.map(entry => entry.number)).toEqual([2, 3, 1])
      expect(output.problems).toEqual([])
      expect(output.hasMore).toBe(false)
      expect(output.repositories).toEqual([
        { repository: octoRepo, projects: [projectA, projectB], forkParent: null },
        { repository: toolsRepo, projects: [projectTools], forkParent: null },
      ])
      expect(forge.searches().map(search => search.repositories.map(repositoryKey))).toEqual([
        ['github.com/octo-org/octo-repo', 'github.com/octo-org/octo-tools'],
      ])
    }),
  )

  it.effect("also lists the parent repository of a project's fork", () =>
    Effect.gen(function* () {
      const fork = makeRepositoryRef({ owner: 'ada' })
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forkParents: [{ fork, parent: octoRepo }],
        pullRequests: [makePullRequestListEntry({ number: 9, involvement: 'authored' })],
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: fork }, forges: [forge] })

      const output = listed(yield* harness.list())

      expect(output.entries.map(entry => entry.number)).toEqual([9])
      expect(output.repositories).toEqual([
        { repository: fork, projects: [projectA], forkParent: octoRepo },
        { repository: octoRepo, projects: [projectA], forkParent: null },
      ])
    }),
  )

  it.effect("lists a fork's parent right after the first fork of it, with the projects of every fork of it", () =>
    Effect.gen(function* () {
      const adaFork = makeRepositoryRef({ owner: 'ada' })
      const graceFork = makeRepositoryRef({ owner: 'grace' })
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forkParents: [
          { fork: adaFork, parent: octoRepo },
          { fork: graceFork, parent: octoRepo },
        ],
        pullRequests: [],
      })
      const harness = yield* makeHarness({
        projects: [projectA, projectTools, projectB],
        origins: { [projectA.path]: adaFork, [projectTools.path]: toolsRepo, [projectB.path]: graceFork },
        forges: [forge],
      })

      const output = listed(yield* harness.list())

      expect(output.repositories).toEqual([
        { repository: adaFork, projects: [projectA], forkParent: octoRepo },
        { repository: octoRepo, projects: [projectA, projectB], forkParent: null },
        { repository: toolsRepo, projects: [projectTools], forkParent: null },
        { repository: graceFork, projects: [projectB], forkParent: octoRepo },
      ])
      expect(forge.searches()[0]?.repositories).toEqual([adaFork, octoRepo, toolsRepo, graceFork])
    }),
  )

  it.effect('reports what it could not cover beside what it listed: unreadable projects, unsupported hosts, unseen repositories', () =>
    Effect.gen(function* () {
      const gitlabRepo = makeRepositoryRef({ host: 'gitlab.com', owner: 'team', name: 'project' })
      const scratch: ProjectRef = { path: '/work/scratch', name: 'scratch' }
      const gitlabProject: ProjectRef = { path: '/work/project', name: 'project' }
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', hiddenRepositories: [toolsRepo], pullRequests: [makePullRequestListEntry({ number: 1 })] })
      const harness = yield* makeHarness({
        projects: [projectA, scratch, gitlabProject, projectTools],
        origins: { [projectA.path]: octoRepo, [gitlabProject.path]: gitlabRepo, [projectTools.path]: toolsRepo },
        forges: [forge],
      })

      const output = listed(yield* harness.list())

      expect(output.entries.map(entry => entry.number)).toEqual([1])
      expect(output.problems.map(problem => problem._tag)).toEqual(['RepositoryUnreadable', 'UnsupportedHost', 'RepositoryNotFound'])
      expect(output.problems[0]).toMatchObject({ project: scratch, reason: 'not-a-repository' })
      expect(output.problems[1]).toMatchObject({ repository: gitlabRepo, projects: [gitlabProject] })
      expect(output.problems[2]).toMatchObject({ repository: toolsRepo, projects: [projectTools] })
      expect(forge.searches().flatMap(search => search.repositories.map(repositoryKey))).toEqual(['github.com/octo-org/octo-repo'])
    }),
  )

  it.effect('covers only the repositories of the projects asked for, and every project when none is', () =>
    Effect.gen(function* () {
      const docsRepo = makeRepositoryRef({ name: 'octo-docs' })
      const projectDocs: ProjectRef = { path: '/work/octo-docs', name: 'octo-docs' }
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [
          makePullRequestListEntry({ number: 1 }),
          makePullRequestListEntry({ number: 2, repository: toolsRepo }),
          makePullRequestListEntry({ number: 3, repository: docsRepo }),
        ],
      })
      const harness = yield* makeHarness({
        projects: [projectA, projectTools, projectDocs],
        origins: { [projectA.path]: octoRepo, [projectTools.path]: toolsRepo, [projectDocs.path]: docsRepo },
        forges: [forge],
      })
      const numbersIn = (projects: ReadonlyArray<string>) =>
        Effect.map(harness.list({ projects }), output => numbersOf(output).toSorted((left, right) => left - right))

      expect(yield* numbersIn([projectTools.path])).toEqual([2])
      expect(yield* numbersIn([projectTools.path, projectDocs.path])).toEqual([2, 3])
      expect(yield* numbersIn([projectTools.path, '/work/gone'])).toEqual([2])
      expect(yield* numbersIn(['/work/gone'])).toEqual([])
      expect(yield* numbersIn([])).toEqual([1, 2, 3])
    }),
  )

  it.effect('lists and counts the pull requests of the real project for a filter that holds a working folder of it', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [
          makePullRequestListEntry({ number: 1, involvement: 'review-requested' }),
          makePullRequestListEntry({ number: 2, repository: toolsRepo, involvement: 'review-requested' }),
        ],
      })
      const harness = yield* makeHarness({
        projects: [projectA, projectTools],
        workingFolders: [{ path: '/threads/thread-1', project: projectA.path }],
        origins: { [projectA.path]: octoRepo, [projectTools.path]: toolsRepo },
        forges: [forge],
      })

      const output = listed(yield* harness.list({ projects: ['/threads/thread-1'] }))

      expect(numbersOf(output)).toEqual([1])
      expect(output.repositories).toEqual([{ repository: octoRepo, projects: [projectA], forkParent: null }])
      expect(output.problems).toEqual([])
      expect((yield* harness.reviewRequestCount()).count).toBe(2)
    }),
  )

  it.effect('loses no pull request, only a problem, without a folder that is no longer on the disk', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [makePullRequestListEntry({ number: 1 })] })
      const origins = { [projectA.path]: octoRepo }
      const withRemoved = yield* makeHarness({ projects: [{ path: '/threads/thread-1', name: 'thread-1' }, projectA], origins, forges: [forge] })
      const without = yield* makeHarness({ projects: [projectA], origins, forges: [forge] })

      const before = listed(yield* withRemoved.list())
      const after = listed(yield* without.list())

      expect(after.entries).toEqual(before.entries)
      expect(after.repositories).toEqual(before.repositories)
      expect(before.problems.map(problem => problem._tag)).toEqual(['RepositoryUnreadable'])
      expect(after.problems).toEqual([])
    }),
  )

  it.effect('lists a pull request once when the projects asked for share its repository, as clones or as a fork and its parent', () =>
    Effect.gen(function* () {
      const fork = makeRepositoryRef({ owner: 'ada' })
      const projectFork: ProjectRef = { path: '/work/ada-octo-repo', name: 'ada-octo-repo' }
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        forkParents: [{ fork, parent: octoRepo }],
        pullRequests: [makePullRequestListEntry({ number: 1 }), makePullRequestListEntry({ number: 2, repository: toolsRepo })],
      })
      const harness = yield* makeHarness({
        projects: [projectA, projectB, projectFork, projectTools],
        origins: { [projectA.path]: octoRepo, [projectB.path]: octoRepo, [projectFork.path]: fork, [projectTools.path]: toolsRepo },
        forges: [forge],
      })

      const output = listed(yield* harness.list({ projects: [projectA.path, projectB.path, projectFork.path] }))

      expect(numbersOf(output)).toEqual([1])
      expect(output.totalCount).toBe(1)
      expect(forge.searches()[0]?.repositories).toEqual([octoRepo, fork])
    }),
  )

  it.effect('continues from the cursor in the repositories of the same projects, given in any order', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [
          makePullRequestListEntry({ number: 1, updatedAt: '2026-12-13T09:00:00Z' }),
          makePullRequestListEntry({ number: 2, repository: toolsRepo, updatedAt: '2026-12-13T08:00:00Z' }),
          makePullRequestListEntry({ number: 3, updatedAt: '2026-12-13T07:00:00Z' }),
        ],
      })
      const harness = yield* makeHarness({
        projects: [projectA, projectTools],
        origins: { [projectA.path]: octoRepo, [projectTools.path]: toolsRepo },
        forges: [forge],
      })

      const first = listed(yield* harness.list({ projects: [projectA.path, projectTools.path], limit: 2 }))
      const shared = listed(yield* harness.list({ projects: [projectTools.path, projectA.path, projectTools.path], limit: 2 }))
      expect(shared).toEqual(first)
      expect(forge.searches()).toHaveLength(1)
      const second = listed(
        yield* harness.list({ projects: [projectTools.path, projectA.path], limit: 2, ...(first.cursor === null ? null : { cursor: first.cursor }) }),
      )

      expect(numbersOf(first).toSorted((left, right) => left - right)).toEqual([1, 2])
      expect(numbersOf(second)).toEqual([3])
      expect(second.hasMore).toBe(false)
      expect(forge.searches()[1]?.repositories).toEqual([octoRepo, toolsRepo])
    }),
  )

  it.effect('applies every filter itself, whatever the forge could filter', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        appliesFilters: false,
        pullRequests: [
          makePullRequestListEntry({ number: 1, title: 'Fix the login redirect', involvement: 'authored' }),
          makePullRequestListEntry({ number: 2, title: 'Fix the login form', state: 'merged', involvement: 'authored' }),
          makePullRequestListEntry({ number: 3, title: 'Login copy', involvement: 'other' }),
          makePullRequestListEntry({ number: 4, title: 'Fix the login page', isDraft: true, involvement: 'authored' }),
        ],
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      expect(numbersOf(yield* harness.list({ search: 'fix login', involvement: 'authored', draft: 'hide' }))).toEqual([1])
      expect(forge.searches()[0]?.filters).toEqual({
        state: 'open',
        involvement: 'authored',
        draft: 'hide',
        review: 'any',
        checks: 'any',
        author: '',
        labels: [],
        search: 'fix login',
      })
    }),
  )

  it.effect('says how far the forge read before free text removed the last rows of the page', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        appliesFilters: false,
        pullRequests: [
          makePullRequestListEntry({ number: 1, title: 'Fix login', updatedAt: '2026-12-13T10:00:00Z' }),
          makePullRequestListEntry({ number: 2, title: 'Something else', updatedAt: '2026-12-12T10:00:00Z' }),
          makePullRequestListEntry({ number: 3, title: 'More', updatedAt: '2026-12-11T10:00:00Z' }),
        ],
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const output = listed(yield* harness.list({ search: 'login', limit: 2 }))

      expect(numbersOf(output)).toEqual([1])
      expect(output.readEnds).toEqual([
        { read: 'list', repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-12T10:00:00Z') } },
      ])
    }),
  )

  it.effect('gives each repository batch the end of its own search', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        repositoriesPerSearch: 1,
        pullRequests: [
          makePullRequestListEntry({ number: 1, updatedAt: '2026-12-13T10:00:00Z' }),
          makePullRequestListEntry({ number: 2, repository: toolsRepo, updatedAt: '2026-12-12T10:00:00Z' }),
          makePullRequestListEntry({ number: 3, repository: toolsRepo, updatedAt: '2026-12-11T10:00:00Z' }),
        ],
      })
      const harness = yield* makeHarness({
        projects: [projectA, projectTools],
        origins: { [projectA.path]: octoRepo, [projectTools.path]: toolsRepo },
        forges: [forge],
      })

      const output = listed(yield* harness.list({ limit: 2 }))

      expect(output.readEnds).toEqual([
        { read: 'list', repositories: [octoRepo], end: { _tag: 'Everything' } },
        { read: 'list', repositories: [toolsRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-12T10:00:00Z') } },
      ])
    }),
  )

  it.effect('says Everything for a filter that matches nothing, for the list and the two completeGroups searches', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [makePullRequestListEntry({ number: 1, title: 'Fix login' })],
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const listOnly = listed(yield* harness.list({ search: 'absent' }))
      const groups = listed(yield* harness.list({ search: 'absent', completeGroups: true }))

      expect(listOnly.readEnds).toEqual([{ read: 'list', repositories: [octoRepo], end: { _tag: 'Everything' } }])
      expect(groups.readEnds).toEqual(
        expect.arrayContaining([
          { read: 'list', repositories: [octoRepo], end: { _tag: 'Everything' } },
          { read: 'authored', repositories: [octoRepo], end: { _tag: 'Everything' } },
          { read: 'reviewing', repositories: [octoRepo], end: { _tag: 'Everything' } },
        ]),
      )
      expect(groups.readEnds).toHaveLength(3)
    }),
  )

  it.effect('gives an item only to the forge that answered when another fails', () =>
    Effect.gen(function* () {
      const brokenRepo = makeRepositoryRef({ host: 'git.example.org' })
      const brokenProject: ProjectRef = { path: '/work/broken', name: 'broken' }
      const working = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [makePullRequestListEntry({ number: 1 })] })
      const failing = makeInMemoryForgeStrategy({
        host: 'git.example.org',
        forgeName: 'Example forge',
        viewer: 'ada',
        pullRequests: [makePullRequestListEntry({ number: 2, repository: brokenRepo })],
        failSearch: () => new ForgeRequestFailed({ host: brokenRepo.host, message: 'Example forge answered 502' }),
      })
      const harness = yield* makeHarness({
        projects: [projectA, brokenProject],
        origins: { [projectA.path]: octoRepo, [brokenProject.path]: brokenRepo },
        forges: [working, failing],
      })

      const output = listed(yield* harness.list())

      expect(output.problems).toEqual([
        { _tag: 'ForgeRequestFailed', host: 'git.example.org', forgeName: 'Example forge', message: 'Example forge answered 502' },
      ])
      expect(output.readEnds).toEqual([{ read: 'list', repositories: [octoRepo], end: { _tag: 'Everything' } }])
    }),
  )

  it.effect('answers with the sign-in state when every forge needs a sign-in and nothing could be listed', () =>
    Effect.gen(function* () {
      const host = ForgeHost.make('github.com')
      const forge = makeInMemoryForgeStrategy({
        viewer: new ForgeSignInRequired({
          host,
          reason: 'signed-out',
          message: 'GitHub CLI not signed in',
          hint: 'Run `gh auth login --hostname github.com`.',
        }),
        forgeName: 'GitHub',
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const output = yield* harness.list()

      expect(output).toEqual({
        _tag: 'SignInRequired',
        forges: [
          {
            host: 'github.com',
            forgeName: 'GitHub',
            reason: 'signed-out',
            message: 'GitHub CLI not signed in',
            hint: 'Run `gh auth login --hostname github.com`.',
          },
        ],
        problems: [],
      })
    }),
  )

  it.effect('lists the forges that answer and reports the ones that need a sign-in or fail', () =>
    Effect.gen(function* () {
      const enterpriseRepo = makeRepositoryRef({ host: 'github.example.com' })
      const brokenRepo = makeRepositoryRef({ host: 'git.example.org' })
      const enterpriseProject: ProjectRef = { path: '/work/enterprise', name: 'enterprise' }
      const brokenProject: ProjectRef = { path: '/work/broken', name: 'broken' }
      const working = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [makePullRequestListEntry({ number: 1 })] })
      const signedOut = makeInMemoryForgeStrategy({
        host: 'github.example.com',
        viewer: new ForgeSignInRequired({ host: enterpriseRepo.host, reason: 'cli-missing', message: 'GitHub CLI not installed', hint: 'Install gh.' }),
      })
      const failing = makeInMemoryForgeStrategy({
        host: 'git.example.org',
        forgeName: 'Example forge',
        viewer: new ForgeRequestFailed({ host: brokenRepo.host, message: 'Example forge answered 502' }),
      })
      const harness = yield* makeHarness({
        projects: [projectA, enterpriseProject, brokenProject],
        origins: { [projectA.path]: octoRepo, [enterpriseProject.path]: enterpriseRepo, [brokenProject.path]: brokenRepo },
        forges: [working, signedOut, failing],
      })

      const output = listed(yield* harness.list())

      expect(output.entries.map(entry => entry.number)).toEqual([1])
      expect(output.problems).toEqual([
        {
          _tag: 'SignInRequired',
          host: 'github.example.com',
          forgeName: 'In-memory forge',
          reason: 'cli-missing',
          message: 'GitHub CLI not installed',
          hint: 'Install gh.',
        },
        { _tag: 'ForgeRequestFailed', host: 'git.example.org', forgeName: 'Example forge', message: 'Example forge answered 502' },
      ])
    }),
  )

  it.effect('hands back a cursor when more pull requests match, and continues from it', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: Array.from({ length: 5 }, (_, index) => makePullRequestListEntry({ number: index + 1, updatedAt: `2026-12-0${index + 1}T10:00:00Z` })),
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const first = listed(yield* harness.list({ limit: 3 }))
      const second = listed(yield* harness.list({ limit: 3, ...(first.cursor === null ? null : { cursor: first.cursor }) }))

      expect(first.entries.map(entry => entry.number)).toEqual([5, 4, 3])
      expect(first.hasMore).toBe(true)
      expect(second.entries.map(entry => entry.number)).toEqual([2, 1])
      expect(second.hasMore).toBe(false)
      expect(second.cursor).toBeNull()
    }),
  )

  it.effect('shares one answer for 30 seconds, then reads the forge again', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [makePullRequestListEntry()] })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      yield* harness.list()
      yield* harness.list()
      expect(forge.searches()).toHaveLength(1)

      yield* harness.list({ state: 'merged' })
      expect(forge.searches()).toHaveLength(2)

      yield* TestClock.adjust('31 seconds')
      yield* harness.list()
      expect(forge.searches()).toHaveLength(3)
    }),
  )

  it.effect('shares one answer between equal filters: labels in another order or case, an author in another case', () =>
    Effect.gen(function* () {
      const labels = [
        { name: 'bug', color: 'd73a4a' },
        { name: 'docs', color: '0e8a16' },
      ]
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [
          makePullRequestListEntry({ number: 1, labels, author: { login: 'grace', avatarUrl: '' } }),
          makePullRequestListEntry({ number: 2, labels: labels.slice(0, 1), author: { login: 'grace', avatarUrl: '' } }),
        ],
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      expect(numbersOf(yield* harness.list({ author: 'grace', labels: ['bug', 'docs'] }))).toEqual([1])
      expect(numbersOf(yield* harness.list({ author: 'Grace', labels: ['Docs', 'BUG', 'bug'] }))).toEqual([1])
      expect(forge.searches()).toHaveLength(1)
      expect(numbersOf(yield* harness.list({ author: 'grace', labels: ['bug'] }))).toHaveLength(2)
      expect(forge.searches()).toHaveLength(2)
    }),
  )

  it.effect('forgets the shared answers on invalidate and tells every follower to read again', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [makePullRequestListEntry()] })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })
      const follower = yield* harness.refetchSignals.signals.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      yield* harness.list()
      const { invalidatedAt } = yield* harness.service.invalidate
      yield* harness.list()

      expect(forge.searches()).toHaveLength(2)
      expect(yield* Fiber.join(follower)).toEqual([{ reason: 'invalidated', at: invalidatedAt }])
    }),
  )

  it.effect("reports each forge's rate limit from its last answer", () =>
    Effect.gen(function* () {
      const rateLimit = ForgeRateLimit.make({
        host: octoRepo.host,
        resource: 'graphql',
        limit: 5000,
        remaining: 4321,
        resetAt: DateTime.makeUnsafe('2026-12-13T12:00:00Z'),
      })
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', rateLimit, pullRequests: [makePullRequestListEntry()] })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      expect(listed(yield* harness.list()).rateLimits).toEqual([rateLimit])
    }),
  )
})

describe('PullRequestList.list with completeGroups', () => {
  const recent = [1, 2, 3].map(number => makePullRequestListEntry({ number, updatedAt: `2026-12-1${number}T10:00:00Z` }))
  const oldAuthored = makePullRequestListEntry({ number: 4, involvement: 'authored', updatedAt: '2026-11-02T10:00:00Z' })
  const oldReviewRequest = makePullRequestListEntry({ number: 5, involvement: 'review-requested', updatedAt: '2026-11-01T10:00:00Z' })

  it.effect('adds the authored and review-requested pull requests older than the first page, and keeps the count and cursor of the list', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [...recent, oldAuthored, oldReviewRequest] })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const output = listed(yield* harness.list({ limit: 2, completeGroups: true }))

      expect(involvementsOf(output)).toEqual({ 3: 'other', 2: 'other', 4: 'authored', 5: 'review-requested' })
      expect(output).toMatchObject({ totalCount: 5, hasMore: true, cursor: { 'github.com': '2' }, problems: [] })
      expect(searchedInvolvements(forge)).toEqual(['all', 'reviewing', 'authored'])
    }),
  )

  it.effect('lists once, as review requested, what only a search for review requests tells', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [...recent, oldAuthored], teamReviewRequests: [2] })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const output = listed(yield* harness.list({ completeGroups: true }))

      expect(output.entries).toHaveLength(4)
      expect(involvementsOf(output)).toEqual({ 1: 'other', 2: 'review-requested', 3: 'other', 4: 'authored' })
      expect(searchedInvolvements(forge)).toEqual(['all', 'reviewing', 'authored'])
    }),
  )

  it.effect('reads the groups at the same time as the list: a list that ends only once both have started still answers', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [...recent, oldAuthored, oldReviewRequest] })
      const started = { reviewing: yield* Deferred.make<void>(), authored: yield* Deferred.make<void>() }
      const listPullRequests: ForgeStrategy['listPullRequests'] = request => {
        const { involvement } = request.filters
        const order: Effect.Effect<unknown> =
          involvement === 'all'
            ? Effect.all([Deferred.await(started.reviewing), Deferred.await(started.authored)])
            : Deferred.succeed(started[involvement], undefined)
        return Effect.andThen(order, forge.strategy.listPullRequests(request))
      }
      const harness = yield* makeHarness({
        projects: [projectA],
        origins: { [projectA.path]: octoRepo },
        forges: [{ ...forge, strategy: { ...forge.strategy, listPullRequests } }],
      })

      const output = listed(yield* harness.list({ limit: 2, completeGroups: true }))

      expect(involvementsOf(output)).toEqual({ 3: 'other', 2: 'other', 4: 'authored', 5: 'review-requested' })
    }),
  )

  it.effect('reads the list alone when not asked, on a later page, and for one involvement, which shares the plain answer', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [...recent, oldReviewRequest] })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      expect(listed(yield* harness.list({ limit: 2 })).entries).toHaveLength(2)
      yield* harness.list({ limit: 2, completeGroups: true, cursor: { 'github.com': '2' } })
      yield* harness.list({ involvement: 'reviewing', completeGroups: true })
      expect(yield* harness.reviewRequestCount()).toEqual({ count: 1, problems: [] })

      expect(searchedInvolvements(forge)).toEqual(['all', 'all', 'reviewing'])
    }),
  )

  it.effect('reads no group beside the list that an author filter leaves nothing to add to', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [makePullRequestListEntry({ number: 1, involvement: 'authored' })] })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      yield* harness.list({ completeGroups: true, author: '@me' })
      expect(searchedInvolvements(forge)).toEqual(['all'])
      yield* harness.list({ completeGroups: true, author: 'grace' })
      expect(searchedInvolvements(forge).slice(1).toSorted()).toEqual(['all', 'reviewing'])
    }),
  )

  it.effect('still lists when the extra reads fail, and says their shared problem once', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [...recent, oldAuthored],
        failSearch: ({ filters }) =>
          filters.involvement === 'all' ? undefined : new ForgeRequestFailed({ host: octoRepo.host, message: 'In-memory forge answered 502' }),
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const output = listed(yield* harness.list({ limit: 2, completeGroups: true }))

      expect(output.entries.map(entry => entry.number)).toEqual([3, 2])
      expect(output.problems).toEqual([
        { _tag: 'ForgeRequestFailed', host: 'github.com', forgeName: 'In-memory forge', message: 'In-memory forge answered 502' },
      ])
      expect(searchedInvolvements(forge)).toEqual(['all', 'reviewing', 'authored'])
    }),
  )

  it.effect('answers as without it when the list itself fails', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [oldReviewRequest],
        failSearch: ({ filters }) =>
          filters.involvement === 'all' ? new ForgeRequestFailed({ host: octoRepo.host, message: 'In-memory forge answered 502' }) : undefined,
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const output = listed(yield* harness.list({ completeGroups: true }))

      expect(output.entries).toEqual([])
      expect(output.problems.map(problem => problem._tag)).toEqual(['ForgeRequestFailed'])
    }),
  )

  it.effect('says how far each of the list and the two completeGroups searches read', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [
          makePullRequestListEntry({ number: 1, updatedAt: '2026-12-13T10:00:00Z' }),
          makePullRequestListEntry({ number: 2, updatedAt: '2026-12-09T10:00:00Z' }),
          makePullRequestListEntry({ number: 3, involvement: 'authored', updatedAt: '2026-12-12T10:00:00Z' }),
          makePullRequestListEntry({ number: 4, involvement: 'authored', updatedAt: '2026-12-08T10:00:00Z' }),
          makePullRequestListEntry({ number: 5, involvement: 'review-requested', updatedAt: '2026-12-11T10:00:00Z' }),
          makePullRequestListEntry({ number: 6, involvement: 'review-requested', updatedAt: '2026-12-07T10:00:00Z' }),
        ],
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const output = listed(yield* harness.list({ limit: 1, completeGroups: true }))

      expect(output.readEnds).toEqual(
        expect.arrayContaining([
          { read: 'list', repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-13T10:00:00Z') } },
          { read: 'authored', repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-12T10:00:00Z') } },
          { read: 'reviewing', repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-11T10:00:00Z') } },
        ]),
      )
      expect(output.readEnds).toHaveLength(3)
    }),
  )

  it.effect('gives no item to a failed group search, and keeps the list item', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: recent,
        failSearch: ({ filters }) =>
          filters.involvement === 'all' ? undefined : new ForgeRequestFailed({ host: octoRepo.host, message: 'In-memory forge answered 502' }),
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      const output = listed(yield* harness.list({ limit: 2, completeGroups: true }))

      expect(output.readEnds).toEqual([
        { read: 'list', repositories: [octoRepo], end: { _tag: 'UpdatedAt', updatedAt: DateTime.makeUnsafe('2026-12-12T10:00:00Z') } },
      ])
    }),
  )

  it.effect('reads a first page with completeGroups in exactly three searches', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ viewer: 'ada', pullRequests: [...recent, oldAuthored, oldReviewRequest] })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      yield* harness.list({ limit: 2, completeGroups: true })

      expect(forge.searches()).toHaveLength(3)
      expect(searchedInvolvements(forge)).toEqual(['all', 'reviewing', 'authored'])
    }),
  )
})

describe('PullRequestList.reviewRequestCount', () => {
  it.effect("counts the open pull requests awaiting the viewer's review, drafts included", () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        pullRequests: [
          makePullRequestListEntry({ number: 1, involvement: 'review-requested' }),
          makePullRequestListEntry({ number: 2, involvement: 'review-requested', isDraft: true }),
          makePullRequestListEntry({ number: 3, involvement: 'review-requested', state: 'merged' }),
          makePullRequestListEntry({ number: 4, involvement: 'authored' }),
        ],
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      expect(yield* harness.reviewRequestCount()).toEqual({ count: 2, problems: [] })
    }),
  )

  it.effect('skips a forge with under 10% of its rate limit left, as a background read', () =>
    Effect.gen(function* () {
      const nearlySpent = ForgeRateLimit.make({
        host: octoRepo.host,
        resource: 'graphql',
        limit: 5000,
        remaining: 100,
        resetAt: DateTime.makeUnsafe('2027-01-01T00:00:00Z'),
      })
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        rateLimit: nearlySpent,
        pullRequests: [makePullRequestListEntry({ involvement: 'review-requested' })],
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      yield* harness.list({ state: 'merged' })
      const count = yield* harness.reviewRequestCount()

      expect(count).toEqual({
        count: 0,
        problems: [{ _tag: 'RateLimited', host: 'github.com', forgeName: 'In-memory forge', resetAt: nearlySpent.resetAt }],
      })
      expect(forge.searches()).toHaveLength(1)
    }),
  )

  it.effect('never shares an answer that skipped a forge: the next background read reads the other forges again', () =>
    Effect.gen(function* () {
      const nearlySpent = ForgeRateLimit.make({
        host: octoRepo.host,
        resource: 'graphql',
        limit: 5000,
        remaining: 100,
        resetAt: DateTime.makeUnsafe('2027-01-01T00:00:00Z'),
      })
      const spent = makeInMemoryForgeStrategy({ viewer: 'ada', rateLimit: nearlySpent, pullRequests: [] })
      const healthy = makeInMemoryForgeStrategy({ host: 'forge.example.net', forgeName: 'Example forge', viewer: 'ada', pullRequests: [] })
      const exampleRepo = makeRepositoryRef({ host: 'forge.example.net' })
      const harness = yield* makeHarness({
        projects: [projectA, projectTools],
        origins: { [projectA.path]: octoRepo, [projectTools.path]: exampleRepo },
        forges: [spent, healthy],
      })

      yield* harness.list({ state: 'merged' })
      yield* harness.reviewRequestCount()
      yield* harness.reviewRequestCount()

      expect(spent.searches()).toHaveLength(1)
      expect(healthy.searches()).toHaveLength(3)
    }),
  )

  it.effect("reuses the list's shared answer for the same filters instead of reading again", () =>
    Effect.gen(function* () {
      const nearlySpent = ForgeRateLimit.make({
        host: octoRepo.host,
        resource: 'graphql',
        limit: 5000,
        remaining: 100,
        resetAt: DateTime.makeUnsafe('2027-01-01T00:00:00Z'),
      })
      const forge = makeInMemoryForgeStrategy({
        viewer: 'ada',
        rateLimit: nearlySpent,
        pullRequests: [makePullRequestListEntry({ involvement: 'review-requested' })],
      })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: octoRepo }, forges: [forge] })

      yield* harness.list({ involvement: 'reviewing' })
      const count = yield* harness.reviewRequestCount()

      expect(count).toEqual({ count: 1, problems: [] })
      expect(forge.searches()).toHaveLength(1)
    }),
  )
})

describe('PullRequestList forge-neutrality', () => {
  it.effect('needs nothing from a forge beyond the strategy interface', () =>
    Effect.gen(function* () {
      const forge = makeInMemoryForgeStrategy({ host: 'forge.example.net', forgeName: 'Example forge', viewer: 'ada', pullRequests: [] })
      const repository = makeRepositoryRef({ host: 'forge.example.net' })
      const harness = yield* makeHarness({ projects: [projectA], origins: { [projectA.path]: repository }, forges: [forge] })

      const output = listed(yield* harness.list())

      expect(output.problems).toEqual([])
      expect(Option.isSome(Option.fromNullishOr(output.repositories[0]))).toBe(true)
    }),
  )
})
