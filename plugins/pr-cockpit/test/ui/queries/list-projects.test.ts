import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { makeFakeKernelClient } from '../../support/ui/fake-kernel-client.ts'
import { makePrCockpitKernel } from '../../support/ui/pr-cockpit-kernel.ts'
import { ProjectListUnreadable, readProjects } from '../../../src/ui/queries/list-projects.ts'

describe('readProjects', () => {
  it.effect('reads the projects of the filter in the order NOTREcode lists them, and the project each working folder counts as', () =>
    Effect.gen(function* () {
      const kernel = yield* makePrCockpitKernel({
        projects: [
          { path: '/work/notes', name: 'notes' },
          { path: '/work/octo-repo', name: 'octo-repo' },
        ],
        workingFolders: [{ path: '/threads/thread-1', project: '/work/octo-repo' }],
        origins: {},
        forges: [],
      })
      expect(yield* readProjects().pipe(Effect.provide(kernel.layer))).toEqual({
        projects: [
          { path: '/work/notes', name: 'notes' },
          { path: '/work/octo-repo', name: 'octo-repo' },
        ],
        workingFolders: [{ path: '/threads/thread-1', project: '/work/octo-repo' }],
      })
    }),
  )

  it.effect('fails in the page’s words when the call itself does not go through', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(readProjects().pipe(Effect.provide(makeFakeKernelClient([]).layer)))
      expect(error).toBeInstanceOf(ProjectListUnreadable)
      expect(error.message).toMatch(/^Fake kernel client answers no prCockpit\.projects\.list/u)
    }),
  )
})
