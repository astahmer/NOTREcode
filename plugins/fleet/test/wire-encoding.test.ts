import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { Digest } from 'effect/crypto'
import { takeSnapshot } from '../src/snapshot.ts'
import { runWorker } from '../src/worker.ts'
import { live, startCluster } from './cluster.ts'
import { startWireProxy } from './wire-proxy.ts'

/**
 * Snapshot content crosses the link as bytes, not as base64 inside JSON, and the compressible part of each batch is
 * deflated: a sync of source code costs fewer bytes on the wire than the files themselves, and what lands on the worker
 * is byte for byte what was snapshotted.
 */

/** Random bytes from Web Crypto, which fills at most 64 KiB per call. */
const randomBytes = (length: number) => {
  const bytes = new Uint8Array(length)
  for (let offset = 0; offset < length; offset += 65536) crypto.getRandomValues(bytes.subarray(offset, Math.min(length, offset + 65536)))
  return bytes
}

/** Gzip through the web `CompressionStream`: content a sync must recognize as compressed already. */
const gzip = (bytes: Uint8Array<ArrayBuffer>) =>
  Effect.promise(async () => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()))

/** Source-like text: compressible, as most of a workspace is. */
const source = (index: number) =>
  Array.from({ length: 400 }, (_, line) => `export const value${index}_${line} = (input: number) => input * ${line} + ${index} // keep\n`).join('')

/** A workspace mixing what a sync meets: source, content already compressed, raw random bytes, an empty file, every byte value. */
const makeTree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-wire-' })
  yield* fs.makeDirectory(path.join(root, 'src'), { recursive: true })
  yield* fs.makeDirectory(path.join(root, 'assets'), { recursive: true })
  for (let index = 0; index < 40; index++) yield* fs.writeFileString(path.join(root, 'src', `module-${index}.ts`), source(index))
  // Gzip of random bytes: deflating it again gains nothing, so it must travel as it is.
  yield* fs.writeFile(path.join(root, 'assets', 'bundle.js.gz'), yield* gzip(randomBytes(256 * 1024)))
  yield* fs.writeFile(path.join(root, 'assets', 'noise.bin'), randomBytes(128 * 1024))
  yield* fs.writeFile(
    path.join(root, 'assets', 'bytes.bin'),
    Uint8Array.from({ length: 4096 }, (_, index) => index % 256),
  )
  yield* fs.writeFileString(path.join(root, 'empty.txt'), '')
  yield* fs.writeFileString(path.join(root, 'src', 'ünïcödé name.ts'), 'export const name = "ünïcödé"\n')

  return root
})

describe('fleet wire encoding of snapshot content', () => {
  // 20 s: one in-process worker over a loopback WebSocket behind a counting TCP proxy, a 2.5 MiB workspace.
  it.live(
    'a sync lands every blob byte-exact on the worker and costs fewer wire bytes than the content it carries',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const digest = yield* Digest.Digest
          const sha256 = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes)
          // Small batches, so the sync spans several Blobs frames and each of them is encoded on its own.
          const cluster = yield* startCluster({ workers: 0, blobBatchBytes: 512 * 1024 })
          const enrollment = cluster.join('wire-1')
          const proxy = yield* startWireProxy(enrollment.url)
          yield* Effect.forkScoped(Effect.scoped(runWorker({ ...enrollment, url: proxy.url, slots: 1 })))
          yield* cluster.coordinator.awaitWorker('wire-1')

          const root = yield* makeTree
          const snapshot = yield* takeSnapshot(root)
          const before = proxy.count.coordinatorToWorker
          const stats = yield* cluster.coordinator.syncSnapshot('wire-1', snapshot)
          const wire = proxy.count.coordinatorToWorker - before

          // Every blob is on the worker under its hash, and its bytes hash to that name.
          const blobs = path.join(enrollment.homeDirectory, 'blobs')
          const expected = [...new Set(snapshot.manifest.map(entry => entry.hash))].sort()
          const stored = (yield* fs.readDirectory(blobs)).filter(name => !name.startsWith('.')).sort()
          assert.deepStrictEqual(stored, expected, 'the worker holds exactly the snapshot blobs')
          for (const hash of stored) assert.strictEqual(yield* sha256(yield* fs.readFile(path.join(blobs, hash))), hash, `blob ${hash} round-tripped`)
          // The materialized run is the workspace, file for file.
          const run = path.join(enrollment.homeDirectory, 'runs', snapshot.id)
          for (const entry of snapshot.manifest)
            assert.strictEqual(yield* sha256(yield* fs.readFile(path.join(run, entry.path))), entry.hash, `${entry.path} materialized byte-exact`)

          const incompressible = snapshot.manifest
            .filter(entry => entry.path.startsWith('assets/') && entry.path !== 'assets/bytes.bin')
            .reduce((sum, entry) => sum + entry.size, 0)
          // Base64 inside JSON costs 4/3 of every byte; bytes plus deflate cost less than the content itself.
          assert.isBelow(wire, stats.bytes, `the sync moved ${wire} wire bytes for ${stats.bytes} bytes of content`)
          // Compressed content is not inflated: it travels as raw bytes beside the deflated source.
          assert.isBelow(wire, incompressible + (stats.bytes - incompressible) / 2, 'the source half was deflated and the rest sent as it is')
        }),
      ),
    20_000,
  )
})
