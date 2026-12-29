import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ProjectRef } from '../../../src/domain/forge-repository.ts'
import { makeInMemoryForgeStrategy } from '../../support/in-memory-forge-strategy.ts'
import { makeInMemoryThreadWorkspaces } from '../../support/in-memory-thread-workspaces.ts'
import type { InMemoryThreadWorkspacesOptions } from '../../support/in-memory-thread-workspaces.ts'
import { makePullRequestDetail, makePullRequestTarget, makeRepositoryRef } from '../../support/pull-request-fixtures.ts'
import { makeThreadLinksTestServer } from '../../support/thread-links-test-server.ts'
import type { PullRequestDetail } from '../../../src/domain/pull-request-detail.ts'
import { makeKernelProjectDirectory, ProjectDirectory } from '../../../src/server/projects/project-directory.ts'
import type { ProjectDirectoryShape } from '../../../src/server/projects/project-directory.ts'
import { ThreadWorkspaces } from '../../../src/server/workspaces/thread-workspaces.ts'

const upstream = makeRepositoryRef({ owner: 'octo-org', name: 'octo-repo' })
const fork = makeRepositoryRef({ owner: 'grace', name: 'octo-repo' })
const unrelated = makeRepositoryRef({ owner: 'grace', name: 'notes' })

const notesProject: ProjectRef = { path: '/work/notes', name: 'notes' }
const upstreamProject: ProjectRef = { path: '/work/octo-repo', name: 'octo-repo' }
const forkProject: ProjectRef = { path: '/work/grace-octo-repo', name: 'grace-octo-repo' }

const sameRepository = makePullRequestDetail({ number: 7, title: 'Add the merge queue', repository: upstream, headBranch: 'merge-queue' })
const fromGrace = makePullRequestDetail({
  number: 9,
  title: 'Fix the flaky test',
  repository: upstream,
  headBranch: 'flaky-test',
  isCrossRepository: true,
  headRepositoryOwner: 'grace',
})
const fromLinus = makePullRequestDetail({ number: 10, repository: upstream, isCrossRepository: true, headRepositoryOwner: 'linus' })
const merged = makePullRequestDetail({ number: 11, repository: upstream, state: 'merged', mergedAt: '2026-12-10T09:00:00Z' })

const startWith = (
  detail: PullRequestDetail,
  options: {
    readonly projects?: ReadonlyArray<ProjectRef>
    readonly directory?: ProjectDirectoryShape
    readonly vcs?: InMemoryThreadWorkspacesOptions['vcs']
    readonly fetchFailure?: string
    readonly startFailure?: string
  } = {},
) =>
  Effect.gen(function* () {
    const server = yield* makeThreadLinksTestServer({
      threads: [],
      origins: { '/threads/thread-parent': upstream, [notesProject.path]: unrelated, [upstreamProject.path]: upstream, [forkProject.path]: fork },
      forges: [
        makeInMemoryForgeStrategy({
          viewer: 'ada',
          forgeName: 'GitHub',
          details: [sameRepository, fromGrace, fromLinus, merged],
          forkParents: [{ fork, parent: upstream }],
        }),
      ],
    })
    const workspaces = makeInMemoryThreadWorkspaces({
      threadKernel: server.threadKernel,
      vcs: options.vcs ?? { [upstreamProject.path]: 'git', [forkProject.path]: 'git' },
      ...(options.fetchFailure === undefined ? null : { fetchFailure: options.fetchFailure }),
      ...(options.startFailure === undefined ? null : { startFailure: options.startFailure }),
    })
    const target = makePullRequestTarget(detail.number)
    const output = yield* server.provideDirectory(
      server.threadStart.start(target).pipe(
        Effect.provideService(
          ProjectDirectory,
          options.directory ??
            ProjectDirectory.of({
              listProjects: Effect.succeed({ projects: options.projects ?? [notesProject, upstreamProject, forkProject], workingFolders: [] }),
            }),
        ),
        Effect.provideService(ThreadWorkspaces, workspaces.workspaces),
      ),
    )
    const linked = yield* server.provideDirectory(server.threadPullRequests.linkedThreads(target))

    return { output, calls: workspaces.calls(), linked: linked.threads }
  })

describe('PullRequestThreadStart.start', () => {
  it.effect('starts a thread in a new workspace from the branch on the origin of the project that clones the repository, and links it', () =>
    Effect.gen(function* () {
      const { output, calls, linked } = yield* startWith(sameRepository)

      expect(calls).toEqual([
        { _tag: 'ProjectVcs', project: '/work/octo-repo' },
        { _tag: 'FetchRemote', project: '/work/octo-repo', remote: 'origin' },
        { _tag: 'StartThread', title: '#7 Add the merge queue', project: '/work/octo-repo', base: 'origin/merge-queue' },
      ])
      expect(output).toEqual({
        _tag: 'Started',
        threadId: 'started-1',
        title: '#7 Add the merge queue',
        project: '/work/octo-repo',
        vcs: 'git',
        base: 'origin/merge-queue',
        workspacePath: '/work/octo-repo-threads/thread-started-1',
        linkFailure: null,
      })
      expect(linked.map(thread => thread.threadId)).toEqual(['started-1'])
    }),
  )

  it.effect('starts in the real project, not in the working folder another thread has of it', () =>
    Effect.gen(function* () {
      const directory = makeKernelProjectDirectory(
        {
          invokeEncoded: operationId =>
            Effect.succeed(
              operationId === 'projects.list'
                ? {
                    projects: [
                      { path: '/threads/thread-parent', name: 'thread-parent', addedAt: null },
                      { ...upstreamProject, addedAt: 5 },
                    ],
                  }
                : [{ path: '/threads/thread-parent', project: upstreamProject.path }],
            ),
        },
        { exists: () => Effect.succeed(true) },
      )

      const { output } = yield* startWith(sameRepository, { directory })

      expect(output).toMatchObject({ _tag: 'Started', project: upstreamProject.path })
    }),
  )

  it.effect('names the remote bookmark as jj does in a jj project', () =>
    Effect.gen(function* () {
      const { output } = yield* startWith(sameRepository, { vcs: { [upstreamProject.path]: 'jj' } })

      expect(output).toMatchObject({ _tag: 'Started', vcs: 'jj', base: 'merge-queue@origin' })
    }),
  )

  it.effect('starts a pull request from a fork in the project whose origin is that fork, not in the clone of the repository it targets', () =>
    Effect.gen(function* () {
      const { output, calls } = yield* startWith(fromGrace)

      expect(output).toMatchObject({ _tag: 'Started', project: '/work/grace-octo-repo', base: 'origin/flaky-test' })
      expect(calls[0]).toEqual({ _tag: 'ProjectVcs', project: '/work/grace-octo-repo' })
    }),
  )

  it.effect('says which clone is missing, and touches no repository, when no project has the branch on its origin', () =>
    Effect.gen(function* () {
      const fromAFork = yield* startWith(fromLinus)
      expect(fromAFork.output).toEqual({
        _tag: 'NoCheckout',
        message:
          '#10’s branch linus:feature-10 lives in linus’s fork of octo-org/octo-repo, and no NOTREcode project has that fork as its origin: add a clone of the fork as a project, then start the thread again.',
      })
      expect(fromAFork.calls).toEqual([])

      const withoutClone = yield* startWith(sameRepository, { projects: [notesProject, forkProject] })
      expect(withoutClone.output).toMatchObject({ _tag: 'NoCheckout' })
      expect(withoutClone.calls).toEqual([])
    }),
  )

  it.effect('refuses a pull request that is no longer open', () =>
    Effect.gen(function* () {
      const { output, calls } = yield* startWith(merged)

      expect(output).toEqual({ _tag: 'NoCheckout', message: '#11 is merged: a thread starts only on an open pull request’s branch.' })
      expect(calls).toEqual([])
    }),
  )

  it.effect('refuses a project of several repositories before fetching anything', () =>
    Effect.gen(function* () {
      const { output, calls } = yield* startWith(sameRepository, { vcs: { [upstreamProject.path]: 'multi' } })

      expect(output).toMatchObject({ _tag: 'NoCheckout' })
      expect(calls).toEqual([{ _tag: 'ProjectVcs', project: '/work/octo-repo' }])
    }),
  )

  it.effect('answers why NOTREcode could not make the thread, and links nothing', () =>
    Effect.gen(function* () {
      const { output, linked } = yield* startWith(sameRepository, { startFailure: 'fatal: invalid reference: origin/merge-queue' })

      expect(output).toEqual({ _tag: 'StartFailed', message: 'fatal: invalid reference: origin/merge-queue' })
      expect(linked).toEqual([])
    }),
  )

  it.effect('answers why NOTREcode could not fetch the branch, stops before starting a thread, and links nothing', () =>
    Effect.gen(function* () {
      const message = "NOTREcode could not fetch origin in /work/octo-repo: error: unknown option `no-color'"
      const { output, calls, linked } = yield* startWith(sameRepository, { fetchFailure: message })

      expect(output).toEqual({ _tag: 'StartFailed', message })
      expect(calls).toEqual([
        { _tag: 'ProjectVcs', project: '/work/octo-repo' },
        { _tag: 'FetchRemote', project: '/work/octo-repo', remote: 'origin' },
      ])
      expect(linked).toEqual([])
    }),
  )
})
