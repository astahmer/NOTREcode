import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { DecisionLog } from '@notrecode/kernel/explain'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlClient } from 'effect/sql'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { decisionsRecent } from '../src/decisions-contracts.ts'
import { DecisionRing, decisionRing } from '../src/decisions.ts'
import { makeDecisionsPlugin } from '../src/decisions-plugin.ts'
import { sqlDecisionRing } from '../src/decisions-sql.ts'

const deny = (index: number) => ({ operationId: 'op', contribution: `p/guard-${index}`, verdict: Verdict.deny(`no ${index}`), correlationId: `c${index}` })

describe('decisionRing', () => {
  it.effect('is the DecisionLog and keeps only the newest entries, oldest first', () =>
    Effect.gen(function* () {
      const log = yield* DecisionLog
      yield* TestClock.adjust('2 seconds')
      for (let index = 0; index < 5; index++) log.record(deny(index))
      const ring = yield* DecisionRing
      assert.deepStrictEqual(
        ring.recent().map(entry => [entry.sequence, entry.contribution]),
        [
          [2, 'p/guard-2'],
          [3, 'p/guard-3'],
          [4, 'p/guard-4'],
        ],
      )
      assert.deepStrictEqual(
        ring.recent(1).map(entry => [entry.sequence, entry.at]),
        [[4, 2_000]],
      )
    }).pipe(Effect.provide(decisionRing({ capacity: 3 }))),
  )

  it.effect('is empty before any verdict', () =>
    Effect.gen(function* () {
      const ring = yield* DecisionRing
      assert.deepStrictEqual(ring.recent(), [])
    }).pipe(Effect.provide(decisionRing())),
  )
})

describe('sqlDecisionRing', () => {
  it.live('persists verdicts, so a later process (a second layer on the same file) reads them through decisions.recent', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-decisions-' }), 'decisions.sqlite')
      const sqlite = () => SqliteClient.layer({ filename })
      // The first process records five verdicts and closes: closing writes what the background writer had not yet.
      yield* Effect.gen(function* () {
        const log = yield* DecisionLog
        for (let index = 0; index < 5; index++) log.record(deny(index))
      }).pipe(Effect.provide(sqlDecisionRing({ capacity: 3 }).pipe(Layer.provide(sqlite()))))
      // The second one never saw them in memory; decisions.recent answers from the table, newest `capacity` rows only.
      const entries = yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([makeDecisionsPlugin()])

        return (yield* kernel.invoke(decisionsRecent, {})).entries
      }).pipe(Effect.provide(sqlDecisionRing({ capacity: 3 }).pipe(Layer.provide(sqlite()))))
      assert.deepStrictEqual(
        entries.map(entry => [entry.contribution, entry.verdict]),
        [
          ['p/guard-2', Verdict.deny('no 2')],
          ['p/guard-3', Verdict.deny('no 3')],
          ['p/guard-4', Verdict.deny('no 4')],
        ],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

const ping = defineOperation({
  id: 'fixture.ping',
  kind: 'mutation',
  description: 'Answers pong. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: Schema.String,
})

/** One guarded operation: `fixture/allow` admits every call. */
const guarded = definePlugin({
  id: 'fixture',
  version: '1.0.0',
  operations: [ping],
  setup: Effect.succeed([
    contribute(ping).impl({ name: 'pong', run: () => Effect.succeed('pong') }),
    contribute(ping).admit({ name: 'allow', guard: () => Effect.succeed(Verdict.allow) }),
  ]),
})

const pings = (kernel: KernelShape, count: number) =>
  Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    index => kernel.invoke(ping, {}).pipe(withInvocation(human('local', { correlationId: `call-${index}` }))),
    { discard: true },
  )

describe('allowed verdicts (B3)', () => {
  it.effect('are not recorded by default: decisions.recent explains refusals', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([guarded, makeDecisionsPlugin()])
      yield* pings(kernel, 3)
      assert.deepStrictEqual((yield* kernel.invoke(decisionsRecent, {})).entries, [])
    }).pipe(Effect.provide(decisionRing())),
  )

  it.effect('are recorded next to denials when the decisions plugin asks for them', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([guarded, makeDecisionsPlugin({ allowed: { sampleRate: 1 } })])
      yield* pings(kernel, 2)
      assert.deepStrictEqual(
        (yield* kernel.invoke(decisionsRecent, {})).entries.map(entry => [entry.operationId, entry.contribution, entry.verdict._tag, entry.correlationId]),
        [
          ['fixture.ping', 'fixture/allow', 'Allow', 'call-0'],
          ['fixture.ping', 'fixture/allow', 'Allow', 'call-1'],
        ],
      )
    }).pipe(Effect.provide(decisionRing())),
  )

  it.effect('are sampled per call, deterministically, and stop when the plugin unloads', () =>
    Effect.gen(function* () {
      const ring = yield* DecisionRing
      const sample = Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([guarded, makeDecisionsPlugin({ allowed: { sampleRate: 0.5 } })])
          yield* pings(kernel, 40)

          return (yield* kernel.invoke(decisionsRecent, { limit: 100 })).entries.map(entry => entry.correlationId)
        }),
      )
      const kept = yield* sample
      assert.isAbove(kept.length, 0)
      assert.isBelow(kept.length, 40)
      // The same calls are kept again: a call is sampled by its identity, not by chance.
      assert.deepStrictEqual((yield* sample).slice(-kept.length), kept)
      assert.isFalse(ring.recordsAllowed())
    }).pipe(Effect.provide(decisionRing({ capacity: 100 }))),
  )
})

describe('sqlDecisionRing batching', () => {
  it.live('writes a drained batch in one transaction: a rejected verdict takes the whole batch down, not just itself', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-decisions-batch-' }), 'decisions.sqlite')
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provide(yield* Layer.build(SqliteClient.layer({ filename }))))
      yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* Layer.build(sqlDecisionRing({ capacity: 64 }).pipe(Layer.provide(SqliteClient.layer({ filename }))))
          yield* sql`CREATE TRIGGER reject_bad AFTER INSERT ON decisions WHEN NEW.operation_id = 'op-bad' BEGIN SELECT RAISE(ABORT, 'no bad verdicts'); END`
          // The writer's queue is drained by a fiber, so three synchronous records land in one batch.
          const log = yield* DecisionLog.pipe(Effect.provide(writer))
          for (const operationId of ['op-a', 'op-bad', 'op-c']) log.record({ ...deny(0), operationId })
        }),
      )
      const after = yield* sql.unsafe<{ total: number }>('SELECT COUNT(*) AS total FROM decisions')
      assert.strictEqual(after[0]?.total, 0, 'the rejected insert rolled the batch back instead of leaving its neighbours committed')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
