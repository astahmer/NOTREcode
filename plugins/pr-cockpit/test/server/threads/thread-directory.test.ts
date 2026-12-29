import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { ResolutionError } from '@notrecode/kernel/errors'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { makeInMemoryThreadKernel } from '../../support/in-memory-thread-kernel.ts'
import { makeKernelThreadDirectory } from '../../../src/server/threads/thread-directory.ts'

const day = (date: string) => Date.parse(`${date}T09:00:00Z`)

describe('makeKernelThreadDirectory', () => {
  it.effect('reads one thread by id through threads.get, with its title, archived or not', () =>
    Effect.gen(function* () {
      const threads = makeInMemoryThreadKernel([
        {
          id: 't1',
          title: 'Queue merges',
          project: '/work/octo-repo',
          createdAt: day('2026-12-01'),
          updatedAt: day('2026-12-12'),
          archivedAt: day('2026-12-13'),
        },
      ])
      const directory = makeKernelThreadDirectory(threads.kernel)

      expect(yield* directory.getThread(ThreadId.make('t1'))).toEqual({
        id: 't1',
        title: 'Queue merges',
        project: '/work/octo-repo',
        createdAtMillis: day('2026-12-01'),
        updatedAtMillis: day('2026-12-12'),
        archived: true,
      })
      expect(threads.calls()).toEqual([{ operation: 'threads.get', input: { thread: 't1' } }])
    }),
  )

  it.effect('tells a thread that does not exist from a threads plugin that failed', () =>
    Effect.gen(function* () {
      const directory = makeKernelThreadDirectory(makeInMemoryThreadKernel([]).kernel)

      const missing = yield* Effect.flip(directory.getThread(ThreadId.make('gone')))
      expect(missing._tag).toBe('LinkedThreadNotFound')

      const broken = makeKernelThreadDirectory({
        invokeEncoded: () =>
          Effect.fail(new ResolutionError({ operationId: 'threads.get', kind: 'MissingImpl', involved: [], message: 'no implementation of threads.get' })),
      })
      const failed = yield* Effect.flip(broken.getThread(ThreadId.make('t1')))
      expect(failed).toMatchObject({ _tag: 'ThreadsUnavailable', message: 'NOTREcode threads unreadable: ResolutionError: no implementation of threads.get' })
    }),
  )

  it.effect('lists every unarchived thread page by page, most recently updated first', () =>
    Effect.gen(function* () {
      const threads = makeInMemoryThreadKernel(
        Array.from({ length: 250 }, (_, index) => ({
          id: `t${index}`,
          project: null,
          createdAt: day('2026-12-01'),
          updatedAt: day('2026-12-01') + index,
          archivedAt: index === 0 ? day('2026-12-02') : null,
        })),
      )
      const listed = yield* makeKernelThreadDirectory(threads.kernel).listUnarchivedThreads

      expect(listed).toHaveLength(249)
      expect(listed[0]?.id).toBe('t249')
      expect(threads.calls()).toEqual([
        { operation: 'threads.list', input: { includeArchived: false, localOnly: true, limit: 200 } },
        { operation: 'threads.list', input: { includeArchived: false, localOnly: true, limit: 200, cursor: '200' } },
      ])
    }),
  )

  it.effect('reads a thread workspace’s branch; none without a workspace or without a single bookmark', () =>
    Effect.gen(function* () {
      const directory = makeKernelThreadDirectory(
        makeInMemoryThreadKernel([
          { id: 'with-branch', project: '/work', createdAt: 0, updatedAt: 0, workspaceBranch: 'merge-queue' },
          { id: 'no-bookmark', project: '/work', createdAt: 0, updatedAt: 0, workspaceBranch: null },
          { id: 'no-workspace', project: '/work', createdAt: 0, updatedAt: 0 },
        ]).kernel,
      )

      expect(yield* directory.workspaceBranch(ThreadId.make('with-branch'))).toEqual(Option.some('merge-queue'))
      expect(yield* directory.workspaceBranch(ThreadId.make('no-bookmark'))).toEqual(Option.none())
      expect(yield* directory.workspaceBranch(ThreadId.make('no-workspace'))).toEqual(Option.none())
    }),
  )
})
