// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { bindWhenShared } from '../src/ui/composer-presence.ts'
import type { SharedComposerClient } from '../src/ui/shared-composer.ts'

const alone = { watchers: [{ participant: 'alice', kind: 'human', name: 'Alice', stale: false }] }

describe('bindWhenShared', () => {
  it.effect('asks the server nothing while the person stays alone in the thread', () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0)
      const follows = yield* Ref.make(0)
      const views = yield* Queue.unbounded<typeof alone>()
      yield* Queue.offer(views, alone)
      const client: SharedComposerClient = {
        participant: { id: 'alice', kind: 'human' },
        invoke: () => Effect.die('the gate only reads presence'),
        invokeById: () => Ref.update(reads, count => count + 1).pipe(Effect.as(alone)),
        stream: operation =>
          Stream.unwrap(Ref.update(follows, count => count + 1).pipe(Effect.as(Stream.fromQueue(views)))).pipe(
            Stream.mapEffect(view => Schema.decodeUnknownEffect(operation.output)(view).pipe(Effect.orDie)),
          ),
      }
      const gate = yield* Effect.forkChild(
        bindWhenShared({
          client,
          threadId: 'thread:one',
          field: document.createElement('textarea'),
          report: { text: () => undefined },
        }),
      )
      yield* TestClock.adjust('10 minutes')

      assert.strictEqual(yield* Ref.get(reads), 0, 'no presence.list read while idle')
      assert.strictEqual(yield* Ref.get(follows), 1, 'one presence.changed subscription')
      yield* Fiber.interrupt(gate)
    }),
  )
})
