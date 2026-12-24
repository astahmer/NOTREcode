import { assert, describe, it } from '@effect/vitest'
import { agentExternalAccount, agentExternalAccountFailed } from '@notrecode/agent-runtime-contracts/accounts'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import type { AccountSet } from '@notrecode/runtime-contracts/account-choice'
import { ConfigProvider, Effect } from 'effect'
import { accountsAdd, accountsDisable, accountsList, accountsMarkRefused, accountsStatus } from '../src/contracts.ts'
import { accountsUpdate } from '../src/panel-contracts.ts'
import { accountsKernel, withEnv } from './harness.ts'

/** Never a real key: the lease carries the reference, and nothing here resolves it into an output. */
const env = { MISTRAL_KEY: 'sk-sentinel-never-print-4f1c' }

const booted = () =>
  accountsKernel({
    accounts: {
      vibeAppServer: { binary: process.execPath, args: [new URL('./fixtures/fake-vibe-app-server.mjs', import.meta.url).pathname] },
      probeDeadlineMs: 10_000,
      probeOnSelect: false,
    },
    // The plugins boot on the machine's own environment; only the calls see `env`.
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv())))

const ask = (
  over: { readonly exclude?: ReadonlyArray<string>; readonly strictQuota?: boolean; readonly requiredAccount?: string; readonly accounts?: AccountSet } = {},
) => ({
  agent: 'vibe',
  threadId: 'vibe-credit',
  exclude: [],
  ...over,
  ...(over.strictQuota === true ? { vibeAuth: 'oidc' as const } : {}),
})

const subscription = (kernel: KernelShape) =>
  Effect.andThen(kernel.invoke(accountsAdd, { id: 'oidc', kind: 'vibe' }), kernel.invoke(accountsStatus, { account: 'oidc' }))

const key = (kernel: KernelShape, id = 'mistral-key') => kernel.invoke(accountsAdd, { id, kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_KEY' })

/** What a turn records once the CLI says the allowance is used up. */
const spend = (kernel: KernelShape) => kernel.invoke(accountsMarkRefused, { account: 'oidc', refusal: 'quota', message: 'You have reached your usage limit.' })

describe('a Vibe turn pays with the subscription first, then with API credit', () => {
  it.live('takes the subscription while it is usable, whatever the API-key account’s priority', () =>
    Effect.gen(function* () {
      const { kernel, profilesRoot } = yield* booted()
      yield* kernel.invoke(accountsAdd, { id: 'mistral-key', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_KEY', priority: -10 })
      yield* subscription(kernel)
      const lease = yield* kernel.invoke(agentExternalAccount, ask())
      assert.strictEqual(lease.account, 'oidc')
      assert.deepStrictEqual(lease.environment, { VIBE_HOME: `${profilesRoot}/vibe/oidc` })
    }).pipe(withEnv(env)),
  )

  it.live('a spent subscription falls back to the API-key account, in a home of its own and with the reference only', () =>
    Effect.gen(function* () {
      const { kernel, profilesRoot } = yield* booted()
      yield* subscription(kernel)
      yield* key(kernel)
      const answer = yield* kernel.invoke(agentExternalAccountFailed, {
        agent: 'vibe',
        threadId: 'vibe-credit',
        account: 'oidc',
        reason: 'quota',
        message: 'You have reached your usage limit.',
      })
      assert.isTrue(answer.retry)
      const expected = {
        VIBE_HOME: `${profilesRoot}/api/mistral-key`,
        VIBE_AUTH_MECHANISM: 'api_key',
        VIBE_CLI_OIDC_ENABLED: null,
        MISTRAL_API_KEY: 'secret:MISTRAL_KEY',
      }
      // The same turn, which already tried the subscription, then the next one, which finds it spent.
      for (const exclude of [['oidc'], []]) {
        const lease = yield* kernel.invoke(agentExternalAccount, ask({ exclude }))
        assert.strictEqual(lease.account, 'mistral-key')
        assert.deepStrictEqual(lease.environment, expected)
      }
    }).pipe(withEnv(env)),
  )

  it.live('a strict turn falls back too, and leases that account again when it asks for it by id', () =>
    Effect.gen(function* () {
      const { kernel } = yield* booted()
      yield* subscription(kernel)
      yield* key(kernel)
      yield* spend(kernel)
      const admitted = yield* kernel.invoke(agentExternalAccount, ask({ strictQuota: true }))
      assert.strictEqual(admitted.account, 'mistral-key')
      const again = yield* kernel.invoke(agentExternalAccount, ask({ strictQuota: true, requiredAccount: 'mistral-key' }))
      assert.deepStrictEqual(again, admitted)
    }).pipe(withEnv(env)),
  )

  it.live('a turn without strict quota leases that account again by id, as a warm session does', () =>
    Effect.gen(function* () {
      const { kernel } = yield* booted()
      yield* subscription(kernel)
      yield* key(kernel)
      yield* spend(kernel)
      const first = yield* kernel.invoke(agentExternalAccount, ask())
      assert.strictEqual(first.account, 'mistral-key')
      assert.deepStrictEqual(yield* kernel.invoke(agentExternalAccount, ask({ requiredAccount: 'mistral-key' })), first)
    }).pipe(withEnv(env)),
  )

  for (const strictQuota of [false, true])
    it.live(`an agent bound to named accounts reaches API credit only when it may use any other account (strict quota: ${strictQuota})`, () =>
      Effect.gen(function* () {
        const { kernel } = yield* booted()
        yield* subscription(kernel)
        yield* key(kernel)
        yield* spend(kernel)
        const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, ask({ strictQuota, accounts: { ids: ['oidc'], rest: 'stop' } })))
        assert(refused._tag === 'ExternalAccountUnavailable')
        assert.notInclude(refused.message, 'mistral-key', 'a key the agent does not name is no candidate')
        const lease = yield* kernel.invoke(agentExternalAccount, ask({ strictQuota, accounts: { ids: ['oidc'], rest: 'any' } }))
        assert.strictEqual(lease.account, 'mistral-key')
        yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', spendCredit: false })
        const off = yield* Effect.flip(kernel.invoke(agentExternalAccount, ask({ strictQuota, accounts: { ids: ['oidc'], rest: 'any' } })))
        assert.match(off.message, /mistral-key \(API credit is off/)
      }).pipe(withEnv(env)),
    )

  it.live('a turn bound to the spent subscription is refused with its reset, never moved to API credit', () =>
    Effect.gen(function* () {
      const { kernel } = yield* booted()
      yield* subscription(kernel)
      yield* key(kernel)
      yield* spend(kernel)
      const failure = yield* Effect.flip(kernel.invoke(agentExternalAccount, ask({ strictQuota: true, requiredAccount: 'oidc' })))
      assert(failure._tag === 'ExternalAccountUnavailable')
      assert.isDefined(failure.resetAt)
    }).pipe(withEnv(env)),
  )

  it.live('a signed-out subscription is a sign-in to do, not a reason to bill API credit', () =>
    Effect.gen(function* () {
      const { kernel } = yield* booted()
      yield* subscription(kernel)
      yield* key(kernel)
      yield* kernel.invoke(accountsMarkRefused, { account: 'oidc', refusal: 'auth', message: 'session expired' })
      const failure = yield* Effect.flip(kernel.invoke(agentExternalAccount, ask({ exclude: ['oidc'] })))
      assert(failure._tag === 'ExternalAccountUnavailable')
      assert.match(failure.message, /oidc/)
      assert.notInclude(failure.message, 'mistral-key')
    }).pipe(withEnv(env)),
  )

  it.live('with no Vibe account the CLI keeps its own login: an API-key account alone is never billed for it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* booted()
      yield* key(kernel)
      assert.deepStrictEqual(yield* kernel.invoke(agentExternalAccount, ask()), { account: null, environment: {} })
    }).pipe(withEnv(env)),
  )

  it.live('API credit turned off refuses the fallback, keeps the subscription’s reset and names the switch', () =>
    Effect.gen(function* () {
      const { kernel } = yield* booted()
      yield* subscription(kernel)
      yield* key(kernel)
      const off = yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', spendCredit: false })
      assert.strictEqual(off.spendCredit, false)
      assert.isTrue(off.enabled, 'the account stays enabled, so its budgets are still read')
      yield* spend(kernel)
      const plain = yield* Effect.flip(kernel.invoke(agentExternalAccount, ask()))
      assert(plain._tag === 'ExternalAccountUnavailable')
      assert.match(plain.message, /oidc \(quota exhausted.*mistral-key \(API credit is off/)
      const strict = yield* Effect.flip(kernel.invoke(agentExternalAccount, ask({ strictQuota: true })))
      assert(strict._tag === 'ExternalAccountUnavailable')
      assert.isDefined(strict.resetAt, 'a strict turn still waits for the subscription')
      const on = yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', spendCredit: true })
      assert.isUndefined(on.spendCredit, 'on is the default, stored as nothing')
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, ask())).account, 'mistral-key')
    }).pipe(withEnv(env)),
  )

  it.live('skips a disabled key, a key limited to named models and a spent key', () =>
    Effect.gen(function* () {
      const { kernel } = yield* booted()
      yield* subscription(kernel)
      yield* spend(kernel)
      yield* key(kernel, 'key-off')
      yield* kernel.invoke(accountsDisable, { account: 'key-off' })
      yield* key(kernel, 'key-limited')
      yield* kernel.invoke(accountsUpdate, { account: 'key-limited', models: ['mistral/codestral-latest'] })
      yield* key(kernel, 'key-spent')
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-spent', refusal: 'quota', message: 'insufficient credit' })
      const failure = yield* Effect.flip(kernel.invoke(agentExternalAccount, ask()))
      assert(failure._tag === 'ExternalAccountUnavailable')
      assert.match(failure.message, /key-limited \(allows only mistral\/codestral-latest/)
      assert.match(failure.message, /key-off \(disabled.*key-spent \(quota exhausted/)
      yield* key(kernel, 'key-ok')
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, ask())).account, 'key-ok')
    }).pipe(withEnv(env)),
  )
})

describe('the API-credit switch', () => {
  it.live('exists only on a Mistral API-key account, and survives a rename', () =>
    Effect.gen(function* () {
      const { kernel } = yield* booted()
      yield* key(kernel)
      yield* kernel.invoke(accountsAdd, { id: 'other', kind: 'api', provider: 'anthropic', secret: 'secret:MISTRAL_KEY' })
      yield* kernel.invoke(accountsAdd, { id: 'oidc', kind: 'vibe' })
      for (const account of ['other', 'oidc']) {
        const failure = yield* Effect.flip(kernel.invoke(accountsUpdate, { account, spendCredit: false }))
        assert(failure._tag === 'InvalidAccount')
        assert.match(failure.hint, /accounts\.disable/)
      }
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', spendCredit: false })
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', displayName: 'Mistral API' })
      const stored = (yield* kernel.invoke(accountsList, {})).find(view => view.account.id === 'mistral-key')
      assert.deepInclude(stored?.account, { displayName: 'Mistral API', spendCredit: false })
    }).pipe(withEnv(env)),
  )
})
