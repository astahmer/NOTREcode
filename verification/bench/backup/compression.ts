/**
 * What one level of the archive's gzip costs, on a database the size of a real one.
 *
 *   node verification/bench/backup/compression.ts [--mb 200] [--root .tmp/backup-loop/<date>/compression]
 *
 * A gate backup is `VACUUM INTO` a copy of the database and then one gzip over it, so on a large database that gzip is
 * most of the running time, and every level of deflate buys a smaller archive for a longer one. This writes a SQLite
 * database of `--mb` megabytes holding the text a run journal's rows hold, and archives that file as one entry through
 * `BackupArchive.write` at each level — the same tar and `CompressionStream('gzip')` the backup writes, at the same 1 MiB
 * chunks — then decompresses the archive and compares the entry's SHA-256 with the source's. A level that does not read
 * back byte for byte is a failing run, never a number to read.
 *
 * One JSON line per level, in the order measured: `{ level, bytes, ms, ratio, mbPerSecond, identical }`. Level 6 is
 * zlib's default, which is what the archive pays when no level is given.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Stdio } from 'effect'
import { SqlClient } from 'effect/sql'
import { BackupArchive } from '../../../plugins/backup/src/backup-archive.ts'
import { SqlitePlatform } from '../../../plugins/storage-sqlite/src/index.ts'

const mebibyte = 1024 * 1024

/** Deflate's fastest, its middle, zlib's default (what no level gives today) and its slowest. */
const levels = [1, 3, 6, 9] as const

/** The words a run journal's rows are made of: a few hundred, so the text compresses like JSON transcripts do. */
const words = [
  'run',
  'queued',
  'running',
  'settled',
  'thread',
  'message',
  'approval',
  'granted',
  'denied',
  'step',
  'result',
  'plugin',
  'kernel',
  'generation',
  'backup',
  'archive',
  'database',
  'snapshot',
  'server',
  'restart',
  'retention',
  'verify',
  'checksum',
  'manifest',
  'disk',
  'space',
  'lease',
  'journal',
  'event',
  'trace',
  'span',
  'storage',
  'segment',
  'artifact',
  'home',
  'config',
  'trust',
  'onboarding',
  'skills',
  'packs',
  'profiles',
  'notre',
  'serve',
  'agent',
  'turn',
  'tool',
  'call',
  'output',
  'failure',
  'retry',
  'schedule',
  'window',
  'batch',
  'landing',
  'checkout',
  'build',
  'bundle',
  'chunk',
  'worker',
  'shard',
  'fleet',
  'host',
  'slot',
  'queue',
  'verdict',
  'pushed',
  'refused',
  'conflict',
  'rebase',
  'commit',
  'bookmark',
  'workspace',
  'participant',
  'scope',
  'project',
  'installation',
  'settings',
  'schema',
  'contract',
  'operation',
  'exposure',
  'cli',
  'web',
  'tui',
  'panel',
  'view',
  'filter',
  'sort',
  'search',
  'mention',
  'notification',
  'inbox',
] as const

/** Deterministic words, so two runs write the same database and one level's numbers compare with another's. */
const wordsOf = (count: number, seed: number) => {
  let state = seed
  const out: Array<string> = []
  for (let index = 0; index < count; index += 1) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    out.push(words[state % words.length] ?? 'run')
  }
  return out.join(' ')
}

/** A `runs`-shaped table of `mb` megabytes: ids, states and JSON bodies, the way the journal's rows read. */
const writeDatabase = (file: string, mb: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe('CREATE TABLE runs (run_id TEXT PRIMARY KEY, state TEXT, body TEXT)')
    const rows = Math.ceil((mb * mebibyte) / 1900)
    yield* sql.unsafe('BEGIN')
    for (let start = 0; start < rows; start += 200) {
      const values: Array<string> = []
      for (let index = start; index < Math.min(start + 200, rows); index += 1)
        values.push(
          `('run-${index.toString(36)}', '${index % 3 === 0 ? 'settled' : 'running'}', '{"index":${index},"step":"${wordsOf(
            60,
            index + 1,
          )}","plugins":"${wordsOf(30, index + 7)}","result":"${wordsOf(120, index + 13)}"}')`,
        )
      yield* sql.unsafe(`INSERT INTO runs VALUES ${values.join(', ')}`)
    }
    yield* sql.unsafe('COMMIT')
    yield* sql.unsafe('PRAGMA wal_checkpoint(TRUNCATE)')

    return file
  })

/** Archives the file at one level through the backup's own write path, and reads the archive back to compare. */
const measure = (input: { readonly file: string; readonly root: string; readonly level: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const size = Number((yield* fs.stat(input.file)).size)
    const target = path.join(input.root, `bench-${input.level}.tar.gz`)
    const started = performance.now()
    const written = yield* BackupArchive.write({
      target,
      mtime: 0,
      level: input.level,
      entries: [{ path: 'database.sqlite', file: input.file, size }],
    })
    const ms = Math.round(performance.now() - started)
    // Read back through the restore's own path: the entry's bytes are what a restore would write.
    const readBack = yield* Effect.scoped(
      Effect.flatMap(BackupArchive.open(target), opened => Effect.flatMap(opened.streamOf('database.sqlite'), BackupArchive.hash)),
    )

    return {
      level: input.level,
      bytes: written.bytes,
      ms,
      ratio: Number((size / Math.max(1, written.bytes)).toFixed(2)),
      mbPerSecond: Math.round(size / mebibyte / (ms / 1000)),
      identical: readBack === (yield* BackupArchive.hash(fs.stream(input.file, { chunkSize: BackupArchive.chunkSize }))),
    }
  })

/** The bench, as a program: write the database once, then one line per level. */
const compression = (input: { readonly mb: number; readonly root: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(input.root, { recursive: true })
    const file = path.join(input.root, 'bench.sqlite')
    yield* writeDatabase(file, input.mb).pipe(Effect.provide(SqlitePlatform.node({ filename: file })))
    const bytes = Number((yield* fs.stat(file)).size)
    yield* Console.log(JSON.stringify({ database: file, mb: Math.round(bytes / mebibyte), bytes }))
    for (const level of levels) yield* Console.log(JSON.stringify(yield* measure({ file, root: input.root, level })))
  })

const flag = (args: ReadonlyArray<string>, name: string) => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const mb = Number(flag(args, '--mb') ?? 200)
  const root = flag(args, '--root') ?? `.tmp/backup-loop/${new Date().toISOString().slice(0, 10)}/compression`
  yield* compression({ mb, root })
})

await Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer)))
