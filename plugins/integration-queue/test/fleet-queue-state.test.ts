import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Array, Deferred, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { type ConsumerPorts, makeLandingConsumer } from '../src/landing-consumer.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'
import { makeLedgerMirror } from '../src/landing-ledger-mirror.ts'
import { makeStoredLandingLedger } from '../src/landing-ledger-stored.ts'
import { LaneBoard, makeStoredQueueState } from '../src/landing-queue-state.ts'
import { makeLocalLandingStore } from '../src/landing-store-local.ts'
import { migrations } from '../src/store.ts'

/**
 * R3b-3: the consumer's lanes and the local lease book kept in plugin storage (`integration_fleet_files`), each file
 * written after its row as the export. The claims: a write leaves the row and the file equal; reconcile lets the newer
 * side win (a file a shell consumer wrote later is adopted, an export a crash cut off is written again); a server that
 * restarts mid-gate re-attaches from the row even when the export never got written; the second lane's shared files are
 * handed to the picker in memory, never as `lanes.files`; and the lease store's book and events go through storage.
 */

const onDatabase = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-state-db-' })
    return yield* body.pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(scratch, 'integrations.db') })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const decodeTexts = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ text: Schema.String })))

const world = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sql = yield* SqlClient.SqlClient
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-state-' })
  yield* migrate({ plugin: 'integration-queue', migrations })
  const state = yield* makeStoredQueueState({ directory })
  const file = (name: string) => path.join(directory, name)
  const readFile = (name: string) => fs.readFileString(file(name)).pipe(Effect.option)
  const row = (name: string) =>
    sql`SELECT text FROM integration_fleet_files WHERE name = ${name}`.pipe(
      Effect.flatMap(rows => decodeTexts(rows)),
      Effect.map(rows => Option.map(Array.head(rows), found => found.text)),
    )

  return { fs, path, sql, directory, state, file, readFile, row }
})

describe('the fleet queue state in plugin storage (R3b-3)', () => {
  it.effect('a write leaves the row and its export equal', () =>
    onDatabase(
      Effect.gen(function* () {
        const w = yield* world
        yield* w.state.write('lane1', 'm1\t1797887482\t1:a\n')
        assert.deepStrictEqual(yield* w.row('lane1'), Option.some('m1\t1797887482\t1:a\n'))
        assert.deepStrictEqual(yield* w.readFile('lane1'), Option.some('m1\t1797887482\t1:a\n'))
        assert.deepStrictEqual(yield* w.state.reconcile(['lane1']), [])
        assert.isFalse(yield* w.fs.exists(w.file('lane1.tmp')))
      }),
    ),
  )

  it.effect('reconcile adopts a file written after its row, and writes out a row whose export was cut off', () =>
    onDatabase(
      Effect.gen(function* () {
        const w = yield* world
        // A row written long ago, then a shell consumer's newer file.
        yield* w.sql`INSERT INTO integration_fleet_files (name, text, written) VALUES ('lane1', 'idle\n', 1000)`
        yield* w.fs.writeFileString(w.file('lane1'), 'cachy\t1797887482\t4:d\n')
        yield* w.fs.utimes(w.file('lane1'), 1_797_887_482, 1_797_887_482)
        // A row written after its file: the export never caught up.
        yield* w.sql`INSERT INTO integration_fleet_files (name, text, written) VALUES ('lane2', 'm1\t1797887490\t5:e\n', ${1_797_887_490_000})`
        yield* w.fs.writeFileString(w.file('lane2'), 'idle\n')
        yield* w.fs.utimes(w.file('lane2'), 1_797_887_480, 1_797_887_480)
        // A file with no row (the files state ran before the switch).
        yield* w.fs.writeFileString(w.file('lane3'), 'idle\n')
        // A row with no file.
        yield* w.sql`INSERT INTO integration_fleet_files (name, text, written) VALUES ('lane4', 'idle\n', 1000)`
        const done = yield* w.state.reconcile(['lane1', 'lane2', 'lane3', 'lane4', 'lane5'])
        assert.deepStrictEqual(done, [
          { name: 'lane1', into: 'table' },
          { name: 'lane2', into: 'file' },
          { name: 'lane3', into: 'table' },
          { name: 'lane4', into: 'file' },
        ])
        assert.deepStrictEqual(yield* w.row('lane1'), Option.some('cachy\t1797887482\t4:d\n'))
        assert.deepStrictEqual(yield* w.readFile('lane2'), Option.some('m1\t1797887490\t5:e\n'))
        assert.deepStrictEqual(yield* w.row('lane3'), Option.some('idle\n'))
        assert.deepStrictEqual(yield* w.readFile('lane4'), Option.some('idle\n'))
        assert.deepStrictEqual(yield* w.state.reconcile(['lane1', 'lane2', 'lane3', 'lane4', 'lane5']), [])
      }),
    ),
  )

  describe('the consumer on lanes in storage', () => {
    const consumerWorld = Effect.gen(function* () {
      const w = yield* world
      const ledger = yield* makeLandingLedger({ directory: w.directory })
      const calls = yield* Ref.make<ReadonlyArray<string>>([])
      const note = (text: string) => Ref.update(calls, list => [...list, text])
      const board = LaneBoard.of(w.state, { lanes: 2, stored: true })
      const queued = Effect.map(ledger.latest, rows => Array.filter(rows, row => row.state === 'queued').map(row => `${String(row.seq)}:${row.branch}`)).pipe(
        Effect.orDie,
      )
      const ports: ConsumerPorts = {
        next: (_lander, exclude) =>
          Effect.gen(function* () {
            if (Option.isSome(exclude)) yield* note(`next excluding ${String(exclude.value.files?.join(',') ?? `file ${exclude.value.file}`)}`)
            const lines = yield* queued
            const files = Option.isSome(exclude) ? (exclude.value.files ?? []) : []
            const left = Array.filter(lines, line => !files.includes(`${line.split(':')[1] ?? ''}.ts`))

            return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.join('\n')}\n`
          }),
        queued,
        chooseFirst: () => Effect.succeed(Option.some({ lander: 'm1', driftOk: true })),
        chooseSecond: () => Effect.succeed(Option.some('cachy')),
        lane: (lane, lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
            yield* Effect.forEach(lines, line => ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
        syncTo: () => Effect.void,
        stackable: () => Effect.succeed(false),
        lineFiles: (_host, branch) => Effect.succeed(Option.some(`${branch}.ts`)),
        probeBad: () => Effect.succeed(false),
        ownerAlive: () => Effect.succeed(false),
        stopOwner: () => Effect.void,
        probeGate: (_lander, token) => note(`probe ${token}`).pipe(Effect.as('running' as const)),
        attach: (lane, lander, lines, gate) =>
          Effect.gen(function* () {
            yield* note(`attach ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')} ${gate.token}`)
            yield* Effect.forEach(lines, line => ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
        importLegacy: Effect.void,
        expire: Effect.void,
        tick: Effect.void,
        affinity: () => Effect.succeed(Option.none()),
        log: () => Effect.void,
      }
      const consumer = (overrides: Partial<ConsumerPorts> = {}) =>
        makeLandingConsumer({
          directory: w.directory,
          ledger,
          board,
          ports: { ...ports, ...overrides },
          landers: ['m1', 'cachy'],
          lanes: 2,
          laneMinPending: 1,
          laneTrySeconds: 0,
          pollMillis: 5,
          heartbeatSeconds: 60,
          stopWhenEmpty: true,
          pid: '777',
          hostname: 'here',
          selfUpdate: Option.none(),
        })

      return { ...w, ledger, calls, queued, consumer }
    })

    it.live('a restarted server re-attaches from the lane row whose export a crash never wrote', () =>
      onDatabase(
        Effect.gen(function* () {
          const t = yield* consumerWorld
          const lock = t.file('consumer.lock')
          yield* t.fs.makeDirectory(lock)
          yield* t.fs.writeFileString(t.path.join(lock, 'owner'), '123 there 0 notre serve\n')
          const { seq } = yield* t.ledger.enqueue('a', 'me')
          yield* t.ledger.append(seq, 'a', 'running', 'batch of 1 on m1 (lane 1) mode=selected')
          // The dead server's row; its `lane1` export still says idle from long before.
          yield* t.fs.writeFileString(t.file('lane1'), 'idle\n')
          yield* t.fs.utimes(t.file('lane1'), 1_797_887_000, 1_797_887_000)
          yield* t.sql`INSERT INTO integration_fleet_files (name, text, written) VALUES ('lane1', ${`m1\t1797887482\t${String(seq)}:a\n`}, ${1_797_887_482_000})`
          yield* t.fs.writeFileString(t.file('push.lane1.lock'), '1797887482-123-1-1\tm1\ta \t1797887482\t1797889000\n')
          const consumer = yield* t.consumer()
          assert.isTrue(Option.isNone(yield* consumer.run()))
          const calls = yield* Ref.get(t.calls)
          assert.include(calls, 'probe 1797887482-123-1-1')
          assert.include(calls, 'attach 1 m1 a 1797887482-123-1-1')
          assert.isFalse(
            calls.some(call => call.startsWith('lane ')),
            'the line was gated again',
          )
          assert.deepStrictEqual(
            Array.filter(yield* t.ledger.rows, row => row.branch === 'a').map(row => row.state),
            ['queued', 'running', 'running', 'pushed'],
          )
          assert.deepStrictEqual(yield* t.row('lane1'), Option.some('idle\n'))
          assert.deepStrictEqual(yield* t.readFile('lane1'), Option.some('idle\n'))
        }),
      ),
    )

    it.live('a server that does not hold the lease changes no lane file and no lane row', () =>
      onDatabase(
        Effect.gen(function* () {
          const t = yield* consumerWorld
          const lock = t.file('consumer.lock')
          yield* t.fs.makeDirectory(lock)
          yield* t.fs.writeFileString(t.path.join(lock, 'owner'), '123 there 0 landq run\n')
          // A file newer than its row (lane 1) and a row newer than its file (lane 2): reconcile would change both.
          yield* t.sql`INSERT INTO integration_fleet_files (name, text, written) VALUES ('lane1', 'idle\n', 1000)`
          yield* t.fs.writeFileString(t.file('lane1'), 'm1\t1797887482\t1:a\n')
          yield* t.fs.utimes(t.file('lane1'), 1_797_887_482, 1_797_887_482)
          yield* t.sql`INSERT INTO integration_fleet_files (name, text, written) VALUES ('lane2', 'cachy\t1797887490\t2:b\n', ${1_797_887_490_000})`
          yield* t.fs.writeFileString(t.file('lane2'), 'idle\n')
          yield* t.fs.utimes(t.file('lane2'), 1_797_887_480, 1_797_887_480)
          const consumer = yield* t.consumer({ ownerAlive: () => Effect.succeed(true) })
          assert.deepStrictEqual(yield* consumer.run(), Option.some('123 there 0 landq run'))
          assert.deepStrictEqual(yield* t.row('lane1'), Option.some('idle\n'))
          assert.deepStrictEqual(yield* t.readFile('lane1'), Option.some('m1\t1797887482\t1:a\n'))
          assert.deepStrictEqual(yield* t.row('lane2'), Option.some('cachy\t1797887490\t2:b\n'))
          assert.deepStrictEqual(yield* t.readFile('lane2'), Option.some('idle\n'))
        }),
      ),
    )

    it.live('a lane file the old owner turned idle just before it let go adopts no orphan on take-over', () =>
      onDatabase(
        Effect.gen(function* () {
          const t = yield* consumerWorld
          const lock = t.file('consumer.lock')
          yield* t.fs.makeDirectory(lock)
          yield* t.fs.writeFileString(t.path.join(lock, 'owner'), '123 there 0 landq run\n')
          const { seq } = yield* t.ledger.enqueue('a', 'me')
          yield* t.ledger.append(seq, 'a', 'running', 'batch of 1 on m1 (lane 1) mode=selected')
          // The lane while the old owner still gated: row and export agree.
          const running = `m1\t1797887482\t${String(seq)}:a\n`
          yield* t.sql`INSERT INTO integration_fleet_files (name, text, written) VALUES ('lane1', ${running}, ${1_797_887_482_000})`
          yield* t.fs.writeFileString(t.file('lane1'), running)
          yield* t.fs.utimes(t.file('lane1'), 1_797_887_482, 1_797_887_482)
          yield* t.fs.writeFileString(t.file('push.lane1.lock'), '1797887482-123-1-1\tm1\ta \t1797887482\t1797889000\n')
          const consumer = yield* t.consumer({
            // While this server looks at the lease, the shell owner ends its gate: `idle` in its file, then it is gone.
            ownerAlive: () =>
              Effect.gen(function* () {
                yield* t.fs.writeFileString(t.file('lane1'), 'idle\n')
                yield* t.fs.utimes(t.file('lane1'), 1_797_887_490, 1_797_887_490)

                return false
              }).pipe(Effect.orDie),
          })
          assert.isTrue(Option.isNone(yield* consumer.run()))
          const calls = yield* Ref.get(t.calls)
          assert.isFalse(
            calls.some(call => call.startsWith('attach ') || call.startsWith('probe ')),
            `an idle lane was adopted as a running gate: ${calls.join(' | ')}`,
          )
          assert.include(calls, 'lane 1 m1 a')
        }),
      ),
    )

    it.live('hands the second lane its shared files in memory and writes no lanes.files', () =>
      onDatabase(
        Effect.gen(function* () {
          const t = yield* consumerWorld
          const picked = yield* Deferred.make<void>()
          for (const branch of ['a', 'b', 'c']) yield* t.ledger.enqueue(branch, 'me')
          const consumer = yield* t.consumer({
            // Lane 1 takes the first queued line alone and stays busy until lane 2 has picked.
            next: (_lander, exclude) =>
              Option.isNone(exclude)
                ? Effect.map(t.queued, lines => (Array.isReadonlyArrayNonEmpty(lines) ? `selected\n${lines[0]}\n` : ''))
                : Effect.gen(function* () {
                    yield* Ref.update(t.calls, list => [...list, `next excluding ${(exclude.value.files ?? ['?']).join(',')}`])

                    return 'selected\n2:b\n3:c\n'
                  }),
            lane: (lane, lander, _mode, lines) =>
              Effect.gen(function* () {
                yield* Ref.update(t.calls, list => [...list, `lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`])
                // Lane 1 gates until lane 2 has started, so lane 2 is picked beside a running batch.
                if (lane === 1) yield* Deferred.await(picked)
                else yield* Deferred.succeed(picked, undefined)
                yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
              }).pipe(Effect.orDie),
          })
          assert.isTrue(Option.isNone(yield* consumer.run()))
          const calls = yield* Ref.get(t.calls)
          assert.include(calls, 'next excluding a.ts')
          assert.include(calls, 'lane 2 cachy b,c')
          assert.isFalse(yield* t.fs.exists(t.file('lanes.files')))
          assert.deepStrictEqual(yield* t.row('lane2'), Option.some('idle\n'))
        }),
      ),
    )
  })

  it.effect('the local lease store keeps its book as a row and its events in the stored ledger', () =>
    onDatabase(
      Effect.gen(function* () {
        const w = yield* world
        const ledgerFile = w.file('ledger.tsv')
        yield* w.fs.writeFileString(ledgerFile, '')
        const mirror = yield* makeLedgerMirror({ ledger: ledgerFile })
        const ledger = yield* makeStoredLandingLedger({ directory: w.directory, mirror, lockRetryMillis: 1, lockTries: 3, lockStaleMillis: 3_600_000 })
        const store = yield* makeLocalLandingStore({
          directory: w.directory,
          lockRetryMillis: 1,
          lockTries: 3,
          lockStaleMillis: 3_600_000,
          stored: { ledger, state: w.state },
        })
        yield* store.enqueue({ branch: 'a', by: 'me' })
        yield* store.enqueue({ branch: 'b', by: 'me' })
        const claimed = yield* store.claim({ host: 'm1', max: 1, leaseMillis: 60_000 })
        assert.deepStrictEqual(claimed._tag === 'Claimed' ? [claimed.lease, claimed.lines.map(line => line.branch)] : claimed, ['L1', ['a']])
        const book = yield* w.row('leases.json')
        assert.isTrue(Option.exists(book, text => text.includes('"L1"')))
        assert.deepStrictEqual(yield* w.readFile('leases.json'), book)
        assert.deepStrictEqual(
          (yield* mirror.rows).map(row => `${String(row.seq)} ${row.bookmark} ${row.state}`),
          ['1 a queued', '2 b queued', '1 a running'],
        )
        assert.deepStrictEqual(yield* mirror.compare, { agree: true, ordinal: null, file: null, table: null, reason: null })
        // The next seq counts the table, not a file.
        const third = yield* store.enqueue({ branch: 'c', by: 'me' })
        assert.deepStrictEqual(third, { _tag: 'Queued', seq: 3 })
      }),
    ),
  )
})
