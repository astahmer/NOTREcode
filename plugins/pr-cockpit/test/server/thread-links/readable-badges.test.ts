import { expect, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { ThreadId } from '../../../src/domain/thread-pull-request-link.ts'
import { readableBadges } from '../../../src/server/thread-links/thread-pull-request-badges.ts'
import { makeKernelThreadDirectory } from '../../../src/server/threads/thread-directory.ts'
import { makeInMemoryThreadKernel } from '../../support/in-memory-thread-kernel.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'

it.effect('only readable threads appear in the badge snapshot and subsequent changes', () =>
  Effect.gen(function* () {
    const visible = ThreadId.make('visible')
    const hidden = ThreadId.make('hidden')
    const threads = makeInMemoryThreadKernel([{ id: visible, project: null, createdAt: 0, updatedAt: 0 }])
    const badge = { pullRequest: makePullRequestTarget(7), title: null, state: 'unknown', isDraft: false, checksState: null, otherOpenCount: 0 } as const
    const row = { threadId: visible, badge }
    const change = { _tag: 'Changed', threadId: visible, badge: null } as const
    const feed = Stream.make(
      { _tag: 'Snapshot', badges: [row, { threadId: hidden, badge }] } as const,
      { _tag: 'Changed', threadId: hidden, badge } as const,
      change,
    )
    const seen = yield* Stream.runCollect(readableBadges(feed, makeKernelThreadDirectory(threads.kernel)))
    expect(seen).toEqual([{ _tag: 'Snapshot', badges: [row] }, change])
  }),
)
