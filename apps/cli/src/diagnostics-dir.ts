import { Effect, FileSystem, Option, Path } from 'effect'

/** Heap snapshots of one out-of-memory crash: `--heapsnapshot-near-heap-limit=2` writes at most two per process. */
const keptLoose = 2

/** Written once the snapshots that were there before any pruning were moved to `kept/`. */
const pruneMarker = '.pruned'

const isSnapshot = (name: string) => name.endsWith('.heapsnapshot')

/**
 * `<home>/diagnostics`, where a server that nearly runs out of heap writes its snapshots (`serveProgram`), each about a
 * gigabyte: made if missing, and holding at most the newest pair beside `kept/`. A snapshot a person wants to keep goes
 * in `kept/`, which nothing here touches. The first time, every snapshot already there moves to `kept/` instead, so
 * nothing written before this limit is deleted (two of 25 Dec on the owner's Mac: "Keep them for now").
 */
export const prepareDiagnostics = Effect.fn('diagnostics prepare')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(home, 'diagnostics')
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

  // A limit that cannot be applied never stops a server from starting: the next start tries again.
  return yield* prune(directory).pipe(
    Effect.catch(error =>
      Effect.as(Effect.logWarning(`old heap snapshots in ${directory} were not removed; the next server start tries again`, error), { moved: 0, removed: 0 }),
    ),
  )
})

const prune = Effect.fn('diagnostics prune')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const kept = path.join(directory, 'kept')
  const names = (yield* fs.readDirectory(directory)).filter(isSnapshot)
  if (!(yield* fs.exists(path.join(directory, pruneMarker)))) {
    yield* fs.makeDirectory(kept, { recursive: true, mode: 0o700 })
    yield* Effect.forEach(names, name => fs.rename(path.join(directory, name), path.join(kept, name)), { discard: true })
    yield* fs.writeFileString(path.join(directory, pruneMarker), 'Snapshots here before the newest-pair limit were moved to kept/.\n')

    return { moved: names.length, removed: 0 }
  }
  const dated = yield* Effect.forEach(names, name =>
    fs.stat(path.join(directory, name)).pipe(
      Effect.map(info => ({ name, at: Option.match(info.mtime, { onNone: () => 0, onSome: date => date.getTime() }) })),
      // A snapshot another server deletes meanwhile is no longer there to count.
      Effect.option,
    ),
  )
  const older = dated
    .flatMap(Option.toArray)
    .toSorted((left, right) => right.at - left.at || right.name.localeCompare(left.name))
    .slice(keptLoose)
  yield* Effect.forEach(older, ({ name }) => Effect.ignore(fs.remove(path.join(directory, name))), { discard: true })

  return { moved: 0, removed: older.length }
})
