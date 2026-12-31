import { assert, describe, it } from '@effect/vitest'
import { migrate, transaction } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { statementPlans } from '@notrecode/storage/testing'
import { Clock, Effect, Option } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import type { RunEventBody } from '../src/contracts.ts'
import { type Journal, makeJournal, migrations } from '../src/journal.ts'
import { RunLifecycle } from '../src/run-machine.ts'
import { platform, scratch } from './fixtures.ts'

type Progress = Extract<RunEventBody, { readonly _tag: 'Progress' }>

const report = (key: string, phase: Progress['phase'], more: Partial<Progress> = {}): Progress => ({ _tag: 'Progress', key, label: 'Bash', phase, ...more })

const openJournal = makeJournal({ onEvent: Effect.void, onSignal: Effect.void })

/** A journal in a scratch home. */
const withJournal = <A, E>(use: (journal: Journal, sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const { db } = yield* scratch
    return yield* Effect.gen(function* () {
      yield* migrate({ plugin: 'runs', migrations })
      return yield* use(yield* openJournal, yield* SqlClient.SqlClient)
    }).pipe(Effect.provide(SqlitePlatform.node({ filename: db })))
  }).pipe(Effect.scoped, Effect.provide(platform))

/** A run being driven; answers its claim epoch. */
const driven = Effect.fn('test run driven')(function* (journal: Journal, sql: SqlClient.SqlClient, runId: string) {
  yield* journal.createRun({
    runId,
    kind: 'k',
    threadId: null,
    input: null,
    snapshot: RunLifecycle.initial(runId).persisted,
    pin: { identity: 'x', plugins: [] },
  })
  const { epoch } = Option.getOrThrow(yield* journal.claim({ runId, owner: 'a', leaseMillis: 1_000, respectLease: false }))
  yield* sql`UPDATE runs SET state = 'running' WHERE run_id = ${runId}`

  return epoch
})

/** The hung calls and the stalled runs, worked out from every event of every run. */
const fromAllEvents = Effect.fn('test watchdog from all events')(function* (sql: SqlClient.SqlClient, before: number, now: number) {
  const hung = yield* sql<{ run_id: string; key: string; label: string | null }>`SELECT run_id, key, label FROM (
      SELECT r.run_id, MIN(s.seq) AS first, json_extract(s.body, '$.key') AS key, json_extract(s.body, '$.label') AS label
      FROM runs r JOIN run_events s ON s.run_id = r.run_id
      WHERE r.state = 'running'
        AND (SELECT MAX(p.at) FROM run_events p WHERE p.run_id = r.run_id AND json_extract(p.body, '$._tag') = 'Progress') <= ${before}
        AND json_extract(s.body, '$._tag') = 'Progress' AND json_extract(s.body, '$.phase') = 'started'
        AND COALESCE(json_extract(s.body, '$.background'), 0) = 0
        AND s.at + COALESCE(json_extract(s.body, '$.timeoutMillis'), 0) <= ${now}
        AND NOT EXISTS (SELECT 1 FROM run_events t WHERE t.run_id = r.run_id AND t.seq > s.seq AND json_extract(t.body, '$._tag') = 'Progress'
          AND json_extract(t.body, '$.key') = json_extract(s.body, '$.key') AND json_extract(t.body, '$.phase') IN ('succeeded', 'failed'))
      GROUP BY r.run_id ORDER BY r.run_id)`
  const stalled = yield* sql<{ run_id: string }>`SELECT r.run_id FROM runs r WHERE r.state = 'running' AND r.updated_at <= ${before}
      AND COALESCE((SELECT MAX(e.at) FROM run_events e WHERE e.run_id = r.run_id), 0) <= ${before} ORDER BY r.updated_at, r.run_id`

  return { hung, stalled: stalled.map(row => row.run_id).toSorted() }
})

/**
 * The watchdog looks at every running run on each tick, and compared each started call with the events after it: every
 * look read all the events of a long run again (2026-12-24).
 */
describe('what the watchdog reads of a running turn', () => {
  it.effect('reads an event once, however often it looks for hung calls', () =>
    withJournal((journal, sql) =>
      Effect.gen(function* () {
        const epoch = yield* driven(journal, sql, 'run-1')
        yield* journal.appendProgress('run-1', epoch, report('call-1', 'started'))
        yield* journal.appendProgress('run-1', epoch, report('call-1', 'succeeded'))
        yield* journal.appendProgress('run-1', epoch, report('call-2', 'started'))
        yield* TestClock.adjust('1 hour')
        const at = yield* Clock.currentTimeMillis
        const look = journal.hungCalls({ before: at, now: at, limit: 100, among: undefined })
        const hung = [{ run_id: 'run-1', key: 'call-2', label: 'Bash' }]
        assert.deepStrictEqual(yield* look, hung)
        // Reading this event again would fail: it still looks like a report, but it is no JSON any more.
        yield* sql`UPDATE run_events SET body = '{"_tag":"Progress"' WHERE seq = (SELECT MIN(seq) FROM run_events)`
        assert.deepStrictEqual(yield* look, hung)
      }),
    ),
  )

  it.effect('reads an event once, however often it looks for stalled runs', () =>
    withJournal((journal, sql) =>
      Effect.gen(function* () {
        const epoch = yield* driven(journal, sql, 'run-1')
        yield* journal.appendProgress('run-1', epoch, report('call-1', 'started'))
        yield* journal.appendProgress('run-1', epoch, report('call-1', 'succeeded'))
        yield* TestClock.adjust('1 hour')
        const look = Effect.map(journal.stalledRuns({ before: yield* Clock.currentTimeMillis, limit: 100, among: undefined }), runs =>
          runs.map(run => run.run_id),
        )
        assert.deepStrictEqual(yield* look, ['run-1'])
        // Reading the first event again would see the run as moved: its time is now after the look.
        yield* sql`UPDATE run_events SET at = ${Number.MAX_SAFE_INTEGER} WHERE seq = (SELECT MIN(seq) FROM run_events)`
        assert.deepStrictEqual(yield* look, ['run-1'])
      }),
    ),
  )

  it.effect('counts a recovery without reading all the events of the run', () =>
    withJournal((journal, sql) =>
      Effect.gen(function* () {
        const epoch = yield* driven(journal, sql, 'run-1')
        yield* journal.appendProgress('run-1', epoch, report('call-1', 'started'))
        const plans = yield* statementPlans(sql, journal.countRedrive({ runId: 'run-1', epoch, handedOver: false }), statement =>
          statement.includes('run_events'),
        )
        assert.isAbove(plans.length, 0)
        assert.deepStrictEqual(
          plans.flatMap(plan => plan.steps.filter(step => step.includes('run_events_run (run_id=?)') || /^SCAN run_events\b/u.test(step))),
          [],
        )
      }),
    ),
  )

  it.effect('starts the streak of recoveries again after a report, also one another process wrote', () =>
    withJournal((journal, sql) =>
      Effect.gen(function* () {
        const epoch = yield* driven(journal, sql, 'run-1')
        const other = yield* openJournal.pipe(Effect.provideService(SqlClient.SqlClient, sql))
        const recover = journal.countRedrive({ runId: 'run-1', epoch, handedOver: false })
        assert.deepStrictEqual([yield* recover, yield* recover], [1, 2])
        yield* other.appendProgress('run-1', epoch, report('call-1', 'started'))
        assert.deepStrictEqual([yield* recover, yield* recover], [1, 2])
        // An event that is no report is no step forward.
        yield* other.appendEvent('run-1', { _tag: 'Activity', name: 'tool', idempotencyKey: 'k', status: 'started', error: null, attempt: 1 })
        assert.strictEqual(yield* recover, 3)
      }),
    ),
  )

  it.effect('answers what reading every event answers, at every step', () =>
    withJournal((journal, sql) =>
      Effect.gen(function* () {
        const other = yield* openJournal.pipe(Effect.provideService(SqlClient.SqlClient, sql))
        const one = yield* driven(journal, sql, 'run-1')
        const two = yield* driven(journal, sql, 'run-2')
        const seen: Array<string> = []
        const compare = Effect.fn('test compare')(function* (step: string) {
          const now = yield* Clock.currentTimeMillis
          for (const quiet of [0, 60_000, 180_000]) {
            const before = now - quiet
            const expected = yield* fromAllEvents(sql, before, now)
            // Every run, then only the named ones: a command beside a live server looks after the runs it created.
            for (const among of [undefined, ['run-1'], ['run-2'], []]) {
              const named = (runId: string) => among === undefined || among.includes(runId)
              const hung = yield* journal.hungCalls({ before, now, limit: 100, among })
              const stalled = yield* journal.stalledRuns({ before, limit: 100, among })
              assert.deepStrictEqual(
                { hung, stalled: stalled.map(row => row.run_id).toSorted() },
                { hung: expected.hung.filter(call => named(call.run_id)), stalled: expected.stalled.filter(named) },
                `${step}, quiet for ${quiet} ms, among ${among ?? 'all'}`,
              )
              seen.push(...hung.map(call => `${call.run_id} ${call.key}`))
            }
          }
        })
        const steps: ReadonlyArray<readonly [string, Effect.Effect<unknown, unknown>]> = [
          ['no event', Effect.void],
          ['a call started', journal.appendProgress('run-1', one, report('a', 'started'))],
          ['a background call', journal.appendProgress('run-2', two, report('bg', 'started', { background: true }))],
          ['a call with a time limit', journal.appendProgress('run-2', two, report('slow', 'started', { timeoutMillis: 150_000 }))],
          ['a second open call', journal.appendProgress('run-1', one, report('b', 'started'))],
          ['another process answers the first', other.appendProgress('run-1', one, report('a', 'succeeded'))],
          ['the first starts again', journal.appendProgress('run-1', one, report('a', 'started', { label: 'Read' }))],
          ['the second fails', journal.appendProgress('run-1', one, report('b', 'failed'))],
          [
            'an answer is rolled back',
            Effect.exit(
              transaction(
                Effect.gen(function* () {
                  yield* journal.appendProgress('run-1', one, report('a', 'failed'))
                  yield* journal.hungCalls({ before: 0, now: 0, limit: 100, among: undefined })
                  return yield* Effect.fail('undo')
                }),
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
            ),
          ],
          ['another event takes its number', journal.appendProgress('run-2', two, report('slow', 'succeeded'))],
          ['the clock of a later event is behind', sql`INSERT INTO run_events (run_id, at, body) SELECT run_id, 0, body FROM run_events WHERE seq = 1`],
          ['one run is over', sql`UPDATE runs SET state = 'completed' WHERE run_id = 'run-1'`],
        ]
        for (const [step, change] of steps) {
          yield* change
          yield* compare(step)
          yield* TestClock.adjust('1 minute')
          yield* compare(`${step}, a minute later`)
          yield* TestClock.adjust('2 minutes')
          yield* compare(`${step}, three minutes later`)
        }
        assert.deepStrictEqual([...new Set(seen)].toSorted(), ['run-1 a', 'run-1 b', 'run-2 slow'])
      }),
    ),
  )
})
