import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { withInvocation } from '@notrecode/kernel/invocation'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Effect, Layer, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
import { recoverRuns, runsChangedSince, runsCountByKind, runsDriving, runsList, runsStorage } from '../src/index.ts'
import { makeJournal, migrations } from '../src/journal.ts'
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

      const newest = yield* planOf({ db, read: kernel.invoke(runsList, {}), like: /FROM runs .*ORDER BY updated_at DESC/su })
      assert.deepStrictEqual(newest, [
        'SCAN runs USING COVERING INDEX runs_newest',
        'LIST SUBQUERY 1',
        'SCAN runs USING COVERING INDEX runs_hidden',
        'CREATE BLOOM FILTER',
      ])

      const driven = yield* planOf({ db, read: kernel.invoke(runsDriving, {}), like: /FROM runs WHERE owner = /u })
      assert.deepStrictEqual(driven, ['SEARCH runs USING COVERING INDEX runs_driven (owner=?)'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-25: the statistics of a long thread listed its 1,000 runs at each opening.
describe('the runs of a thread that changed after a place', () => {
  it.live('are found along the thread from that place on, and every page follows the one before it', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })
      const read = (after: { readonly updatedAt: number; readonly runId: string }) => kernel.invoke(runsChangedSince, { threadId: 'thread 1', after, limit: 3 })
      const start = { updatedAt: 0, runId: '' }
      const [step = ''] = yield* planOf({ db, read: read(start), like: /updated_at, run_id\) > /u })
      assert.match(step, /^SEARCH runs USING INDEX runs_thread \(thread_id=\? AND updated_at>\?\)/u)

      // Four runs of each instant, so a page ends inside one.
      const states = ['completed', 'failed', 'cancelled', 'running']
      const names = Array.from({ length: 10 }, (_, index) => `run ${index}`)
      const runs = [
        ...names.map((name, index) => ({ run_id: name, thread_id: 'thread 1', updated_at: 1_000 + Math.floor(index / 4), state: states[index % 4] ?? '' })),
        { run_id: 'elsewhere', thread_id: 'thread 2', updated_at: 1_000, state: 'running' },
      ]
      const shared = { kind: 'agent.turn', input: '{}', snapshot: '{}', pin_identity: 'pin', pin_plugins: '[]', created_at: 1, last_activity_at: 1 }
      yield* Effect.flatMap(SqlClient.SqlClient, sql => Effect.forEach(runs, run => sql`INSERT INTO runs ${sql.insert({ ...shared, ...run })}`)).pipe(
        Effect.provide(SqlitePlatform.node({ filename: db })),
        Effect.scoped,
      )
      const pages = [yield* read(start)]
      while (pages.at(-1)?.length === 3) pages.push(yield* read(pages.at(-1)?.at(-1) ?? start))
      const found = pages.flat()
      assert.deepStrictEqual(
        found.map(run => run.runId),
        names,
      )
      assert.deepStrictEqual(
        found.slice(0, 4).map(run => run.ended),
        [true, true, true, false],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-24: a kind with no runs walked all 25,000 by age (8.3 s), and the newest turn of each thread read 17,000 rows (6.4 s on a cold cache).
describe('a list of one kind of run', () => {
  it.live('is picked from an index, and names the same runs as sorting them all', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })
      const kinds = ['agent.turn', 'other', 'rare']
      // Few instants for many runs, so that runs of one instant fall on both sides of each limit; some have no thread.
      const runs = Array.from({ length: 60 }, (_, at) => ({
        run_id: `run ${(at * 37) % 60}`,
        kind: at === 7 ? 'rare' : (kinds[at % 2] ?? ''),
        thread_id: at % 5 === 0 ? null : `thread ${at % 4}`,
        updated_at: 1 + Math.floor(at / 6),
        snapshot: JSON.stringify({ value: 'completed', context: { runId: `run ${(at * 37) % 60}`, pendingApproval: null, approvalRequests: 0, reason: null } }),
      }))
      const shared = { input: '{}', state: 'completed', pin_identity: 'pin', pin_plugins: '[]', created_at: 1, last_activity_at: 1 }
      yield* Effect.flatMap(SqlClient.SqlClient, sql => Effect.forEach(runs, run => sql`INSERT INTO runs ${sql.insert({ ...shared, ...run })}`)).pipe(
        Effect.provide(SqlitePlatform.node({ filename: db })),
        Effect.scoped,
      )
      const sorted = runs.toSorted((a, b) => b.updated_at - a.updated_at || (a.run_id < b.run_id ? -1 : 1))

      for (const filter of [{ kind: 'agent.turn' }, { kind: 'rare' }, { kind: 'none' }, { kinds: ['agent.turn', 'rare'] }])
        for (const limit of [1, 4, 100])
          for (const perThread of [undefined, 1, 3]) {
            const named = filter.kinds ?? [filter.kind]
            const seen = new Map<string, number>()
            const expected = sorted
              .filter(run => named.includes(run.kind))
              .filter(run => {
                if (perThread === undefined) return true
                if (run.thread_id === null) return false
                seen.set(run.thread_id, (seen.get(run.thread_id) ?? 0) + 1)
                return (seen.get(run.thread_id) ?? 0) <= perThread
              })
              .slice(0, limit)
            const listed = yield* kernel.invoke(runsList, { ...filter, limit, ...(perThread === undefined ? {} : { perThread }) })
            assert.deepStrictEqual(
              listed.map(run => run.runId),
              expected.map(run => run.run_id),
              JSON.stringify({ filter, limit, perThread }),
            )
          }

      for (const input of [{ kind: 'rare' }, { kinds: ['rare', 'other'] }, { kind: 'agent.turn', perThread: 1 }]) {
        const picked = yield* planOf({ db, read: kernel.invoke(runsList, input), like: /^SELECT rowid AS at FROM/u })
        const reads = picked.filter(step => /^(?:SCAN|SEARCH) (?:runs|p)\b/u.test(step))
        assert.isNotEmpty(reads)
        assert.isEmpty(
          reads.filter(step => !step.includes('USING COVERING INDEX')),
          picked.join('\n'),
        )
        const read = yield* planOf({ db, read: kernel.invoke(runsList, input), like: /FROM runs WHERE "?rowid"? IN/u })
        assert.deepStrictEqual(read, ['SEARCH runs USING INTEGER PRIMARY KEY (rowid=?)'])
      }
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

  // 2026-12-25: each ask of the thread list walked the whole index of threads and kinds to find the runs of the last minute.
  it.live('the threads whose runs moved since the last ask are found by time', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })
      const newest = kernel.invoke(runsList, { threadIds: ['a', 'b'], perThread: 1 })

      // The first ask remembers, the second looks for what moved since.
      const plan = yield* planOf({ db, read: Effect.andThen(newest, newest), like: /SELECT DISTINCT thread_id, kind FROM runs/u })
      assert.deepStrictEqual(plan, ['SEARCH runs USING INDEX runs_newest (updated_at>?)', 'USE TEMP B-TREE FOR DISTINCT'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  // 2026-12-24: the thread meter listed up to 1,000 runs, whole rows, only to count them.
  it.live("a thread's runs are counted from the index, without reading a run", () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })

      const plan = yield* planOf({ db, read: kernel.invoke(runsCountByKind, { threadId: 'a' }), like: /COUNT\(\*\) AS runs FROM runs/u })
      assert.deepStrictEqual(plan, ['SEARCH runs USING COVERING INDEX runs_thread_kind (thread_id=?)'])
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

      const settled = yield* planOf({ db, read: kernel.invoke(runsList, { threadId: 'a', states: ['running', 'completed'] }), like: /RANK\(\)/u })
      assert.include(settled, 'SEARCH r USING COVERING INDEX runs_thread (thread_id=?)')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  // 2026-12-25: a report to a coordinator with 442 children read 650 whole failed runs to choose among them: 835 ms on a cold cache.
  it.live("each thread's newest failed run is chosen from the indexes alone", () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })

      const plan = yield* planOf({
        db,
        read: kernel.invoke(runsList, { threadIds: ['a', 'b'], kinds: ['agent.turn', 'other.turn'], states: ['failed', 'cancelled'], perThread: 1 }),
        like: /RANK\(\)/u,
      })
      assert.include(plan, 'SEARCH r USING COVERING INDEX runs_thread_kind (thread_id=? AND kind=?)')
      assert.include(plan, 'SEARCH runs USING COVERING INDEX runs_state (state=?)')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-24: every list of runs read the whole table to match it with an empty line: 959 ms a call, 168 s in the first four minutes of a server.
describe('the turns in line for a run slot', () => {
  it.live('are read from the line, each with its own run', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })
      // The line is read only for a list that shows a run that neither ended nor runs.
      const context = { runId: 'paused', pendingApproval: null, approvalRequests: 0, reason: null }
      const row = { run_id: 'paused', kind: 'agent.turn', input: '{}', snapshot: JSON.stringify({ value: 'paused', context }), state: 'paused' }
      yield* Effect.flatMap(
        SqlClient.SqlClient,
        sql => sql`INSERT INTO runs ${sql.insert({ ...row, pin_identity: 'pin', pin_plugins: '[]', created_at: 1, updated_at: 1, last_activity_at: 1 })}`,
      ).pipe(Effect.provide(SqlitePlatform.node({ filename: db })), Effect.scoped)

      const plan = yield* planOf({ db, read: kernel.invoke(runsList, {}), like: /FROM run_line/u })
      assert.deepStrictEqual(plan, ['SCAN l', 'SEARCH r USING INDEX sqlite_autoindex_runs_1 (run_id=?)', 'USE TEMP B-TREE FOR ORDER BY'])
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

// 2026-12-24: a server start read the stored steps of all 651 failed and cancelled runs to find none that declares an undo: 3.1 s from a cold disk.
describe('the settled runs whose saga nobody decided', () => {
  it.live('are looked for among the steps that declared an undo, not among every failed run and its steps', () =>
    Effect.gen(function* () {
      const reads = [/SELECT .* FROM .*runs.*state IN \('failed', 'cancelled'\) AND \+?compensation IS NULL/su, /SELECT run_id, thread_id, state FROM runs/u]
      for (const like of reads) {
        const { db } = yield* scratch
        const kernel = yield* bootKernel({ db })
        const plan = yield* planOf({
          db,
          read: recoverRuns().pipe(
            Effect.provideService(Kernel, kernel),
            withInvocation(human('local', { scope: { project: '/pa' }, correlationId: 'test:undecided' })),
          ),
          like,
        })
        assert.deepStrictEqual(
          plan.filter(step => /run_undo_steps|run_activities|^(?:SCAN|SEARCH) a /u.test(step)),
          ['SCAN run_undo_steps'],
          plan.join('\n'),
        )
      }
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-24: with 10,000 ended runs kept, each of these read all of them, 42 MB, at every server start to find nothing.
describe('what a crash left open on ended runs', () => {
  const scopes = [{ project: '/pa' }, undefined]
  const endedRunsRead = (plan: ReadonlyArray<string>) =>
    plan.filter(step => /SCAN (?:runs|c)\b|SEARCH (?:runs|c) USING (?!INDEX sqlite_autoindex_runs_1 \(run_id=\?\))/u.test(step))
  const recovering = (like: RegExp) =>
    Effect.forEach(scopes, scope =>
      Effect.gen(function* () {
        const { db } = yield* scratch
        const kernel = yield* bootKernel({ db })
        const correlationId = `test:${scope?.project ?? 'none'}`
        return yield* planOf({
          db,
          read: recoverRuns().pipe(
            Effect.provideService(Kernel, kernel),
            withInvocation(human('local', scope === undefined ? { correlationId } : { scope, correlationId })),
          ),
          like,
        })
      }),
    )

  it.live('unfinished sagas are found by their state, not among all runs', () =>
    Effect.gen(function* () {
      for (const plan of yield* recovering(/FROM runs.* WHERE \(?"compensation" IN/su))
        assert.include(plan, 'SEARCH runs USING INDEX runs_compensation (compensation=?)')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('ended runs with an open signal are found from the signals', () =>
    Effect.gen(function* () {
      for (const plan of yield* recovering(/^SELECT run_id FROM .*run_signals/su)) assert.deepStrictEqual(endedRunsRead(plan), [], plan.join('\n'))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('ended children a parent still waits for are found from the waits', () =>
    Effect.gen(function* () {
      for (const plan of yield* recovering(/^SELECT w\.run_id, w\.key/u)) {
        const children = plan.filter(step => /^(?:SCAN|SEARCH) c\b/u.test(step))
        assert.deepStrictEqual(children, ['SEARCH c USING INDEX sqlite_autoindex_runs_1 (run_id=?)'], plan.join('\n'))
      }
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-24: the count a minute after every server start read all 24,443 run rows, inputs and snapshots with them: 9.2 s.
describe('how many runs are kept', () => {
  it.live('is counted from the indexes, and a settled child is not one a prune could delete', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const kernel = yield* bootKernel({ db })
      const runs = [
        { run_id: 'done', state: 'completed', parent_run_id: null },
        { run_id: 'failed', state: 'failed', parent_run_id: null },
        { run_id: 'child-done', state: 'completed', parent_run_id: 'done' },
        { run_id: 'child-paused', state: 'paused', parent_run_id: 'done' },
        { run_id: 'paused', state: 'paused', parent_run_id: null },
      ]
      const shared = { kind: 'agent.turn', input: '{}', snapshot: '{}', pin_identity: 'pin', pin_plugins: '[]' }
      yield* Effect.flatMap(SqlClient.SqlClient, sql =>
        Effect.forEach(runs, run => sql`INSERT INTO runs ${sql.insert({ ...shared, ...run, created_at: 1, updated_at: 1, last_activity_at: 1 })}`),
      ).pipe(Effect.provide(SqlitePlatform.node({ filename: db })), Effect.scoped)

      const { runs: kept, settled } = yield* kernel.invoke(runsStorage, {})
      assert.deepStrictEqual({ kept, settled }, { kept: 5, settled: 2 })

      const plan = yield* planOf({ db, read: kernel.invoke(runsStorage, {}), like: /COUNT\(\*\).* AS settled/su })
      assert.deepStrictEqual(
        plan.filter(step => /^SCAN runs(?! USING COVERING INDEX)/u.test(step)),
        [],
        plan.join('\n'),
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-24: SQLite 3.54 (Node 24.22) walked all of `runs` to count the turns at work, where 3.50 (Node 24.11) read an index.
describe('the turns at work', () => {
  it.live('are counted once each, from the driven and the running runs alone', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* bootKernel({ db })
      const at = yield* Clock.currentTimeMillis
      const hour = 3_600_000
      const kinds = ['agent.turn']

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void })
        const run = (
          id: string,
          row: { readonly state: string; readonly owner?: string; readonly lease?: number; readonly at?: number; readonly kind?: string },
        ) =>
          sql`INSERT INTO runs (run_id, kind, input, snapshot, state, pin_identity, pin_plugins, owner, lease_until, created_at, updated_at)
              VALUES (${id}, ${row.kind ?? 'agent.turn'}, '{}', '{}', ${row.state}, 'pin', '[]', ${row.owner ?? null}, ${row.lease ?? null}, ${at}, ${row.at ?? at})`
        yield* run('driven and running', { state: 'running', owner: 'here', lease: at + hour })
        yield* run('driven, not running yet', { state: 'queued', owner: 'here', lease: at + hour })
        yield* run('its server just stopped', { state: 'running', owner: 'gone', lease: at - 1 })
        yield* run('released a moment ago', { state: 'running' })
        yield* run('owned without a lease', { state: 'running', owner: 'here' })
        yield* run('leased by nobody', { state: 'running', lease: at + hour })
        yield* run('left long ago', { state: 'running', at: at - hour })
        yield* run('another kind', { state: 'running', kind: 'other', owner: 'here', lease: at + hour })
        yield* run('over', { state: 'completed' })
        yield* run('next', { state: 'queued', at: at - hour })
        yield* journal.standInLine({ turns: [{ runId: 'next', goesFirst: false, createdAt: at }], forMillis: hour })

        assert.strictEqual(yield* journal.working({ kinds, strandedMillis: 60_000 }), 6)
        const take = (limit: number) =>
          journal.reserveSlot({ runId: 'next', goesFirst: false, createdAt: at, owner: 'here', leaseMillis: hour, limit, kinds, strandedMillis: 60_000 })
        const plans = [
          yield* planOf({ db, read: journal.working({ kinds, strandedMillis: 60_000 }), like: /SELECT COUNT.*FROM runs WHERE owner IS NOT NULL/su }),
          yield* planOf({ db, read: take(6), like: /^\s*UPDATE runs SET owner/u }),
        ]
        for (const plan of plans) {
          const reads = plan.filter(step => /\bruns\b/u.test(step))
          assert.isEmpty(
            reads.filter(step => step.startsWith('SCAN')),
            plan.join('\n'),
          )
          assert.isTrue(
            reads.some(step => step.startsWith('SEARCH runs USING INDEX runs_listed (state=? AND kind=?)')),
            plan.join('\n'),
          )
        }
        assert.strictEqual((yield* take(6))._tag, 'full')
        assert.strictEqual((yield* take(7))._tag, 'held')
      }).pipe(Effect.provide(Layer.fresh(SqlitePlatform.node({ filename: db }))))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

// 2026-12-26: hidden runs forced event reads to join runs and lists to read its big rows; the partial index keeps both on indexes.
describe('reads of the hidden-run index', () => {
  it.live('event reads and counts stay on covering indexes with the small hidden index', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Effect.gen(function* () {
        yield* migrate({ plugin: 'runs', migrations })
        const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void })
        const eventsAll = yield* planOf({ db, read: journal.events({ after: 0, limit: 10 }), like: /FROM run_events e WHERE e.seq >/su })
        assert.deepStrictEqual(eventsAll, [
          'SEARCH e USING INTEGER PRIMARY KEY (rowid>?)',
          'CORRELATED SCALAR SUBQUERY 1',
          'SEARCH runs USING COVERING INDEX runs_hidden (run_id=?)',
        ])
        const eventsRun = yield* planOf({
          db,
          read: journal.events({ runId: 'r', after: 0, limit: 10 }),
          like: /FROM run_events e WHERE e.run_id =/su,
        })
        assert.deepStrictEqual(eventsRun, [
          'SEARCH e USING INDEX run_events_run (run_id=? AND seq>?)',
          'CORRELATED SCALAR SUBQUERY 1',
          'SEARCH runs USING COVERING INDEX runs_hidden (run_id=?)',
        ])
        const threadEvents = yield* planOf({
          db,
          read: journal.threadEvents({ threadId: 't', after: 0, upto: 100, limit: 10 }),
          like: /FROM run_events e/u,
        })
        assert.deepStrictEqual(threadEvents, [
          'SEARCH e USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)',
          'SEARCH r USING INDEX sqlite_autoindex_runs_1 (run_id=?) LEFT-JOIN',
          'SEARCH parent USING INDEX sqlite_autoindex_runs_1 (run_id=?) LEFT-JOIN',
          'CORRELATED SCALAR SUBQUERY 1',
          'SEARCH runs USING COVERING INDEX runs_hidden (run_id=?)',
        ])
        const countByKind = yield* planOf({
          db,
          read: journal.countByKind('t'),
          like: /COUNT\(\*\) AS runs FROM runs/u,
        })
        assert.deepStrictEqual(countByKind, ['SEARCH runs USING COVERING INDEX runs_thread_kind (thread_id=?)'])
        const size = yield* planOf({ db, read: journal.size, like: /FROM runs\) AS runs/u })
        assert.deepStrictEqual(size, [
          'SCAN CONSTANT ROW',
          'SCALAR SUBQUERY 1',
          'SCAN runs USING COVERING INDEX runs_compensation',
          'SCALAR SUBQUERY 2',
          'SEARCH runs USING COVERING INDEX runs_state (state=?)',
          'SCALAR SUBQUERY 3',
          'SEARCH runs USING INDEX runs_parent (parent_run_id>?)',
        ])
        const newestOfHome = yield* planOf({
          db,
          read: journal.listRunSummaries({ limit: 10, withoutHidden: true, states: ['failed'] }),
          like: /FROM json_each.*AS s/u,
        })
        assert.deepStrictEqual(newestOfHome, [
          'CO-ROUTINE (subquery-4)',
          'CO-ROUTINE (subquery-7)',
          'SCAN s VIRTUAL TABLE INDEX 1:',
          'SCAN k VIRTUAL TABLE INDEX 1:',
          'SEARCH p USING COVERING INDEX runs_state (state=? AND updated_at>?)',
          'CORRELATED SCALAR SUBQUERY 3',
          'SEARCH runs USING COVERING INDEX runs_state (state=?)',
          'LIST SUBQUERY 2',
          'SCAN runs USING COVERING INDEX runs_hidden',
          'CREATE BLOOM FILTER',
          'LIST SUBQUERY 1',
          'SCAN runs USING COVERING INDEX runs_hidden',
          'CREATE BLOOM FILTER',
          'USE TEMP B-TREE FOR ORDER BY',
          'SCAN (subquery-7)',
          'SCAN (subquery-4)',
        ])
      }).pipe(Effect.provide(Layer.fresh(SqlitePlatform.node({ filename: db }))))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
