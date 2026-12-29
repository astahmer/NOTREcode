import { SqliteClient } from '@effect/sql-sqlite-node'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposureOf } from '@notrecode/runtime-contracts/exposure-groups'
import { Effect, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { QuotaCover } from '../src/quota-cover.ts'
import { type ForecastAccountInput, type ForecastReading, type ForecastWindowRead, QuotaForecasts } from '../src/quota-forecast.ts'
import { usageQuotaForecast } from '../src/usage-forecast-contracts.ts'
import { usagePlugin } from '../src/usage-plugin.ts'
import { sqlUsageStore } from '../src/usage-store-sql.ts'

/** The forecast dshfiles showed under Usage › Quota, its test cases carried over to recorded readings. */

const hour = 3_600_000
/** Monday 6 July 2026, 00:00 UTC. */
const monday = Date.UTC(2026, 6, 6)
const now = monday + 2 * 24 * hour + 12 * hour

const weekly = (usedPercent: number, resetsAt: number | null): ForecastWindowRead => ({
  id: 'weekly',
  label: 'Weekly',
  kind: 'weekly',
  usedPercent,
  resetsAt,
  windowMinutes: 7 * 24 * 60,
})
const session = (usedPercent: number, resetsAt: number): ForecastWindowRead => ({
  id: 'session',
  label: 'Session',
  kind: 'session',
  usedPercent,
  resetsAt,
  windowMinutes: 300,
})
const at = (time: number, ...windows: ReadonlyArray<ForecastWindowRead>): ForecastReading => ({ firstAt: time, lastAt: time, windows })

const account = (id: string, windows: ReadonlyArray<ForecastWindowRead>, readings: ReadonlyArray<ForecastReading> = []): ForecastAccountInput => ({
  id,
  name: id,
  kind: 'claude',
  state: windows.length === 0 ? 'unread' : 'known',
  readAt: windows.length === 0 ? null : now,
  windows,
  readings,
})
const forecast = (...accounts: ReadonlyArray<ForecastAccountInput>) => QuotaForecasts.accounts({ accounts, now })
const plansAt = (time: number, ...accounts: ReadonlyArray<ForecastAccountInput>) =>
  QuotaCover.plans({ accounts: QuotaForecasts.accounts({ accounts, now: time }), inputs: accounts, now: time })

describe('when an account runs out', () => {
  it('bounds a dense chart without changing the pace or losing the latest reading', () => {
    const reset = now + 96 * hour
    const readings = Array.from({ length: 240 }, (_, index) => at(now - (240 - index) * (hour / 10), weekly(36 + index / 10, reset)))
    const [found] = forecast(account('a', [weekly(60, reset)], readings))
    assert.strictEqual(found?.window?.pacePerHour, 1)
    assert.isAtMost(found?.window?.series.length ?? Infinity, 120)
    assert.deepStrictEqual(found?.window?.series.at(-1), { at: now, used: 60 })
  })

  it('runs out before the reset at the pace of the last day', () => {
    const reset = now + 96 * hour
    const [found] = forecast(account('a', [weekly(60, reset)], [at(now - 24 * hour, weekly(36, reset)), at(now, weekly(60, reset))]))
    assert.strictEqual(found?.window?.pacePerHour, 1)
    assert.strictEqual(found?.window?.runsOutAt, now + 40 * hour)
    assert.strictEqual(found?.window?.usedAtReset, 100)
    // What is left, spread over the hours left: not the even pace of a whole week.
    assert.strictEqual(found?.window?.lastingPerHour, 40 / 96)
  })

  it('lasts to the reset at a slower pace', () => {
    const reset = now + 48 * hour
    const [found] = forecast(account('a', [weekly(30, reset)], [at(now - 24 * hour, weekly(24, reset))]))
    assert.isNull(found?.window?.runsOutAt)
    assert.strictEqual(found?.window?.usedAtReset, 42)
  })

  it('takes the average since the window started while the readings reach back too little', () => {
    const reset = now + 84 * hour
    const [found] = forecast(account('a', [weekly(42, reset)], [at(now - hour, weekly(42, reset))]))
    assert.strictEqual(found?.window?.pacePerHour, 0.5)
  })

  it('says no pace, and no run-out, when nothing gives one', () => {
    const [found] = forecast(account('a', [{ ...weekly(42, null), windowMinutes: null }]))
    assert.isNull(found?.window?.pacePerHour)
    assert.isNull(found?.window?.runsOutAt)
  })

  it('starts a window over when its reset passed since the last reading', () => {
    const [found] = forecast(account('a', [weekly(100, now - hour)]))
    assert.strictEqual(found?.window?.used, 0)
    assert.isNull(found?.window?.runsOutAt)
  })

  it('counts only what was used since the last reset', () => {
    const old = now - 12 * hour
    const reset = old + 7 * 24 * hour
    const [found] = forecast(account('a', [weekly(6, reset)], [at(now - 20 * hour, weekly(90, old)), at(old, weekly(0, reset)), at(now, weekly(6, reset))]))
    assert.strictEqual(found?.window?.pacePerHour, 0.5)
    assert.strictEqual(found?.window?.series[0]?.used, 0)
  })

  it('lets the week lead over a session, and a plan window over one model’s', () => {
    const reset = now + 84 * hour
    const model: ForecastWindowRead = { ...weekly(99, reset), id: 'model:x', label: 'Weekly X', kind: 'model' }
    const [found] = forecast(account('a', [session(95, now + hour), model, weekly(20, reset)]))
    assert.strictEqual(found?.window?.id, 'weekly')
    assert.deepStrictEqual(
      found?.others.map(window => window.id),
      ['session', 'model:x'],
    )
    const [alone] = forecast(account('b', [model]))
    assert.strictEqual(alone?.window?.id, 'model:x')
  })

  it('puts the soonest to run out first and an account nobody read last', () => {
    const reset = now + 84 * hour
    const names = forecast(
      account('unread', []),
      account('calm', [weekly(10, reset)]),
      account('late', [weekly(60, reset)]),
      account('soon', [weekly(90, reset)]),
    )
    assert.deepStrictEqual(
      names.map(found => found.id),
      ['soon', 'late', 'calm', 'unread'],
    )
    assert.strictEqual(names[3]?.state, 'unread')
  })
})

describe('which account to work on', () => {
  /** Used up `hours` from `monday` at an even pace since its window started. */
  const runningOut = (id: string, hours: number, resetIn: number) => {
    const elapsed = 168 - resetIn
    return account(id, [weekly((100 * elapsed) / (elapsed + hours), monday + resetIn * hour)])
  }

  const hoursOf = (plan: ReturnType<typeof plansAt>[number] | undefined) =>
    plan?.segments.map(segment => [segment.account, (segment.end - segment.start) / hour])

  it('makes one pool of a service: 100% per account, paces added up, and one account back at each reset', () => {
    const resetA = now + 40 * hour
    const resetB = now + 100 * hour
    const [plan] = plansAt(
      now,
      account('a', [weekly(60, resetA)], [at(now - 24 * hour, weekly(36, resetA)), at(now, weekly(60, resetA))]),
      account('b', [weekly(70, resetB)], [at(now - 24 * hour, weekly(46, resetB)), at(now, weekly(70, resetB))]),
    )
    assert.deepStrictEqual([plan?.capacity, plan?.used, plan?.pacePerHour], [200, 130, 2])
    // 70 points left at 2 an hour: alone, `a` would have lasted to its reset.
    assert.deepStrictEqual(hoursOf(plan)?.slice(0, 3), [
      ['a', 20],
      ['b', 15],
      [null, 5],
    ])
    assert.deepStrictEqual(plan?.past.at(-1), { at: now, used: 130 })
    assert.deepStrictEqual(plan?.past[0], { at: now - 24 * hour, used: 82 })
    assert.deepStrictEqual(plan?.ahead.slice(0, 4), [
      { at: now, used: 130 },
      { at: now + 35 * hour, used: 200 },
      { at: resetA, used: 200 },
      { at: resetA + hour, used: 102 },
    ])
    assert.deepStrictEqual(plan?.resets, [
      { at: resetA, account: 'a' },
      { at: resetB, account: 'b' },
    ])
  })

  it('hands off to the account that resets soonest, and names the hours with none free', () => {
    const [plan] = plansAt(monday, runningOut('side', 26, 100), runningOut('max', 8, 50), account('out', []))
    assert.deepStrictEqual(hoursOf(plan), [
      ['max', 4],
      ['side', 14],
      [null, 32],
      ['max', 54],
      ['side', 53],
      [null, 11],
    ])
    assert.deepStrictEqual(plan?.accounts, ['max', 'side'])
    assert.strictEqual(plan?.noneFreeHours, 43)
    assert.deepStrictEqual(plan?.unread, ['out'])
  })

  it('lets an account run out again after its reset, at the same pace', () => {
    // Half the window gone and all but 4% of it used: 96 points in 84 hours, so a fresh one lasts 87 whole hours.
    const [plan] = plansAt(monday, account('a', [weekly(96, monday + 84 * hour)]))
    assert.deepStrictEqual(hoursOf(plan), [
      ['a', 3],
      [null, 81],
      ['a', 84],
    ])
    const [sooner] = plansAt(monday, account('a', [weekly(96, monday + 60 * hour)]))
    // 96 points in 108 hours: the fresh window lasts past the seven days.
    assert.deepStrictEqual(hoursOf(sooner)?.at(-1), ['a', 108])
  })

  it('does not send anyone to an account whose session is spent, though its week has room', () => {
    const [plan] = plansAt(
      monday,
      account('a', [session(100, monday + 3 * hour), weekly(10, monday + 50 * hour)]),
      account('b', [weekly(10, monday + 90 * hour)]),
    )
    assert.deepStrictEqual(hoursOf(plan)?.slice(0, 2), [
      ['b', 3],
      ['a', 47],
    ])
  })

  it('plans nothing when no account has a reading, instead of calling the week dry', () => {
    const [plan] = plansAt(monday, account('a', []), account('b', []))
    assert.deepStrictEqual(plan?.segments, [])
    assert.strictEqual(plan?.noneFreeHours, 0)
  })

  it('puts the service that stops first at the top, one that lasts after it, and one nobody read last', () => {
    const plans = plansAt(
      monday,
      { ...account('unread', []), kind: 'grok' },
      { ...account('calm', [weekly(10, monday + 84 * hour)]), kind: 'codex' },
      runningOut('dry', 8, 50),
    )
    assert.deepStrictEqual(
      plans.map(plan => plan.kind),
      ['claude', 'codex', 'grok'],
    )
  })
})

const Views = Schema.Array(Schema.Unknown)
const listStub = defineOperation({
  id: 'accounts.list',
  kind: 'query',
  description: 'Accounts.',
  input: Schema.Struct({ enabled: Schema.Boolean }),
  output: Views,
})
const historyStub = defineOperation({
  id: 'accounts.quotaHistory',
  kind: 'query',
  description: 'Recorded quota readings.',
  input: Schema.Struct({ account: Schema.String, from: Schema.Number, to: Schema.Number }),
  output: Schema.Struct({ readings: Views }),
})
const reset = now + 96 * hour
const recorded = new Map([
  ['a', [at(now - 24 * hour, weekly(36, reset))]],
  ['d', [at(now - 5 * hour, weekly(20, reset))]],
  ['e', [at(now - 30 * hour, weekly(20, reset))]],
])
const accountsStub = definePlugin({
  id: 'accounts-stub',
  version: '1.0.0',
  operations: [listStub, historyStub],
  setup: Effect.succeed([
    contribute(listStub).impl({
      name: 'stub',
      run: () =>
        Effect.succeed([
          { account: { id: 'a', kind: 'claude', displayName: 'Work' }, quota: { state: 'known', checkedAt: now, windows: [weekly(60, reset)] } },
          { account: { id: 'b', kind: 'claude', displayName: 'Side' }, quota: null },
          { account: { id: 'c', kind: 'vibe', displayName: 'Vibe' }, quota: { state: 'unreported', checkedAt: now, windows: [] } },
          { account: { id: 'd', kind: 'codex', displayName: 'Refused' }, quota: { state: 'unknown', checkedAt: now, windows: [] } },
          { account: { id: 'e', kind: 'grok', displayName: 'Silent' }, quota: { state: 'unknown', checkedAt: now, windows: [] } },
        ]),
    }),
    contribute(historyStub).impl({
      name: 'stub',
      run: input => Effect.succeed({ readings: recorded.get(input.account) ?? [] }),
    }),
  ]),
})
const store = sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' })))

describe('usage.quotaForecast', () => {
  it('uses the same audience as account readings', () => {
    const expand = (group: string) => exposureOf({ expose: [group], operations: usagePlugin.operations ?? [] })
    assert.include(expand('@ui'), 'usage.quotaForecast')
    for (const group of ['@default', '@guest']) assert.notInclude(expand(group), 'usage.quotaForecast')
  })

  it.effect('forecasts the enabled accounts from their recorded readings', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now)
      const kernel = yield* makeKernel([usagePlugin, accountsStub])
      const answer = yield* kernel.invoke(usageQuotaForecast, {})
      assert.deepStrictEqual(
        answer.accounts?.map(found => [found.name, found.state, found.window?.runsOutAt ?? null]),
        [
          ['Work', 'known', now + 40 * hour],
          // Its CLI refused the last read: the reading of five hours ago still counts, one older than a day does not.
          ['Refused', 'known', null],
          ['Side', 'unread', null],
          ['Vibe', 'unreported', null],
          ['Silent', 'unread', null],
        ],
      )
      assert.strictEqual(answer.accounts?.find(found => found.name === 'Refused')?.readAt, now - 5 * hour)
      assert.deepStrictEqual(
        answer.services.map(plan => [plan.kind, plan.accounts, plan.unread, plan.noneFreeHours]),
        [
          // Out from Friday 04:00 to its reset on Sunday 12:00.
          ['claude', ['a'], ['b'], 56],
          ['codex', ['d'], [], 0],
          ['vibe', [], ['c'], 0],
          ['grok', [], ['e'], 0],
        ],
      )
    }).pipe(Effect.provide(store)),
  )

  it.effect('reads no account without the accounts plugin, never an empty list', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([usagePlugin])
      const answer = yield* kernel.invoke(usageQuotaForecast, {})
      assert.isNull(answer.accounts)
    }).pipe(Effect.provide(store)),
  )
})
