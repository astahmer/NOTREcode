// @vitest-environment happy-dom
import { SqliteClient } from '@effect/sql-sqlite-node'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { sqlUsageStore } from '@notrecode/usage/store-sql'
import { usagePlugin } from '@notrecode/usage'
import { usageDashboard, usageQuotaRises } from '@notrecode/usage/contracts'
import { type UsageRecordInput, usageRecord } from '@notrecode/runtime-contracts/usage'
import { Effect, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { LoadDashboard, LoadQuota, LoadRequests, ReadInstance, UsageMessage, UsageNoDeps, UsageUrl, usageUrl } from '../src/ui/usage.ts'
import { defaultFilters, type UsageFilters } from '../src/ui/usage-model.ts'

/**
 * Owner, 2026-12-19: "how do i know/see how an account got its tokens drained recently & on what?". Usage filtered by
 * one account draws that account's calls and its quota readings side by side; a rise with no recorded call says it was
 * spent outside NOTREcode. The store and `usage.quotaRises` are real; only ai-accounts' readings are a stub.
 */

const hour = 3_600_000
const now = 1_766_000_000_000

const session = (usedPercent: number) => ({ id: 'primary', label: 'Session', kind: 'session', usedPercent, resetsAt: now + 5 * hour, windowMinutes: 300 })

/** 10 %, then 40 % after a recorded call, then 90 % with none. */
const quotaHistoryStub = defineOperation({
  id: 'accounts.quotaHistory',
  kind: 'query',
  description: 'Recorded quota readings.',
  input: Schema.Struct({ account: Schema.String, from: Schema.Number, to: Schema.Number }),
  output: Schema.Struct({
    readings: Schema.Array(Schema.Struct({ firstAt: Schema.Number, lastAt: Schema.Number, windows: Schema.Array(Schema.Unknown) })),
  }),
})
const accounts = definePlugin({
  id: 'accounts-stub',
  version: '1.0.0',
  operations: [quotaHistoryStub],
  setup: Effect.succeed([
    contribute(quotaHistoryStub).impl({
      name: 'stub',
      run: () =>
        Effect.succeed({
          readings: [
            { firstAt: now - 3 * hour, lastAt: now - 3 * hour, windows: [session(10)] },
            { firstAt: now - 2 * hour, lastAt: now - 2 * hour, windows: [session(40)] },
            { firstAt: now - hour, lastAt: now - hour, windows: [session(90)] },
          ],
        }),
    }),
  ]),
})

const call: UsageRecordInput = {
  provider: 'codex',
  model: 'codex/gpt',
  account: 'codex-work',
  inputTokens: 1_000,
  outputTokens: 100,
  cachedTokens: 0,
  costMicros: 1_000_000,
  measured: true,
  purpose: 'agent',
}

const store = Layer.orDie(sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))))

/**
 * SAFETY: `makeKernel` builds the runner's full kernel; these tests drive only the usage operations it carries.
 */
const realKernel = Effect.map(makeKernel([usagePlugin, accounts]), kernel => kernel as KernelShape)

const filters: UsageFilters = { ...defaultFilters, account: 'codex-work' }
const window = UsageUrl.windowOf(filters, now)

/** What the page's dashboard read answers for the account filter: the narrowed dashboard and the quota history. */
const loaded = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const dashboard = yield* kernel.invoke(usageDashboard, {
      ...window,
      grain: 'day',
      group: 'model',
      utcOffsetMinutes: -new Date(now).getTimezoneOffset(),
      account: 'codex-work',
    })
    const history = yield* kernel.invoke(usageQuotaRises, { account: 'codex-work', ...window })

    return UsageMessage.LoadedDashboard({
      key: UsageUrl.dashboardKey(filters),
      dashboard,
      history,
      titles: { t1: 'Port the usage page' },
      accounts: [
        { id: 'codex-work', name: 'Codex Work' },
        { id: 'claude-home', name: 'Claude Home' },
      ],
      now,
    })
  })

const seed = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now - 2.5 * hour)
    yield* kernel.invoke(usageRecord, call).pipe(withInvocation(agent('agent:a', { scope: { thread: 't1' }, correlationId: 'c' })))
    // Another account's call while codex-work's quota rose again: not codex-work's spend.
    yield* TestClock.setTime(now - 1.5 * hour)
    yield* kernel
      .invoke(usageRecord, { ...call, account: 'claude-home' })
      .pipe(withInvocation(agent('agent:a', { scope: { thread: 't2' }, correlationId: 'c' })))
  })

describe('Usage for one account', () => {
  it.effect('a link names the account; its quota rises sit next to its calls, and one with none was spent outside NOTREcode', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.account=codex-work')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadDashboard, yield* loaded(kernel))
        .expect(Locator.attr('id', 'usage-total-requests'))
        .toHaveText('Requests1No previous period')
        .expect(Locator.attr('id', 'usage-quota-chart'))
        .toExist()
        .expect(Locator.attr('data-outside', 'true'))
        .toHaveText(/Session 40% → 90%.*Outside NOTREcode/)
        .expect(Locator.attr('data-outside', 'false'))
        .toHaveText(/Session 10% → 40%.*1 req/)
        .expect(Locator.text('Port the usage page'))
        .toExist()
      globalThis.history.replaceState(null, '', '/')
    }).pipe(Effect.provide(store)),
  )

  it.effect('opened on an account (the AI accounts row), it reads that account and writes it to the URL; a link’s own account wins', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '', account: 'codex-work' })).resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
      assert.strictEqual(s.model.filters.account, 'codex-work')
      s.expectHas(
        UsageUrl.save({ tab: 'overview', filters: s.model.filters, requests: s.model.requestFilters, sorts: UsageUrl.sortsOf(s.model), mode: 'replace' }),
      )
      s.resolve(usageUrl.writing, undefined)
      s.resolve(LoadDashboard, UsageMessage.FailedLoad({ part: 'dashboard', key: 'settled', message: '' }))

      globalThis.history.replaceState(null, '', '/?p.usage.account=claude-home')
      const linked = yield* Story.make(UsageNoDeps, {})
      linked.resolve(ReadInstance, UsageMessage.Placed({ scope: '', account: 'codex-work' })).resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
      assert.strictEqual(linked.model.filters.account, 'claude-home')
      linked.resolve(LoadDashboard, UsageMessage.FailedLoad({ part: 'dashboard', key: 'settled', message: '' }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('choosing an account narrows the request log and writes it to the URL; all accounts drops it', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=requests')
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
      const written = () => {
        const view = { tab: s.model.tab, filters: s.model.filters, requests: s.model.requestFilters, sorts: UsageUrl.sortsOf(s.model) }
        s.expectHas(UsageUrl.save({ ...view, mode: 'push' }))
        Effect.runSync(usageUrl.write(UsageUrl.valuesOf(view), 'push'))
        s.resolve(usageUrl.writing, undefined)
      }
      s.send(UsageMessage.ChoseAccount({ account: 'codex-work' }))
      written()
      assert.include(globalThis.location.search, 'p.usage.account=codex-work')
      s.expectHas(
        LoadRequests.make({
          key: UsageUrl.requestsKey(s.model.filters, s.model.requestFilters, 0),
          filters: s.model.filters,
          requests: s.model.requestFilters,
          offset: 0,
          withTitles: true,
        }),
      )
      s.send(UsageMessage.ChoseAccount({ account: '' }))
      written()
      assert.notInclude(globalThis.location.search, 'p.usage.account=')
      s.resolve(LoadRequests, UsageMessage.FailedLoad({ part: 'requests', key: 'settled', message: '' }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('the Quota tab shows only the chosen account, and keeps the Account filter in reach', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=quota&p.usage.account=codex-work')
      const quota = (id: string, name: string) => ({
        id,
        kind: 'subscription',
        name,
        provider: null,
        enabled: true,
        state: 'never' as const,
        plan: null,
        checkedAt: null,
        windows: [],
      })
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadQuota, UsageMessage.LoadedQuota({ accounts: [quota('codex-work', 'Codex Work'), quota('claude-home', 'Claude Home')] }))
        .resolve(LoadDashboard, UsageMessage.FailedLoad({ part: 'dashboard', key: 'settled', message: '' }))
        .expect(Locator.attr('data-account', 'codex-work'))
        .toExist()
        .expect(Locator.attr('data-account', 'claude-home'))
        .toBeAbsent()
        .childEmit(SelectField, 'account', SelectFieldEvents.Changed({ value: '' }))
        .expect(Locator.attr('data-account', 'claude-home'))
        .toExist()
        .resolve(usageUrl.writing, undefined)
        .resolve(LoadQuota, UsageMessage.FailedLoad({ part: 'quota', key: '', message: '' }))
        .resolve(LoadDashboard, UsageMessage.FailedLoad({ part: 'dashboard', key: 'settled', message: '' }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )
})
