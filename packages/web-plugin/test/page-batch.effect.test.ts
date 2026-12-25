import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { pageBatch } from '../src/page-batch.ts'

/** A read that records what it was asked and ends only when the test lets it. */
const heldReads = (count: number) =>
  Effect.gen(function* () {
    const gates = yield* Effect.forEach(Array.from({ length: count }), () => Deferred.make<void>())
    const begun = yield* Effect.forEach(Array.from({ length: count }), () => Deferred.make<void>())
    const asked: Array<ReadonlyArray<string>> = []
    const read = (request: { readonly group: string; readonly ids: ReadonlyArray<string> }) =>
      Effect.gen(function* () {
        const turn = asked.push(request.ids) - 1
        const gate = gates[turn]
        const start = begun[turn]
        if (gate === undefined || start === undefined) return yield* Effect.die(`read ${String(turn + 1)} was not expected`)
        yield* Deferred.succeed(start, undefined)
        yield* Deferred.await(gate)

        return new Map(request.ids.map(id => [id, `${id}@${String(turn + 1)}`]))
      })
    const at = (list: ReadonlyArray<Deferred.Deferred<void>>, index: number) => list[index] ?? assert.fail(`no read ${String(index)}`)

    return { asked, read, begun: (index: number) => Deferred.await(at(begun, index)), end: (index: number) => Deferred.succeed(at(gates, index), undefined) }
  })

describe('the reads of a drawn page', () => {
  it.effect('rows drawn while a read is under way share the next one, and never its older answer', () =>
    Effect.gen(function* () {
      const reads = yield* heldReads(2)
      const ask = pageBatch({ read: reads.read, max: 50 })
      const row = (id: string) => Effect.forkChild(ask({ group: 't', id }), { startImmediately: true })

      const first = yield* row('a')
      yield* TestClock.adjust('16 millis')
      yield* reads.begun(0)
      const later: Array<Fiber.Fiber<string | undefined>> = []
      for (const id of ['b', 'c', 'a', 'd']) {
        later.push(yield* row(id))
        yield* TestClock.adjust('16 millis')
      }
      assert.deepStrictEqual(reads.asked, [['a']], 'no second read beside the first')

      yield* reads.end(0)
      assert.strictEqual(yield* Fiber.join(first), 'a@1')
      yield* reads.begun(1)
      yield* reads.end(1)
      assert.deepStrictEqual(yield* Effect.forEach(later, Fiber.join), ['b@2', 'c@2', 'a@2', 'd@2'])
      assert.deepStrictEqual(reads.asked, [['a'], ['a', 'b', 'c', 'd']])
    }),
  )

  it.effect('a read holds at most `max` rows, and a failed one does not stop the next', () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<string>> = []
      const ask = pageBatch({
        max: 2,
        read: ({ ids }) => (asked.push(ids) === 1 ? Effect.fail('down') : Effect.succeed(new Map(ids.map(id => [id, id])))),
      })
      const rows = yield* Effect.forEach(['a', 'b', 'c'], id => Effect.forkChild(Effect.result(ask({ group: 't', id })), { startImmediately: true }))
      yield* TestClock.adjust('16 millis')
      const answers = yield* Effect.forEach(rows, Fiber.join)

      assert.deepStrictEqual(asked, [['a', 'b'], ['c']])
      assert.deepStrictEqual(
        answers.map(answer => answer._tag),
        ['Failure', 'Failure', 'Success'],
      )
    }),
  )

  it.effect('a settled item is read once until newer ones push it out; another is read each time', () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<string>> = []
      const ask = pageBatch({
        max: 50,
        settled: { when: (item: string) => item !== 'open', most: 2 },
        read: ({ ids }) => Effect.sync(() => (asked.push(ids), new Map(ids.map(id => [id, id])))),
      })
      const row = Effect.fn(function* (id: string) {
        const asking = yield* Effect.forkChild(ask({ group: 't', id }), { startImmediately: true })
        yield* TestClock.adjust('16 millis')

        return yield* Fiber.join(asking)
      })
      for (const id of ['a', 'a', 'open', 'open', 'b', 'c', 'c', 'a']) assert.strictEqual(yield* row(id), id)

      assert.deepStrictEqual(asked, [['a'], ['open'], ['open'], ['b'], ['c'], ['a']])
    }),
  )
})
