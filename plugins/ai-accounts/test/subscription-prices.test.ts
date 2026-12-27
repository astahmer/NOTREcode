import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { provideSetup } from '@notrecode/kernel/plugin'
import { makeUsagePlugin } from '@notrecode/usage'
import { usageDashboard } from '@notrecode/usage/contracts'
import { memoryUsageStore } from '@notrecode/usage/store'
import { Effect } from 'effect'
import { accountsAdd, accountsList, accountsObserveRateLimits, accountsStatus, accountsQuota, accountsRefresh } from '../src/contracts.ts'
import { accountsKernel, fakeCli, scratch, withStore } from './harness.ts'

it.live('Claude status survives both a turn and a quota refresh that name no plan', () =>
  Effect.gen(function* () {
    const where = yield* scratch
    const { kernel, database, rebuild } = yield* accountsKernel({
      accounts: { cli: fakeCli(where.fakeCli, { sample: { loggedIn: true, plan: 'pro', fiveHour: 10, sevenDay: 10 } }) },
    })
    yield* kernel.invoke(accountsAdd, { id: 'sample', kind: 'claude' })
    const status = yield* kernel.invoke(accountsStatus, { account: 'sample' })
    assert.strictEqual(status.plan, 'pro')
    yield* kernel.invoke(accountsObserveRateLimits, { account: 'sample', windows: [{ id: 'five_hour', usedPercent: 10, resetsAt: null, status: 'allowed' }] })
    assert.strictEqual((yield* kernel.invoke(accountsList, {}))[0]?.auth?.plan, 'pro')
    // Restart with stale readings so both checks are due regardless of how quickly the turn finished.
    yield* withStore(database, store =>
      Effect.gen(function* () {
        const { auth, quota } = yield* store.state('sample')
        if (!auth || !quota) return assert.fail('missing turn readings')
        yield* store.saveAuth({ ...auth, checkedAt: 1 })
        yield* store.saveQuota({ ...quota, checkedAt: 1 })
      }),
    )
    const [view] = yield* (yield* rebuild).invoke(accountsRefresh, {})
    assert.isAbove(view?.quota?.checkedAt ?? 0, 1)
    assert.strictEqual(view?.quota?.state, 'known')
    assert.strictEqual(view?.auth?.plan, 'pro')
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.live('Usage takes only exact CLI plans, keeps a typed price even without its rate and leaves ambiguous plans open', () =>
  Effect.gen(function* () {
    const where = yield* scratch
    const profiles = {
      a: { loggedIn: true, plan: 'plus' },
      b: { loggedIn: true, plan: 'prolite' },
      c: { loggedIn: true, plan: 'pro' },
      d: { loggedIn: true, plan: 'max' },
      e: { loggedIn: true, plan: 'pro' },
      f: { loggedIn: true, plan: 'team' },
      g: { loggedIn: true, plan: 'promax' },
      j: { loggedIn: true, plan: 'pro' },
      k: { loggedIn: true, plan: 'go' },
      m: { loggedIn: true, plan: 'free' },
      n: { loggedIn: true, plan: 'enterprise' },
      x: { loggedIn: true, plan: 'pro-unknown' },
    }
    const { kernel } = yield* accountsKernel({
      plugins: [provideSetup(makeUsagePlugin({ subscriptions: { e: { amount: 17, currency: 'EUR' } } }), memoryUsageStore)],
      accounts: { cli: fakeCli(where.fakeCli, profiles) },
    })
    for (const id of Object.keys(profiles)) {
      const kind = ['c', 'd', 'e', 'f'].includes(id) ? 'claude' : 'codex'
      yield* kernel.invoke(accountsAdd, { id, kind })
      if (kind === 'claude') yield* kernel.invoke(accountsStatus, { account: id })
      else yield* kernel.invoke(accountsQuota, { account: id })
    }
    yield* kernel.invoke(accountsAdd, { id: 'h', kind: 'vibe' })
    const { subscriptions } = yield* kernel.invoke(usageDashboard, { from: 0, to: 86_400_000 })
    const row = (id: string) => subscriptions?.rows.find(r => r.account === id)
    for (const id of ['a', 'b', 'c', 'g', 'j', 'k', 'm']) {
      assert.strictEqual(row(id)?.plan?.currency, 'USD')
      assert.strictEqual(row(id)?.source.kind, 'official')
    }
    assert.isAbove(row('j')?.plan?.amount ?? 0, row('b')?.plan?.amount ?? 0)
    assert.isAbove(row('g')?.plan?.amount ?? 0, row('j')?.plan?.amount ?? 0)
    assert.isNull(row('m')?.timesPlan)
    assert.isAbove(row('b')?.plan?.amount ?? 0, row('a')?.plan?.amount ?? 0)
    assert.deepStrictEqual(row('e')?.plan, { amount: 17, currency: 'EUR' })
    assert.isNull(row('e')?.timesPlan)
    assert.strictEqual(row('e')?.source.kind, 'settings')
    assert.strictEqual(row('d')?.source.kind, 'choice')
    for (const id of ['f', 'h', 'n', 'x']) assert.strictEqual(row(id)?.source.kind, 'unknown')
    for (const id of ['d', 'f', 'h', 'n', 'x']) assert.isNull(row(id)?.plan)
  }).pipe(Effect.provide(NodeServices.layer)),
)
