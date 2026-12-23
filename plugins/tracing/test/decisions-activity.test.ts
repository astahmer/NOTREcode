import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { activityPlugin } from '@notrecode/activity'
import { activityList } from '@notrecode/activity/contracts'
import { Verdict } from '@notrecode/kernel/contribution'
import { DecisionLog } from '@notrecode/kernel/explain'
import { CallerGrant } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { healthPlugin } from '@notrecode/health'
import { healthReport } from '@notrecode/health/contracts'
import { decisionRing } from '@notrecode/decisions'
import { makeDecisionsPlugin } from '@notrecode/decisions/plugin'
import { makeTracingPlugin } from '../src/tracing-plugin.ts'
import { chatInvoke, chatPlugin } from './decisions-fixtures.ts'

/**
 * The observability adapters: `decision` over `decisions.recent`, `health` over `health.list` and `trace` over
 * `traces.list`. Neither the decision nor the trace row type carries the participant that caused it, so both kinds are
 * withheld from a caller that reached this kernel through a server (`CallerGrant` set): a restricted caller cannot prove
 * an entry is its own, and the plan fails closed (rule 11).
 */

const deny = { operationId: 'runs.start', contribution: 'runs/guard', verdict: Verdict.deny('the run is not yours'), correlationId: 'c-deny' }
const ask = { operationId: 'plugins.install', contribution: 'plugins/guard', verdict: Verdict.ask('it loads code'), correlationId: 'c-ask' }
const approved = {
  operationId: 'plugins.install',
  contribution: 'plugins/guard',
  verdict: Verdict.allow,
  correlationId: 'c-allow',
  approvedBy: 'alice',
}

describe('observability activity kinds', () => {
  it.effect('lists guard decisions: deny is a warning, ask and an approved allow are info, with the command that digs in', () =>
    Effect.gen(function* () {
      const log = yield* DecisionLog
      yield* TestClock.adjust('1 second')
      log.record(deny)
      yield* TestClock.adjust('1 second')
      log.record(ask)
      yield* TestClock.adjust('1 second')
      log.record(approved)
      const kernel = yield* makeKernel([makeDecisionsPlugin(), activityPlugin({ kinds: ['decision'] })])
      const listed = yield* kernel.invoke(activityList, {})

      assert.deepStrictEqual(listed.kinds, [{ kind: 'decision', state: 'ok', count: 3, message: null }])
      assert.deepStrictEqual(
        listed.entries.map(entry => [entry.id, entry.at, entry.level, entry.title, entry.detail, entry.inspect]),
        [
          ['decision:2', 3_000, 'info', 'plugins.install approved by alice', null, 'notre decisions'],
          ['decision:1', 2_000, 'info', 'plugins.install ask', 'it loads code', 'notre decisions'],
          ['decision:0', 1_000, 'warn', 'runs.start deny', 'the run is not yours', 'notre decisions'],
        ],
      )
    }).pipe(Effect.scoped, Effect.provide(decisionRing({ capacity: 16 }))),
  )

  it.effect('lists background failures: a failing streak is an error with its hint, a recovery is info, since drops old rows', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([healthPlugin(), activityPlugin({ kinds: ['health'] })])
      yield* kernel.invoke(healthReport, { source: 'usage.record', problem: 'a model call was not recorded', hint: 'Check the database.' })
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(healthReport, {
        source: 'tracing.store',
        problem: 'spans could not be written',
        hint: 'Raise the store queue.',
      })
      yield* TestClock.adjust('1 second')
      yield* kernel.invoke(healthReport, {
        source: 'tracing.store',
        problem: 'spans could not be written',
        hint: 'Raise the store queue.',
        status: 'recovered',
      })
      yield* TestClock.adjust('2 hours')

      const listed = yield* kernel.invoke(activityList, {})
      assert.deepStrictEqual(listed.kinds, [{ kind: 'health', state: 'ok', count: 2, message: null }])
      assert.deepStrictEqual(
        listed.entries.map(entry => [entry.at, entry.level, entry.title, entry.detail, entry.inspect]),
        [
          [2_000, 'info', 'tracing.store recovered: spans could not be written', 'Raise the store queue.', 'notre health list'],
          [0, 'error', 'usage.record keeps failing (1×): a model call was not recorded', 'Check the database.', 'notre health list'],
        ],
      )
      assert.deepStrictEqual((yield* kernel.invoke(activityList, { since: '1h' })).entries, [])
    }).pipe(Effect.scoped, Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

  it.effect('lists traces that hold an error span at error level, with the command that opens one', () =>
    Effect.gen(function* () {
      // Spans are written by a background fiber: closing the recording kernel flushes what is queued, then a reader reads.
      yield* Effect.scoped(
        Effect.flatMap(makeKernel([makeTracingPlugin({ store: {} }), chatPlugin]), kernel =>
          Effect.ignore(kernel.invoke(chatInvoke, { prompt: 'fail', costMicros: 0 })),
        ),
      )
      const kernel = yield* makeKernel([makeTracingPlugin({ store: {} }), activityPlugin({ kinds: ['trace'] })])
      const listed = yield* kernel.invoke(activityList, {})

      assert.deepStrictEqual(listed.kinds, [{ kind: 'trace', state: 'ok', count: 1, message: null }])
      const [entry] = listed.entries
      assert.strictEqual(entry?.kind, 'trace')
      assert.strictEqual(entry?.level, 'error')
      assert.match(entry?.title ?? '', /^op chat\.invoke failed \(1 error span\)$/)
      assert.match(entry?.inspect ?? '', /^notre traces get [0-9a-f]+$/)
      assert.isNull(entry?.detail)
      assert.isNull(entry?.thread)
    }).pipe(Effect.scoped, Effect.provide(SqliteClient.layer({ filename: ':memory:' }))),
  )

  it.effect('withholds decisions and traces from a caller that reached this kernel through a server', () =>
    Effect.gen(function* () {
      const log = yield* DecisionLog
      log.record(deny)
      const kernel = yield* makeKernel([makeDecisionsPlugin(), makeTracingPlugin({ store: {} }), chatPlugin, activityPlugin({ kinds: ['decision', 'trace'] })])
      yield* Effect.ignore(kernel.invoke(chatInvoke, { prompt: 'fail', costMicros: 0 }))
      // Both reads are granted: the denial is about who the rows would name, not about the operation.
      const grant = new Set(['activity.list', 'decisions.recent', 'traces.list'])

      const refused = yield* kernel.invoke(activityList, {}).pipe(Effect.provideService(CallerGrant, grant))
      assert.deepStrictEqual(refused.entries, [])
      assert.deepStrictEqual(
        refused.kinds.map(kind => [kind.kind, kind.state, kind.count]),
        [
          ['decision', 'withheld', 0],
          ['trace', 'withheld', 0],
        ],
      )
      for (const kind of refused.kinds) assert.match(kind.message ?? '', /Ask an admin, or run `notre activity` on the host\./)

      // Without a grant (the person at the keyboard), the decision is listed; the trace arrives once the store writes it.
      const local = yield* kernel.invoke(activityList, { kinds: ['decision'] })
      assert.deepStrictEqual(
        local.kinds.map(kind => [kind.kind, kind.state, kind.count]),
        [['decision', 'ok', 1]],
      )
    }).pipe(Effect.scoped, Effect.provide(SqliteClient.layer({ filename: ':memory:' })), Effect.provide(decisionRing({ capacity: 16 }))),
  )
})
