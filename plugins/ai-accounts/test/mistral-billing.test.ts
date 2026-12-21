import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { accountsAdd, accountsQuota, accountsRefresh, accountsStatus, noLocalProfile } from '../src/contracts.ts'
import { accountsKernel, recordingTracer, sentinel, withEnv } from './harness.ts'

const reset = '2027-01-01T00:00:00Z'
const api = { usage_percentage: 80.2, initial_budget: 25.5, currency: 'EUR', reset_at: reset, payg_enabled: false }
const vibe = { ...api, usage_percentage: 100, initial_budget: 255 }

/** Vibe's sessionless `setup/status` fixture: a profile named `oidc` is the CLI's own browser sign-in. */
const fakeVibeAppServer = { binary: process.execPath, args: [new URL('./fixtures/fake-vibe-app-server.mjs', import.meta.url).pathname] }

const fixture = (body: string, status = 200) =>
  Effect.gen(function* () {
    const calls: Array<{ readonly url: string; readonly authorized: boolean }> = []
    const httpClient = HttpClient.make(request =>
      Effect.sync(() => {
        calls.push({ url: request.url, authorized: request.headers.authorization === `Bearer ${sentinel}` })
        return HttpClientResponse.fromWeb(request, new Response(body, { status }))
      }),
    )
    const { kernel } = yield* accountsKernel({ httpClient, accounts: { vibeAppServer: fakeVibeAppServer } })
    yield* kernel.invoke(accountsAdd, { id: 'mistral', kind: 'api', provider: 'mistral', secret: 'secret:MISTRAL_KEY' })

    return { kernel, calls }
  })

const withKey = withEnv({ HOME: '/nonexistent', MISTRAL_KEY: sentinel })

describe('Mistral billing windows', () => {
  it.effect('refreshes both buckets through the explicit API-key account and only routes on API credit', () =>
    Effect.gen(function* () {
      const { kernel, calls } = yield* fixture(JSON.stringify({ api_budget: api, vibe_budget: vibe, usage_percentage: 0 }))
      const [view] = yield* kernel.invoke(accountsRefresh, {})
      assert.deepStrictEqual(calls, [{ url: 'https://api.mistral.ai/v1/billing/budget', authorized: true }])
      assert.include(view?.quota, { state: 'known', exhausted: false, reason: null })
      assert.closeTo(view?.quota?.remainingPercent ?? -1, 19.8, 0.001)
      assert.deepStrictEqual(view?.quota?.windows, [
        {
          id: 'api-credit',
          label: 'API credit',
          kind: 'monthly',
          // Each bucket names the lane it gates: only API credit funds the `mistral/*` models.
          gates: ['mistral/*'],
          usedPercent: 80.2,
          used: 20.45,
          limit: 25.5,
          currency: 'EUR',
          resetsAt: Date.parse(reset),
          windowMinutes: null,
        },
        {
          id: 'vibe-studio',
          label: 'Vibe & Studio allowance',
          kind: 'other',
          gates: ['vibe'],
          usedPercent: 100,
          used: 255,
          limit: 255,
          currency: 'EUR',
          resetsAt: Date.parse(reset),
          windowMinutes: null,
        },
      ])
    }).pipe(withKey),
  )

  it.effect('keeps API exhaustion and names the unreadable bucket in a partial response', () =>
    Effect.gen(function* () {
      const { kernel } = yield* fixture(JSON.stringify({ api_budget: { ...api, usage_percentage: 100 }, vibe_budget: { usage_percentage: 'bad' } }))
      const quota = yield* kernel.invoke(accountsQuota, { account: 'mistral' })
      assert.include(quota, { state: 'known', exhausted: true, exhaustedUntil: Date.parse(reset), remainingPercent: 0 })
      assert.deepStrictEqual(
        quota.windows.map(window => window.id),
        ['api-credit'],
      )
      assert.match(quota.reason ?? '', /Vibe & Studio.*unavailable/)
    }).pipe(withKey),
  )

  it.effect('reads a Vibe account whose profile is not on this machine as No local profile, without probing a Vibe home', () =>
    Effect.gen(function* () {
      const tracer = recordingTracer()
      const { kernel } = yield* fixture('{}')
      // An adopted DSH home that is gone since. The fixture would answer `oidc` as signed in: only a probe could make
      // this account look connected.
      const fs = yield* FileSystem.FileSystem
      const profileDir = `${yield* fs.makeTempDirectoryScoped({ prefix: 'vibe-home-' })}/oidc`
      yield* fs.makeDirectory(profileDir)
      yield* kernel.invoke(accountsAdd, { id: 'imported', kind: 'vibe', profileDir })
      yield* fs.remove(profileDir, { recursive: true })
      const status = yield* kernel.invoke(accountsStatus, { account: 'imported' }).pipe(Effect.withTracer(tracer.tracer))
      assert.include(status, { state: 'unknown', method: noLocalProfile })
      assert.match(status.detail, /accounts\.adopt/)
      assert.notInclude(
        tracer.spans.map(span => span.name),
        'vibe account probe',
        'no Vibe process runs for a profile that is not here',
      )
      const quota = yield* kernel.invoke(accountsQuota, { account: 'imported' })
      assert.include(quota, { state: 'unknown' })
    }).pipe(withKey, Effect.provide(NodeServices.layer)),
  )

  it.effect('never borrows the API key for the CLI login, or exposes a denied response or request key', () =>
    Effect.gen(function* () {
      const tracer = recordingTracer()
      const { kernel, calls } = yield* fixture(sentinel, 403)
      yield* kernel.invoke(accountsAdd, { id: 'oidc', kind: 'vibe' })
      const cli = yield* kernel.invoke(accountsQuota, { account: 'oidc' })
      // ba80be7111 reports a signed-in Vibe login with no quota read as `unreported`, after its own status check.
      assert.include(cli, { state: 'unreported' })
      assert.match(cli.reason ?? '', /cannot read Vibe & Studio or API credit/)
      assert.lengthOf(calls, 0)
      const direct = yield* kernel.invoke(accountsQuota, { account: 'mistral' }).pipe(Effect.withTracer(tracer.tracer))
      assert.include(direct, { state: 'unknown', remainingPercent: null })
      assert.deepStrictEqual(direct.windows, [])
      assert.match(direct.reason ?? '', /API credit and Vibe & Studio.*403.*console\.mistral\.ai/)
      assert.isFalse(JSON.stringify(direct).includes(sentinel))
      assert.isFalse(JSON.stringify(tracer.spans.map(span => [...span.attributes])).includes(sentinel))
    }).pipe(withKey),
  )
})
