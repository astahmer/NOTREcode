import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { workspacesGet } from '@notrecode/workspace/contracts'
import { Effect, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { integrationsCancel, integrationsDismiss, integrationsEnqueue, integrationsList, integrationsMove, integrationsRetry } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'

const alice = human('alice')

/** Every thread has a workspace on `/repo` at `main`: enough for an enqueue, nothing lands while the queue is paused. */
const workspaces = definePlugin({
  id: 'workspaces-fixture',
  version: '1.0.0',
  operations: [workspacesGet],
  setup: Effect.succeed([
    contribute(workspacesGet).impl({
      name: 'fixture',
      strength: 'default',
      run: input =>
        Effect.succeed({
          thread: input.thread,
          project: '/repo',
          name: `thread-${input.thread}`,
          path: `/repo/.ws/${input.thread}`,
          base: 'main',
          vcs: 'jj' as const,
          createdAt: 0,
          repos: [],
        }),
    }),
  ]),
})

/** The real queue on a temp SQLite file, paused, so entries stay queued and only the person's calls move them. */
const withQueue = <A, E>(body: (kernel: KernelShape) => Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-integration-move-' })
    const database = SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') })
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([runsPlugin(), workspaces, integrationQueuePlugin({ paused: true })])
      return yield* body(kernel)
    }).pipe(Effect.provide(database))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const lineOf = (kernel: KernelShape) => Effect.map(kernel.invoke(integrationsList, { status: ['queued'] }), entries => entries.map(entry => entry.thread))

describe('integrations.move and integrations.retry', () => {
  it.live('move puts a queued entry in front of another or at the back, and every reader sees the new line', () =>
    withQueue(kernel =>
      Effect.gen(function* () {
        const [a, b, c] = yield* Effect.forEach(['t-a', 't-b', 't-c'], thread => kernel.invoke(integrationsEnqueue, { thread }).pipe(withInvocation(alice)))
        assert.deepStrictEqual(yield* lineOf(kernel), ['t-a', 't-b', 't-c'])

        const moved = yield* kernel.invoke(integrationsMove, { id: c?.id ?? '', before: a?.id ?? '' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          moved.map(entry => entry.thread),
          ['t-c', 't-a', 't-b'],
        )
        assert.deepStrictEqual(yield* lineOf(kernel), ['t-c', 't-a', 't-b'], 'the list reads the order the move wrote')

        yield* kernel.invoke(integrationsMove, { id: (c?.id ?? '').slice(0, 8) }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* lineOf(kernel), ['t-a', 't-b', 't-c'], 'no `before` sends it to the back')

        // A later enqueue still joins the back of a line somebody reordered.
        yield* kernel.invoke(integrationsMove, { id: b?.id ?? '', before: a?.id ?? '' }).pipe(withInvocation(alice))
        yield* kernel.invoke(integrationsEnqueue, { thread: 't-d' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* lineOf(kernel), ['t-b', 't-a', 't-c', 't-d'])

        const cancelled = yield* kernel.invoke(integrationsCancel, { id: a?.id ?? '' }).pipe(withInvocation(alice))
        const refused = yield* Effect.flip(kernel.invoke(integrationsMove, { id: cancelled.id }).pipe(withInvocation(alice)))
        assert.deepInclude(refused, { _tag: 'IntegrationNotActionable', action: 'move', status: 'cancelled' })
      }),
    ),
  )

  it.live('retry queues a cancelled entry again as a new entry of its thread, and refuses one still waiting', () =>
    withQueue(kernel =>
      Effect.gen(function* () {
        const first = yield* kernel.invoke(integrationsEnqueue, { thread: 't-a', description: 'Fix the login redirect' }).pipe(withInvocation(alice))
        const waiting = yield* Effect.flip(kernel.invoke(integrationsRetry, { id: first.id }).pipe(withInvocation(alice)))
        assert.deepInclude(waiting, { _tag: 'IntegrationNotActionable', action: 'retry', status: 'queued' })

        yield* kernel.invoke(integrationsCancel, { id: first.id }).pipe(withInvocation(alice))
        const again = yield* kernel.invoke(integrationsRetry, { id: first.id.slice(0, 8) }).pipe(withInvocation(alice))
        assert.notStrictEqual(again.id, first.id)
        assert.deepInclude(again, { thread: 't-a', status: 'queued', description: 'Fix the login redirect' })
        assert.deepStrictEqual(yield* lineOf(kernel), ['t-a'])
      }),
    ),
  )

  it.live('dismiss takes a thread’s settled entries off the undismissed list, keeps them listed, and a new enqueue dismisses them too', () =>
    withQueue(kernel =>
      Effect.gen(function* () {
        const undismissed = (thread: string) =>
          Effect.map(kernel.invoke(integrationsList, { thread, dismissed: false }), entries => entries.map(entry => entry.status))
        const first = yield* kernel.invoke(integrationsEnqueue, { thread: 't-a' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* kernel.invoke(integrationsDismiss, { thread: 't-a' }).pipe(withInvocation(alice)), [], 'an entry in flight stays')
        yield* kernel.invoke(integrationsCancel, { id: first.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* undismissed('t-a'), ['cancelled'])

        const dismissed = yield* kernel.invoke(integrationsDismiss, { thread: 't-a' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          dismissed.map(entry => entry.id),
          [first.id],
        )
        assert.deepStrictEqual(yield* undismissed('t-a'), [])
        assert.deepStrictEqual(
          (yield* kernel.invoke(integrationsList, { thread: 't-a' })).map(entry => entry.id),
          [first.id],
          'history keeps it',
        )

        const second = yield* kernel.invoke(integrationsEnqueue, { thread: 't-b' }).pipe(withInvocation(alice))
        yield* kernel.invoke(integrationsCancel, { id: second.id }).pipe(withInvocation(alice))
        yield* kernel.invoke(integrationsRetry, { id: second.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(yield* undismissed('t-b'), ['queued'], 'the retry supersedes the cancelled entry')
      }),
    ),
  )
})
