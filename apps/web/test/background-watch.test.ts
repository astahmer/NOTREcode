// @vitest-environment happy-dom
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsWatch } from '@notrecode/runs/contracts'
import { ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { emptyFacts, threadsFacts } from '@notrecode/threads/facts'
import { openThread, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Ref, Stream } from 'effect'

/**
 * Owner 2026-12-21: the header follows `threads.facts.backgroundJobs` on `runs.watch`. A failed facts read must skip
 * only that update, and a run lifecycle change that lands while the first read is out must still read again.
 */

const owner: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: {} }

describe('a thread view following its background jobs', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('a failed facts read skips one update; the next lifecycle change still updates the header', () =>
      Effect.gen(function* () {
        const failed = yield* Deferred.make<void>()
        const reads = yield* Ref.make(0)
        const plugin = definePlugin({
          id: 'background-watch-fixture',
          version: '1.0.0',
          operations: [threadsFacts, runsWatch],
          setup: Effect.succeed([
            contribute(threadsFacts).impl({
              name: 'impl',
              run: input =>
                Effect.gen(function* () {
                  const count = yield* Ref.updateAndGet(reads, read => read + 1)
                  if (count === 1) {
                    yield* Deferred.succeed(failed, undefined)
                    return yield* new ThreadsStorageFailure({ message: 'transient', hint: 'retry' })
                  }

                  return { facts: input.threads.map(thread => ({ ...emptyFacts(thread), backgroundJobs: 2 })) }
                }),
            }),
            contribute(runsWatch).impl({
              name: 'impl',
              run: () =>
                Stream.fromEffect(Deferred.await(failed)).pipe(
                  Stream.map(() => ({
                    cursor: 1,
                    runId: 'background-run',
                    at: 1,
                    event: { _tag: 'Lifecycle' as const, state: 'completed' as const, reason: null, pendingApproval: null },
                  })),
                ),
            }),
          ]),
        })
        const kernel = yield* makeKernel([plugin])
        const server = yield* serve({ expose: [threadsFacts.id, runsWatch.id], port: 0 }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.provide(layerStaticTokens(new Map([['alice-token', owner]]))),
        )
        const client = yield* connect(server.wsUrl, { token: 'alice-token' })
        const model = openThread(ThreadViewPart.init().model, 't1', 'Background', undefined)
        const background = ThreadViewPart.subscriptions(model, message => message).find(each => each.key.split(':')[0] === 'background')
        assert.isDefined(background)
        const messages = yield* background.stream.pipe(Stream.take(1), Stream.runCollect, Effect.provideService(KernelClient, KernelClient.of(client)))
        assert.strictEqual(yield* Ref.get(reads), 2)
        assert.deepStrictEqual(messages[0], { _tag: 'ReceivedBackgroundJobs', thread: 't1', jobs: 2 })
      }),
    )
  })
})
