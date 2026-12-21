import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { accountsAdd, accountsQuota, accountsSelect } from '../src/contracts.ts'
import { accountsKernel, sentinel, withEnv } from './harness.ts'

/**
 * The owner's Mistral 1 account (2026-12-20): API credit spent, the Vibe & Studio allowance still nearly whole. Mistral
 * bills two lanes on one account, and spending one says nothing about the other (models/README.md: `mistral/*` is the
 * API-credit lane, the Vibe lane belongs to the CLI login).
 */
const reset = '2027-01-01T00:00:00Z'
const api = { usage_percentage: 100, initial_budget: 25.5, currency: 'EUR', reset_at: reset, payg_enabled: false }
const vibe = { usage_percentage: 29.604823621333335, initial_budget: 255, currency: 'EUR', reset_at: reset }

/** Mistral's own billing reply, as the endpoint answers it: both buckets, in its wire shape. */
const billing = (body: Record<string, Record<string, number | string | boolean>>) =>
  accountsKernel({
    httpClient: HttpClient.make(request => Effect.sync(() => HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status: 200 })))),
    accounts: { probeOnSelect: false },
  })

const withKey = withEnv({ HOME: '/nonexistent', MISTRAL_KEY: sentinel })

describe('a quota window gates the routes it declares', () => {
  it.effect('limits a Mistral account for the API lane alone while its Vibe allowance has headroom', () =>
    Effect.gen(function* () {
      const { kernel } = yield* billing({ api_budget: api, vibe_budget: vibe })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-1', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_KEY' })
      const quota = yield* kernel.invoke(accountsQuota, { account: 'mistral-1' })

      // Each window names the lane it gates: API credit the `mistral/*` models, the allowance the Vibe lane.
      assert.deepStrictEqual(
        quota.windows.map(window => [window.id, window.gates]),
        [
          ['api-credit', ['mistral/*']],
          ['vibe-studio', ['vibe']],
        ],
      )
      // Spent for `mistral/*` and nowhere else: the reading is not an account-wide verdict.
      assert.isFalse(quota.exhausted, 'the Vibe allowance still has headroom, so the account is not spent everywhere')
      assert.deepStrictEqual(quota.limitedRoutes, ['mistral/*'])
      // The API lane is refused, and the refusal names the window that spent it.
      const refused = yield* Effect.result(kernel.invoke(accountsSelect, { kind: 'api', provider: 'mistral', model: 'mistral/mistral-large-latest' }))
      assert.strictEqual(refused._tag, 'Failure')
      const reason = refused._tag === 'Failure' && 'skipped' in refused.failure ? (refused.failure.skipped[0]?.reason ?? '') : ''
      assert.match(reason, /quota exhausted for mistral\/\*/u)
      assert.match(reason, /API credit/u)
    }).pipe(withKey, Effect.provide(NodeServices.layer)),
  )

  it.effect('leaves the Vibe lane routing while the API lane is spent', () =>
    Effect.gen(function* () {
      const { kernel } = yield* billing({ api_budget: api, vibe_budget: vibe })
      yield* kernel.invoke(accountsAdd, { id: 'mistral-1', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_KEY' })
      yield* kernel.invoke(accountsAdd, { id: 'vibe-cli-1', kind: 'vibe' })
      yield* kernel.invoke(accountsQuota, { account: 'mistral-1' })

      const picked = yield* kernel.invoke(accountsSelect, { kind: 'vibe' })
      assert.strictEqual(picked.account.id, 'vibe-cli-1')
    }).pipe(withKey, Effect.provide(NodeServices.layer)),
  )
})
