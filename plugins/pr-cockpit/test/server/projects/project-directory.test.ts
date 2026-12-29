import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Schema } from 'effect'
import { ResolutionError } from '@notrecode/kernel/errors'
import type { WireError } from '@notrecode/kernel/errors'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { makeKernelProjectDirectory } from '../../../src/server/projects/project-directory.ts'
import type { DiskFolders } from '../../../src/server/projects/project-directory.ts'

type Answer = Effect.Effect<Schema.Json, WireError>

const kernelAnswering = (answers: Readonly<Record<string, Answer>>): Pick<KernelShape, 'invokeEncoded'> => ({
  invokeEncoded: operationId =>
    answers[operationId] ?? Effect.fail(new ResolutionError({ operationId, kind: 'UnknownOperation', involved: [], message: `no operation ${operationId}` })),
})

const diskHolding = (...paths: ReadonlyArray<string>): DiskFolders => ({ exists: path => Effect.succeed(paths.includes(path)) })

const known = (path: string, addedAt: number | null = null) => ({
  path,
  name: path.split('/').at(-1) ?? '',
  addedAt,
  lastUsedAt: 1,
  threads: 1,
  position: null,
})
const listing = (...projects: ReadonlyArray<ReturnType<typeof known>>): Answer => Effect.succeed({ projects })

const workspace = (path: string, project: string, repos: ReadonlyArray<{ readonly path: string; readonly project: string }> = []) => ({
  thread: 'parent',
  project,
  name: 'thread-parent',
  path,
  base: null,
  vcs: 'jj',
  createdAt: 1,
  repos: repos.map(repo => ({ ...repo, name: 'repo', vcs: 'git', base: null, role: 'edit' })),
})

describe('makeKernelProjectDirectory', () => {
  it.effect('lists the real project alone for a child thread whose project is the working folder of its parent', () =>
    Effect.gen(function* () {
      const directory = makeKernelProjectDirectory(
        kernelAnswering({
          'projects.list': listing(known('/threads/thread-parent'), known('/work/octo-repo', 5)),
          'workspaces.list': Effect.succeed([workspace('/threads/thread-parent', '/work/octo-repo')]),
        }),
        diskHolding('/threads/thread-parent', '/work/octo-repo'),
      )

      expect(yield* directory.listProjects).toEqual({
        projects: [{ path: '/work/octo-repo', name: 'octo-repo' }],
        workingFolders: [{ path: '/threads/thread-parent', project: '/work/octo-repo' }],
      })
    }),
  )

  it.effect('counts the folder of each repository of a working folder as that repository', () =>
    Effect.gen(function* () {
      const directory = makeKernelProjectDirectory(
        kernelAnswering({
          'projects.list': listing(known('/threads/thread-parent/api')),
          'workspaces.list': Effect.succeed([
            workspace('/threads/thread-parent', '/work/suite', [{ path: '/threads/thread-parent/api', project: '/work/suite/api' }]),
          ]),
        }),
        diskHolding(),
      )

      expect((yield* directory.listProjects).projects).toEqual([{ path: '/work/suite/api', name: 'api' }])
    }),
  )

  it.effect('lists every folder of projects.list when workspaces.list is missing or answers something else', () =>
    Effect.gen(function* () {
      const projects = listing(known('/threads/thread-parent'), known('/work/octo-repo', 5))
      const asListed = {
        projects: [
          { path: '/threads/thread-parent', name: 'thread-parent' },
          { path: '/work/octo-repo', name: 'octo-repo' },
        ],
        workingFolders: [],
      }
      const missing = makeKernelProjectDirectory(kernelAnswering({ 'projects.list': projects }), diskHolding())
      expect(yield* missing.listProjects).toEqual(asListed)

      const unexpected = kernelAnswering({ 'projects.list': projects, 'workspaces.list': Effect.succeed({ workspaces: [] }) })
      expect(yield* makeKernelProjectDirectory(unexpected, diskHolding()).listProjects).toEqual(asListed)
    }),
  )

  it.effect('leaves out a folder only threads name once it is off the disk, and keeps one that is there or was added', () =>
    Effect.gen(function* () {
      const directory = makeKernelProjectDirectory(
        kernelAnswering({
          'projects.list': listing(known('/threads/thread-removed'), known('/work/from-threads'), known('/work/unplugged', 5)),
          'workspaces.list': Effect.succeed([]),
        }),
        diskHolding('/work/from-threads'),
      )

      expect((yield* directory.listProjects).projects.map(({ path }) => path)).toEqual(['/work/from-threads', '/work/unplugged'])
    }),
  )

  it.effect('keeps a folder the disk refuses to show', () =>
    Effect.gen(function* () {
      const directory = makeKernelProjectDirectory(
        kernelAnswering({ 'projects.list': listing(known('/work/locked')), 'workspaces.list': Effect.succeed([]) }),
        {
          exists: path => Effect.fail({ message: `permission denied: ${path}` }),
        },
      )

      expect((yield* directory.listProjects).projects).toEqual([{ path: '/work/locked', name: 'locked' }])
    }),
  )

  it.effect('reports projects.list failing, with a hint', () =>
    Effect.gen(function* () {
      const directory = makeKernelProjectDirectory(
        kernelAnswering({
          'projects.list': Effect.fail(
            new ResolutionError({ operationId: 'projects.list', kind: 'MissingImpl', involved: [], message: 'no implementation of projects.list' }),
          ),
        }),
        diskHolding(),
      )

      const error = yield* Effect.flip(directory.listProjects)

      expect(error._tag).toBe('PrCockpitProjectsUnavailable')
      expect(error.message).toContain('no implementation of projects.list')
      expect(error.hint).toContain('notre plugins list threads')
    }),
  )
})
