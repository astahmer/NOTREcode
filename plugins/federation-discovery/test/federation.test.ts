import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { startInstallation } from '@notrecode/federation/node'
import { Effect, FileSystem, Path } from 'effect'
import { discoveryPublish, discoveryRevoke, discoverySearch } from '../src/contracts.ts'
import { makeDiscoveryPlugin } from '../src/plugin.ts'

/**
 * Two independent installations (each its own sqlite file, key and loopback port). Peer search rides on federation's
 * signed channel: the asker verifies every answer itself, so a relay can carry an entry but never forge one.
 */
const pair = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-discovery-federation-' })
  return yield* Effect.all(
    [
      startInstallation({ databasePath: path.join(directory, 'a.sqlite'), plugins: [makeDiscoveryPlugin({ publish: ['agent'] })] }),
      startInstallation({ databasePath: path.join(directory, 'b.sqlite'), plugins: [makeDiscoveryPlugin({ publish: ['agent', 'compute'] })] }),
    ],
    { concurrency: 1 },
  ).pipe(Effect.map(([a, b]) => ({ a, b })))
})

describe('discovery over federation', () => {
  it.live(
    'a peer finds a signed entry by url, and a revocation there drops it from later searches',
    () =>
      Effect.gen(function* () {
        const { a, b } = yield* pair
        const published = yield* b.kernel.invoke(discoveryPublish, {
          kind: 'agent',
          name: 'reviewer',
          description: 'reviews diffs before a merge',
          ref: 'reviewer',
          tags: ['review'],
        })

        const found = yield* a.kernel.invoke(discoverySearch, { peers: [b.url] })
        assert.strictEqual(found.entries.length, 1)
        assert.strictEqual(found.entries[0]?.entry.id, published.entry.id)
        assert.strictEqual(found.entries[0]?.entry.publisher, b.did, 'the entry is signed by the publishing installation')
        assert.strictEqual(found.entries[0]?.source, b.url)
        assert.isTrue(found.entries[0]?.verified)
        assert.deepInclude(found.sources[0], { url: b.url, installation: b.did, entries: 1, rejected: 0, error: null })

        // The publisher's own index answers directly too, without a peer call.
        const local = yield* b.kernel.invoke(discoverySearch, { query: 'merge' })
        assert.strictEqual(local.entries.length, 1)
        assert.deepStrictEqual(local.sources, [])

        yield* b.kernel.invoke(discoveryRevoke, { id: published.entry.id, reason: 'retired', confirm: true })
        const gone = yield* a.kernel.invoke(discoverySearch, { peers: [b.url] })
        assert.deepStrictEqual(gone.entries, [], 'the signed revocation travels with the peer answer')

        const unmatched = yield* a.kernel.invoke(discoverySearch, { query: 'no-such-thing', peers: [b.url] })
        assert.deepStrictEqual(unmatched.entries, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'an entry published for one kind is found by kind, and peers named in config are searched',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-discovery-config-' })
        const b = yield* startInstallation({ databasePath: path.join(directory, 'b.sqlite'), plugins: [makeDiscoveryPlugin({ publish: ['compute'] })] })
        const a = yield* startInstallation({
          databasePath: path.join(directory, 'a.sqlite'),
          plugins: [makeDiscoveryPlugin({ peers: [b.url] })],
        })
        const offer = yield* b.kernel.invoke(discoveryPublish, {
          kind: 'compute',
          name: 'gpu-box',
          description: 'one idle GPU for short jobs',
          ref: 'offer-gpu',
          endpoint: 'https://gpu.example.test/offer',
          operations: ['fleet.run'],
        })
        const found = yield* a.kernel.invoke(discoverySearch, { kinds: ['compute'] })
        assert.deepStrictEqual(
          found.entries.map(entry => entry.entry.id),
          [offer.entry.id],
          'federation-discovery.peers is searched without naming it per call',
        )
        assert.strictEqual(found.entries[0]?.entry.endpoint, 'https://gpu.example.test/offer')
        const agentsOnly = yield* a.kernel.invoke(discoverySearch, { kinds: ['agent'] })
        assert.deepStrictEqual(agentsOnly.entries, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
