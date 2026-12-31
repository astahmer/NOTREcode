import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contribute } from '@notrecode/kernel/contribution'
import { Deferred, Effect, Exit, Fiber, Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { messagesList, threadsArchive, threadsFork, threadsKeepForForks, threadsDelete, threadsSearch, threadsUnarchive } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { makeStore } from '../src/store.ts'
import { alice, createThread, database, send } from './harness.ts'

/** A long thread is deleted for good in steps of 1,000 messages: nobody reads a half moved fork, and a stopped purge ends later. */

const long = 2_500

const fill = Effect.fn('fill')(function* (thread: string) {
  const sql = yield* SqlClient.SqlClient
  yield* sql`WITH RECURSIVE n(seq) AS (SELECT 1 UNION ALL SELECT seq + 1 FROM n WHERE seq < ${long})
    INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, correlation_id, at)
    SELECT ${thread} || '-' || seq, ${thread}, seq, '[{"_tag":"Text","text":"word' || seq || ' said"}]',
      json_object('id', 'alice', 'kind', CASE WHEN seq % 10 = 1 THEN 'human' ELSE 'agent' END, 'installation', NULL), NULL, 'c' || seq, 1700000000000 + seq FROM n`
  yield* sql`INSERT INTO thread_search_entries (id, thread_id, kind, text) SELECT id, thread_id, 'message', 'word' || seq || ' said' FROM messages WHERE thread_id = ${thread}`
})

const fork = (kernel: KernelShape, threadId: string, atSeq: number) => Effect.map(kernel.invoke(threadsFork, { threadId, atSeq }), made => made.id)

/** Every message a reader sees of a thread, by the pages that meet the places where they are stored. */
const read = (kernel: KernelShape, thread: string) =>
  Effect.gen(function* () {
    const older = yield* kernel.invoke(messagesList, { thread, limit: 1_000 })
    const middle = yield* kernel.invoke(messagesList, { thread, limit: 1_000, cursor: 1_000 })
    const newest = yield* kernel.invoke(messagesList, { thread, limit: 1_000, order: 'desc' })

    return [older, middle, newest].map(page => page.messages.map(message => `${message.seq} ${message.id}`))
  })

const found = (kernel: KernelShape, thread: string, query: string) =>
  Effect.map(kernel.invoke(threadsSearch, { thread, query }), answer => answer.hits.flatMap(hit => hit.messages?.map(message => message.id) ?? []))

/** A long archived thread with a fork of all of it, one of 1,500 messages, and a fork of the first fork. */
const forkedWith = Effect.fnUntraced(function* (...plugins: Parameters<typeof makeKernelWithBus>[0]) {
  const kernel = yield* makeKernelWithBus([threadsPlugin, ...plugins])
  const source = (yield* createThread(kernel, { title: 'Long' })).id
  yield* fill(source)
  const whole = yield* fork(kernel, source, long)
  yield* send(kernel, whole, 'own words')
  const short = yield* fork(kernel, source, 1_500)
  const second = yield* fork(kernel, whole, long + 1)
  yield* kernel.invoke(threadsArchive, { thread: source })

  return { kernel, source, forks: [whole, short, second] }
})

const forked = forkedWith()

describe('a long thread deleted for good', () => {
  it.live('goes in steps, and its forks show the same between any two of them', () =>
    Effect.gen(function* () {
      const { kernel, source, forks } = yield* forked
      const sql = yield* SqlClient.SqlClient
      const before = yield* Effect.forEach(forks, thread => read(kernel, thread))
      const hits = yield* Effect.forEach(forks, thread => found(kernel, thread, 'word1200'))
      let steps = 0
      const outcome = yield* makeStore({ sql }).purge(source, 1, step =>
        Effect.tap(step, () =>
          Effect.gen(function* () {
            steps += 1
            assert.deepStrictEqual(yield* Effect.forEach(forks, thread => read(kernel, thread)).pipe(Effect.orDie), before)
            assert.deepStrictEqual(yield* Effect.forEach(forks, thread => found(kernel, thread, 'word1200')).pipe(Effect.orDie), hits)
          }),
        ),
      )
      assert.isTrue(outcome.purged)
      assert.strictEqual(steps, 4, 'three steps to hand 2,500 messages over, one to delete the thread')
      assert.deepStrictEqual(
        yield* sql`SELECT COUNT(*) AS n FROM thread_shared GROUP BY thread_id ORDER BY n`,
        [{ n: 1 }, { n: 2 }],
        'as many rows for each of the other forks as before, not one more per step',
      )
    }).pipe(withInvocation(alice), Effect.provide(database)),
  )

  it.live('a fork read while it goes shows every message', () =>
    Effect.gen(function* () {
      const { kernel, source, forks } = yield* forked
      const [, short = ''] = forks
      const before = yield* read(kernel, short)
      const purge = yield* Effect.forkChild(kernel.invoke(threadsDelete, { threads: [source], confirm: true }))
      let reads = 0
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one read after the other for as long as the purge runs
      while (purge.pollUnsafe() === undefined) {
        assert.deepStrictEqual(yield* read(kernel, short), before)
        reads += 1
      }
      assert.deepStrictEqual((yield* Fiber.join(purge)).purged, [source])
      assert.isAbove(reads, 0)
    }).pipe(withInvocation(alice), Effect.provide(database)),
  )

  it.live('what its forks still need is copied before the first message goes, and copied again after a stop', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const calls: Array<{ readonly pairs: ReadonlyArray<readonly [string, string]>; readonly stored: unknown }> = []
      const at = { source: '', stopsAt: 2 }
      const copies = definePlugin({
        id: 'copies',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(threadsKeepForForks).finalize({
            name: 'copies',
            map: (output, input) =>
              Effect.gen(function* () {
                const stored = yield* sql`SELECT COUNT(*) AS n FROM messages WHERE thread_id = ${at.source}`.pipe(Effect.orDie)
                calls.push({ pairs: input.copies.map(copy => [copy.from, copy.to] as const), stored: stored[0]?.n })
                if (calls.length === at.stopsAt) return yield* Effect.die('the process stopped')

                return { ...output, by: [...output.by, 'copies'] }
              }),
          }),
        ]),
      })
      const { kernel, source, forks } = yield* forkedWith(copies)
      const [whole = '', short = ''] = forks
      at.source = source
      const before = yield* Effect.forEach(forks, thread => read(kernel, thread))
      assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(threadsDelete, { threads: [source], confirm: true }))))
      assert.deepStrictEqual(yield* sql`SELECT COUNT(*) AS n FROM messages WHERE thread_id = ${source}`, [{ n: long }], 'no message went')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsFork, { threadId: source })))._tag, 'ThreadNotFound', 'a fork made now would miss the copy')

      calls.length = 0
      at.stopsAt = 0
      assert.deepStrictEqual((yield* kernel.invoke(threadsDelete, { threads: [source], confirm: true })).purged, [source])
      assert.deepStrictEqual([...new Set(calls.map(call => call.stored))], [long], 'every copy comes before the first message goes')
      assert.isAtMost(Math.max(...calls.map(call => call.pairs.length)), 1_000)
      const pairs = new Set(calls.flatMap(call => call.pairs.map(pair => pair.join(' '))))
      const expected = (fork: string, upto: number) => Array.from({ length: upto }, (_, index) => `${source}-${index + 1} ${fork}:${index + 1}`)
      // The fork of the first fork finds its copy there, by the thread between them.
      assert.deepStrictEqual(pairs, new Set([...expected(whole, long), ...expected(short, 1_500)]))
      assert.deepStrictEqual(yield* Effect.forEach(forks, thread => read(kernel, thread)), before)
    }).pipe(withInvocation(alice), Effect.provide(database)),
  )

  it.live('stopped half way, it cannot come back or be forked, and the next start of the server ends it', () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const first = yield* Scope.make()
      const { kernel, source } = yield* Effect.gen(function* () {
        const made = yield* makeKernelWithBus([threadsPlugin])
        const thread = (yield* createThread(made, { title: 'Long' })).id
        yield* fill(thread)
        yield* made.invoke(threadsArchive, { thread })

        return { kernel: made, source: thread }
        // It looks for half done purges at its start, which must not be this one.
      }).pipe(Effect.provideService(HostLifetime, { recoverRuns: false }), Scope.provide(first))
      let steps = 0
      const stopped = yield* Effect.exit(
        makeStore({ sql }).purge(source, 1, step => Effect.tap(step, () => (++steps === 1 ? Effect.die('the process stopped') : Effect.void))),
      )
      assert.isTrue(Exit.isFailure(stopped))
      assert.deepStrictEqual(yield* sql`SELECT COUNT(*) AS n FROM messages`, [{ n: 1_500 }], 'one step was kept')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsUnarchive, { thread: source })))._tag, 'ThreadNotFound')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsFork, { threadId: source })))._tag, 'ThreadNotFound')
      yield* Scope.close(first, Exit.void)

      const ended = yield* Deferred.make<ReadonlyArray<string>>()
      const listens = definePlugin({
        id: 'listens',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(threadsDelete).observe({
            name: 'listens',
            tap: event => (event._tag === 'Succeeded' ? Deferred.succeed(ended, event.output.purged) : Effect.void),
          }),
        ]),
      })
      yield* makeKernelWithBus([threadsPlugin, listens])
      assert.deepStrictEqual(yield* Deferred.await(ended), [source])
      assert.deepStrictEqual(yield* sql`SELECT id FROM messages`, [])
      assert.deepStrictEqual(yield* sql`SELECT thread_id FROM thread_purging`, [])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(database)),
  )
})
