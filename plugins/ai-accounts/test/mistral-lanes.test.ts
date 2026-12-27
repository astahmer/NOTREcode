import { assert, describe, it } from '@effect/vitest'
import { agentExternalAccount } from '@notrecode/agent-runtime-contracts/accounts'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { ConfigProvider, Effect } from 'effect'
import { accountsAdd, accountsList, accountsMarkRefused, accountsNext, accountsSelect, accountsStatus } from '../src/contracts.ts'
import { accountsUpdate } from '../src/panel-contracts.ts'
import { accountsKernel, withEnv } from './harness.ts'

/** One Mistral subscription: its API key's account reads both budgets, and the Vibe CLI login spends the Vibe one. */

const env = { MISTRAL_KEY: 'sk-sentinel-never-print-4f1c' }

const booted = Effect.gen(function* () {
  const { kernel } = yield* accountsKernel({
    accounts: {
      vibeAppServer: { binary: process.execPath, args: [new URL('./fixtures/fake-vibe-app-server.mjs', import.meta.url).pathname] },
      probeDeadlineMs: 10_000,
      probeOnSelect: false,
    },
    // The plugins boot on the machine's own environment; only the calls see `env`.
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv())))
  yield* kernel.invoke(accountsAdd, { id: 'mistral-key', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_KEY' })

  return kernel
})

const signIn = (kernel: KernelShape) =>
  Effect.andThen(kernel.invoke(accountsAdd, { id: 'oidc', kind: 'vibe' }), kernel.invoke(accountsStatus, { account: 'oidc' }))

const ask = (over: { readonly strictQuota?: boolean; readonly requiredAccount?: string } = {}) => ({
  agent: 'vibe',
  threadId: 'mistral-lanes',
  exclude: [],
  ...over,
  ...(over.strictQuota === true ? { vibeAuth: 'oidc' as const } : {}),
})

const refusal = (kernel: KernelShape, over: Parameters<typeof ask>[0]) =>
  Effect.gen(function* () {
    const refused = yield* Effect.flip(kernel.invoke(agentExternalAccount, ask(over)))
    assert(refused._tag === 'ExternalAccountUnavailable')

    return refused
  })

const says = /Vibe is off on mistral-key/
const wayBack = /notre accounts update mistral-key --run-vibe/

describe('each lane of a Mistral account is switched off for threads on its own', () => {
  it.live('Vibe off refuses every Vibe turn and says why, also one that names its account', () =>
    Effect.gen(function* () {
      const kernel = yield* booted
      yield* signIn(kernel)
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, ask())).account, 'oidc', 'on by default')
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', runVibe: false, spendCredit: true })
      for (const strictQuota of [false, true])
        for (const named of [{}, { requiredAccount: 'oidc' }, { requiredAccount: 'mistral-key' }]) {
          const refused = yield* refusal(kernel, { strictQuota, ...named })
          assert.match(refused.message, says)
          assert.match(refused.hint, wayBack)
        }
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', runVibe: true })
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, ask())).account, 'oidc')
    }).pipe(withEnv(env)),
  )

  it.live('Vibe off also refuses the login the CLI would use without an account here', () =>
    Effect.gen(function* () {
      const kernel = yield* booted
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', runVibe: false })
      assert.match((yield* refusal(kernel, {})).message, says)
    }).pipe(withEnv(env)),
  )

  it.live('Vibe off never moves a spent subscription to API credit', () =>
    Effect.gen(function* () {
      const kernel = yield* booted
      yield* signIn(kernel)
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', runVibe: false, spendCredit: true })
      yield* kernel.invoke(accountsMarkRefused, { account: 'oidc', refusal: 'quota', message: 'You have reached your usage limit.' })
      const refused = yield* refusal(kernel, { strictQuota: true })
      assert.match(refused.message, says)
      assert.isUndefined(refused.resetAt, 'waiting for a reset would not bring the lane back')
    }).pipe(withEnv(env)),
  )

  it.live('Vibe off leaves the API credit lane to its models, and API credit off leaves Vibe', () =>
    Effect.gen(function* () {
      const kernel = yield* booted
      yield* signIn(kernel)
      const model = { kind: 'api', provider: 'mistral', model: 'mistral/m' } as const
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', runVibe: false, spendCredit: true })
      assert.strictEqual((yield* kernel.invoke(accountsSelect, model)).account.id, 'mistral-key')
      const skipped = yield* Effect.flip(kernel.invoke(accountsSelect, { kind: 'vibe' }))
      assert(skipped._tag === 'NoAccountAvailable')
      assert.match(skipped.skipped.find(entry => entry.account === 'oidc')?.reason ?? '', says)
      const preview = yield* kernel.invoke(accountsNext, {})
      assert.deepStrictEqual(
        [preview.next, ...preview.others].map(pick => pick?.account),
        ['mistral-key'],
        'a choice over every kind skips Vibe alone',
      )
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', runVibe: true, spendCredit: false })
      assert.strictEqual((yield* Effect.flip(kernel.invoke(accountsSelect, model)))._tag, 'NoAccountAvailable')
      assert.strictEqual((yield* kernel.invoke(agentExternalAccount, ask())).account, 'oidc')
    }).pipe(withEnv(env)),
  )

  it.live('one card or two changes no lane, and every setting survives a rename', () =>
    Effect.gen(function* () {
      const kernel = yield* booted
      const read = Effect.map(kernel.invoke(accountsList, { kind: 'api' }), views => views[0]?.account)
      assert.deepInclude(yield* read, { cards: 'one', runVibe: true, spendCredit: false })
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', cards: 'two', runVibe: false })
      yield* kernel.invoke(accountsUpdate, { account: 'mistral-key', displayName: 'Mistral' })
      assert.deepInclude(yield* read, { displayName: 'Mistral', cards: 'two', runVibe: false, spendCredit: false })
      assert.lengthOf(yield* kernel.invoke(accountsList, {}), 1, 'two cards are still one account')
    }),
  )

  it.live('only a Mistral API-key account has these settings', () =>
    Effect.gen(function* () {
      const kernel = yield* booted
      yield* kernel.invoke(accountsAdd, { id: 'other', kind: 'api', provider: 'anthropic', secret: 'secret:MISTRAL_KEY' })
      for (const change of [{ runVibe: false }, { cards: 'two' }] as const) {
        const failure = yield* Effect.flip(kernel.invoke(accountsUpdate, { account: 'other', ...change }))
        assert.strictEqual(failure._tag, 'InvalidAccount')
      }
    }),
  )

  it.live('an agent switches Vibe neither off nor on', () =>
    Effect.gen(function* () {
      const kernel = yield* booted
      const agent = withInvocation({ participant: { id: 'agent:helper', kind: 'agent' }, scope: {}, correlationId: 'lanes' })
      for (const runVibe of [false, true]) {
        const refused: { readonly _tag: string; readonly reason?: unknown } = yield* Effect.flip(
          kernel.invoke(accountsUpdate, { account: 'mistral-key', runVibe }).pipe(agent),
        )
        assert.strictEqual(refused._tag, 'OperationDenied')
        assert.include(String(refused.reason), `notre accounts update mistral-key --${runVibe ? '' : 'no-'}run-vibe`)
      }
    }),
  )
})
