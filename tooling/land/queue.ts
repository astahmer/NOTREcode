import { Clock, Console, Duration, Effect, Exit, Fiber, FileSystem, Option, Path, Schema, type PlatformError } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * A land takes tens of minutes and rewrites `main`. Two lands never interleave: whoever holds `<shared .jj>/land.lock`
 * lands, everyone else waits its turn in `<shared .jj>/land.queue` (FIFO by ticket), and a land that died is reclaimed
 * only after its heartbeat lease runs out.
 *
 * The lock carries no pid: tooling cannot read the Node `process` global (the `node-imports` rules, and the `Host` service is not
 * resolvable from the root workspace), so liveness is a heartbeat lease written by a forked fiber. A holder that stops is
 * detected within `lease`; a lock file nobody can parse or stat is never deleted (fail closed).
 */

export class LandLockUnknown extends Schema.TaggedError<LandLockUnknown>()('LandLockUnknown', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export interface LockOptions {
  /** The repository's shared `.jj` directory: the lock is one per repository, not one per workspace. */
  readonly directory: string
  /** Who waits, shown to the next lander. */
  readonly label: string
  /** A holder whose heartbeat stopped for this long is presumed dead. Default: 90 s. */
  readonly lease?: Duration.Input | undefined
  /** How often the holder refreshes its heartbeat. Default: 30 s, a third of the lease. */
  readonly heartbeat?: Duration.Input | undefined
  /** How often a waiter looks again. Default: 500 ms. */
  readonly poll?: Duration.Input | undefined
  /** Ticket suffix, pinned by a test so its queue order is deterministic. */
  readonly token?: string | undefined
}

export interface LandLock {
  readonly token: string
  readonly waitedMillis: number
}

/** A held lock: what `withLock` hands to its work, plus the release the scope runs. */
interface HeldLock extends LandLock {
  readonly release: Effect.Effect<void>
}

const ownerSchema = Schema.Struct({
  token: Schema.String,
  label: Schema.String,
  startedAt: Schema.Number,
  heartbeatAt: Schema.Number,
})

interface LockPaths {
  readonly directory: string
  readonly owner: string
  readonly queue: string
}

const lockName = 'land.lock'
const queueName = 'land.queue'
const ownerName = 'owner.json'

const pathsOf = (path: Path.Path, directory: string): LockPaths => {
  const ownerDirectory = path.join(directory, lockName)
  return { directory: ownerDirectory, owner: path.join(ownerDirectory, ownerName), queue: path.join(directory, queueName) }
}

/** Zero-padded so the directory listing sorts by start time; a same-millisecond tie breaks on the token. */
const ticketName = (startedAt: number, token: string) => `${startedAt.toString().padStart(15, '0')}-${token}`

const reportWarning = (message: string) => Console.error(`land: ${message}`)

const claimLock = Effect.fn('claim lock')(function* (paths: LockPaths) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeDirectory(paths.directory).pipe(
    Effect.as(true),
    Effect.catchTag('PlatformError', error =>
      error.reason._tag === 'AlreadyExists'
        ? Effect.succeed(false)
        : Effect.fail(
            new LandLockUnknown({
              message: `Could not create ${paths.directory}: ${error.message}`,
              hint: 'Check that .jj is writable, then land again.',
            }),
          ),
    ),
  )
})

/** `live`, `stale`, or `unknown`: an unknown lock is never deleted. */
const judgeLock = Effect.fn('judge lock')(function* (paths: LockPaths, leaseMillis: number) {
  const fs = yield* FileSystem.FileSystem
  const now = yield* Clock.currentTimeMillis
  const ownerText = yield* Effect.exit(fs.readFileString(paths.owner))
  if (Exit.isSuccess(ownerText)) {
    const owner = yield* Effect.exit(Schema.decodeUnknownEffect(Schema.fromJsonString(ownerSchema))(ownerText.value))
    if (Exit.isSuccess(owner)) {
      const idle = now - owner.value.heartbeatAt
      return idle > leaseMillis ? ({ state: 'stale', label: owner.value.label, idle } as const) : ({ state: 'live', label: owner.value.label, idle } as const)
    }
  }
  const stat = yield* Effect.exit(fs.stat(paths.directory))

  if (Exit.isFailure(stat)) return { state: 'unknown', label: '', idle: 0 } as const
  const mtime = Option.getOrElse(stat.value.mtime, () => new Date(0)).getTime()
  return now - mtime > leaseMillis ? ({ state: 'stale', label: '', idle: now - mtime } as const) : ({ state: 'live', label: '', idle: now - mtime } as const)
})

const acquire = Effect.fn('land acquire')(function* (options: LockOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const paths = pathsOf(path, options.directory)
  const leaseMillis = Duration.toMillis(options.lease ?? '90 seconds')
  const heartbeatEvery = options.heartbeat ?? '30 seconds'
  const poll = options.poll ?? '500 millis'
  yield* fs.makeDirectory(paths.queue, { recursive: true })
  const startedAt = yield* Clock.currentTimeMillis
  const suffix = yield* Effect.sync(() => WallClock.randomFloat().toString(36).slice(2, 10))
  const token = options.token ?? `${startedAt}-${suffix}`
  const ticket = path.join(paths.queue, ticketName(startedAt, token))
  const claim = (): Effect.Effect<HeldLock, LandLockUnknown | PlatformError.PlatformError, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      while (true) {
        const tickets = (yield* fs.readDirectory(paths.queue)).sort()
        if (tickets[0] === path.basename(ticket)) {
          if (yield* claimLock(paths)) {
            // From the mkdir to the owner file (and the first heartbeat) a Ctrl-C must not leave a lock nobody owns.
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const acquiredAt = yield* Clock.currentTimeMillis
                yield* fs.writeFileString(paths.owner, JSON.stringify({ token, label: options.label, startedAt, heartbeatAt: acquiredAt }))
                const heartbeat = yield* Effect.forkChild(
                  Effect.gen(function* () {
                    while (true) {
                      yield* Effect.sleep(heartbeatEvery)
                      const beat = yield* Clock.currentTimeMillis
                      yield* fs
                        .writeFileString(paths.owner, JSON.stringify({ token, label: options.label, startedAt, heartbeatAt: beat }))
                        .pipe(Effect.catchTag('PlatformError', error => reportWarning(`could not refresh ${paths.owner}: ${error.message}`)))
                    }
                  }),
                )

                const release = Effect.gen(function* () {
                  yield* Fiber.interrupt(heartbeat)
                  yield* fs
                    .remove(paths.directory, { recursive: true, force: true })
                    .pipe(Effect.catchTag('PlatformError', error => reportWarning(`could not release ${paths.directory}: ${error.message}`)))
                })
                return { token, waitedMillis: acquiredAt - startedAt, release }
              }),
            )
          }
          const verdict = yield* judgeLock(paths, leaseMillis)
          if (verdict.state === 'unknown') {
            return yield* new LandLockUnknown({
              message: `Another land holds ${paths.directory}, but neither its owner file nor its directory can be read.`,
              hint: `Inspect ${paths.directory} by hand and delete it only if no land is running: this tool never deletes a lock on doubt.`,
            })
          }
          if (verdict.state === 'stale') {
            yield* reportWarning(
              `reclaiming a stale ${paths.directory}${verdict.label === '' ? '' : ` held by ${verdict.label}`} (idle ${Math.round(verdict.idle / 1000)} s)`,
            )
            yield* fs.remove(paths.directory, { recursive: true, force: true })
            continue
          }
        }
        yield* Effect.sleep(poll)
      }
    })
  // A waiter that is interrupted (Ctrl-C, a losing race) must not leave its ticket in the queue: later lands would wait
  // for a land that is gone. The ticket is scoped, so it disappears however this acquire ends.
  const heldTicket = Effect.acquireRelease(Effect.as(fs.writeFileString(ticket, options.label), ticket), _ticket =>
    fs.remove(ticket, { force: true }).pipe(Effect.catchTag('PlatformError', () => Effect.void)),
  )
  return yield* heldTicket.pipe(Effect.flatMap(() => claim()))
})

/**
 * Run `use` while holding the repository's land lock; every other land waits its turn in FIFO order and the lock is
 * released afterwards, however `use` ends.
 */
export const withLock = <A, E, R>(options: LockOptions, use: (lock: LandLock) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    // Interruptible acquisition: a land waiting in the queue stops on Ctrl-C, and its ticket goes with it.
    Effect.acquireRelease(acquire(options), held => held.release, { interruptible: true }).pipe(
      Effect.flatMap(held => use({ token: held.token, waitedMillis: held.waitedMillis })),
    ),
  )
