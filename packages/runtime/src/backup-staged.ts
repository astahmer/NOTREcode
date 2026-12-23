import { stagedDatabase } from '@notrecode/runtime-contracts/backup'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem } from 'effect'
import { SqlClient } from 'effect/sql'

/**
 * Whether another connection has the database open: every open WAL connection that has read keeps a shared lock, so an
 * exclusive transaction with no busy wait fails at once. `busyWait: 0` turns off the driver's own retry too: the pragma
 * alone left a start waiting 15 s for the other process. Any other failure (a damaged file is a common reason to restore)
 * does not hold the swap back.
 */
const heldElsewhere = (sqlite: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`PRAGMA busy_timeout = 0`
    yield* sql`PRAGMA locking_mode = EXCLUSIVE`
    yield* sql`BEGIN EXCLUSIVE`
    yield* sql`COMMIT`

    return false
  }).pipe(
    Effect.provide(SqlitePlatform.open({ filename: sqlite, busyWait: 0 })),
    Effect.catchTag('SqlError', error => Effect.succeed(error.reason._tag === 'LockTimeoutError')),
  )

/**
 * Swaps in a database `installation.restore` staged for this home's open database. Runs at boot before SQLite opens;
 * the previous database's WAL is dropped with it, since it belongs to the replaced file. Kept apart from `backup.ts` so
 * every boot pays for this check only, not for the archive code.
 *
 * Backup composition kept in the runtime (ownership round 2, S4): the swap runs before SQLite opens and on a build that
 * does not ship the backup package, so it cannot be the plugin's.
 */
export const applyStagedRestore = Effect.fn('installation restore staged')(function* (sqlite: string) {
  const fs = yield* FileSystem.FileSystem
  const staged = stagedDatabase(sqlite)
  if (!(yield* fs.exists(staged).pipe(Effect.orElseSucceed(() => false)))) return false
  const current = yield* fs.exists(sqlite).pipe(Effect.orElseSucceed(() => false))
  if (current && (yield* heldElsewhere(sqlite))) {
    yield* Effect.logWarning(`restore stays staged: another process has ${sqlite} open; stop it and start again`)
    return false
  }
  if (current) yield* fs.rename(sqlite, `${sqlite}.pre-restore`)
  yield* Effect.forEach([`${sqlite}-wal`, `${sqlite}-shm`], file => fs.remove(file, { force: true }), { discard: true })
  yield* fs.rename(staged, sqlite)
  yield* Effect.logInfo(`restored database swapped in: ${sqlite}`)

  return true
})

/** Whether a restore is still staged for `sqlite`: another process held the database, so the swap waits for the next start. */
export const restorePending = Effect.fn('installation restore pending')(function* (sqlite: string) {
  const fs = yield* FileSystem.FileSystem

  return yield* fs.exists(stagedDatabase(sqlite)).pipe(Effect.orElseSucceed(() => false))
})
