// @vitest-environment happy-dom
import { Query, Renderer } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Stream } from 'effect'
import { workstreamThread } from '../src/contracts.ts'
import { Load, Message } from '../src/ui/thread-work-chip.ts'

/** What a command body may read from the page's framework; the chip's read uses none of it. */
const nowhere = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }
const framework = Layer.mergeAll(
  Query.layer(),
  Layer.succeed(Renderer.Refs, { lookup: () => Effect.succeedNone }),
  Layer.succeed(Html.Host, {
    focus: () => undefined,
    blur: () => undefined,
    scrollIntoView: () => undefined,
    measure: () => nowhere,
    select: () => undefined,
    requestSubmit: () => false,
    showPicker: () => false,
  }),
)

/** The work chip in a thread's header names what the thread works on, never an ask that was only written there (WH42). */

describe('the work chip of a thread', () => {
  it.effect('keeps the work and leaves out what was only written in the thread', () =>
    Effect.gen(function* () {
      const node = (id: string, relation: 'worked-on' | 'written-in') => ({
        id,
        kind: 'ask' as const,
        title: `Ask ${id}`,
        path: 'plans/work/asks.md',
        linkedAt: 1,
        relation,
      })
      const kernel = yield* makeKernel([
        definePlugin({
          id: 'links-fixture',
          version: '1.0.0',
          operations: [workstreamThread],
          setup: Effect.succeed([
            contribute(workstreamThread).impl({
              name: 'impl',
              run: ({ threadId }) => Effect.succeed({ threadId: threadId ?? '', nodes: [node('aaaa0001', 'written-in'), node('bbbb0002', 'worked-on')] }),
            }),
          ]),
        }),
      ])
      const alice = human('alice')
      const client = KernelClient.of({
        participant: alice.participant,
        invoke: (operation, input) => kernel.invoke(operation, input).pipe(Effect.provideService(CurrentInvocation, alice)),
        invokeById: (operation, input) => kernel.invokeEncoded(operation, input).pipe(Effect.provideService(CurrentInvocation, alice)),
        stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, alice)),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const services = Layer.mergeAll(Layer.succeed(KernelClient, client), Layer.succeed(IslandParams, { threadId: 't1' }))
      const load = yield* Load.pipe(Effect.provide(Load.layer.pipe(Layer.provide(services))))
      assert.deepStrictEqual(yield* load({}), Message.Loaded({ nodes: [{ id: 'bbbb0002', title: 'Ask bbbb0002', kind: 'ask' }] }))
    }).pipe(Effect.provide(framework)),
  )
})
