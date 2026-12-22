import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, Exit, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { ledgerOf } from '../src/landing.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'
import { makeLedgerMirror } from '../src/landing-ledger-mirror.ts'
import { makeStoredLandingLedger } from '../src/landing-ledger-stored.ts'
import { StoreModel } from '../src/landing-store-model.ts'
import { migrations } from '../src/store.ts'

/**
 * R3b: the fleet ledger kept in plugin storage with `ledger.tsv` as its export. Its claims: the export is the exact file
 * the file ledger writes for the same events, the table and the export agree row for row after every write, a line
 * another writer appends (`landq.sh` until the cutover's canary) takes its place and its seq is never reused, and an
 * export that cannot be written leaves no row behind.
 */

/** A scratch queue folder and the database beside it; the stored ledger on that database. */
const world = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-stored-' })
  const directory = path.join(root, 'landq')
  const ledgerFile = path.join(directory, 'ledger.tsv')
  yield* fs.makeDirectory(directory, { recursive: true })
  yield* fs.writeFileString(ledgerFile, '')
  yield* migrate({ plugin: 'integration-queue', migrations })
  const mirror = yield* makeLedgerMirror({ ledger: ledgerFile })
  const ledger = yield* makeStoredLandingLedger({ directory, mirror, lockRetryMillis: 1, lockTries: 3, lockStaleMillis: 3_600_000 })
  const lines = Effect.map(fs.readFileString(ledgerFile), text => text.split('\n').filter(line => line !== ''))

  return { fs, path, root, directory, ledgerFile, mirror, ledger, lines }
})

const onDatabase = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-stored-db-' })
    return yield* body.pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(scratch, 'integrations.db') })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** The same events, in the same order, on any ledger: what the queue's writers do to one line's life. */
const script = <E>(ledger: {
  readonly enqueue: (branch: string, by: string) => Effect.Effect<unknown, E>
  readonly append: (seq: number, branch: string, state: 'running' | 'pushed', detail: string) => Effect.Effect<unknown, E>
  readonly note: (input: { readonly seq: number; readonly branch: string; readonly detail: string }) => Effect.Effect<void, E>
  readonly cancel: (key: string, by: string) => Effect.Effect<unknown, E>
}) =>
  Effect.gen(function* () {
    yield* ledger.enqueue('l-alpha', 'thread-t1')
    yield* ledger.enqueue('l-beta', 'lead')
    yield* ledger.append(1, 'l-alpha', 'running', 'batch of 1 on cachyos (lane 2)\twith a tab')
    yield* ledger.note({ seq: 1, branch: 'l-alpha', detail: 'handed over to consumer m4:42' })
    yield* ledger.append(1, 'l-alpha', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')
    yield* ledger.cancel('l-beta', 'astahmer')
  })

describe('the fleet ledger in plugin storage (R3b)', () => {
  it.effect('exports the exact lines the file ledger writes, and the table agrees with them row for row', () =>
    onDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.UTC(2026, 11, 22, 12))
        const w = yield* world
        yield* script(w.ledger)
        const plain = w.path.join(w.root, 'plain')
        yield* script(yield* makeLandingLedger({ directory: plain, lockRetryMillis: 1, lockTries: 3, lockStaleMillis: 3_600_000 }))
        assert.strictEqual(yield* w.fs.readFileString(w.ledgerFile), yield* w.fs.readFileString(w.path.join(plain, 'ledger.tsv')))
        assert.strictEqual((yield* w.lines).length, 6)
        assert.deepStrictEqual(yield* w.mirror.compare, { agree: true, ordinal: null, file: null, table: null, reason: null })
        assert.deepStrictEqual(
          (yield* w.ledger.latest).map(row => [row.seq, row.branch, row.state]),
          [
            [1, 'l-alpha', 'pushed'],
            [2, 'l-beta', 'cancelled'],
          ],
        )
      }),
    ),
  )

  it.effect('reads a line another writer appended in its place, and never reuses its seq', () =>
    onDatabase(
      Effect.gen(function* () {
        const w = yield* world
        yield* w.ledger.enqueue('l-alpha', 'lead')
        // landq.sh enqueue, still running beside the server until the canary: it appends to the export directly.
        const shell = yield* makeLandingLedger({ directory: w.directory, lockRetryMillis: 1, lockTries: 3, lockStaleMillis: 3_600_000 })
        const queued = yield* shell.enqueue('l-shell', 'astahmer')
        assert.deepStrictEqual(queued, { _tag: 'Queued', seq: 2, branch: 'l-shell' })
        const next = yield* w.ledger.enqueue('l-gamma', 'lead')
        assert.deepStrictEqual(next, { _tag: 'Queued', seq: 3, branch: 'l-gamma' })
        assert.deepStrictEqual(
          (yield* w.mirror.rows).map(row => [row.ordinal, row.seq, row.bookmark]),
          [
            [1, 1, 'l-alpha'],
            [2, 2, 'l-shell'],
            [3, 3, 'l-gamma'],
          ],
        )
        assert.deepStrictEqual(yield* w.mirror.compare, { agree: true, ordinal: null, file: null, table: null, reason: null })
        // A branch the shell queued is already queued for the stored writer too.
        assert.deepStrictEqual(yield* w.ledger.enqueue('l-shell', 'lead'), { _tag: 'Already', seq: 2, branch: 'l-shell', state: 'queued' })
      }),
    ),
  )

  it.effect('leaves no row behind when the export cannot be written, and writes the next event once it can', () =>
    onDatabase(
      Effect.gen(function* () {
        const w = yield* world
        yield* w.ledger.enqueue('l-alpha', 'lead')
        yield* w.fs.chmod(w.ledgerFile, 0o444)
        const refused = yield* Effect.exit(w.ledger.append(1, 'l-alpha', 'running', 'batch of 1 on m1 (lane 1)'))
        assert.isTrue(Exit.isFailure(refused))
        assert.deepStrictEqual(
          (yield* w.mirror.rows).map(row => row.state),
          ['queued'],
        )
        yield* w.fs.chmod(w.ledgerFile, 0o644)
        yield* w.ledger.append(1, 'l-alpha', 'running', 'batch of 1 on m1 (lane 1)')
        assert.deepStrictEqual(
          (yield* w.mirror.rows).map(row => [row.ordinal, row.state]),
          [
            [1, 'queued'],
            [2, 'running'],
          ],
        )
        assert.deepStrictEqual(yield* w.mirror.compare, { agree: true, ordinal: null, file: null, table: null, reason: null })
      }),
    ),
  )

  it.effect('the landing writers take it with fleet.state storage, and refuse it where no plugin storage is loaded', () =>
    onDatabase(
      Effect.gen(function* () {
        const w = yield* world
        const fleet = { queue: w.path.join(w.directory, 'land-queue.txt'), ledger: w.ledgerFile, state: 'storage' as const }
        const deps = { fs: w.fs, path: w.path, fleet, spawner: yield* ChildProcessSpawner.ChildProcessSpawner }
        const stored = yield* ledgerOf({ ...deps, mirror: w.mirror })
        yield* stored.enqueue('l-alpha', 'lead')
        assert.deepStrictEqual(
          (yield* w.mirror.rows).map(row => row.bookmark),
          ['l-alpha'],
        )
        const without = yield* Effect.flip(ledgerOf({ ...deps, mirror: undefined }))
        assert.strictEqual(without._tag, 'LandingQueueUnavailable')
        assert.match(without.message, /plugin storage/u)
      }),
    ),
  )
  it.effect('a line the shell appends between the catch-up and the export keeps its place, and the write lands after it', () =>
    onDatabase(
      Effect.gen(function* () {
        const w = yield* world
        yield* w.ledger.enqueue('l-alpha', 'thread-t1')
        const foreign = StoreModel.ledgerLine({ seq: 1, at: '2026-12-22 12:00:01', branch: 'l-alpha', state: 'running', detail: 'batch of 1 on m1 (lane 1)' })
        // The shell's append, placed by the file system exactly between this writer's catch-up and its own append.
        let armed = true
        const racing: FileSystem.FileSystem = {
          ...w.fs,
          writeFileString: (file, data, options) => {
            if (!armed || options?.flag !== 'a') return w.fs.writeFileString(file, data, options)
            armed = false
            return w.fs.writeFileString(file, foreign, { flag: 'a' }).pipe(Effect.andThen(w.fs.writeFileString(file, data, options)))
          },
        }
        const mirror = yield* makeLedgerMirror({ ledger: w.ledgerFile }).pipe(Effect.provideService(FileSystem.FileSystem, racing))
        const row = yield* mirror.write({ seq: 1, at: '2026-12-22 12:00:02', branch: 'l-alpha', state: 'pushed', detail: 'abc gate 3m' })
        assert.strictEqual(row.ordinal, 3)
        assert.strictEqual(row.state, 'pushed')
        assert.deepStrictEqual(
          (yield* mirror.rows).map(found => [found.ordinal, found.state]),
          [
            [1, 'queued'],
            [2, 'running'],
            [3, 'pushed'],
          ],
        )
        assert.deepStrictEqual(yield* mirror.compare, { agree: true, ordinal: null, file: null, table: null, reason: null })
        // The next write is on the right line too: no ordinal is off by one after the race.
        assert.strictEqual((yield* mirror.write({ seq: 1, at: '2026-12-22 12:00:03', branch: 'l-alpha', state: 'note', detail: 'after' })).ordinal, 4)
        assert.deepStrictEqual(yield* mirror.compare, { agree: true, ordinal: null, file: null, table: null, reason: null })
      }),
    ),
  )

  it.effect('a line cut short (disk full) is closed before the next write, so the write never glues onto it', () =>
    onDatabase(
      Effect.gen(function* () {
        const w = yield* world
        yield* w.ledger.enqueue('l-alpha', 'thread-t1')
        yield* w.fs.writeFileString(w.ledgerFile, '1\t2026-12-22 12:00:01\tl-alp', { flag: 'a' })
        const row = yield* w.mirror.write({ seq: 1, at: '2026-12-22 12:00:02', branch: 'l-alpha', state: 'running', detail: 'batch of 1 on m1 (lane 1)' })
        assert.strictEqual(row.ordinal, 3)
        const lines = (yield* w.fs.readFileString(w.ledgerFile)).split('\n')
        assert.strictEqual(lines[1], '1\t2026-12-22 12:00:01\tl-alp')
        assert.strictEqual(lines[2], '1\t2026-12-22 12:00:02\tl-alpha\trunning\tbatch of 1 on m1 (lane 1)')
        assert.deepStrictEqual(
          (yield* w.ledger.latest).map(found => [found.seq, found.state]),
          [[1, 'running']],
        )
        assert.deepStrictEqual(yield* w.mirror.compare, { agree: true, ordinal: null, file: null, table: null, reason: null })
      }),
    ),
  )

  it.effect('on boot, the rows an export restored from a backup lacks are appended to it, and the next write follows them', () =>
    onDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.UTC(2026, 11, 22, 12))
        const w = yield* world
        yield* script(w.ledger)
        const full = yield* w.fs.readFileString(w.ledgerFile)
        // The export put back from a backup two lines long: the table still holds all six.
        yield* w.fs.writeFileString(w.ledgerFile, `${full.split('\n').slice(0, 2).join('\n')}\n`)
        assert.strictEqual((yield* w.mirror.compare).agree, false)
        const reconciled = yield* w.mirror.reconcile
        assert.strictEqual(reconciled.appended, 4)
        assert.deepStrictEqual(reconciled.comparison, { agree: true, ordinal: null, file: null, table: null, reason: null })
        assert.strictEqual(yield* w.fs.readFileString(w.ledgerFile), full)
        // The import resumes on the appended lines instead of replacing the table with the shorter file.
        assert.strictEqual((yield* w.mirror.importNow).replaced, false)
        assert.deepStrictEqual(yield* w.ledger.enqueue('l-gamma', 'lead'), { _tag: 'Queued', seq: 3, branch: 'l-gamma' })
        assert.deepStrictEqual(yield* w.mirror.compare, { agree: true, ordinal: null, file: null, table: null, reason: null })
        // Agreeing already, a second boot appends nothing.
        assert.strictEqual((yield* w.mirror.reconcile).appended, 0)
      }),
    ),
  )

  it.effect('on boot, an export that differs inside the shared lines is named and left as it is', () =>
    onDatabase(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.UTC(2026, 11, 22, 12))
        const w = yield* world
        yield* script(w.ledger)
        const full = yield* w.fs.readFileString(w.ledgerFile)
        const edited = full.replace('l-beta', 'l-other')
        yield* w.fs.writeFileString(w.ledgerFile, `${edited.split('\n').slice(0, 3).join('\n')}\n`)
        const before = yield* w.fs.readFileString(w.ledgerFile)
        const reconciled = yield* w.mirror.reconcile
        assert.strictEqual(reconciled.appended, 0)
        assert.strictEqual(reconciled.comparison.agree, false)
        assert.strictEqual(reconciled.comparison.ordinal, 2)
        assert.strictEqual(yield* w.fs.readFileString(w.ledgerFile), before)
      }),
    ),
  )
})
