import type { KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { Clock, Duration, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'

export interface RepeatedPassOptions {
  /** Unique in the database: `runs:retention`. */
  readonly name: string
  /** The setup that forks the loop: once a newer generation replaced it, its loop ends and the newer one's takes over. */
  readonly handle: Pick<KernelHandleShape, 'retired'>
  readonly every: Duration.Input
  /** Nothing runs before this much time has passed since the start, so a one-shot command never pays for the pass. */
  readonly startAfter: Duration.Input
  /** What the pass works with, as text. A pass whose settings changed is due at once, so a new limit does not wait a day. */
  readonly settings?: string
}

const decodeLast = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ started_at: Schema.Number, settings: Schema.String })))

/**
 * Runs `pass` every `every`, counted from its last start in the database and not from this process's: a settings change
 * rebuilds every plugin, and a server restarts, more often than a pass is due. Without the stored time each of them ran
 * a daily pass again, and kept one that waits an hour from ever running.
 *
 * Only a pass that succeeded is stored. One that failed waits `every` in this process, and one that was cut is due again
 * `startAfter` after the next start. Ends when the plugin is replaced (`repeatWhileCurrent`): a pass under way finishes
 * and is stored, a wait is cut short. The caller forks it.
 */
export const repeatPass = Effect.fnUntraced(function* <A, E, R>(options: RepeatedPassOptions, pass: Effect.Effect<A, E, R>) {
  const sql = yield* SqlClient.SqlClient
  const every = Duration.toMillis(options.every)
  const startAfter = Duration.toMillis(options.startAfter)
  const settings = options.settings ?? ''
  let wait = startAfter

  // Answers how long to wait before the next look. The stored time is read again after every wait: another server on this
  // database may have run the pass.
  const look = Effect.gen(function* () {
    yield* sql`CREATE TABLE IF NOT EXISTS _passes (name TEXT PRIMARY KEY, started_at INTEGER NOT NULL, settings TEXT NOT NULL) WITHOUT ROWID`
    const [last] = yield* decodeLast(yield* sql`SELECT started_at, settings FROM _passes WHERE name = ${options.name}`)
    const now = yield* Clock.currentTimeMillis
    // A clock set back leaves a start in the future: it waits one `every` at most.
    const left = last === undefined || last.settings !== settings ? 0 : Math.min(every, last.started_at + every - now)
    if (left > 0) return left
    const ran = yield* Effect.exit(pass)
    if (ran._tag === 'Success')
      yield* sql`INSERT INTO _passes (name, started_at, settings) VALUES (${options.name}, ${now}, ${settings})
        ON CONFLICT (name) DO UPDATE SET started_at = excluded.started_at, settings = excluded.settings`

    return Math.max(0, now + every - (yield* Clock.currentTimeMillis))
  }).pipe(
    // Its own reads and writes failing (a locked file) must not end the loop: nothing would run until the next start.
    Effect.catch(error => Effect.as(Effect.logWarning(`storage: the time of ${options.name} could not be read or stored; retrying`, error), startAfter)),
  )

  yield* look.pipe(
    Effect.tap(next => Effect.sync(() => (wait = next))),
    repeatWhileCurrent(
      options.handle,
      Effect.suspend(() => Effect.sleep(wait)),
      { waitFirst: true },
    ),
  )
})
