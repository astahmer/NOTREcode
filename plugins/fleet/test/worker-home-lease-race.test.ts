import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, FileSystem, Path, Schema } from 'effect'
import { ChildProcess } from 'effect/process'
import { WorkerHomeLease } from '../src/worker-home-lease.ts'
import { live } from './cluster.ts'

/**
 * Joins that race over one worker home whose recorded owner is gone. A TLA+ model of the lease (TLA-ts, 2026-12-20) found
 * two interleavings the earlier `mkdir`-then-write lease allowed: a takeover renamed away the empty lease directory a
 * second join had just created, so both processes ended up holding the home; and a takeover that lost its race put an
 * empty lease directory back, which every later join refused as "cannot be read". These cases run the real lease on the
 * real file system: many joins in one process, each a fiber, so their renames interleave on the libuv thread pool.
 */
const deadline = 30_000

const leaseDirectory = 'worker-home.lease'
const ownerFile = 'owner.json'

const OwnerNonce = Schema.fromJsonString(Schema.Struct({ nonce: Schema.String }))

/** A pid that ran and exited: the owner a reboot or a `kill -9` leaves in the lease. */
const exitedPid = Effect.gen(function* () {
  const handle = yield* ChildProcess.make(globalThis.process.execPath, ['-e', ''], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
  yield* handle.exitCode

  return handle.pid
})

/** The lease a crashed join left: a whole owner record naming a pid that no longer runs. */
const leaveDeadLease = Effect.fn('test dead lease')(function* (home: string, pid: number) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.join(home, leaseDirectory))
  yield* fs.writeFileString(
    path.join(home, leaseDirectory, ownerFile),
    JSON.stringify({ version: 1, nonce: 'crashed-join', pid, role: 'join', acquiredAt: '2026-12-20T00:00:00.000Z' }),
  )
})

const leasedNonce = Effect.fn('test leased nonce')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return Schema.decodeUnknownSync(OwnerNonce)(yield* fs.readFileString(path.join(home, leaseDirectory, ownerFile))).nonce
})

describe('a worker home whose lease owner is gone', () => {
  // 10 s: one temp home, no process spawned.
  it.live('a lease directory left empty does not park the next join forever', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-home-lease-empty-' })
        // What a takeover that lost its race used to leave: the lease directory, with no owner record in it.
        yield* fs.makeDirectory(path.join(home, leaseDirectory))

        const held = yield* WorkerHomeLease.acquire({ home, role: 'join', subject: 'wsl-box' })
        assert.strictEqual(yield* leasedNonce(home), held.nonce, 'the join holds the home and its record names it')
        yield* held.release
        assert.isFalse(yield* fs.exists(path.join(home, leaseDirectory)), 'the release frees the home')
      }),
    ),
  )

  // 30 s: 200 rounds of 6 joins over one temp home each, and one short-lived child for a pid that is gone.
  it.live(
    'joins racing over it leave at most one holder, the one the lease names, and a home the next join can take',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const pid = yield* exitedPid
          for (let round = 0; round < 200; round++) {
            const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-home-lease-race-' })
            yield* leaveDeadLease(home, pid)
            const attempts = yield* Effect.all(
              Array.from({ length: 6 }, (_, index) => Effect.exit(WorkerHomeLease.acquire({ home, role: 'join', subject: `join-${index}` }))),
              { concurrency: 'unbounded' },
            )
            const holders = attempts.filter(Exit.isSuccess).map(exit => exit.value)
            assert.isAtMost(holders.length, 1, `round ${round}: one home is served by one process at a time`)
            for (const holder of holders) {
              assert.strictEqual(yield* leasedNonce(home), holder.nonce, `round ${round}: the holder's record is the one at the lease path`)
              yield* holder.release
            }
            // Every racer settled and any holder released: the home is free again, not parked behind a leftover.
            const next = yield* WorkerHomeLease.acquire({ home, role: 'join', subject: 'after-the-race' }).pipe(
              Effect.mapError(error => new Error(`round ${round}: the home stayed parked after the race: ${error.message}`)),
            )
            yield* next.release
          }
        }),
      ),
    deadline,
  )
})
