import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeStore, migrations } from '../src/store.ts'
import { aliceRef } from './harness.ts'

describe('what a thread is asked about its inbox rows', () => {
  // 2026-12-24, live: each finished turn opened every row its thread ever had, 146 times in 33 minutes, 14 ms on average.
  it.effect('is found by its own index, not by opening every row of the thread', () =>
    Effect.gen(function* () {
      yield* migrate({ plugin: 'inbox', migrations })
      const sql = yield* SqlClient.SqlClient
      const store = makeStore({ sql })
      const row = (id: string, input: { readonly notice?: string; readonly resolvedAt?: number; readonly waitingOn?: string }) =>
        sql`INSERT INTO inbox_items ${sql.insert({
          id,
          participant: JSON.stringify(aliceRef),
          participant_id: aliceRef.id,
          installation: aliceRef.installation,
          thread: 'thread',
          run_id: input.notice === undefined ? id : null,
          kind: 'finished',
          needs_you: 0,
          title: id,
          body: '',
          status: 'read',
          dedupe_key: id,
          created_at: 1,
          updated_at: 1,
          notice: input.notice ?? null,
          resolved_at: input.resolvedAt ?? null,
          waiting_on: input.waitingOn ?? null,
        })}`
      yield* row('plain', {})
      yield* row('settled', { notice: '{"subject":{"kind":"question"}}', resolvedAt: 50 })
      yield* row('open', { notice: '{"subject":{"kind":"review"}}' })
      yield* row('waits', { waitingOn: 'question' })

      const statements: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text') statements.push(String(value))
            attribute(key, value)
          }
          return span
        },
      })
      const at = { participant: aliceRef, thread: 'thread' }
      const answers = yield* Effect.all([
        store.settledNoticeSince({ ...at, since: 50 }),
        store.holdsOpenNotice({ ...at, subjectKind: 'review', now: 60 }),
        Effect.map(store.runRowsWaitingOn({ ...at, tool: 'question' }), rows => rows.map(item => item.id)),
      ]).pipe(Effect.provideService(Tracer.Tracer, recording))
      assert.deepStrictEqual(answers, [true, true, ['waits']])
      assert.isFalse(yield* store.settledNoticeSince({ ...at, since: 51 }))
      assert.isFalse(yield* store.holdsOpenNotice({ ...at, subjectKind: 'question', now: 60 }))

      const plans = yield* Effect.forEach(statements, statement =>
        Effect.map(
          sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${statement}`,
            Array.from(statement.matchAll(/\?/gu), () => 1),
          ),
          steps => steps.map(step => step.detail).join('; '),
        ),
      )
      const by = 'installation=? AND participant_id=? AND thread=?'
      assert.deepStrictEqual(plans, [
        `SEARCH inbox_items USING INDEX inbox_items_notices (${by} AND resolved_at>?)`,
        `SEARCH inbox_items USING INDEX inbox_items_notices (${by} AND resolved_at=?)`,
        `SEARCH inbox_items USING INDEX inbox_items_run_waits (${by} AND waiting_on=?)`,
      ])
    }).pipe(Effect.provide(Layer.fresh(SqlitePlatform.node({ filename: ':memory:' }))), Effect.scoped),
  )
})
