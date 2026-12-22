import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Option, Redacted } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { makeHttpLandingStore } from '../src/landing-store-http.ts'
import { answerCommand, type StoreCell } from '../src/landing-store-wire.ts'

/**
 * The HTTP adapter against the wire handler a Durable Object mounts, in process: every command crosses JSON both ways,
 * the server's clock alone decides expiry, and a host whose lease ran out is fenced off the push.
 */
const server = () => {
  const clock = { now: 0 }
  const stored = { state: Option.none<string>() }
  const cell: StoreCell = {
    load: () => Option.getOrUndefined(stored.state),
    save: input => {
      stored.state = Option.some(input.state)
    },
  }
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    if (request.headers.get('authorization') !== 'Bearer secret') return new Response('{}', { status: 401 })
    const answer = answerCommand({ cell, now: clock.now, body: await request.text() })
    return new Response(answer.body, { status: answer.status })
  }

  return { clock, layer: FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))) }
}

describe('landing store (HTTP)', () => {
  it.effect('claims, fences and expires on the server clock', () => {
    const remote = server()
    return Effect.gen(function* () {
      const store = yield* makeHttpLandingStore({ url: 'http://store.test/queues/q', token: Redacted.make('secret') })
      for (const branch of ['a', 'b']) yield* store.enqueue({ branch, by: 'me' })
      const one = yield* store.claim({ host: 'm1', max: 1, leaseMillis: 1_000 })
      assert.deepStrictEqual(one._tag === 'Claimed' ? [one.lease, one.expiresAt] : one, ['L1', 1_000])
      assert.deepStrictEqual(yield* store.pushTurn({ lease: 'L1', host: 'm1' }), { _tag: 'Granted', fence: 1 })
      remote.clock.now = 1_001
      const two = yield* store.claim({ host: 'cachyos', max: 2, leaseMillis: 1_000, seqs: [2, 1] })
      assert.deepStrictEqual(two._tag === 'Claimed' ? two.lines.map(line => line.branch) : two, ['a', 'b'])
      assert.deepStrictEqual(yield* store.settle({ lease: 'L1', host: 'm1', verdict: 'pushed', detail: 'late', fence: 1 }), { _tag: 'Lost' })
      assert.deepStrictEqual(yield* store.pushTurn({ lease: 'L2', host: 'cachyos' }), { _tag: 'Granted', fence: 2 })
      const snapshot = yield* store.snapshot
      assert.deepStrictEqual(
        snapshot.leases.map(lease => [lease.id, lease.host, lease.seqs]),
        [['L2', 'cachyos', [1, 2]]],
      )
    }).pipe(Effect.provide(remote.layer))
  })

  it.effect('a wrong token is a typed LandingStoreUnavailable naming the token', () => {
    const remote = server()
    return Effect.gen(function* () {
      const store = yield* makeHttpLandingStore({ url: 'http://store.test/queues/q', token: Redacted.make('wrong') })
      const error = yield* Effect.flip(store.snapshot)
      assert.strictEqual(error._tag, 'LandingStoreUnavailable')
      assert.include(error.hint, 'LANDING_STORE_TOKEN')
    }).pipe(Effect.provide(remote.layer))
  })
})
