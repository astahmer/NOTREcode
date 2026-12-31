import { Host } from '@notrecode/host'
import { Clock, Duration, Effect, FileSystem, Option, Path, type PlatformError, Schema } from 'effect'

/** The lock on `apps/web/dist` could not be taken; the hint says what frees it. */
export class WebBuildLockFailure extends Schema.TaggedError<WebBuildLockFailure>()('WebBuildLockFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const lockFailure = (error: PlatformError.PlatformError): WebBuildLockFailure =>
  new WebBuildLockFailure({
    message: `cannot lock the web UI's build: ${error.message}`,
    hint: 'Check that node_modules/.cache in the checkout can be written, then build again.',
  })

/** The lock lives under `node_modules` (`dist/` is what the build empties) and names the file a stale one removed. */
const lockOf = (path: Path.Path, root: string): string => path.join(root, 'node_modules', '.cache', 'notre-web-dist.lock')

const heldLock = (lock: string): WebBuildLockFailure =>
  new WebBuildLockFailure({
    message: `another build holds the web UI lock (${lock})`,
    hint: 'A concurrent build is writing apps/web/dist; if none runs, remove the leftover lock folder and build again.',
  })

/** Five minutes of waiting, a look every 250 ms. */
const lockTries = 1200

/** A build ends well inside this; an ownerless lock older than it was left by a build killed before it wrote its pid. */
const ownerlessLockAge = Duration.minutes(15)

/** A killed build (a gate timeout, a Ctrl-C) never runs its release: its lock would hold every later build of the checkout. */
const removeIfStale = (options: { readonly lock: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const owner = yield* fs.readFileString(path.join(options.lock, 'owner')).pipe(Effect.option)
    const stale = yield* Option.match(owner, {
      onSome: pid => Effect.map(host.isAlive(Number.parseInt(pid, 10)), alive => !alive),
      onNone: () =>
        Effect.gen(function* () {
          const info = yield* fs.stat(options.lock)
          const now = yield* Clock.currentTimeMillis

          return Option.exists(info.mtime, mtime => now - mtime.getTime() > Duration.toMillis(ownerlessLockAge))
        }),
    })
    if (stale) yield* fs.remove(options.lock, { recursive: true, force: true })
  }).pipe(Effect.ignore)

/** Claims the lock, runs `body` and frees it, however `body` ends: a server that kept its own lock would hold every later build. */
export const withWebBuildLock = Effect.fn('web build lock')(function* <A, E, R>(options: { readonly root: string; readonly body: Effect.Effect<A, E, R> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const lock = lockOf(path, options.root)
  const parent = path.dirname(lock)
  yield* fs.makeDirectory(parent, { recursive: true }).pipe(Effect.mapError(lockFailure))
  // `mkdir` without `recursive` fails when the directory exists: that is the atomic claim, on every platform.
  const claim = fs.makeDirectory(lock).pipe(
    Effect.as(true),
    Effect.catch(error => (error.reason._tag === 'AlreadyExists' ? Effect.as(removeIfStale({ lock }), false) : Effect.fail(error))),
    Effect.mapError(lockFailure),
  )
  const release = fs.remove(lock, { recursive: true, force: true }).pipe(Effect.ignore)

  // Only the waits and the body can be interrupted: between them the lock is always somebody's to free.
  return yield* Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      for (let tries = 0; !(yield* claim); tries += 1) {
        if (tries >= lockTries) return yield* heldLock(lock)
        yield* restore(Effect.sleep('250 millis'))
      }

      return yield* fs
        .writeFileString(path.join(lock, 'owner'), String(host.pid))
        .pipe(Effect.mapError(lockFailure), Effect.andThen(restore(options.body)), Effect.ensuring(release))
    }),
  )
})
