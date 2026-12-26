import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { type UsageCorrection, usageCopyRows, usageCorrectCopies, UsageStoreError } from '@notrecode/runtime-contracts/usage'
import { statementPlans } from '@notrecode/storage/testing'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { usageCorrect } from '../src/usage-contracts.ts'
import { UsageCorrect } from '../src/usage-correct.ts'
import { UsageHours } from '../src/usage-hours.ts'
import { type Amounts, amounts, database, day, installationWith, noon, normal, nothing, plus, restored, second } from './claude-calls.ts'

const ping: Amounts = { inputTokens: 90_100, outputTokens: 12, cachedTokens: 90_000, cacheWriteTokens: 50, costMicros: 30_000 }

/** What plugins with copies were told, and the ids they refuse. */
interface Copies {
  readonly refused?: ReadonlySet<number>
  /** How long correcting a copy takes. */
  readonly takesMs?: number
  readonly rows?: number
}

const copies = (options: Copies & { readonly told: Array<UsageCorrection> }) =>
  definePlugin({
    id: 'copies',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(usageCorrectCopies).finalize({
        name: 'copies',
        map: correction => {
          options.told.push(correction)

          return options.refused?.has(correction.id) === true
            ? Effect.fail(new UsageStoreError({ reason: 'its copy is gone' }))
            : Effect.as(options.takesMs === undefined ? Effect.void : TestClock.adjust(options.takesMs), correction)
        },
      }),
      contribute(usageCopyRows).finalize({ name: 'copies', map: ({ rows }) => Effect.succeed({ rows: rows + (options.rows ?? 0) }) }),
    ]),
  })

/** A thread with a right call, a resumed session's total, a keep-warm call that holds one, and a fast call without any proof. */
const wrongCalls = Effect.fnUntraced(function* (options: Copies = {}) {
  const told: Array<UsageCorrection> = []
  const made = yield* installationWith([copies({ told, ...options })])
  const { sql, kernel, marker, call } = made
  yield* marker({ at: noon, run: 'r1', total: nothing, prompt: 90_000 })
  yield* call({ at: noon + 5, run: 'r1', spent: normal })
  yield* marker({ at: noon + 60 * second, run: 'r2', total: restored, prompt: 90_000 })
  yield* call({ at: noon + 60 * second + 5, run: 'r2', spent: restored })
  yield* call({ at: noon + 120 * second, run: null, spent: plus(restored, ping), purpose: 'cache-warm' })
  yield* call({ at: noon + 180 * second, run: null, spent: amounts(3000), purpose: 'cache-warm' })
  yield* sql`UPDATE usage_entries SET account = 'work'`
  yield* sql`UPDATE usage_hours SET account = 'work'`

  const correct = (input: { readonly apply?: boolean; readonly putBack?: boolean; readonly days?: string } = {}) =>
    UsageCorrect.run({
      days: input.days ?? day,
      apply: input.apply === true,
      putBack: input.putBack === true,
      pause: 0,
      changed: () => Effect.void,
    }).pipe(Effect.provideService(Kernel, kernel))
  const amountsAndIds = Effect.map(
    sql<Amounts & { readonly id: number }>`SELECT id, input_tokens AS inputTokens, output_tokens AS outputTokens, cached_tokens AS cachedTokens,
      cache_write_tokens AS cacheWriteTokens, cost_micros AS costMicros FROM usage_entries ORDER BY id`,
    rows => rows.map(({ id, ...spent }) => [id, spent] as const),
  )
  /** Every stored row this can touch, sums included. */
  const everything = Effect.all({
    calls: sql`SELECT * FROM usage_entries ORDER BY id`,
    hours: sql`SELECT * FROM usage_hours ORDER BY at, purpose`,
    threads: sql`SELECT * FROM usage_thread_sums ORDER BY thread`,
    kept: sql`SELECT call FROM usage_corrections ORDER BY call`,
  })
  // SAFETY: the object is built from exactly the names the sums ask for.
  const summed = Object.fromEntries(UsageHours.sumNames.map(name => [name, name])) as Parameters<typeof UsageHours.callSums>[0]
  /** The kept sums are what the calls add up to. */
  const sumsAgree = Effect.gen(function* () {
    const calls = yield* sql.unsafe(`SELECT ${UsageHours.callSums(summed)} FROM usage_entries`)
    assert.deepStrictEqual(yield* sql.unsafe(`SELECT ${UsageHours.hourSums(summed)} FROM usage_hours`), calls)
    assert.deepStrictEqual(yield* sql.unsafe(`SELECT ${UsageHours.hourSums(summed)} FROM usage_thread_sums`), calls)
  })

  return { ...made, told, correct, amountsAndIds, everything, sumsAgree }
})

describe('usage.correct', () => {
  it.effect('lists what it would change, and changes nothing until it is told to', () =>
    Effect.gen(function* () {
      const { correct, everything, told } = yield* wrongCalls({ rows: 10_000 })
      const before = yield* everything
      const answer = yield* correct()
      assert.deepStrictEqual(
        answer.calls.map(({ id, fault, from, to }) => ({ id, fault, from, to })),
        [
          { id: 2, fault: 'resumed-total', from: restored, to: nothing },
          { id: 3, fault: 'keep-warm', from: plus(restored, ping), to: ping },
        ],
      )
      assert.deepStrictEqual([answer.dryRun, answer.changed, answer.unsure, answer.left], [true, 0, 1, []])
      assert.deepStrictEqual([answer.copyRows, answer.stopped], [10_000, false])
      assert.deepStrictEqual([answer.before, answer.after], [plus(plus(restored, restored), ping), ping])
      assert.deepStrictEqual(yield* everything, before)
      assert.deepStrictEqual(told, [])
    }).pipe(Effect.provide(database)),
  )

  it.effect('corrects the proven calls, their hours and their thread; a second run finds nothing', () =>
    Effect.gen(function* () {
      const { correct, everything, amountsAndIds, sumsAgree, told, thread } = yield* wrongCalls()
      const answer = yield* correct({ apply: true })
      assert.deepStrictEqual([answer.dryRun, answer.changed, answer.unsure, answer.left], [false, 2, 1, []])
      assert.deepStrictEqual(yield* amountsAndIds, [
        [1, normal],
        [2, nothing],
        [3, ping],
        [4, amounts(3000)],
      ])
      yield* sumsAgree
      assert.deepStrictEqual(told[0], {
        id: 2,
        at: noon + 60 * second + 5,
        run: 'r2',
        thread,
        participant: 'agent:claude-code',
        model: 'opus',
        from: { inputTokens: restored.inputTokens, outputTokens: restored.outputTokens, costMicros: restored.costMicros },
        to: { inputTokens: 0, outputTokens: 0, costMicros: 0 },
      })

      const corrected = yield* everything
      const again = yield* correct({ apply: true })
      assert.deepStrictEqual([again.calls, again.changed, again.unsure], [[], 0, 1])
      assert.deepStrictEqual(yield* everything, corrected)
    }).pipe(Effect.provide(database)),
  )

  it.effect('puts every row back exactly as it was, and leaves one that changed since', () =>
    Effect.gen(function* () {
      const { sql, correct, everything, sumsAgree, told } = yield* wrongCalls()
      yield* sql`CREATE TEMP TABLE before AS SELECT * FROM usage_entries`
      const before = yield* everything
      yield* correct({ apply: true })
      const corrected = yield* everything
      const listed = yield* correct({ putBack: true })
      assert.deepStrictEqual([listed.dryRun, listed.calls.length, listed.changed], [true, 2, 0])
      assert.deepStrictEqual(yield* everything, corrected)

      const back = yield* correct({ putBack: true, apply: true })
      assert.deepStrictEqual([back.changed, back.left], [2, []])
      assert.deepStrictEqual(yield* everything, before)
      yield* sumsAgree
      assert.deepStrictEqual([told[2]?.from, told[2]?.to], [told[0]?.to, told[0]?.from])

      yield* correct({ apply: true })
      yield* sql`DELETE FROM usage_entries WHERE id = 2`
      const partly = yield* correct({ putBack: true, apply: true })
      assert.deepStrictEqual([partly.changed, partly.left], [1, [{ id: 2, reason: 'it is no longer stored' }]])
    }).pipe(Effect.provide(database)),
  )

  it.effect('leaves a call whose copy cannot be corrected whole, says why, and goes on with the next', () =>
    Effect.gen(function* () {
      const { sql, correct, amountsAndIds, sumsAgree } = yield* wrongCalls({ refused: new Set([2]) })
      const answer = yield* correct({ apply: true })
      assert.deepStrictEqual([answer.changed, answer.left], [1, [{ id: 2, reason: 'its copy is gone' }]])
      assert.deepStrictEqual((yield* amountsAndIds)[1], [2, restored])
      assert.deepStrictEqual(yield* sql`SELECT call FROM usage_corrections`, [{ call: 3 }])
      yield* sumsAgree
    }).pipe(Effect.provide(database)),
  )

  it.effect('leaves calls that were archived or whose hour is not added up yet', () =>
    Effect.gen(function* () {
      const { sql, correct, everything } = yield* wrongCalls()
      yield* sql`INSERT INTO usage_hours_fill (hour) VALUES (${noon / 3_600_000})`
      const before = yield* everything
      const waiting = yield* correct({ apply: true })
      assert.deepStrictEqual([waiting.changed, waiting.left.map(({ id }) => id)], [0, [2, 3]])
      assert.include(waiting.left[0]?.reason, 'not added up yet')
      assert.deepStrictEqual(yield* everything, before)

      yield* sql`DELETE FROM usage_hours_fill`
      yield* sql`INSERT INTO usage_archive_segments (file, day, first_id, last_id, rows, sha256, bytes, archived_at) VALUES ('a', ${day}, 1, 4, 4, '', 1, 1)`
      const archived = yield* correct({ apply: true })
      assert.deepStrictEqual([archived.changed, archived.left.map(({ id }) => id)], [0, [2, 3]])
      assert.include(archived.left[0]?.reason, 'usage archive')
      assert.deepStrictEqual(yield* everything, before)
    }).pipe(Effect.provide(database)),
  )

  it.effect('stopped between two calls, goes on with the ones that are left', () =>
    Effect.gen(function* () {
      const { kernel, correct, amountsAndIds, sumsAgree } = yield* wrongCalls()
      const first = yield* Deferred.make<void>()
      const stopped = yield* UsageCorrect.run({
        days: day,
        apply: true,
        putBack: false,
        pause: 0,
        changed: () => Effect.andThen(Deferred.succeed(first, undefined), Effect.yieldNow),
      }).pipe(Effect.provideService(Kernel, kernel), Effect.forkChild)
      yield* Deferred.await(first)
      yield* Fiber.interrupt(stopped)
      assert.deepStrictEqual((yield* amountsAndIds)[1], [2, nothing])
      yield* sumsAgree
      yield* correct({ apply: true })
      assert.deepStrictEqual((yield* amountsAndIds)[2], [3, ping])
      yield* sumsAgree
    }).pipe(Effect.provide(database)),
  )

  it.effect('stops after a step that held the server too long, and goes on in the next run', () =>
    Effect.gen(function* () {
      const { correct, sumsAgree } = yield* wrongCalls({ takesMs: 201 })
      const first = yield* correct({ apply: true })
      assert.deepStrictEqual([first.calls.length, first.changed, first.stopped, first.longestHoldMs], [2, 1, true, 201])
      yield* sumsAgree
      const second = yield* correct({ apply: true })
      assert.deepStrictEqual([second.calls.map(({ id }) => id), second.changed, second.stopped], [[3], 1, false])
    }).pipe(Effect.provide(database)),
  )

  it.effect('does not start when the copies have too many rows to search', () =>
    Effect.gen(function* () {
      const { correct, everything } = yield* wrongCalls({ rows: 10_001 })
      const before = yield* everything
      const refused = yield* Effect.flip(correct({ apply: true }))
      assert.include(refused.message, '10001 backlog receipts')
      assert.deepStrictEqual(yield* everything, before)
    }).pipe(Effect.provide(database)),
  )

  it.effect('answers through its operation, and finds every row by an index', () =>
    Effect.gen(function* () {
      const { sql, kernel } = yield* wrongCalls()
      const asked = Effect.gen(function* () {
        const running = yield* kernel.invoke(usageCorrect, { days: day, apply: true }).pipe(withInvocation(human('local')), Effect.forkChild)
        yield* TestClock.adjust('1 minute')

        return yield* Fiber.join(running)
      })
      const plans = yield* statementPlans(sql, asked, statement => /usage_(?:entries|hours|corrections|archive_segments)/u.test(statement))
      assert.isAbove(plans.length, 10)
      for (const { statement, steps } of plans) for (const step of steps) assert.notMatch(step, /^SCAN (?!spent|CONSTANT)/u, statement)
      assert.deepStrictEqual(yield* sql`SELECT call FROM usage_corrections ORDER BY call`, [{ call: 2 }, { call: 3 }])
    }).pipe(Effect.provide(database)),
  )
})
