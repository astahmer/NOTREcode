import { assert, describe, it } from '@effect/vitest'
import { agentExternalAccount } from '@notrecode/agent-runtime-contracts/accounts'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import type { AccountSet } from '@notrecode/runtime-contracts/account-choice'
import { Clock, Effect } from 'effect'
import { accountsAdd, accountsObserveRateLimits, accountsUseForThread } from '../src/contracts.ts'
import { accountsKernel } from './harness.ts'

const minute = 60_000

/** A fresh reading of one account's session window; at 100 the plan is spent until `resetsAt`. */
const reported = (kernel: KernelShape, account: string, usedPercent: number, resetsAt: number) =>
  kernel.invoke(accountsObserveRateLimits, {
    account,
    windows: [{ id: 'five_hour', usedPercent, resetsAt, status: usedPercent >= 100 ? 'rejected' : 'allowed' }],
  })

/** Three Claude accounts; `cc-other` is the one routing likes best, and the one no agent below names. */
const threeAccounts = Effect.gen(function* () {
  const { kernel } = yield* accountsKernel()
  yield* kernel.invoke(accountsAdd, { id: 'cc-other', kind: 'claude' })
  yield* kernel.invoke(accountsAdd, { id: 'cc-one', kind: 'claude', priority: 1 })
  yield* kernel.invoke(accountsAdd, { id: 'cc-two', kind: 'claude', priority: 2 })
  const now = yield* Clock.currentTimeMillis
  yield* reported(kernel, 'cc-other', 1, now + 40 * minute)
  yield* reported(kernel, 'cc-one', 60, now + 40 * minute)
  yield* reported(kernel, 'cc-two', 20, now + 40 * minute)

  return { kernel, now }
})

const turn = { agent: 'claude-code', threadId: 't1', exclude: [] } as const

// A turn may freeze its quota (`strictQuota`) or not; an agent's accounts bind both the same way.
for (const [path, frozen] of [
  ['a turn', {}],
  ['a turn with strict quota', { strictQuota: true }],
] as const)
  describe(`the accounts an agent may run as, for ${path}`, () => {
    it.effect('are taken in the listed order, and an account the agent does not name is never one of them', () =>
      Effect.gen(function* () {
        const { kernel, now } = yield* threeAccounts
        const accounts = { ids: ['cc-one', 'cc-two'], rest: 'stop' } as const
        const first = yield* kernel.invoke(agentExternalAccount, { ...turn, ...frozen, accounts })
        assert.strictEqual(first.account, 'cc-one')
        yield* reported(kernel, 'cc-one', 100, now + 30 * minute)
        const second = yield* kernel.invoke(agentExternalAccount, { ...turn, ...frozen, accounts })
        assert.strictEqual(second.account, 'cc-two')
        yield* reported(kernel, 'cc-two', 100, now + 20 * minute)
        const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, { ...turn, ...frozen, accounts }))
        assert(refused._tag === 'ExternalAccountUnavailable')
        assert.match(refused.message, /cc-one/)
        assert.match(refused.message, /cc-two/)
        assert.notMatch(refused.message, /cc-other/, 'an account outside the agent is no candidate, so it is not a refusal either')
      }),
    )

    it.effect('move on to any other account only when the agent says so', () =>
      Effect.gen(function* () {
        const { kernel, now } = yield* threeAccounts
        yield* reported(kernel, 'cc-one', 100, now + 30 * minute)
        const lease = yield* kernel.invoke(agentExternalAccount, { ...turn, ...frozen, accounts: { ids: ['cc-one'], rest: 'any' } })
        assert.strictEqual(lease.account, 'cc-other')
      }),
    )

    it.effect('are ranked by the quota they have left when the agent asks for the best first', () =>
      Effect.gen(function* () {
        const { kernel } = yield* threeAccounts
        const lease = yield* kernel.invoke(agentExternalAccount, { ...turn, ...frozen, accounts: { ids: ['cc-one', 'cc-two'], order: 'best' } })
        assert.strictEqual(lease.account, 'cc-two')
      }),
    )

    it.effect('start with the one a person chose for the thread, wherever the agent may use it', () =>
      Effect.gen(function* () {
        const { kernel, now } = yield* threeAccounts
        const lease = (accounts: AccountSet, threadId = 't1') =>
          kernel.invoke(agentExternalAccount, { ...turn, ...frozen, threadId, accounts }).pipe(Effect.map(found => found.account))
        const goesOn: AccountSet = { ids: ['cc-one'], rest: 'any' }
        assert.strictEqual(yield* lease(goesOn), 'cc-one')
        yield* kernel.invoke(accountsUseForThread, { thread: 't1', account: 'cc-two' })
        assert.strictEqual(yield* lease(goesOn), 'cc-two', 'outside the list, which goes on with every other account')
        assert.strictEqual(yield* lease(goesOn, 't2'), 'cc-one', 'only on that thread')
        assert.strictEqual(yield* lease({ ids: ['cc-one', 'cc-two'] }), 'cc-two', 'inside a list that stops')
        assert.strictEqual(yield* lease({ ids: ['cc-one'] }), 'cc-one', 'never outside a list that stops')
        yield* reported(kernel, 'cc-two', 100, now + 30 * minute)
        assert.strictEqual(yield* lease(goesOn), 'cc-one', 'spent, the agent’s own order stands in')
      }),
    )

    it.effect('stay on the one whose cache holds the thread while it lasts, and follow the priorities again after it', () =>
      Effect.gen(function* () {
        const { kernel, now } = yield* threeAccounts
        const lease = (warmAccount: string | null, accounts?: AccountSet) =>
          kernel
            .invoke(agentExternalAccount, {
              ...turn,
              ...frozen,
              ...(warmAccount === null ? {} : { warmAccount }),
              ...(accounts === undefined ? {} : { accounts }),
            })
            .pipe(Effect.map(found => found.account))
        assert.strictEqual(yield* lease(null), 'cc-other', 'the lowest priority number first')
        assert.strictEqual(yield* lease('cc-two'), 'cc-two')
        assert.strictEqual(yield* lease(null), 'cc-other', 'the cache expired: the last account keeps no claim on the thread')
        assert.strictEqual(yield* lease('cc-two', { ids: ['cc-one', 'cc-two'] }), 'cc-two')
        assert.strictEqual(yield* lease('cc-two', { ids: ['cc-one'] }), 'cc-one', 'never outside a list that stops')
        yield* kernel.invoke(accountsUseForThread, { thread: 't1', account: 'cc-one' })
        assert.strictEqual(yield* lease('cc-two'), 'cc-one', 'a person’s choice comes first')
        yield* reported(kernel, 'cc-one', 100, now + 30 * minute)
        assert.strictEqual(yield* lease('cc-two'), 'cc-two', 'spent, the choice leaves the thread where its cache is')
        yield* reported(kernel, 'cc-two', 100, now + 30 * minute)
        assert.strictEqual(yield* lease('cc-two'), 'cc-other', 'a spent account is left, whatever its cache holds')
      }),
    )

    it.effect('are leased with why it was that one, and why the others were not', () =>
      Effect.gen(function* () {
        const { kernel, now } = yield* threeAccounts
        const pick = (asked: { readonly warmAccount?: string; readonly requiredAccount?: string; readonly accounts?: AccountSet }) =>
          kernel
            .invoke(agentExternalAccount, { ...turn, ...frozen, ...asked })
            .pipe(
              Effect.map(({ account, pick: why }) => ({ account, by: why?.by, strategy: why?.strategy, skipped: why?.skipped.map(entry => entry.account) })),
            )
        assert.deepStrictEqual(yield* pick({}), { account: 'cc-other', by: 'ranked', strategy: 'priority', skipped: [] })
        assert.deepStrictEqual(yield* pick({ warmAccount: 'cc-two' }), { account: 'cc-two', by: 'warm', strategy: null, skipped: [] })
        assert.deepStrictEqual(yield* pick({ requiredAccount: 'cc-two' }), { account: 'cc-two', by: 'named', strategy: null, skipped: [] })
        assert.deepStrictEqual(yield* pick({ accounts: { ids: ['cc-one', 'cc-two'] } }), { account: 'cc-one', by: 'ranked', strategy: 'listed', skipped: [] })
        assert.deepStrictEqual(yield* pick({ accounts: { ids: ['cc-one', 'cc-two'], order: 'best' } }), {
          account: 'cc-two',
          by: 'ranked',
          strategy: 'most-remaining',
          skipped: [],
        })
        yield* kernel.invoke(accountsUseForThread, { thread: 't1', account: 'cc-one' })
        assert.deepStrictEqual(yield* pick({ warmAccount: 'cc-two' }), { account: 'cc-one', by: 'pinned', strategy: null, skipped: [] })
        yield* reported(kernel, 'cc-one', 100, now + 30 * minute)
        assert.deepStrictEqual(yield* pick({ warmAccount: 'cc-two' }), { account: 'cc-two', by: 'warm', strategy: null, skipped: ['cc-one'] })
        assert.deepStrictEqual(yield* pick({ accounts: { ids: ['cc-one', 'cc-two'] } }), {
          account: 'cc-two',
          by: 'ranked',
          strategy: 'listed',
          skipped: ['cc-one'],
        })
        const spent = yield* kernel.invoke(agentExternalAccount, { ...turn, ...frozen })
        assert.match(spent.pick?.skipped[0]?.reason ?? '', /exhausted|spent/u, 'a spent plan is named as one')
      }),
    )

    it.effect('refuse the turn, never the CLI’s own login, when none of them exists', () =>
      Effect.gen(function* () {
        const { kernel } = yield* accountsKernel()
        const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, { ...turn, ...frozen, accounts: { ids: ['cc-gone'] } }))
        assert(refused._tag === 'ExternalAccountUnavailable')
        assert.match(refused.message, /cc-gone/)
      }),
    )

    it.effect('hold a turn that must run as one exact account to that account', () =>
      Effect.gen(function* () {
        const { kernel, now } = yield* threeAccounts
        const lease = yield* kernel.invoke(agentExternalAccount, { ...turn, ...frozen, requiredAccount: 'cc-two' })
        assert.strictEqual(lease.account, 'cc-two')
        yield* reported(kernel, 'cc-two', 100, now + 30 * minute)
        const spent = yield* Effect.flip(kernel.invoke(agentExternalAccount, { ...turn, ...frozen, requiredAccount: 'cc-two' }))
        assert(spent._tag === 'ExternalAccountUnavailable')
        const outside = yield* Effect.flip(
          kernel.invoke(agentExternalAccount, { ...turn, ...frozen, requiredAccount: 'cc-other', accounts: { ids: ['cc-one'] } }),
        )
        assert(outside._tag === 'ExternalAccountUnavailable')
      }),
    )
  })
