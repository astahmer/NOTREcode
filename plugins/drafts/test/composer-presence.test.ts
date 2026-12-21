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

  it.effect('on a thread another installation hosts, this page finds itself under the key that installation names it by', () =>
    Effect.gen(function* () {
      // PR #82 review 2, point 3 (M79): the host's presence names Bob `["<his installation>","<his id>"]`, never his bare id,
      // and says so in `you`; his page knows only his bare id.
      const bobKey = JSON.stringify(['did:key:zInstallationB', 'did:key:zBob'])
      const together = {
        you: bobKey,
        watchers: [
          { participant: 'alice', kind: 'human', name: 'Alice', stale: false },
          { participant: bobKey, kind: 'peer', name: 'Bob', stale: false },
        ],
      }
      const opened = yield* Ref.make(0)
      const client: SharedComposerClient = {
        participant: { id: 'did:key:zBob', kind: 'human' },
        invoke: () => Ref.update(opened, count => count + 1).pipe(Effect.andThen(Effect.never)),
        invokeById: () => Effect.die('the gate follows presence'),
        stream: operation => Stream.make(together).pipe(Stream.mapEffect(view => Schema.decodeUnknownEffect(operation.output)(view).pipe(Effect.orDie))),
      }
      const gate = yield* Effect.forkChild(
        bindWhenShared({
          client,
          threadId: 'notre://did:key:zInstallationA/thread/t1',
          field: document.createElement('textarea'),
          report: { text: () => undefined },
        }),
      )
      // The binder loads with a dynamic import, a real promise the test clock does not move: wait for its first call.
      yield* Ref.get(opened).pipe(
        Effect.tap(() => Effect.promise(() => new Promise(resolve => setTimeout(resolve, 5)))),
        Effect.repeat({ until: count => count > 0, times: 400 }),
      )

      assert.strictEqual(yield* Ref.get(opened), 1, 'two people watch, Bob among them: his field opens the shared draft')
      yield* Fiber.interrupt(gate)
    }),
  )
})
