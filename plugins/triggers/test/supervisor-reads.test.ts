import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer, Ref, Schedule, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { triggersCreate } from '../src/contracts.ts'
import { as, boot, type Recorded, scratch, supervise } from './harness.ts'

/**
 * The supervisor asks every 5 seconds which triggers are on and which changed. It read all of them whole: 86 rows and 62 KB
 * on the owner's server (25 Dec), named in two stops that day.
 */
describe('the supervisor of the triggers', () => {
  it.live('compares versions from one index, and reads whole only a trigger that is new or changed', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* boot({ db, calls: yield* Ref.make<ReadonlyArray<Recorded>>([]) })
      for (const name of ['first', 'second', 'third'])
        yield* as(
          kernel.invoke(triggersCreate, {
            name,
            source: { type: 'timer', config: { every: '30m' } },
            action: { _tag: 'Invoke', operation: 'fixture.record', input: { note: name } },
          }),
        )
      const statements: Array<string> = []
      const recording = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text' && typeof value === 'string' && / FROM triggers\b/.test(value)) statements.push(value)
            attribute(key, value)
          }
          return span
        },
      })
      yield* supervise(kernel).pipe(Effect.withTracer(recording))
      const versions = (text: string) => text.startsWith('SELECT id, updated_at FROM triggers')
      // Six passes at 50 ms: every trigger has been started, and has kept running through five more.
      yield* Effect.sync(() => statements.filter(versions).length).pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: passes => passes >= 6 }))

      const whole = statements.filter(text => text.startsWith('SELECT * FROM triggers'))
      // One read to start each trigger, one by the trigger itself as it begins: none more for the later passes.
      assert.deepStrictEqual(
        whole.map(text => text.replace(/\s+/g, ' ')),
        Array.from({ length: 6 }, () => 'SELECT * FROM triggers WHERE id = ?'),
      )
      const connection = yield* Layer.build(SqlitePlatform.node({ filename: db }))
      const plan = yield* Effect.provideContext(
        Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
          sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statements.find(versions) ?? ''}`, []),
        ),
        connection,
      )
      assert.deepStrictEqual(
        plan.map(step => step.detail),
        ['SCAN triggers USING COVERING INDEX triggers_on_versions'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
