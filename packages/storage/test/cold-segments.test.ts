import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { readColdSegment, writeColdSegment } from '@notrecode/storage/cold-segments'
import { Effect, FileSystem, Path } from 'effect'

const rows = [JSON.stringify({ id: 1, model: 'a' }), JSON.stringify({ id: 2, model: 'b\nline' })]

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return { fs, directory: path.join(yield* fs.makeTempDirectoryScoped(), 'archive', 'usage') }
})

describe('cold segments', () => {
  it.effect('writes rows that read back unchanged, under a name the same rows always get', () =>
    Effect.gen(function* () {
      const { fs, directory } = yield* scratch
      const segment = yield* writeColdSegment({ directory, name: '2026-10', lines: rows })
      assert.deepStrictEqual(yield* readColdSegment(segment), rows)
      assert.strictEqual(segment.rows, 2)
      assert.deepStrictEqual(yield* fs.readDirectory(directory), [segment.file.slice(directory.length + 1)])
      const again = yield* writeColdSegment({ directory, name: '2026-10', lines: rows })
      assert.strictEqual(again.file, segment.file)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a segment whose bytes or row count are not what the ledger recorded', () =>
    Effect.gen(function* () {
      const { fs, directory } = yield* scratch
      const segment = yield* writeColdSegment({ directory, name: '2026-10', lines: rows })
      const miscounted = yield* Effect.flip(readColdSegment({ ...segment, rows: 3 }))
      assert.match(miscounted.message, /2 rows, the ledger says 3/)
      const other = yield* writeColdSegment({ directory, name: '2026-11', lines: [rows[0] ?? ''] })
      yield* fs.writeFile(segment.file, yield* fs.readFile(other.file))
      assert.match((yield* Effect.flip(readColdSegment(segment))).message, /checksum differs/)
      yield* fs.writeFile(segment.file, new TextEncoder().encode('plain text'))
      assert.match((yield* Effect.flip(readColdSegment(segment))).message, /not a zstd segment/)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
