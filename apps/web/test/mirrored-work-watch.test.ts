// @vitest-environment happy-dom
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsWatch } from '@notrecode/threads/contracts'
import { emptyFacts, threadsFacts } from '@notrecode/threads/facts'
import { MirroredWorks } from '@notrecode/threads/web/thread-view-part'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Ref, Stream } from 'effect'

/**
 * Owner 2026-12-19: a subagent thread's view followed its parent with `threads.watch {}`, whose snapshot is every
 * thread of the installation. It only reacts to upserts of two threads, so it asks for no snapshot at all.
 */

const owner: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: {} }

describe('a subagent thread following its mirrored work', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('watches the thread list without its snapshot', () =>
      Effect.gen(function* () {
        const watchedLimits = yield* Ref.make<ReadonlyArray<number | undefined>>([])
        const plugin = definePlugin({
          id: 'mirrored-work-fixture',
          version: '1.0.0',
          operations: [threadsFacts, threadsWatch],
          setup: Effect.succeed([
            contribute(threadsFacts).impl({
              name: 'impl',
              run: input => Effect.succeed({ facts: input.threads.map(thread => ({ ...emptyFacts(thread), parent: 'parent' })) }),
            }),
            contribute(threadsWatch).impl({
              name: 'impl',
              run: input =>
                Stream.make({ _tag: 'Snapshot' as const, threads: [] }).pipe(Stream.onStart(Ref.update(watchedLimits, limits => [...limits, input.limit]))),
            }),
          ]),
        })
        const kernel = yield* makeKernel([plugin])
        const server = yield* serve({ expose: [threadsFacts.id, threadsWatch.id], port: 0 }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.provide(layerStaticTokens(new Map([['alice-token', owner]]))),
        )
        const client = yield* connect(server.wsUrl, { token: 'alice-token' })
        yield* MirroredWorks.follow('sub').pipe(Stream.runDrain, Effect.provideService(KernelClient, KernelClient.of(client)))
        assert.deepStrictEqual(yield* Ref.get(watchedLimits), [0])
      }),
    )
  })
})
