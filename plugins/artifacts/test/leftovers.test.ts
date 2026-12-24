import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { leftoversPlugin } from '@notrecode/leftovers'
import { leftoversList, leftoversRemove } from '@notrecode/leftovers/contracts'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { artifactsGet, artifactsList, artifactsPut } from '../src/contracts.ts'
import { artifactsPlugin } from '../src/index.ts'
import { pngBase64 } from './harness.ts'

/** A scratch database, since the SQLite blob store keeps the bytes in it; the scope removes it. */
const database = Layer.unwrap(
  Effect.map(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      return path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-leftovers-artifacts-' }), 'artifacts.db')
    }).pipe(Effect.provide(NodeServices.layer)),
    filename => SqlitePlatform.node({ filename }),
  ),
)

describe('leftovers kind artifact', () => {
  it.effect(
    'lists and deletes only unpinned artifacts past their expiry, and refuses an id that is not a current leftover',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([artifactsPlugin({ expose: false }), leftoversPlugin({ kinds: ['artifact'] })])
        const expiring = yield* kernel.invoke(artifactsPut, { text: 'expires in a second', ttlSeconds: 1 })
        const pinned = yield* kernel.invoke(artifactsPut, { text: 'kept forever', pinned: true })
        assert.isFalse(expiring.pinned)
        assert.isNull(pinned.expiresAt, 'a pinned artifact never expires')

        // Nothing expired yet: the artifact's own expiry is the grace period.
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['artifact'] })).items, [])

        yield* TestClock.adjust('2 seconds')
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['artifact'] })
        assert.deepStrictEqual(listed.kinds, [{ kind: 'artifact', state: 'ok', count: 1, message: null }])
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.id, entry.removable, entry.blocker]),
          [[`artifact:${expiring.id}`, true, null]],
        )
        // An artifact knows its own bytes, so its row and the Remove receipt name a real size instead of `?`.
        assert.strictEqual(listed.items[0]?.sizeBytes, expiring.size)

        const removed = yield* kernel.invoke(leftoversRemove, {
          ids: [`artifact:${expiring.id}`, `artifact:${pinned.id}`],
          confirm: true,
        })
        assert.deepStrictEqual(removed.outcomes, [
          { id: `artifact:${expiring.id}`, removed: true, message: 'Deleted.' },
          { id: `artifact:${pinned.id}`, removed: false, message: 'Not a current leftover: run leftovers.list again.' },
        ])

        const left = yield* kernel.invoke(artifactsList, {})
        assert.deepStrictEqual(
          left.artifacts.map(artifact => artifact.id),
          [pinned.id],
          'the pinned artifact was not touched',
        )
        assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: pinned.id })).artifact.id, pinned.id)
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    // It boots a SQLite store and migrates two tables.
    15_000,
  )

  it.effect(
    'lists an expired picture as kept, and removing it as a leftover deletes nothing',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([artifactsPlugin({ expose: false }), leftoversPlugin({ kinds: ['artifact'] })])
        const picture = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'after.png', ttlSeconds: 1 })
        yield* TestClock.adjust('2 seconds')

        const [listed] = (yield* kernel.invoke(leftoversList, { kinds: ['artifact'] })).items
        assert.deepStrictEqual([listed?.id, listed?.removable, listed?.pictures, listed?.reasons], [`artifact:${picture.id}`, false, 1, ['pictures']])
        assert.include(listed?.blocker ?? '', `notre artifacts remove ${picture.id}`, 'it says how a person deletes it once they saw it')

        const removed = yield* kernel.invoke(leftoversRemove, { ids: [`artifact:${picture.id}`], confirm: true })
        assert.deepStrictEqual(removed.outcomes, [{ id: `artifact:${picture.id}`, removed: false, message: listed?.blocker ?? '' }])
        assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: picture.id, include: 'base64' })).base64, pngBase64)
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    // It boots a SQLite store and migrates two tables.
    15_000,
  )

  it.effect(
    'never lists an artifact a holder keeps, though it has no lifetime of its own',
    () =>
      Effect.gen(function* () {
        const kernel = yield* makeKernel([artifactsPlugin({ expose: false }), leftoversPlugin({ kinds: ['artifact'] })])
        const held = yield* kernel.invoke(artifactsPut, { text: "a run's recorded prompt", holder: 'run:r1' })
        const unheld = yield* kernel.invoke(artifactsPut, { text: 'expires in a second', ttlSeconds: 1 })
        yield* TestClock.adjust('2 seconds')

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['artifact'] })
        assert.deepStrictEqual(
          listed.items.map(entry => entry.id),
          [`artifact:${unheld.id}`],
          'the held artifact is past its own expiry, yet its holder keeps it, as artifacts.prune does',
        )
        const removed = yield* kernel.invoke(leftoversRemove, { ids: [`artifact:${held.id}`], confirm: true })
        assert.deepStrictEqual(removed.outcomes, [{ id: `artifact:${held.id}`, removed: false, message: 'Not a current leftover: run leftovers.list again.' }])
        assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: held.id })).artifact.id, held.id)
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
    // It boots a SQLite store and migrates two tables.
    15_000,
  )
})
