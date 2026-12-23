import { Host } from '@notrecode/host/host'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Effect, FileSystem, Option, Path, Schedule } from 'effect'

/**
 * The temporary root one test run owns (`mtr-…`), and the only code here that deletes one.
 *
 * A run used to remove its root only when it was empty, and it almost never is: a browser kept for the worker's next
 * session ends with the worker and leaves its profile, Bun leaves the libraries it unpacks, Node its compile cache. None
 * of them is a test home, so a green run said nothing and kept the folder; on a host whose /tmp is a memory disk 384 of
 * them held 4.4 GB and pushed it into swap (2026-12-23). So a run removes its root however it ended, and a run that was
 * killed outright leaves an owner file by which a later run knows the root is nobody's.
 */

/** Holds the owner's pid and pid namespace. It goes last, so a removal that is cut short stays removable. */
const ownerFile = '.run-owner'
const prefix = 'mtr-'

/** Older than any run lasts: a gate ends within 20 minutes and a fleet run within 10. */
const abandonedAfterMs = 60 * 60_000

/** A sandbox sharing /tmp has pids of its own: its live owner looks gone from outside. Empty where there are none. */
const pidNamespace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readLink('/proc/self/ns/pid').pipe(Effect.orElseSucceed(() => ''))
})

export class RunRoot {
  /** Makes this run's root under the temporary directory, already marked as this process's. */
  static readonly claim = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const root = yield* fs.realPath(yield* fs.makeTempDirectory({ prefix }))
    yield* fs.writeFileString(path.join(root, ownerFile), `${host.pid}\n${yield* pidNamespace}\n`)

    return root
  })

  /** Removes a root and everything in it, the owner file last. */
  static readonly remove = Effect.fn('test run root remove')(function* (root: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names = yield* fs.readDirectory(root)
    yield* Effect.forEach(
      names.filter(name => name !== ownerFile),
      name => fs.remove(path.join(root, name), { recursive: true, force: true }),
      { concurrency: 4, discard: true },
    )
    yield* fs.remove(root, { recursive: true, force: true })
  })

  /** `remove` for the run's own root: a browser that is still ending can write into a folder while it is being removed. */
  static readonly removeOwn = (root: string) => RunRoot.remove(root).pipe(Effect.retry({ times: 5, schedule: Schedule.spaced('100 millis') }))

  /**
   * Removes the roots killed runs left in `parent`, and answers their paths. A root goes only when its owner file is an
   * hour old and names a process of this pid namespace that is gone. One without an owner file is not known to be
   * anybody's, so it stays; so does one that cannot be read or removed.
   */
  static readonly sweep = Effect.fn('test run roots sweep')(function* (parent: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const namespace = yield* pidNamespace
    const names = yield* fs.readDirectory(parent)

    const abandoned = (root: string) =>
      Effect.gen(function* () {
        const file = path.join(root, ownerFile)
        const { mtime } = yield* fs.stat(file)
        if (Option.isNone(mtime) || WallClock.currentTimeMillis() - mtime.value.getTime() < abandonedAfterMs) return false
        const [pid = '', owned = ''] = (yield* fs.readFileString(file)).split('\n')

        return /^[1-9]\d*$/u.test(pid) && owned === namespace && !(yield* host.isAlive(Number(pid)))
      }).pipe(Effect.orElseSucceed(() => false))

    return yield* Effect.filter(
      names.filter(name => name.startsWith(prefix)).map(name => path.join(parent, name)),
      root =>
        abandoned(root).pipe(
          Effect.flatMap(gone => (gone ? RunRoot.remove(root).pipe(Effect.as(true)) : Effect.succeed(false))),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 4 },
    )
  })
}
