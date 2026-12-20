import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { KeyIdentities } from '@notrecode/federation'
import { startInstallation } from '@notrecode/federation/node'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Context, Effect, FileSystem, Layer, Option, Path } from 'effect'
import { SecureRandom, Signature } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import { DiscoveryRefused, discoveryList, discoveryPeerSearch, discoveryPublish, discoveryRevoke, discoverySearch } from '../src/contracts.ts'
import { verifySignedEntry, verifySignedRevocation } from '../src/verify.ts'
import { makeDiscoveryPlugin } from '../src/plugin.ts'

const cryptoLayer = KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provideMerge(SecureRandom.layerWebCrypto))

/** One real installation (its own sqlite file, key and port) with discovery configured as the test asks. */
const withDiscovery = <A, E>(
  options: Parameters<typeof makeDiscoveryPlugin>[0],
  use: (installation: Effect.Success<ReturnType<typeof startInstallation>>) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-discovery-' })
    const installation = yield* startInstallation({ databasePath: path.join(directory, 'discovery.sqlite'), plugins: [makeDiscoveryPlugin(options)] })
    return yield* use(installation)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const keysOf = Effect.gen(function* () {
  return yield* KeyIdentities.pipe(Effect.provide(cryptoLayer))
})

describe('public discovery', () => {
  it.live(
    'nothing is published without the per-kind opt-in',
    () =>
      withDiscovery({}, installation =>
        Effect.gen(function* () {
          const refused = yield* installation.kernel
            .invoke(discoveryPublish, { kind: 'agent', name: 'reviewer', ref: 'reviewer' })
            .pipe(Effect.catchTag('DiscoveryRefused', error => Effect.succeed(error)))
          assert.instanceOf(refused, DiscoveryRefused)
          assert.include(refused.hint, 'federation-discovery.publish')
          const listed = yield* installation.kernel.invoke(discoveryList, {})
          assert.deepStrictEqual(listed.entries, [])
        }),
      ),
    20_000,
  )

  it.live(
    'an opted-in entry is signed, verifies, expires on its TTL, and a tampered copy is rejected',
    () =>
      withDiscovery({ publish: ['agent'], ttlSeconds: 60 }, installation =>
        Effect.gen(function* () {
          const keys = yield* keysOf
          const signed = yield* installation.kernel.invoke(discoveryPublish, { kind: 'agent', name: 'reviewer', description: 'reviews diffs', ref: 'reviewer' })
          const verified = yield* verifySignedEntry(signed, { identities: keys, now: signed.entry.createdAt })
          assert.isTrue(Option.isSome(verified), 'the publisher signature verifies')
          const expired = yield* verifySignedEntry(signed, { identities: keys, now: signed.entry.expiresAt })
          assert.isTrue(Option.isNone(expired), 'an entry at its expiresAt is no longer usable')
          const tampered = { entry: { ...signed.entry, description: 'someone else wrote this' }, signature: signed.signature }
          const forged = yield* verifySignedEntry(tampered, { identities: keys, now: signed.entry.createdAt })
          assert.isTrue(Option.isNone(forged), 'a changed body no longer matches the signature')

          const listed = yield* installation.kernel.invoke(discoveryList, { kind: 'agent' })
          assert.deepInclude(listed.entries[0], { verified: true, source: 'local', revokedAt: null })
          const found = yield* installation.kernel.invoke(discoverySearch, { query: 'reviews' })
          assert.strictEqual(found.entries.length, 1)
          assert.strictEqual(found.entries[0]?.entry.id, signed.entry.id)
        }),
      ),
    20_000,
  )

  it.live(
    'a revocation is signed, hides the entry from every search and stays visible on the local list',
    () =>
      withDiscovery({ publish: ['agent'] }, installation =>
        Effect.gen(function* () {
          const keys = yield* keysOf
          const signed = yield* installation.kernel.invoke(discoveryPublish, { kind: 'agent', name: 'reviewer', ref: 'reviewer' })
          const unconfirmed = yield* installation.kernel
            .invoke(discoveryRevoke, { id: signed.entry.id })
            .pipe(Effect.catchTag('DiscoveryRefused', error => Effect.succeed(error)))
          assert.instanceOf(unconfirmed, DiscoveryRefused, 'a revocation needs the explicit opt-in')
          const revocation = yield* installation.kernel.invoke(discoveryRevoke, { id: signed.entry.id, reason: 'retired', confirm: true })
          assert.strictEqual(revocation.revocation.publisher, signed.entry.publisher)
          const verified = yield* verifySignedRevocation(revocation, { identities: keys, now: revocation.revocation.revokedAt })
          assert.isTrue(Option.isSome(verified))

          const search = yield* installation.kernel.invoke(discoverySearch, {})
          assert.deepStrictEqual(search.entries, [])
          const served = yield* installation.kernel.invoke(discoveryPeerSearch, {})
          assert.deepStrictEqual(served.entries, [])
          assert.strictEqual(served.revocations.length, 1)
          const all = yield* installation.kernel.invoke(discoveryList, { includeRevoked: true })
          assert.strictEqual(all.entries.length, 1)
          assert.notStrictEqual(all.entries[0]?.revokedAt, null)
        }),
      ),
    20_000,
  )

  it.live(
    'a tampered row in the local index is shown as unverified and never reaches a search result',
    () =>
      withDiscovery({ publish: ['pack'] }, installation =>
        Effect.gen(function* () {
          const signed = yield* installation.kernel.invoke(discoveryPublish, { kind: 'pack', name: 'design-pack', ref: 'design-pack' })
          yield* Effect.scoped(
            Effect.gen(function* () {
              const context = yield* Layer.build(SqlitePlatform.node({ filename: installation.databasePath }))
              const sql = Context.get(context, SqlClient.SqlClient)
              const tampered = JSON.stringify({ ...signed, entry: { ...signed.entry, description: 'not what was signed' } })
              yield* sql`UPDATE discovery_entries SET entry = ${tampered} WHERE id = ${signed.entry.id}`.pipe(Effect.asVoid)
            }),
          )
          const listed = yield* installation.kernel.invoke(discoveryList, {})
          assert.isFalse(listed.entries[0]?.verified, 'the signature no longer matches the row')
          const search = yield* installation.kernel.invoke(discoverySearch, {})
          assert.deepStrictEqual(search.entries, [], 'an unverified entry is never served')
        }),
      ),
    20_000,
  )
})
