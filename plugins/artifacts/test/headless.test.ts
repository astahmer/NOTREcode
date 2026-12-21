import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Context, Effect, Layer, Option, Redacted } from 'effect'
import { Base64 } from 'effect/encoding'
import { FetchHttpClient } from 'effect/http'
import { ArtifactStore, type ArtifactStoreShape, noLocalFile } from '../src/blob-store.ts'
import { artifactsGet, artifactsPut } from '../src/contracts.ts'
import { artifactsPlugin } from '../src/plugin.ts'
import { s3Server, testCredentials, testCrypto } from './s3-server.ts'

/** SQLite and nothing else: no `FileSystem`, no `Path`, as on a Durable Object or a Worker. */
const sqlOnly = (database: string) => SqlitePlatform.node({ filename: database })

const inline = new TextEncoder().encode('headless bytes')

describe('headless artifacts', () => {
  it.live('stores and reads inline bytes with a sqlite store and no filesystem or path service', () =>
    Effect.gen(function* () {
      const sqlite = yield* Layer.build(sqlOnly(':memory:'))
      const kernel = yield* makeKernel([artifactsPlugin({ expose: false, store: 'sqlite' })]).pipe(Effect.provideContext(sqlite))
      assert.deepStrictEqual((yield* kernel.generation).diagnostics, [])
      const stored = yield* kernel.invoke(artifactsPut, { text: 'headless bytes' })
      const read = yield* kernel.invoke(artifactsGet, { id: stored.id, include: 'text' })
      assert.strictEqual(read.text, 'headless bytes')
      const asBase64 = yield* kernel.invoke(artifactsGet, { id: stored.id, include: 'base64' })
      assert.strictEqual(asBase64.base64, Base64.encode(inline))
    }).pipe(Effect.scoped),
  )

  it.live('a store the host provides carries the bytes, so a bucket or operator store needs no filesystem either', () =>
    Effect.gen(function* () {
      const blobs = new Map<string, Uint8Array>()
      const store: ArtifactStoreShape = {
        kind: 'r2',
        write: (key, bytes) =>
          Effect.sync(() => {
            blobs.set(key, bytes)
          }),
        read: key => Effect.sync(() => Option.fromUndefinedOr(blobs.get(key))),
        has: key => Effect.sync(() => blobs.has(key)),
        remove: key =>
          Effect.sync(() => {
            blobs.delete(key)
          }),
        locate: noLocalFile,
      }
      const sqlite = yield* Layer.build(sqlOnly(':memory:'))
      const kernel = yield* makeKernel([artifactsPlugin({ expose: false, store: 'r2' })]).pipe(Effect.provideContext(Context.add(sqlite, ArtifactStore, store)))
      assert.deepStrictEqual((yield* kernel.generation).diagnostics, [])
      const stored = yield* kernel.invoke(artifactsPut, { text: 'headless bytes' })
      const read = yield* kernel.invoke(artifactsGet, { id: stored.id, include: 'text' })
      assert.strictEqual(read.text, 'headless bytes')
      assert.isTrue(blobs.size > 0, 'the host store received the bytes')
    }).pipe(Effect.scoped),
  )

  it.live('refuses a local path with a recovery hint and an unchecked hostname, still without a filesystem', () =>
    Effect.gen(function* () {
      const sqlite = yield* Layer.build(sqlOnly(':memory:'))
      const kernel = yield* makeKernel([artifactsPlugin({ expose: false, store: 'sqlite' })]).pipe(Effect.provideContext(sqlite))
      const refused = yield* Effect.flip(kernel.invoke(artifactsPut, { path: '/tmp/secret' }))
      assert.strictEqual(refused._tag, 'ArtifactRejected')
      if (refused._tag === 'ArtifactRejected') {
        assert.strictEqual(refused.reason, 'blocked-path')
        assert.include(refused.hint, 'base64')
      }
      const unchecked = yield* Effect.flip(kernel.invoke(artifactsPut, { url: 'https://unchecked.invalid/data' }))
      assert.strictEqual(unchecked._tag, 'ArtifactRejected')
      if (unchecked._tag === 'ArtifactRejected') assert.strictEqual(unchecked.reason, 'blocked-url')
    }).pipe(Effect.scoped),
  )
})

describe('headless artifacts over the R2 wire', () => {
  it.live(
    'stores and reads bytes through a real S3 endpoint with no filesystem in the environment',
    () =>
      Effect.gen(function* () {
        const server = yield* s3Server(testCredentials)
        const kernel = yield* makeKernel([
          artifactsPlugin({
            expose: false,
            store: 'r2',
            r2: { endpoint: server.endpoint, bucket: 'artifacts', accessKeyId: 'secret:R2_KEY', secretAccessKey: 'secret:R2_SECRET' },
            resolveSecret: ref => Effect.succeed(Redacted.make(ref === 'secret:R2_KEY' ? testCredentials.accessKeyId : testCredentials.secretAccessKey)),
          }),
        ]).pipe(Effect.provideContext(yield* Layer.build(sqlOnly(':memory:'))))
        assert.deepStrictEqual((yield* kernel.generation).diagnostics, [])
        const stored = yield* kernel.invoke(artifactsPut, { text: 'over the wire' })
        const read = yield* kernel.invoke(artifactsGet, { id: stored.id, include: 'base64' })
        assert.strictEqual(read.base64, Base64.encode(new TextEncoder().encode('over the wire')))
        assert.strictEqual(server.objects.size, 1, 'the object went through the r2 wire, not a local store')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, testCrypto))),
    // A real loopback socket, a WebCrypto signature and two round trips.
    15_000,
  )
})
