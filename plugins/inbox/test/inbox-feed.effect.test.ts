import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Ref, Stream } from 'effect'
import { bellChanges } from '../src/ui/bell.ts'
import { panelChanges } from '../src/ui/notifications.ts'
import { rowCounts } from '../src/ui/row-badge.ts'

/**
 * A closed Notifications panel costs no inbox snapshot (lazy-loading audit, 2026-12-19): the bell and every thread row
 * follow the slim `inbox.changes` signal and read counts, so the page opens no `inbox.watch`, whose snapshot was 176 kB
 * per subscription and opened twice at boot. The open panel reads again on that same signal, not on an `inbox.watch` snapshot.
 */

const badges = { threads: [{ thread: 't1', unread: 2, waiting: 1, readable: 1 }] }

/** Records each stream and read an island opens; the change signal sends nothing, each read answers `badges`. */
const recording = (opened: Ref.Ref<ReadonlyArray<string>>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation => Effect.die(`no ${operation.id} in this test`),
  invokeById: (operation, input) =>
    Effect.as(
      Ref.update(opened, all => [...all, `read ${operation} ${JSON.stringify(input)}`]),
      badges,
    ),
  stream: (operation, input) =>
    Stream.unwrap(
      Effect.as(
        Ref.update(opened, all => [...all, `stream ${operation.id} ${JSON.stringify(input)}`]),
        Stream.empty,
      ),
    ),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe("the page's inbox counts", () => {
  it.effect('the bell and the row badges follow inbox.changes and read counts, never the inbox.watch snapshot', () =>
    Effect.gen(function* () {
      const opened = yield* Ref.make<ReadonlyArray<string>>([])
      const collect = <A, E>(stream: Stream.Stream<A, E, KernelClient>) =>
        Stream.runCollect(stream).pipe(Effect.map(Array.from<A>), Effect.provideService(KernelClient, recording(opened)))
      const [bell, first, second] = yield* Effect.all([collect(bellChanges), collect(rowCounts('t1')), collect(rowCounts('t2'))])
      assert.strictEqual(bell.length, 0)
      assert.deepStrictEqual(
        first.map(message => message._tag === 'Received' && message.badge),
        [{ thread: 't1', unread: 2, waiting: 1, readable: 1 }],
      )
      assert.deepStrictEqual(
        second.map(message => message._tag === 'Received' && message.badge),
        [{ thread: 't2', unread: 0, waiting: 0, readable: 0 }],
        'a thread with no unread row counts none',
      )
      assert.deepStrictEqual(new Set(yield* Ref.get(opened)), new Set(['stream inbox.changes {}', 'read inbox.threadBadges {}']))
    }),
  )

  it.effect('the open Notifications panel reads its rows again on inbox.changes, never on the inbox.watch snapshot', () =>
    Effect.gen(function* () {
      const opened = yield* Ref.make<ReadonlyArray<string>>([])
      const cues = yield* Stream.runCollect(panelChanges).pipe(Effect.provideService(KernelClient, recording(opened)))
      assert.strictEqual(Array.from(cues).length, 0)
      assert.deepStrictEqual(yield* Ref.get(opened), ['stream inbox.changes {}'])
    }),
  )
})
