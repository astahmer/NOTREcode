import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { statementPlans } from '@notrecode/storage/testing'
import { messagesList, threadsArchive, threadsDelete } from '@notrecode/threads/contracts'
import { threadsArchiveMessages } from '@notrecode/threads/contracts/message-archive'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import { type Amounts, amounts, database, installation, installationWith, noon, normal, nothing, plus, restored, second } from './claude-calls.ts'

/** Makes every `messages.list` call take `ms` of the test clock. */
const slowMarkerPages = (ms: number) =>
  definePlugin({
    id: 'slow-marker-pages',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesList).around({
        name: 'slow',
        wrap: next => input => Effect.tap(next(input), () => TestClock.adjust(ms)),
      }),
    ]),
  })

/** Records what every `messages.list` call asked for. */
const recordedPages = (reads: Array<{ readonly limit: number | undefined; readonly cursor: number | undefined }>) =>
  definePlugin({
    id: 'recorded-pages',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesList).around({
        name: 'recorded-pages',
        wrap: next => input =>
          Effect.tap(next(input), () =>
            Effect.sync(() => {
              reads.push({ limit: input.limit, cursor: input.cursor })
            }),
          ),
      }),
    ]),
  })

describe('usage.check', () => {
  it.effect('proves a restored total by the marker it moved, whatever its speed, and leaves fast right calls alone', () =>
    Effect.gen(function* () {
      const { marker, call, check, found } = yield* installation
      // The CLI says what each turn spent: the total it keeps does not move.
      yield* marker({ at: noon, run: 'r1', total: nothing, prompt: 9000 })
      yield* call({ at: noon + 5, run: 'r1', spent: normal })
      // A right call whose time began at the turn's previous result.
      yield* marker({ at: noon + 60 * second, run: 'r2', total: nothing, prompt: 9000 })
      yield* call({ at: noon + 60 * second + 5, run: 'r2', spent: normal, durationMs: 10 })
      // The resume: the restored total, slow enough to look right, and then the turn's own call.
      yield* marker({ at: noon + 120 * second, run: 'r3', total: restored, prompt: 9000 })
      yield* call({ at: noon + 120 * second + 5, run: 'r3', spent: restored, durationMs: 100_000_000 })
      yield* marker({ at: noon + 125 * second, run: 'r3', total: restored, prompt: 9000 })
      yield* call({ at: noon + 125 * second + 5, run: 'r3', spent: normal })

      assert.deepStrictEqual(yield* found(), [{ after: 120.005, fault: 'resumed-total', certainty: 'proven', should: nothing }])
      const { checked, wrong, unread } = yield* check()
      assert.deepStrictEqual([checked, wrong[0]?.recorded, wrong[0]?.run, unread], [4, restored, 'r3', []])
    }).pipe(Effect.provide(database)),
  )

  it.effect('takes a session of running totals for right, and is only as sure as its evidence', () =>
    Effect.gen(function* () {
      const { marker, call, found } = yield* installation
      // A CLI that reports only running totals: each call is what its marker grew by.
      yield* marker({ at: noon, run: 'r1', total: normal, session: 'totals' })
      yield* call({ at: noon + 5, run: 'r1', spent: normal })
      yield* marker({ at: noon + 60 * second, run: 'r2', total: plus(normal, normal), session: 'totals' })
      yield* call({ at: noon + 60 * second + 5, run: 'r2', spent: normal })
      // The first thing known of a session is an impossibly fast total.
      yield* marker({ at: noon + 120 * second, run: 'r3', total: restored, session: 'unknown' })
      yield* call({ at: noon + 120 * second + 5, run: 'r3', spent: restored })
      // Impossibly fast, and the marker beside it is another run's.
      yield* marker({ at: noon + 180 * second, run: 'r4', total: restored, session: 'unknown' })
      yield* call({ at: noon + 180 * second + 5, run: 'r5', spent: restored })

      assert.deepStrictEqual(yield* found(), [
        { after: 120.005, fault: 'resumed-total', certainty: 'likely', should: nothing },
        { after: 180.005, fault: 'resumed-total', certainty: 'unclear', should: null },
      ])
    }).pipe(Effect.provide(database)),
  )

  it.effect('finds the evidence of a session before the asked day, and lists only that day', () =>
    Effect.gen(function* () {
      const { marker, call, check, found } = yield* installation
      const dayBefore = noon - 24 * 3600 * second
      yield* marker({ at: dayBefore, run: 'r1', total: nothing, prompt: 9000 })
      yield* call({ at: dayBefore + 5, run: 'r1', spent: normal })
      yield* marker({ at: dayBefore + second, run: 'r2', total: restored, prompt: 9000 })
      yield* call({ at: dayBefore + second + 5, run: 'r2', spent: restored })
      const later = plus(restored, amounts(5000))
      yield* marker({ at: noon, run: 'r3', total: later, prompt: 9000 })
      yield* call({ at: noon + 5, run: 'r3', spent: amounts(5000) })

      assert.deepStrictEqual(yield* found(), [{ after: 0.005, fault: 'resumed-total', certainty: 'proven', should: nothing }])
      assert.strictEqual((yield* check()).checked, 1)
      assert.lengthOf(yield* found('2026-12'), 2)
      assert.lengthOf(yield* found('2026-11'), 0)
    }).pipe(Effect.provide(database)),
  )

  it.effect("separates a keep-warm call's own spending from its session's total", () =>
    Effect.gen(function* () {
      const { marker, call, found } = yield* installation
      const total = amounts(50_000)
      const ping: Amounts = { inputTokens: 90_100, outputTokens: 12, cachedTokens: 90_000, cacheWriteTokens: 50, costMicros: 30_000 }
      yield* marker({ at: noon, run: 'r1', total, prompt: 90_000 })
      const warm = (after: number, spent: Amounts) => call({ at: noon + after * second, run: null, spent, purpose: 'cache-warm' })
      yield* warm(100, plus(total, ping))
      yield* warm(200, ping)
      yield* warm(300, plus(total, { ...ping, inputTokens: 200_000 }))
      yield* warm(400, amounts(3000))

      assert.deepStrictEqual(yield* found(), [
        { after: 100, fault: 'keep-warm', certainty: 'proven', should: ping },
        { after: 300, fault: 'keep-warm', certainty: 'likely', should: { ...ping, inputTokens: 200_000 } },
        { after: 400, fault: 'keep-warm', certainty: 'unclear', should: null },
      ])
    }).pipe(Effect.provide(database)),
  )

  it.effect('names a warm process that stored its whole total at each turn, never as proven', () =>
    Effect.gen(function* () {
      const { call, found } = yield* installation
      const from = Date.parse('2026-12-12T00:00:00Z')
      const step: Amounts = { ...amounts(1000), cacheWriteTokens: 0 }
      let total: Amounts = { ...nothing }
      for (let turn = 0; turn < 6; turn += 1) {
        total = plus(total, step)
        yield* call({ at: from + turn * 600 * second, run: `r${turn}`, spent: total, purpose: 'other' })
      }
      const listed = yield* found('2026-12-12')
      assert.lengthOf(listed, 5, 'the first turn of a process was stored right')
      for (const { fault, certainty, should } of listed)
        assert.deepStrictEqual({ fault, certainty, should }, { fault: 'running-total', certainty: 'likely', should: step })
    }).pipe(Effect.provide(database)),
  )

  it.effect('leaves the messages of an archived thread in their file and says so, and gets past a deleted thread', () =>
    Effect.gen(function* () {
      const { kernel, sql, thread, marker, call, check } = yield* installation
      yield* marker({ at: noon, run: 'r1', total: nothing, prompt: 9000 })
      yield* call({ at: noon + 5, run: 'r1', spent: normal })
      yield* marker({ at: noon + second, run: 'r2', total: restored, prompt: 9000 })
      yield* call({ at: noon + second + 5, run: 'r2', spent: restored })
      yield* marker({ at: noon + 2 * second, run: 'r3', total: restored, prompt: 9000 })
      yield* kernel.invoke(threadsArchive, { thread }).pipe(withInvocation(human('local')))
      yield* TestClock.adjust('31 days')
      assert.strictEqual((yield* kernel.invoke(threadsArchiveMessages, { apply: true })).threads, 1)

      const away = yield* check()
      assert.deepStrictEqual([away.unread, away.wrong.map(({ certainty }) => certainty)], [[thread], ['unclear']])
      assert.lengthOf(yield* sql`SELECT 1 FROM thread_cold_messages WHERE thread_id = ${thread}`, 1, 'the check restored nothing')

      yield* kernel.invoke(messagesList, { thread })
      const back = yield* check()
      assert.deepStrictEqual([back.unread, back.wrong.map(({ certainty }) => certainty)], [[], ['proven']])

      yield* kernel.invoke(threadsDelete, { threads: [thread], confirm: true }).pipe(withInvocation(human('local')))
      assert.deepStrictEqual(
        (yield* check()).wrong.map(({ certainty }) => certainty),
        ['unclear'],
      )
    }).pipe(Effect.provide(database)),
  )

  it.effect('names the step and its database share when a step holds the server too long', () =>
    Effect.gen(function* () {
      const { marker, call, check } = yield* installationWith([slowMarkerPages(201)])
      yield* marker({ at: noon, run: 'r1', total: nothing })
      yield* call({ at: noon + 5, run: 'r1', spent: normal })

      const stopped = yield* Effect.flip(check())
      assert.include(stopped.message, 'reading a page of session markers held the server 201 ms')
      assert.match(stopped.message, /, \d+ ms of it in the database, longer than the 200 ms allowed$/u)
    }).pipe(Effect.provide(database)),
  )

  it.effect('reads a thread of markers in pages of 25 and finds the calls those on later pages prove', () =>
    Effect.gen(function* () {
      const reads: Array<{ readonly limit: number | undefined; readonly cursor: number | undefined }> = []
      const { marker, call, check } = yield* installationWith([recordedPages(reads)])
      const markerAt = (index: number) => noon + index * 30 * second
      for (let index = 0; index < 60; index += 1)
        yield* marker({
          at: markerAt(index),
          run: `r${index}`,
          total: index < 5 ? nothing : index < 55 ? restored : plus(restored, restored),
        })
      // A right call first, so the session is known to report each turn alone.
      yield* call({ at: markerAt(0) + 5, run: 'r0', spent: normal })
      yield* call({ at: markerAt(5) + 5, run: 'r5', spent: restored })
      yield* call({ at: markerAt(55) + 5, run: 'r55', spent: restored })
      reads.length = 0

      const { wrong } = yield* check()
      assert.deepStrictEqual(
        wrong.map(({ at, fault, certainty, should }) => ({ after: (at - noon) / second, fault, certainty, should })),
        [
          { after: 150.005, fault: 'resumed-total', certainty: 'proven', should: nothing },
          { after: 1650.005, fault: 'resumed-total', certainty: 'proven', should: nothing },
        ],
      )
      assert.deepStrictEqual(
        reads.map(({ limit }) => limit),
        [25, 25, 25],
        'three pages of 25 markers',
      )
      assert.isUndefined(reads[0]?.cursor, 'the first page starts at the thread start')
      assert.isDefined(reads[1]?.cursor)
      assert.isDefined(reads[2]?.cursor)
    }).pipe(Effect.provide(database)),
  )

  it.effect('reads in steps, each off an index, reaches every call, and changes no row', () =>
    Effect.gen(function* () {
      const { sql, thread, marker, check } = yield* installation
      yield* marker({ at: noon, run: 'r', total: nothing })
      // Several calls of one millisecond lie on both sides of a step's end.
      yield* sql`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 449)
        INSERT INTO usage_entries (provider, model, participant, thread, input_tokens, output_tokens, cached_tokens, cost_micros, measured, at)
        SELECT 'anthropic', 'opus', 'agent:claude-code', ${thread}, 10, 1, 0, 1, 1, ${noon} + CAST(i / 7 AS INTEGER) FROM n`
      const rows = sql`SELECT * FROM usage_entries ORDER BY id`
      const before = yield* rows
      let checked = 0
      const plans = yield* statementPlans(
        sql,
        Effect.tap(check(), answer => Effect.sync(() => (checked = answer.checked))),
        statement => /FROM usage_entries/u.test(statement),
      )
      assert.strictEqual(checked, 450)
      assert.lengthOf(plans, 6, 'three steps to find the threads, three over the one thread')
      for (const { statement, steps } of plans) {
        const index = statement.includes('WHERE thread =') ? /usage_entries_thread_at \(thread=\? AND/u : /usage_entries_at \(/u
        assert.match(steps.join('\n'), index)
        assert.notInclude(steps.join('\n'), 'TEMP B-TREE')
      }
      assert.deepStrictEqual(yield* rows, before)
    }).pipe(Effect.provide(database)),
  )
})
