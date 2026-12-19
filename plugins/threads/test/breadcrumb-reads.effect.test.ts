// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlPlay } from '@effect/ui/html/testing'
import { TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Queue, Schema, Stream } from 'effect'
import { threadsModel, threadsTree } from '../src/contracts.ts'
import { threadsFacts } from '../src/facts-contracts.ts'
import { ThreadBreadcrumb } from '../src/ui/breadcrumb.ts'

/**
 * 2026-12-19: each thread tab sent `threads.model` and `threads.facts` for the open thread twice, about 300 ms apart.
 * The route chip and the mirrored-work follower read them as the tab mounts, then the header read them again once its
 * `threads.tree` answered: a read with no `maxAge` takes no answer the page already has, only one still in flight.
 */

const answerOf = (operation: string) =>
  operation === threadsTree.id
    ? { rootId: 'root', focusId: 'root', nodes: [], truncated: false }
    : operation === threadsFacts.id
      ? { facts: [] }
      : { thread: 'root', current: null, changes: [], parent: null, origin: 'own' }

/** Answers the header's reads empty, and records the options each one was sent with. */
const recording = (asked: Map<string, string>, seen: Queue.Queue<string>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input, options) =>
    Effect.sync(() => asked.set(operation.id, JSON.stringify(options))).pipe(
      Effect.andThen(Queue.offer(seen, operation.id)),
      Effect.andThen(Schema.decodeUnknownEffect(operation.output)(answerOf(operation.id))),
      Effect.orDie,
    ),
  invokeById: operation => Effect.die(`no ${operation} in this test`),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('the thread header’s reads', () => {
  it.effect('take the open thread’s model and facts the page read in the last two seconds', () =>
    Effect.gen(function* () {
      const asked = new Map<string, string>()
      const seen = yield* Queue.unbounded<string>()
      const header = ThreadBreadcrumb.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({ threadId: 'root' }))]))
      yield* HtmlPlay.make(header, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, recording(asked, seen)))
      const waiting = new Set([threadsFacts.id, threadsModel.id])
      while (waiting.size > 0) waiting.delete(yield* Queue.take(seen))
      assert.strictEqual(asked.get(threadsFacts.id), '{"maxAge":2000}')
      assert.strictEqual(asked.get(threadsModel.id), '{"maxAge":2000}')
    }),
  )
})
