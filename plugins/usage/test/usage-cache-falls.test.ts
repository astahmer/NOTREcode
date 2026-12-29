import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { healthPlugin } from '@notrecode/health'
import { healthList } from '@notrecode/runtime-contracts/health'
import { notifyPublish, PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { type UsageRecordInput, usageRecord } from '@notrecode/runtime-contracts/usage'
import { Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import type { CacheFallModel } from '../src/usage-cache-falls.ts'
import type { UsageCacheFalls } from '../src/usage-contracts.ts'
import { alertDetail, cacheAlertPass } from '../src/usage-cache-alert.ts'
import { usageCacheFalls } from '../src/usage-contracts.ts'
import { makeUsagePlugin } from '../src/usage-plugin.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'

/**
 * `usage.cacheFalls` and the cache alert. Each day's calls are recorded through `usage.record` at a clock time the test sets,
 * in the SQLite store an installation uses, and the alert reports into the real health plugin on the same store. Every model,
 * provider, date, call count and hit in this file is invented: the counts keep the shape that matters (a day under 500 calls
 * stays under, a day over stays over, and the most called model of a day stays the most called), and the hits are round
 * numbers chosen so each test's judgement is the one it names.
 */

const hour = 3_600_000
const minute = 60_000
const day = 86_400_000
const provider = 'example-ai'
const cacheProblem = (model: string) => `The cache hit of ${model} fell`

/** 00:00 UTC of a day of November 2026. */
const dayOfNovember = (november: number) => Date.UTC(2026, 10, november)

/** Calls and cache hit (per cent) of each stored day, all invented. */
const fixture: ReadonlyArray<readonly [model: string, november: number, calls: number, hit: number]> = [
  ['atlas-0', 9, 400, 90],
  ['atlas-0', 10, 1000, 91],
  ['atlas-0', 11, 1200, 90],
  ['atlas-0', 12, 1800, 89],
  ['atlas-0', 13, 1600, 90],
  ['atlas-0', 14, 300, 91],
  ['atlas-1', 13, 50, 88],
  ['atlas-1', 14, 450, 87],
  ['atlas-1', 15, 3000, 86],
  ['atlas-1', 16, 8000, 88],
  ['atlas-1', 17, 5000, 87],
  ['atlas-1', 18, 3800, 88],
  ['atlas-1', 19, 3200, 87],
  ['atlas-1', 20, 2400, 87],
]

const noMisses = { newText: 0, compaction: 0, expired: 0, rewritten: 0, firstCall: 0, switched: 0, unclassified: 0 }

/** Records one model's calls of one day, at 01:00 of that day unless `at` names another time. */
const recordDay = (
  kernel: KernelShape,
  input: {
    readonly model: string
    readonly november: number
    readonly calls: number
    readonly hit: number
    readonly at?: number
    readonly thread?: string
    readonly cachedTokens?: number
    readonly misses?: Partial<typeof noMisses>
  },
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(input.at ?? dayOfNovember(input.november) + hour)
    const record: UsageRecordInput = {
      provider,
      model: input.model,
      inputTokens: 1_000_000,
      outputTokens: 1,
      cachedTokens: input.cachedTokens ?? Math.round(input.hit * 10_000),
      costMicros: 1,
      measured: true,
      purpose: 'agent',
      modelCalls: input.calls,
      cacheMisses: { ...noMisses, ...input.misses },
    }
    yield* kernel.invoke(usageRecord, record).pipe(
      withInvocation(
        agent('agent:a', {
          scope: input.thread === undefined ? {} : { thread: input.thread },
          correlationId: `turn-${input.model}-${input.november}-${input.at ?? 0}`,
        }),
      ),
    )
  })

/** The state of every model on a judged day (the day's last hour is the judged moment). */
const judge = (kernel: KernelShape, november: number) => kernel.invoke(usageCacheFalls, { at: dayOfNovember(november) + day - 1 })

const modelNamed = (falls: UsageCacheFalls, model: string) => {
  const found = falls.models.find(each => each.model === model)
  if (found === undefined) assert.fail(`no judged row for ${model}`)
  return found
}

/**
 * One look of the hourly alert at `at`, as the plugin's pass runs it, then the open entry of the problem as `health.list`
 * answers it (`undefined` once the entry is closed).
 */
const look = (kernel: KernelShape, at: number, problem: string) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at)
    yield* cacheAlertPass.pipe(
      Effect.provideService(Kernel, kernel),
      withInvocation(agent('usage:cache-alert', { scope: {}, correlationId: `usage:cache-alert-${at}` })),
    )
    const { entries } = yield* kernel
      .invoke(healthList, { limit: 1_000 })
      .pipe(withInvocation(agent('usage:cache-alert', { scope: {}, correlationId: 'health' })))

    return entries.find(entry => entry.problem === problem)
  })

/** A SQLite usage store, the one an installation runs on. */
const withStore = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(Effect.provide(sqlUsageStore.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ':memory:' })))))

/** The names of the passes that have run at least once. */
const passNames = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_passes'`
  if (tables.length === 0) return []

  return (yield* sql<{ readonly name: string }>`SELECT name FROM _passes`).map(each => each.name)
})

// The alert is off in these judgement tests: the test clock starts in 1970 and each test jumps it to November 2026, so an
// hourly pass that already runs would catch up on every hour in between (about half a million looks). A real server has no
// such jump; the alert's own tests below turn it on.
describe('usage.cacheFalls', () => {
  it.effect('judges the stored days: nothing falls on 9–13 Nov, atlas-1 falls on 15 Nov against atlas-0, and 18–20 Nov compare with the model itself', () =>
    withStore(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false } })])
        for (const [model, november, calls, hit] of fixture) yield* recordDay(kernel, { model, november, calls, hit })

        for (const november of [9, 10, 11, 12, 13]) {
          const falls = yield* judge(kernel, november)
          assert.notInclude(
            falls.models.map(each => each.state),
            'fallen',
          )
        }
        const fell = modelNamed(yield* judge(kernel, 15), 'atlas-1')
        assert.deepStrictEqual([fell.state, fell.comparedWith, fell.usual, fell.hit], ['fallen', 'atlas-0', 90, 86])
        for (const november of [18, 19, 20]) {
          const own = modelNamed(yield* judge(kernel, november), 'atlas-1')
          assert.strictEqual(own.comparedWith, 'atlas-1')
          assert.notStrictEqual(own.state, 'fallen')
        }
      }),
    ),
  )

  it.effect('answers unknown for a model with fewer than 500 calls on the judged day, however far its hit moved', () =>
    withStore(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false } })])
        for (const [model, november, calls, hit] of fixture) yield* recordDay(kernel, { model, november, calls, hit })
        // 499 calls is one short of the default minimum: the judged day does not count, so the model is unknown.
        yield* recordDay(kernel, { model: 'quill-small', november: 14, calls: 499, hit: 80 })
        const small = modelNamed(yield* judge(kernel, 14), 'quill-small')
        assert.deepStrictEqual([small.state, small.calls], ['unknown', 499])
      }),
    ),
  )

  it.effect('answers unknown for a model of 500 calls or more while a peer of its provider was called more that day', () =>
    withStore(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false } })])
        for (const [model, november, calls, hit] of fixture) yield* recordDay(kernel, { model, november, calls, hit })
        // 600 calls: it counts, but atlas-1 (3,000 calls on 15 Nov) was called more on the same day, so no model is replaced by it.
        yield* recordDay(kernel, { model: 'ember-large', november: 15, calls: 600, hit: 95 })
        const second = modelNamed(yield* judge(kernel, 15), 'ember-large')
        assert.deepStrictEqual([second.state, second.calls, second.comparedWith], ['unknown', 600, null])
        assert.strictEqual(modelNamed(yield* judge(kernel, 15), 'atlas-1').state, 'fallen')
      }),
    ),
  )

  it.effect('names the cause that rose most, reads null when only unclassified misses are recorded, and lists the three most affected threads in order', () =>
    withStore(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false } })])
        // Baseline days: the misses are new text. The judged day: the misses are expired cache.
        for (const november of [12, 13, 14]) {
          yield* recordDay(kernel, { model: 'ember-large', november, calls: 600, hit: 97, misses: { newText: 30_000 } })
        }
        yield* recordDay(kernel, { model: 'ember-large', november: 15, calls: 600, hit: 91, misses: { expired: 90_000 } })
        assert.strictEqual(modelNamed(yield* judge(kernel, 15), 'ember-large').cause, 'expired')

        // Misses never named: unclassified only, so the cause is null.
        for (const november of [12, 13, 14]) {
          yield* recordDay(kernel, { model: 'atlas-2', november, calls: 600, hit: 97, misses: { unclassified: 30_000 } })
        }
        yield* recordDay(kernel, { model: 'atlas-2', november: 15, calls: 600, hit: 91, misses: { unclassified: 90_000 } })
        assert.strictEqual(modelNamed(yield* judge(kernel, 15), 'atlas-2').cause, null)

        // Four threads missed tokens on the judged day: the three with the most missed tokens, the most first.
        const threads: ReadonlyArray<readonly [string, number]> = [
          ['th-a', 100_000],
          ['th-b', 500_000],
          ['th-c', 200_000],
          ['th-d', 10_000],
        ]
        for (const [thread, missed] of threads) {
          yield* recordDay(kernel, {
            model: 'ember-large',
            november: 15,
            calls: 200,
            hit: 0,
            thread,
            cachedTokens: 1_000_000 - missed,
            misses: { expired: missed },
            at: dayOfNovember(15) + 5 * hour,
          })
        }
        const most = modelNamed(yield* judge(kernel, 15), 'ember-large')
        assert.deepStrictEqual(
          most.threads.map(each => [each.thread, each.missedTokens]),
          [
            ['th-b', 500_000],
            ['th-c', 200_000],
            ['th-a', 100_000],
          ],
        )
        // A partial hour comes from calls, the earlier hours from sums. Rank a thread across both sources.
        const at = dayOfNovember(15) + 6 * hour
        yield* recordDay(kernel, { model: 'ember-large', november: 15, at, calls: 1, hit: 50, thread: 'th-d', misses: { expired: 500_000 } })
        const combined = modelNamed(yield* kernel.invoke(usageCacheFalls, { at }), 'ember-large')
        assert.strictEqual(combined.calls, most.calls + 1)
        assert.deepStrictEqual(combined.threads, [
          { thread: 'th-d', missedTokens: 510_000 },
          { thread: 'th-b', missedTokens: 500_000 },
          { thread: 'th-c', missedTokens: 200_000 },
        ])
      }),
    ),
  )

  it.effect('reads a model recorded with its provider in front as the one model it is', () =>
    withStore(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false } })])
        // Three days recorded as `example-ai/atlas-0`, then the judged day as `atlas-0`: one model, one baseline.
        for (const november of [7, 8, 9]) {
          yield* recordDay(kernel, { model: 'example-ai/atlas-0', november, calls: 1_000, hit: 97 })
        }
        yield* recordDay(kernel, { model: 'atlas-0', november: 10, calls: 1_000, hit: 97 })
        const same = modelNamed(yield* judge(kernel, 10), 'atlas-0')
        assert.deepStrictEqual([same.state, same.comparedWith, same.usual], ['steady', 'atlas-0', 97])
      }),
    ),
  )

  it.effect('a judged moment counts the calls up to it only: a call after the moment is not in the judgement', () =>
    withStore(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false } })])
        for (const [model, november, calls, hit] of fixture) yield* recordDay(kernel, { model, november, calls, hit })
        // 3,000 more calls at 23:00, after 03:00: the 03:00 judgement reads only what was recorded by then.
        yield* recordDay(kernel, { model: 'atlas-1', november: 15, calls: 3_000, hit: 50, at: dayOfNovember(15) + 23 * hour })
        yield* TestClock.setTime(dayOfNovember(15) + 3 * hour)
        const early = modelNamed(yield* kernel.invoke(usageCacheFalls, { at: dayOfNovember(15) + 3 * hour }), 'atlas-1')
        assert.deepStrictEqual([early.calls, early.state], [3_000, 'fallen'])
        assert.strictEqual(modelNamed(yield* judge(kernel, 15), 'atlas-1').hit, 68)
      }),
    ),
  )
})

/** A notification center that accepts every finding: the health entry's `notifiedAt` is set only when one accepts it. */
const acceptingCenter = definePlugin({
  id: 'notification-center-fixture',
  version: '1.0.0',
  operations: [notifyPublish],
  setup: Effect.succeed([contribute(notifyPublish).impl({ name: 'accept', run: () => Effect.succeed(PublishReceipt.make({ _tag: 'Accepted' })) })]),
})

describe('the cache alert', () => {
  it.effect('reports a fall once, across midnight: the first looks of the next day with no calls, then under 500, then over, give exactly one notice', () =>
    withStore(
      Effect.gen(function* () {
        // A notice after the first report (the production default waits for three): this test is about one notice per fall.
        const kernel = yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false } }), healthPlugin({ notifyAfter: 1 }), acceptingCenter])
        const problem = cacheProblem('atlas-1')
        /** The distinct times the health entry was notified at, looked at after every look. */
        const notices = new Set<number>()
        const looked = (at: number) =>
          look(kernel, at, problem).pipe(Effect.tap(entry => Effect.sync(() => entry?.notifiedAt == null || notices.add(entry.notifiedAt))))

        for (const november of [9, 10, 11, 12, 13, 14]) {
          for (const [model, fixtureDay, calls, hit] of fixture) {
            if (fixtureDay === november) yield* recordDay(kernel, { model, november, calls, hit })
          }
          yield* looked(dayOfNovember(november) + day - 1)
        }
        assert.strictEqual(yield* looked(dayOfNovember(14) + day - 1).pipe(Effect.map(entry => entry?.state ?? 'closed')), 'closed')

        // 15 Nov: atlas-1 falls at 03:30, and a look at the day's end does not repeat the notice.
        yield* recordDay(kernel, { model: 'atlas-1', november: 15, calls: 3_000, hit: 86, at: dayOfNovember(15) + 3 * hour })
        assert.isDefined(yield* looked(dayOfNovember(15) + 3 * hour + 30 * minute))
        yield* looked(dayOfNovember(15) + day - 1)
        assert.lengthOf([...notices], 1)

        // 16 Nov, the next midnight: the first looks have no call yet and stay open, since 15 Nov is recent; then 400 calls
        // (under 500) keep it open; then 8,000 more calls make it fall again, which the open entry does not notify twice.
        assert.isDefined(yield* looked(dayOfNovember(16) + 15 * minute))
        assert.isDefined(yield* looked(dayOfNovember(16) + 45 * minute))
        yield* recordDay(kernel, { model: 'atlas-1', november: 16, calls: 400, hit: 90, at: dayOfNovember(16) + hour })
        assert.isDefined(yield* looked(dayOfNovember(16) + hour + 30 * minute))
        yield* recordDay(kernel, { model: 'atlas-1', november: 16, calls: 8_000, hit: 88, at: dayOfNovember(16) + 2 * hour })
        assert.isDefined(yield* looked(dayOfNovember(16) + 2 * hour + 30 * minute))
        assert.lengthOf([...notices], 1)

        // 18 Nov still has 16 Nov in its window, so the entry stays open; on 19 Nov no counted day is in the judged day or
        // the two before it, so the entry closes.
        assert.isDefined(yield* looked(dayOfNovember(18) + 30 * minute))
        assert.isUndefined(yield* looked(dayOfNovember(19) + 30 * minute))

        // 19 Nov: a day recorded after the look that closed the entry; it adds no notice. 20 Nov then has three counted days of
        // its own in its window (15, 16 and 19 Nov), so the judge can compare it: 84% is a fall against their median of 87%.
        yield* recordDay(kernel, { model: 'atlas-1', november: 19, calls: 1_000, hit: 87, at: dayOfNovember(19) + hour })
        assert.isUndefined(yield* looked(dayOfNovember(19) + hour + 30 * minute))

        // A new fall after the close notifies again.
        yield* recordDay(kernel, { model: 'atlas-1', november: 20, calls: 2_000, hit: 84, at: dayOfNovember(20) + hour })
        assert.isDefined(yield* looked(dayOfNovember(20) + hour + 30 * minute))
        assert.lengthOf([...notices], 2)
      }),
    ),
  )

  it.effect('starts the hourly look with the default settings, ten minutes after the boot', () =>
    withStore(
      Effect.gen(function* () {
        // The health plugin and a center are loaded as in production: a pass that fails writes no row, so without them a
        // missing health store would look the same as no start.
        yield* makeKernel([makeUsagePlugin(), healthPlugin({ notifyAfter: 1 }), acceptingCenter])
        yield* Effect.yieldNow
        yield* TestClock.adjust('11 minutes')
        assert.include(yield* passNames, 'usage:cache-alert')
      }),
    ),
  )

  it.effect('starts no cache alert when it is switched off', () =>
    withStore(
      Effect.gen(function* () {
        yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false } }), healthPlugin({ notifyAfter: 1 }), acceptingCenter])
        yield* Effect.yieldNow
        yield* TestClock.adjust('11 minutes')
        assert.notInclude(yield* passNames, 'usage:cache-alert')
      }),
    ),
  )

  it.effect('a larger drop leaves atlas-1 between: 4 points is not a fall at 5 points', () =>
    withStore(
      Effect.gen(function* () {
        const lenient = yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false, dropPoints: 5 } })])
        for (const [model, november, calls, hit] of fixture) yield* recordDay(lenient, { model, november, calls, hit })
        const falls = yield* judge(lenient, 15)
        assert.deepStrictEqual([falls.dropPoints, modelNamed(falls, 'atlas-1').state], [5, 'between'])
      }),
    ),
  )

  it.effect('the warning names the setting by its title, Cache alert, and never by its key usage.cacheAlert', () =>
    withStore(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([makeUsagePlugin({ cacheAlert: { enabled: false } }), healthPlugin({ notifyAfter: 1 }), acceptingCenter])
        for (const november of [9, 10, 11, 12, 13, 14]) {
          for (const [model, fixtureDay, calls, hit] of fixture) {
            if (fixtureDay === november) yield* recordDay(kernel, { model, november, calls, hit })
          }
        }
        yield* recordDay(kernel, { model: 'atlas-1', november: 15, calls: 3_000, hit: 86, at: dayOfNovember(15) + 3 * hour })
        const entry = yield* look(kernel, dayOfNovember(15) + day - 1, cacheProblem('atlas-1'))

        assert.include(entry?.hint ?? '', 'Cache alert')
        assert.include(entry?.hint ?? '', 'Settings')
        assert.notInclude(entry?.hint ?? '', 'usage.cacheAlert')
      }),
    ),
  )

  describe('the text of an alert', () => {
    const model = (overrides: Partial<CacheFallModel>): CacheFallModel => ({
      provider,
      model: 'atlas-1',
      state: 'fallen',
      calls: 3_000,
      hit: 86,
      usual: 90,
      comparedWith: 'atlas-0',
      cause: 'expired',
      threads: [],
      countedDay: dayOfNovember(15),
      ...overrides,
    })

    it('names the model it is compared with only when that is another model', () => {
      assert.strictEqual(
        alertDetail(model({ comparedWith: 'atlas-0' }), new Map(), dayOfNovember(15)),
        '86.0% of the prompt came from the cache on 15 Nov (UTC), 90.0% is usual (compared with atlas-0, the model used before it). Largest cause: cache expired.',
      )
      assert.strictEqual(
        alertDetail(model({ comparedWith: 'atlas-1' }), new Map(), dayOfNovember(15)),
        '86.0% of the prompt came from the cache on 15 Nov (UTC), 90.0% is usual. Largest cause: cache expired.',
      )
      assert.strictEqual(
        alertDetail(model({ comparedWith: null }), new Map(), dayOfNovember(15)),
        '86.0% of the prompt came from the cache on 15 Nov (UTC), 90.0% is usual. Largest cause: cache expired.',
      )
    })

    it('says the cause was not recorded when none is named', () => {
      assert.strictEqual(
        alertDetail(model({ cause: null, comparedWith: 'atlas-1' }), new Map(), dayOfNovember(15)),
        '86.0% of the prompt came from the cache on 15 Nov (UTC), 90.0% is usual. The cause was not recorded.',
      )
    })

    it('names the most affected threads by title, cut at 60 characters, or by the first 8 characters of an id with no title', () => {
      const titles = new Map([['th-long-title', 'x'.repeat(100)]])
      const text = alertDetail(
        model({
          threads: [
            { thread: 'th-long-title', missedTokens: 500_000 },
            { thread: 'abcdef0123456789', missedTokens: 200_000 },
          ],
        }),
        titles,
        dayOfNovember(15),
      )
      assert.include(text, `Most affected: "${'x'.repeat(60)}", "thread abcdef01".`)
      assert.isAtMost(text.length, 500) // the detail cap of the alert text
    })
  })
})
