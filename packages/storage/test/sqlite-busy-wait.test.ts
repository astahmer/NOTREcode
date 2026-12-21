import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Clock, Context, Deferred, Effect, Fiber, FileSystem, Layer, Path, Ref } from 'effect'
import { SqlClient } from 'effect/sql'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'busy.db')
})

/** The longest stretch between two 10 ms ticks: how long the event loop stayed blocked while `effect` ran. */
const longestStall = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const longest = yield* Ref.make(0)
    const ticker = yield* Effect.forkChild(
      Effect.gen(function* () {
        let last = yield* Clock.currentTimeMillis
        while (true) {
          // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the test measures real event-loop stalls
          yield* Effect.sleep('10 millis')
          const now = yield* Clock.currentTimeMillis
          yield* Ref.update(longest, value => Math.max(value, now - last))
          last = now
        }
      }),
    )
    const result = yield* effect
    yield* Fiber.interrupt(ticker)

    return { result, stall: yield* Ref.get(longest) }
  })

describe('sqlite busy wait', () => {
  // 2026-12-20: a successor serve's migrations held the write lock for 20 s while the old serve still served; each of the
  // old serve's writes blocked its event loop for the whole 5 s busy timeout, then failed with SQLITE_BUSY.
  it.live(
    "a write waiting on another connection's lock keeps the event loop running and succeeds once the lock is released",
    () =>
      Effect.gen(function* () {
        const filename = yield* databaseFile
        const holding = Context.get(yield* Layer.build(SqlitePlatform.node({ filename })), SqlClient.SqlClient)
        const waiting = Context.get(yield* Layer.build(SqlitePlatform.node({ filename })), SqlClient.SqlClient)
        yield* holding`CREATE TABLE notes (id INTEGER PRIMARY KEY)`
        const locked = yield* Deferred.make<void>()
        const held = yield* Effect.forkChild(
          holding.withTransaction(
            Effect.gen(function* () {
              yield* holding`INSERT INTO notes (id) VALUES (1)`
              yield* Deferred.succeed(locked, undefined)
              // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- the lock must outlast a few busy waits
              yield* Effect.sleep('1500 millis')
            }),
          ),
        )
        yield* Deferred.await(locked)
        const waited = yield* longestStall(waiting`INSERT INTO notes (id) VALUES (2)`.pipe(Effect.as('written')))
        yield* Fiber.join(held)
        assert.strictEqual(waited.result, 'written')
        assert.isBelow(waited.stall, 400, 'the event loop never stalls for a whole lock wait')
        assert.lengthOf(yield* waiting`SELECT id FROM notes`, 2)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
