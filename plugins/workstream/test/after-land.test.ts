import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { makeMemoryRemote } from '@notrecode/outside-sync/testing'
import { Effect } from 'effect'
import { defineWorkBackend, workstreamPlugin } from '@notrecode/workstream'
import { WorkstreamFailure, workstreamSyncAfterLanding } from '@notrecode/workstream/contracts'
import { scratchRepository } from './work-fixture.ts'

/**
 * B8 of plans/work/workstream-backends.md: the sync a landing runs. A pushed landing syncs its window once, and a
 * tracker that fails warns instead of failing the landing; with no backend registered nothing is started.
 */

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const memoryBackend = (remote: Effect.Success<ReturnType<typeof makeMemoryRemote>>) =>
  definePlugin({
    id: 'memory-backend',
    version: '1.0.0',
    setup: Effect.succeed([
      ...defineWorkBackend({
        backend: { id: 'memory', kind: 'github' },
        pull: input => remote.pull(input),
        write: input => remote.write(input.request).pipe(Effect.mapError(error => new WorkstreamFailure({ message: error.message, hint: error.hint }))),
      }),
    ]),
  })

/** A tracker that is down: its read fails, and a landing must only warn. */
const brokenBackend = definePlugin({
  id: 'broken-backend',
  version: '1.0.0',
  setup: Effect.succeed([
    ...defineWorkBackend({
      backend: { id: 'broken', kind: 'github' },
      pull: () => Effect.fail(new WorkstreamFailure({ message: 'the tracker is down', hint: 'Retry once it answers.' })),
      write: () => Effect.fail(new WorkstreamFailure({ message: 'the tracker is down', hint: 'Retry once it answers.' })),
    }),
  ]),
})

const makeAfter = (kernel: Effect.Success<ReturnType<typeof makeKernel>>, root: string) => (input: { readonly from: string }) =>
  kernel.invoke(workstreamSyncAfterLanding, { root, from: input.from, to: 'main' })

const withLanding = <A, E, P extends ReadonlyArray<Plugin<any>>>(
  plugins: P,
  body: (input: { readonly root: string; readonly after: ReturnType<typeof makeAfter> }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const scratch = yield* scratchRepository
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, runsPlugin(), workstreamPlugin(), ...plugins])
      return yield* body({ root: scratch.root, after: makeAfter(kernel, scratch.root) })
    }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('workstream sync after a landing', () => {
  it.effect('starts the pass once for the landed window', () =>
    Effect.gen(function* () {
      const remote = yield* makeMemoryRemote()
      yield* withLanding([memoryBackend(remote)], ({ after }) =>
        Effect.gen(function* () {
          const answer = yield* after({ from: 'base' })
          assert.deepStrictEqual(
            answer.started.map(start => start.backend),
            ['memory'],
            'one pass per registered backend',
          )
          assert.strictEqual(answer.started[0]?.runId !== null, true, 'the pass runs as a durable run')
          assert.deepStrictEqual(answer.warnings, [], 'nothing warned')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('does nothing when no backend is registered', () =>
    withLanding([], ({ after }) =>
      Effect.gen(function* () {
        const answer = yield* after({ from: 'base' })
        assert.deepStrictEqual(answer.started, [], 'no backend, no pass')
        assert.deepStrictEqual(answer.warnings, [], 'and nothing to warn about')
      }),
    ),
  )

  it.effect('warns instead of failing when the tracker is down', () =>
    withLanding([brokenBackend], ({ after }) =>
      Effect.gen(function* () {
        const answer = yield* after({ from: 'base' })
        assert.deepStrictEqual(answer.started, [], 'the pass never started')
        assert.deepStrictEqual(
          answer.warnings.map(warning => warning.message),
          ['the tracker is down'],
          'the failure is a warning the landing report shows',
        )
      }),
    ),
  )
})
