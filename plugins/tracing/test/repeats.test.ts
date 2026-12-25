import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Fiber, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { analyticsRepeats, makeRepeatCounter } from '../src/repeats.ts'
import { makeTracingPlugin } from '../src/tracing-plugin.ts'
import { asBuilder } from './fixtures.ts'

class Missing extends Schema.TaggedError<Missing>()('Missing', { id: Schema.String }) {}

const read = defineOperation({ id: 'note.read', kind: 'query', input: Schema.Struct({ id: Schema.String }), output: Schema.String, error: Missing })
const write = defineOperation({ id: 'note.write', kind: 'mutation', input: Schema.Struct({ id: Schema.String }), output: Schema.String })
const tags = defineOperation({ id: 'note.tags', kind: 'query', input: Schema.Struct({}), output: Schema.ReadonlySet(Schema.String) })

/** Notes whose text a test changes; a read of `slow` waits for `gate`. */
const setup = (options: { readonly maxHeld?: number } = {}) =>
  Effect.gen(function* () {
    const state = { text: 'hello' }
    const gate = yield* Deferred.make<void>()
    const counter = yield* makeRepeatCounter(options)
    const notes = definePlugin({
      id: 'notes',
      version: '1.0.0',
      operations: [read, write, tags],
      setup: Effect.succeed([
        contribute(read).impl({
          name: 'memory',
          run: ({ id }) => {
            if (id === 'gone') return Effect.fail(new Missing({ id }))

            return id === 'slow' ? Effect.as(Deferred.await(gate), state.text) : Effect.sync(() => state.text)
          },
        }),
        contribute(write).impl({ name: 'memory', run: () => Effect.succeed('written') }),
        contribute(tags).impl({ name: 'memory', run: () => Effect.succeed(new Set([state.text])) }),
        counter.contribution,
      ]),
    })
    const kernel = yield* makeKernel([notes])

    return { state, gate, kernel, report: counter.report }
  })

const pageLoad = defineOperation({ id: 'page.load', kind: 'query', input: Schema.Struct({}), output: Schema.String, error: Missing })

/** A page that reads the same note twice to draw itself. */
const nested = {
  notes: definePlugin({
    id: 'notes',
    version: '1.0.0',
    operations: [read],
    setup: Effect.succeed([contribute(read).impl({ name: 'memory', run: () => Effect.succeed('hello') })]),
  }),
  page: definePlugin({
    id: 'page',
    version: '1.0.0',
    operations: [pageLoad],
    setup: Effect.succeed([contribute(pageLoad).impl({ name: 'twice', run: () => Effect.andThen(invoke(read, { id: 'a' }), invoke(read, { id: 'a' })) })]),
  }),
}

describe('repeat counter', () => {
  it.effect('charges a read made again with the same answer to its caller, in each window it falls in', () =>
    Effect.gen(function* () {
      const { kernel, report } = yield* setup()
      const call = kernel.invoke(read, { id: 'a' }).pipe(asBuilder)
      yield* call
      yield* TestClock.adjust('500 millis')
      yield* call
      yield* TestClock.adjust('5 seconds')
      yield* call
      yield* TestClock.adjust('30 seconds')
      yield* call
      yield* TestClock.adjust('61 seconds')
      yield* call

      const [row, ...others] = report({}).repeats
      assert.deepStrictEqual(others, [])
      assert.deepInclude(row, { operationId: 'note.read', caller: 'agent:builder', calls: 5 })
      assert.deepStrictEqual([row?.within1s.calls, row?.within10s.calls, row?.within60s.calls], [1, 2, 3])
      assert.strictEqual(row?.within60s.bytes, 3 * '"hello"'.length)
    }),
  )

  it.effect('names the surface a repeated read arrived on when no traced work made it', () =>
    Effect.gen(function* () {
      const { kernel, report } = yield* setup()
      const call = kernel
        .invoke(read, { id: 'a' })
        .pipe(withInvocation({ participant: { id: 'local', kind: 'human' }, scope: {}, correlationId: 'c', channel: 'web' }))
      yield* Effect.andThen(call, call)
      assert.deepInclude(report({}).repeats[0], { caller: 'local', via: 'from web' })
    }),
  )

  it.effect('never counts a new answer, another input or a mutation', () =>
    Effect.gen(function* () {
      const { state, kernel, report } = yield* setup()
      yield* kernel.invoke(read, { id: 'a' })
      state.text = 'changed'
      yield* kernel.invoke(read, { id: 'a' })
      yield* kernel.invoke(read, { id: 'b' })
      yield* kernel.invoke(write, { id: 'a' })
      yield* kernel.invoke(write, { id: 'a' })
      assert.deepStrictEqual(report({}).repeats, [])
    }),
  )

  it.effect('counts two reads that ran side by side, with the time the second one took', () =>
    Effect.gen(function* () {
      const { gate, kernel, report } = yield* setup()
      const both = yield* Effect.forEach([1, 2], () => Effect.forkChild(kernel.invoke(read, { id: 'slow' }), { startImmediately: true }))
      yield* TestClock.adjust('2 seconds')
      yield* Deferred.succeed(gate, undefined)
      yield* Effect.forEach(both, Fiber.join)
      assert.deepStrictEqual(report({}).repeats[0]?.within1s, { calls: 1, ms: 2_000, bytes: 7 })
    }),
  )

  it.effect('counts a lookup that fails the same way again, and leaves its failure alone', () =>
    Effect.gen(function* () {
      const { kernel, report } = yield* setup()
      const first = yield* Effect.flip(kernel.invoke(read, { id: 'gone' }))
      yield* Effect.flip(kernel.invoke(read, { id: 'gone' }))
      assert.instanceOf(first, Missing)
      assert.strictEqual(report({}).repeats[0]?.within1s.calls, 1)
    }),
  )

  it.effect('says how many answers it could not compare instead of calling them the same', () =>
    Effect.gen(function* () {
      const { state, kernel, report } = yield* setup()
      yield* kernel.invoke(tags, {})
      state.text = 'other'
      yield* kernel.invoke(tags, {})
      assert.deepInclude(report({}), { repeats: [], compared: 0, uncompared: 2 })
    }),
  )

  it.effect('holds a bounded number of answers and says when it dropped one early', () =>
    Effect.gen(function* () {
      const { kernel, report } = yield* setup({ maxHeld: 2 })
      yield* Effect.forEach(['a', 'b', 'c', 'a'], id => kernel.invoke(read, { id }), { discard: true })
      assert.deepInclude(report({}), { repeats: [], compared: 4, forgotten: 2 })
    }),
  )

  it.effect('is off unless asked for, and says so; on, it names the work a repeat was called from', () =>
    Effect.gen(function* () {
      const { notes, page } = nested
      const off = yield* makeKernel([makeTracingPlugin(), notes, page])
      yield* off.invoke(pageLoad, {})
      assert.deepInclude(yield* off.invoke(analyticsRepeats, {}), { counting: false, since: null, repeats: [], compared: 0 })

      const on = yield* makeKernel([makeTracingPlugin({ repeats: true }), notes, page])
      yield* on.invoke(pageLoad, {})
      const { counting, repeats } = yield* on.invoke(analyticsRepeats, {})
      assert.isTrue(counting)
      assert.deepStrictEqual(
        repeats.map(row => [row.operationId, row.via, row.calls, row.within1s.calls]),
        [['note.read', 'op page.load', 2, 1]],
      )
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )
})
