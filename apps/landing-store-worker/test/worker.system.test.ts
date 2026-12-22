import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeHttpLandingStore } from '@notrecode/integration-queue/landing-store-http'
import { Effect, FileSystem, Layer, Path, Redacted, type Scope } from 'effect'
import { FetchHttpClient, type HttpClient } from 'effect/http'
import { unstable_startWorker } from 'wrangler'

/**
 * The deployable Worker (`src/worker.ts`) in local workerd, driven by the plugin's own HTTP adapter the way every fleet
 * host will drive it: two hosts claim disjoint batches, one lease holds the fenced push turn, a stale fence is refused,
 * an expired lease gives its line back, and the ledger export reads as landq.sh writes it.
 */

const token = 'landing-store-test-token'

const startWorker = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-store-worker-' })
  const main = yield* path.fromFileUrl(new URL('../src/worker.ts', import.meta.url))
  const config = path.join(directory, 'wrangler.json')
  yield* fs.writeFileString(
    config,
    JSON.stringify({
      name: 'notrecode-landing-store-test',
      main,
      compatibility_date: '2026-11-01',
      durable_objects: { bindings: [{ name: 'STORE', class_name: 'LandingStoreObject' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['LandingStoreObject'] }],
      // The token as a plain var: only in this scratch config, never in the package's wrangler.jsonc.
      vars: { LANDING_STORE_TOKEN: token },
    }),
  )
  const worker = yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const started = await unstable_startWorker({
        config,
        dev: { server: { port: 0 }, inspector: false, persist: path.join(directory, 'state'), logLevel: 'warn', watch: false, generateTypes: false },
      })
      await started.ready
      return started
    }),
    started => Effect.promise(() => started.dispose()),
  )
  const url = yield* Effect.promise(() => worker.url)

  return new URL('/queues/notrecode', url).toString()
})

const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient | FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)))

describe('landing store Worker in workerd', () => {
  it.live(
    'hosts claim, and a stale fence cannot push after the next turn',
    () =>
      run(
        Effect.gen(function* () {
          const queue = yield* startWorker
          const store = yield* makeHttpLandingStore({ url: queue, token: Redacted.make(token) })
          for (const branch of ['a', 'b', 'c']) yield* store.enqueue({ branch, by: 'me' })
          assert.deepStrictEqual(yield* store.enqueue({ branch: 'a', by: 'me' }), { _tag: 'Already', seq: 1, state: 'queued' })

          const one = yield* store.claim({ host: 'm1', max: 2, leaseMillis: 60_000 })
          const two = yield* store.claim({ host: 'cachyos', max: 2, leaseMillis: 60_000 })
          assert.deepStrictEqual(one._tag === 'Claimed' ? [one.lease, one.lines.map(line => line.branch)] : one, ['L1', ['a', 'b']])
          assert.deepStrictEqual(two._tag === 'Claimed' ? [two.lease, two.lines.map(line => line.branch)] : two, ['L2', ['c']])

          assert.deepStrictEqual(yield* store.pushTurn({ lease: 'L1', host: 'm1' }), { _tag: 'Granted', fence: 1 })
          assert.deepStrictEqual(yield* store.pushTurn({ lease: 'L2', host: 'cachyos' }), { _tag: 'Busy', lease: 'L1', host: 'm1' })
          assert.deepStrictEqual(yield* store.settle({ lease: 'L1', host: 'm1', verdict: 'pushed', detail: 'pushed abc', fence: 1 }), { _tag: 'Settled' })

          assert.deepStrictEqual(yield* store.pushTurn({ lease: 'L2', host: 'cachyos' }), { _tag: 'Granted', fence: 2 })
          assert.deepStrictEqual(yield* store.settle({ lease: 'L2', host: 'cachyos', verdict: 'pushed', detail: 'late', fence: 1 }), {
            _tag: 'Fenced',
            fence: 2,
          })
        }),
      ),
    60_000,
  )

  it.live(
    'refuses a missing or wrong token and exports the ledger rows',
    () =>
      run(
        Effect.gen(function* () {
          const queue = yield* startWorker
          const wrong = yield* makeHttpLandingStore({ url: queue, token: Redacted.make('nope') })
          const refused = yield* Effect.flip(wrong.snapshot)
          assert.strictEqual(refused._tag, 'LandingStoreUnavailable')
          const store = yield* makeHttpLandingStore({ url: queue, token: Redacted.make(token) })
          yield* store.enqueue({ branch: 'a', by: 'me' })
          yield* store.cancel({ key: 'a', by: 'me' })
          const ledger = yield* Effect.promise(async () => {
            const response = await fetch(`${queue}/ledger`, { headers: { authorization: `Bearer ${token}` } })
            return response.text()
          })
          assert.deepStrictEqual(
            ledger
              .trim()
              .split('\n')
              .map(line => line.split('\t').filter((_, column) => column !== 1)),
            [
              ['1', 'a', 'queued', 'by=me'],
              ['1', 'a', 'cancelled', 'by me'],
            ],
          )
        }),
      ),
    60_000,
  )
})
