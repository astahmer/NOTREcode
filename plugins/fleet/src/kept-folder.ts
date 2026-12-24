import { type FileChangeStamp, FileStamp, isRacyStamp, sameFileStamp } from '@notrecode/host'
import { Clock, Effect, FileSystem, Option, Path, Schema, Semaphore } from 'effect'
import { Digest } from 'effect/crypto'
import type { FileEntry } from './protocol.ts'
import { SnapshotFiles } from './snapshot.ts'

class KeptFolderError extends Schema.TaggedError<KeptFolderError>()('KeptFolderError', { message: Schema.String, hint: Schema.String }) {}

/** What a kept folder must hold before its command starts: a whole manifest, or the difference from the one it holds. */
export type KeptTarget =
  | { readonly _tag: 'Whole'; readonly snapshotId: string; readonly manifest: ReadonlyArray<FileEntry> }
  | {
      readonly _tag: 'Difference'
      readonly snapshotId: string
      readonly base: string
      readonly changed: ReadonlyArray<FileEntry>
      readonly removed: ReadonlyArray<string>
    }

/** `unknown`: this folder does not hold the base the difference starts from. `unavailable`: another command is in it. */
type KeptRefusal = 'unknown' | 'unavailable'

/** A file this worker wrote or checked: while its stamp stands, its content is `entry`'s. */
interface WrittenFile {
  readonly entry: FileEntry
  readonly stamp: FileChangeStamp
  /** Stamped so soon after its last change that a second write could have kept the stamp: read again before trusting it. */
  readonly racy: boolean
}

interface Folder {
  readonly directory: string
  readonly lock: Semaphore.Semaphore
  /** The files the folder must hold, by path. */
  files: Map<string, FileEntry>
  readonly written: Map<string, WrittenFile>
  /** Where a lockfile changed since the install under it: that `node_modules` goes before the next command. */
  readonly staleInstalls: Set<string>
  /** The snapshot `files` is, once a target was accepted. */
  snapshotId: string | undefined
  /** Nothing was ever written in it, so a fill has nothing to replace or to remove. */
  empty: boolean
  /** A command may have changed the folder since it was last made equal to `files`. */
  dirty: boolean
  /** The command that owns the next turn: a second one is refused instead of queued behind a run of unknown length. */
  claim: object | undefined
  /** Calls inside `use`, the reset after an answer included: an evicted folder has none. */
  users: number
  lastUsedAt: number
}

interface KeptFoldersOptions {
  readonly homeDirectory: string
  /** The content-addressed blobs a folder's files are copied from. */
  readonly blobDirectory: string
  /** Folders kept at once; the least recently used idle one goes first. Default 3. */
  readonly maxFolders?: number | undefined
  /** An idle folder older than this is removed. Default 12 hours. */
  readonly idleMs?: number | undefined
  /** A write this close to the moment a file was stamped may share its timestamp tick, so it is read again. Default 2 s. */
  readonly racyWindowMs?: number | undefined
}

/** A fault this module already named keeps its own recovery step. */
const toFolderError = (error: { readonly message: string }) =>
  error instanceof KeptFolderError
    ? error
    : new KeptFolderError({
        message: error.message,
        hint: "Check the free disk space and the permissions of the worker's home folder, or run the command again with fresh: true.",
      })

/** Every directory a manifest needs, `''` being the folder itself. */
const directoriesOf = (paths: Iterable<string>) => {
  const directories = new Set([''])
  for (const file of paths) {
    let end = file.lastIndexOf('/')
    while (end > 0) {
      const directory = file.slice(0, end)
      if (directories.has(directory)) break
      directories.add(directory)
      end = directory.lastIndexOf('/')
    }
  }
  return directories
}

const sameEntry = (left: FileEntry, right: FileEntry) => left.hash === right.hash && left.executable === right.executable

/**
 * Workspace folders a worker keeps between commands, so the next `fleet.run` of a workspace writes only what changed.
 *
 * After each answer the folder is made equal to its snapshot again: a file the command edited is rewritten, a file it
 * created is removed. Only `node_modules` stays, which a snapshot never carries, so an install is paid once per lockfile:
 * a lockfile that changed, in the workspace or by a command, takes the installs below it along. The state that says what a folder holds lives in this process alone: folders found on disk at the start are removed, never
 * trusted.
 */
const make = Effect.fn('kept folders open')(function* (options: KeptFoldersOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const stamps = yield* FileStamp
  const maxFolders = options.maxFolders ?? 3
  const idleMs = options.idleMs ?? 12 * 60 * 60_000
  const racyWindowNanos = BigInt(options.racyWindowMs ?? 2_000) * 1_000_000n
  const root = path.join(options.homeDirectory, 'kept')
  const folders = new Map<string, Folder>()

  const removeTree = (directory: string) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.mapError(toFolderError))
  yield* removeTree(root)
  yield* fs.makeDirectory(root, { recursive: true }).pipe(Effect.mapError(toFolderError))
  yield* Effect.addFinalizer(() => Effect.ignore(removeTree(root)))

  const resolveInside = (directory: string, relative: string) => {
    const target = path.join(directory, relative)
    const back = path.relative(directory, target)
    return back === '' || back.startsWith('..') || path.isAbsolute(back)
      ? Effect.fail(
          new KeptFolderError({
            message: `manifest path ${relative} escapes the kept folder`,
            hint: 'Update NOTREcode on the machine that sent this workspace, then run the command again.',
          }),
        )
      : Effect.succeed(target)
  }

  const remember = (folder: Folder, entry: FileEntry, stamp: Option.Option<FileChangeStamp>) =>
    Effect.map(Clock.currentTimeNanos, now => {
      if (Option.isNone(stamp)) folder.written.delete(entry.path)
      else folder.written.set(entry.path, { entry, stamp: stamp.value, racy: isRacyStamp(stamp.value, now, racyWindowNanos) })
    })

  /**
   * Replaces whatever is at the path: a copy onto a link a command left there would write through it. A `fresh` folder
   * has nothing at the path and already has every directory.
   */
  const write = (folder: Folder, entry: FileEntry, fresh = false) =>
    Effect.gen(function* () {
      const target = yield* resolveInside(folder.directory, entry.path)
      folder.written.delete(entry.path)
      if (!fresh) {
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* fs.remove(target, { recursive: true, force: true })
      }
      yield* fs.copyFile(path.join(options.blobDirectory, entry.hash), target)
      if (entry.executable === true) yield* fs.chmod(target, 0o755)
      yield* remember(folder, entry, yield* stamps.stamp(target))
    }).pipe(Effect.mapError(toFolderError))

  /** Whether the file on disk is still `entry`. A stamp that may hide a second write is settled by reading the content. */
  const holds = (folder: Folder, entry: FileEntry) =>
    Effect.gen(function* () {
      const written = folder.written.get(entry.path)
      if (written === undefined || !sameEntry(written.entry, entry)) return false
      const target = yield* resolveInside(folder.directory, entry.path)
      const stamp = yield* stamps.stamp(target)
      if (Option.isNone(stamp) || !sameFileStamp(stamp.value, written.stamp)) return false
      if (!written.racy) return true
      const content = yield* fs.readFile(target)
      if ((yield* digest.digestHex(Digest.sha256, content)) !== entry.hash) return false
      yield* remember(folder, entry, stamp)

      return true
    }).pipe(Effect.mapError(toFolderError))

  /** Removes what the snapshot does not hold: files, links and directories, dependency directories of its packages excepted. */
  const removeStrangers = (folder: Folder) => {
    const directories = directoriesOf(folder.files.keys())
    const visit = (relative: string): Effect.Effect<void, KeptFolderError> =>
      fs.readDirectoryEntries(path.join(folder.directory, relative)).pipe(
        Effect.mapError(toFolderError),
        Effect.flatMap(entries =>
          Effect.forEach(
            entries,
            entry => {
              const child = relative === '' ? entry.name : `${relative}/${entry.name}`
              if (entry.type === 'Directory' && SnapshotFiles.isInstall(entry.name)) return Effect.void
              if (entry.type === 'Directory' && directories.has(child)) return visit(child)
              if (entry.type === 'File' && folder.files.has(child)) return Effect.void
              return removeTree(path.join(folder.directory, child))
            },
            { concurrency: 16, discard: true },
          ),
        ),
      )
    return visit('')
  }

  const lockfileChanged = (folder: Folder, file: string) => {
    const root = SnapshotFiles.lockfileRoot(file)
    if (Option.isSome(root)) folder.staleInstalls.add(root.value)
  }

  /** Each root leaves the set only once its installs are gone, so an update cut short here is finished by the next one. */
  const removeStaleInstalls = (folder: Folder) =>
    Effect.suspend(() => {
      if (folder.staleInstalls.size === 0) return Effect.void
      const directories = [...directoriesOf(folder.files.keys())]
      return Effect.forEach(
        [...folder.staleInstalls],
        root =>
          Effect.forEach(
            directories.filter(directory => root === '' || directory === root || directory.startsWith(`${root}/`)),
            directory => removeTree(path.join(folder.directory, directory, 'node_modules')),
            { concurrency: 16, discard: true },
          ).pipe(Effect.andThen(Effect.sync(() => folder.staleInstalls.delete(root)))),
        { discard: true },
      )
    })

  const makeDirectories = (folder: Folder) =>
    Effect.forEach(
      [...directoriesOf(folder.files.keys())].filter(directory => directory !== ''),
      directory =>
        Effect.flatMap(resolveInside(folder.directory, directory), target =>
          fs.makeDirectory(target, { recursive: true }).pipe(Effect.mapError(toFolderError)),
        ),
      { concurrency: 16, discard: true },
    )

  /** Makes the folder equal to its snapshot, whatever happened in it. */
  const reset = Effect.fn('kept folder reset')(function* (folder: Folder) {
    let rewritten = 0
    const fresh = folder.empty
    // Before the first write: a fill that is cut short leaves files, which the next one must replace.
    folder.empty = false
    yield* fresh ? makeDirectories(folder) : removeStrangers(folder)
    yield* Effect.forEach(
      folder.files.values(),
      entry =>
        Effect.flatMap(holds(folder, entry), held => {
          if (held) return Effect.void
          rewritten += 1
          lockfileChanged(folder, entry.path)
          return write(folder, entry, fresh)
        }),
      { concurrency: 16, discard: true },
    )
    for (const file of folder.written.keys()) if (!folder.files.has(file)) folder.written.delete(file)
    yield* removeStaleInstalls(folder)
    folder.dirty = false
    yield* Effect.annotateCurrentSpan({ files: folder.files.size, rewritten, fresh })
  })

  const applyDifference = Effect.fn('kept folder update')(function* (folder: Folder, changed: ReadonlyArray<FileEntry>, removed: ReadonlyArray<string>) {
    if (removed.length > 0) {
      const directories = directoriesOf(folder.files.keys())
      // The highest directory nothing needs any more goes with the file, and takes its own `node_modules` along.
      const gone = new Set(
        removed.map(file => {
          let top = file
          let parent = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : ''
          while (!directories.has(parent)) {
            top = parent
            parent = parent.includes('/') ? parent.slice(0, parent.lastIndexOf('/')) : ''
          }
          return top
        }),
      )
      yield* Effect.forEach(gone, relative => Effect.flatMap(resolveInside(folder.directory, relative), removeTree), { concurrency: 16, discard: true })
      for (const file of removed) folder.written.delete(file)
    }
    yield* Effect.forEach(changed, entry => write(folder, entry), { concurrency: 16, discard: true })
    yield* removeStaleInstalls(folder)
    folder.dirty = false
    yield* Effect.annotateCurrentSpan({ changed: changed.length, removed: removed.length })
  })

  const bring = (folder: Folder, target: KeptTarget) =>
    Effect.suspend(() => {
      const wasDirty = folder.dirty
      // Set before the first write: an update that is cut short leaves a folder the next one repairs from its manifest.
      folder.dirty = true
      folder.snapshotId = target.snapshotId
      if (target._tag === 'Whole') {
        const next = new Set(target.manifest.map(entry => entry.path))
        for (const file of folder.files.keys()) if (!next.has(file)) lockfileChanged(folder, file)
        folder.files = new Map(target.manifest.map(entry => [entry.path, entry]))
        return reset(folder)
      }
      for (const file of target.removed) {
        folder.files.delete(file)
        lockfileChanged(folder, file)
      }
      for (const entry of target.changed) {
        folder.files.set(entry.path, entry)
        lockfileChanged(folder, entry.path)
      }
      return wasDirty ? reset(folder) : applyDifference(folder, target.changed, target.removed)
    })

  const forget = (id: string, folder: Folder) =>
    Effect.suspend(() => {
      if (folders.get(id) === folder) folders.delete(id)
      return Effect.ignore(removeTree(folder.directory))
    })

  /** Removes idle folders past the count, oldest first, and those nobody used for `idleMs`. */
  const prune = Effect.fn('kept folders prune')(function* () {
    const now = yield* Clock.currentTimeMillis
    const idle = [...folders].filter(([, folder]) => folder.users === 0).sort(([, left], [, right]) => left.lastUsedAt - right.lastUsedAt)
    const excess = folders.size - maxFolders
    const leaving = idle.filter(([, folder], index) => index < excess || now - folder.lastUsedAt > idleMs)
    // Asked again right before each removal: the one before it took time, and a command may have come in since.
    yield* Effect.forEach(leaving, ([id, folder]) => Effect.suspend(() => (folder.users === 0 ? forget(id, folder) : Effect.void)), { discard: true })
  })

  let opened = 0
  const open = (id: string) =>
    Effect.sync(() => {
      const existing = folders.get(id)
      if (existing !== undefined) return existing
      // A name of its own each time: the folder this id had before may still be on its way out. The root started empty.
      opened += 1
      const directory = path.join(root, `${id}-${opened}`)
      const folder: Folder = {
        directory,
        lock: Semaphore.makeUnsafe(1),
        files: new Map(),
        written: new Map(),
        staleInstalls: new Set(),
        snapshotId: undefined,
        empty: true,
        dirty: false,
        claim: undefined,
        users: 0,
        lastUsedAt: 0,
      }
      folders.set(id, folder)

      return folder
    })

  /**
   * Brings the folder to `target`, runs `program` in it, hands its value to `answer`, then resets the folder. The caller
   * has its answer before the reset, and the next command waits for the reset only if it comes that soon.
   */
  const use = <A, E, R, E2, R2>(input: {
    readonly folder: string
    readonly target: KeptTarget
    /** Runs once the folder holds the target, or once it is clear that it will not. */
    readonly settled: Effect.Effect<void>
    readonly program: (directory: string) => Effect.Effect<A, E, R>
    readonly answer: (value: A) => Effect.Effect<void, E2, R2>
  }): Effect.Effect<Option.Option<KeptRefusal>, E | E2 | KeptFolderError, R | R2> =>
    Effect.gen(function* () {
      // A difference needs a folder to start from: asking for one that is not there must not create it.
      if (input.target._tag === 'Difference' && !folders.has(input.folder)) return Option.some<KeptRefusal>('unknown')
      const folder = yield* open(input.folder)
      if (folder.claim !== undefined) return Option.some<KeptRefusal>('unavailable')
      const claim = {}
      folder.claim = claim
      folder.users += 1
      const release = Effect.sync(() => {
        if (folder.claim === claim) folder.claim = undefined
      })
      const { target } = input

      return yield* Effect.gen(function* () {
        if (folders.get(input.folder) !== folder) return Option.some<KeptRefusal>('unavailable')
        if (target._tag === 'Difference' && folder.snapshotId !== target.base) return Option.some<KeptRefusal>('unknown')
        const brought = yield* Effect.result(
          Effect.andThen(fs.makeDirectory(folder.directory, { recursive: true }).pipe(Effect.mapError(toFolderError)), bring(folder, target)),
        )
        yield* input.settled
        if (brought._tag === 'Failure') {
          yield* forget(input.folder, folder)
          return Option.some<KeptRefusal>(target._tag === 'Whole' ? 'unavailable' : 'unknown')
        }
        folder.dirty = true
        const value = yield* input.program(folder.directory)
        yield* input.answer(value)
        yield* release
        // A folder that cannot be put right is dropped, and the next command starts from a new one.
        yield* reset(folder).pipe(Effect.catch(() => forget(input.folder, folder)))

        return Option.none<KeptRefusal>()
      }).pipe(
        folder.lock.withPermit,
        Effect.ensuring(
          Effect.gen(function* () {
            yield* release
            folder.users -= 1
            folder.lastUsedAt = yield* Clock.currentTimeMillis
          }),
        ),
      )
    }).pipe(Effect.ensuring(input.settled), Effect.tap(prune()))

  return { use, prune: prune() }
})

export type KeptFoldersShape = Effect.Success<ReturnType<typeof make>>

/** The folders a worker keeps ready between commands, owned by the daemon so they outlive a lost connection. */
export class KeptFolders {
  static readonly make = make
}
