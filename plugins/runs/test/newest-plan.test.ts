import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { recoverRuns, runsDriving, runsList } from '../src/index.ts'
import { bootKernel, platform, scratch } from './fixtures.ts'

/** The statement `read` answers from the `runs` table with, and how SQLite plans it. */
const planOf = <A, E, R>(options: { readonly db: string; readonly read: Effect.Effect<A, E, R>; readonly like: RegExp }) =>
  Effect.gen(function* () {
    const statements: Array<string> = []
    const recording = Tracer.make({
      span: span => {
        const native = new Tracer.NativeSpan(span)
        const attribute = native.attribute.bind(native)
        native.attribute = (key, value) => {
          if (key === 'db.query.text' && typeof value === 'string' && options.like.test(value)) statements.push(value)
          attribute(key, value)
        }
        return native
      },
    })
    yield* options.read.pipe(Effect.provideService(Tracer.Tracer, recording))
    const [statement] = statements
    assert.isString(statement)

    return yield* Effect.flatMap(SqlClient.SqlClient, sql =>
      sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${statement ?? ''}`,
        Array.from({ length: (statement ?? '').split('?').length - 1 }, () => 1),
      ),
    ).pipe(
      Effect.provide(SqlitePlatform.node({ filename: options.db })),
      Effect.scoped,
      Effect.map(rows => rows.map(row => row.detail)),
    )
  })

// 2026-12-23: with 13,500 runs kept, one page of the newest hundred read and sorted all of them.
describe('reads of the runs table that name no thread', () => {
  it.live('the newest runs come off an index in order, and the driven ones by their owner', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })

      const newest = yield* planOf({ db, read: kernel.invoke(runsList, {}), like: /FROM runs WHERE .*ORDER BY updated_at DESC/su })
      assert.deepStrictEqual(newest, ['SCAN runs USING INDEX runs_newest'])

      const driven = yield* planOf({ db, read: kernel.invoke(runsDriving, {}), like: /FROM runs WHERE owner = /u })
      assert.deepStrictEqual(driven, ['SEARCH runs USING COVERING INDEX runs_driven (owner=?)'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-24: a thread that never ran a turn of the asked kind read every run it kept: 3.3 s for the sidebar's counts on a cold cache.
describe('reads of the runs table that name threads', () => {
  it.live("each thread's newest run of one kind is found by thread and kind", () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })

      const plan = yield* planOf({
        db,
        read: kernel.invoke(runsList, { threadIds: ['a', 'b'], kind: 'agent.turn', perThread: 1 }),
        like: /json_each.*AS named/su,
      })
      assert.include(plan, 'SEARCH runs USING INDEX runs_thread_kind (thread_id=? AND kind=?)')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  // 2026-12-24: whether a thread has a run still going read all its runs, 400 ms for each background-jobs card.
  it.live("a thread's open runs are found among the open runs, its settled ones by the thread", () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })
      const like = /FROM runs WHERE .*thread_id.*ORDER BY updated_at DESC/su

      for (const input of [{ threadId: 'a' }, { threadIds: ['a', 'b'] }]) {
        const open = yield* planOf({ db, read: kernel.invoke(runsList, { ...input, states: ['queued', 'running', 'waiting', 'waitingApproval'] }), like })
        assert.include(open, 'SEARCH runs USING INDEX runs_state (state=?)')
      }

      const settled = yield* planOf({ db, read: kernel.invoke(runsList, { threadId: 'a', states: ['running', 'completed'] }), like })
      assert.include(settled, 'SEARCH runs USING INDEX runs_thread (thread_id=?)')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  // 2026-12-24: a report to a coordinator with 435 children read all their runs to name the few that failed: 3.4 s on a cold cache.
  it.live("each thread's newest failed run is found among the failed ones", () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })

      const plan = yield* planOf({
        db,
        read: kernel.invoke(runsList, { threadIds: ['a', 'b'], states: ['failed', 'cancelled'], perThread: 1 }),
        like: /FROM runs WHERE .*thread_id.*ORDER BY updated_at DESC/su,
      })
      assert.include(plan, 'SEARCH runs USING INDEX runs_state (state=?)')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-24: every server start read all 9,800 finished runs that record no project to find six: 6.5 s with nothing else running.
describe('the runs recovery adopts', () => {
  it.live('are found from what is still open, not by reading every run without a project', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })

      const legacy = yield* planOf({
        db,
        read: recoverRuns().pipe(
          Effect.provideService(Kernel, kernel),
          withInvocation(human('local', { scope: { project: '/pa' }, correlationId: 'test:/pa' })),
        ),
        like: /SELECT run_id, thread_id, state FROM runs/u,
      })
      const byProjectAlone = legacy.filter(step => /runs_project \(project=\?\)/u.test(step) || /SCAN (?:runs|r|p|c)\b/u.test(step))
      assert.deepStrictEqual(byProjectAlone, [], legacy.join('\n'))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-24: almost no run has a compensation state, so its index named 23,300 runs, and a server start read them all for 10.7 s to find none.
describe('the settled runs whose saga nobody decided', () => {
  it.live('are looked for among the failed and cancelled runs, not among every run without a compensation', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })

      const undecided = yield* planOf({
        db,
        read: recoverRuns().pipe(Effect.provideService(Kernel, kernel), withInvocation(human('local', { correlationId: 'test:undecided' }))),
        like: /SELECT \* FROM runs WHERE state IN \('failed', 'cancelled'\)/u,
      })
      assert.include(undecided, 'SEARCH runs USING INDEX runs_state (state=?)')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
