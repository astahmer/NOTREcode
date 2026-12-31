import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { Digest } from 'effect/crypto'
import { makeMoveCleanup } from '../src/move-cleanup.ts'
import { pruneWorkerCache } from '../src/worker-cache.ts'
import { platformLayer } from './cluster.ts'

/** A worker home with one run directory: a picture the coordinator sent, one the run drew, a page it wrote, and a text file. */
const makeHome = Effect.fn('kept pictures fixture')(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kept-pictures-' })
  const blobDirectory = path.join(home, 'blobs')
  const runDirectory = path.join(home, 'runs')
  const run = path.join(runDirectory, 'snapshot-a')
  const fill = Effect.gen(function* () {
    yield* fs.makeDirectory(path.join(run, 'shots'), { recursive: true })
    yield* fs.writeFileString(path.join(run, 'shots', 'sent.png'), 'sent')
    yield* fs.writeFileString(path.join(run, 'notes.txt'), 'notes')
  })
  yield* fill
  yield* fs.makeDirectory(blobDirectory)
  yield* fs.writeFileString(path.join(blobDirectory, yield* digest.digestHex(Digest.sha256, new TextEncoder().encode('sent'))), 'sent')
  const draw = (content: string) => fs.writeFileString(path.join(run, 'shots', 'drawn.png'), content)
  yield* draw('drawn')
  yield* fs.writeFileString(path.join(run, 'review.html'), '<p>review</p>')
  const kept = path.join(home, 'kept-pictures', 'runs', 'snapshot-a')
  const shots = path.join(home, 'kept-pictures', 'runs', 'snapshot-a', 'shots')

  return { fs, path, home, blobDirectory, runDirectory, run, fill, draw, kept, shots }
})

describe('pictures and pages a run made on a worker', () => {
  it.effect('the clean-up after a crash moves them aside, and leaves the ones the coordinator sent to go', () =>
    Effect.gen(function* () {
      const { fs, path, home, blobDirectory, run, fill, draw, kept, shots } = yield* makeHome()
      const cleanup = yield* makeMoveCleanup({ fs, path, homeDirectory: home, blobDirectory, worker: 'worker-1' })
      const crashed = { kind: 'root', key: 'runs/snapshot-a', title: 'a run', path: run, epoch: 'worker-1:0' } as const
      yield* cleanup.acquire(crashed)
      const report = yield* cleanup.reconcile()
      assert.deepStrictEqual(
        [report.state, ...report.receipts.map(receipt => receipt.message)],
        ['drained', `Deleted; 1 picture and 1 page it made kept in ${home}/kept-pictures.`],
      )
      assert.isFalse(yield* fs.exists(run))
      assert.deepStrictEqual(yield* fs.readDirectory(shots), ['drawn.png'])
      assert.strictEqual(yield* fs.readFileString(path.join(kept, 'review.html')), '<p>review</p>')

      // The same snapshot crashes again with another picture under the same name: neither replaces the other.
      yield* fill
      yield* draw('drawn again')
      yield* cleanup.acquire(crashed)
      yield* cleanup.reconcile()
      const contents = yield* Effect.forEach(yield* fs.readDirectory(shots), name => fs.readFileString(path.join(shots, name)))
      assert.deepStrictEqual(contents.toSorted(), ['drawn', 'drawn again'])
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  )

  it.effect('the cache pass moves them aside before it deletes an old run directory', () =>
    Effect.gen(function* () {
      const { fs, path, blobDirectory, runDirectory, run, kept, shots } = yield* makeHome()
      const report = yield* pruneWorkerCache({ blobDirectory, runDirectory, limits: { maxBytes: 1_000, maxRuns: 0 } })
      assert.strictEqual(report.runsRemoved, 1)
      assert.isFalse(yield* fs.exists(run))
      assert.deepStrictEqual(yield* fs.readDirectory(shots), ['drawn.png'])
      assert.strictEqual(yield* fs.readFileString(path.join(shots, 'drawn.png')), 'drawn')
      assert.strictEqual(yield* fs.readFileString(path.join(kept, 'review.html')), '<p>review</p>')
    }).pipe(Effect.scoped, Effect.provide(platformLayer)),
  )
})
