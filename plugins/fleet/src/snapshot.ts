import { type FileChangeStamp, FileStamp, isRacyStamp, sameFileStamp } from '@notrecode/host'
import { Clock, Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { Digest } from 'effect/crypto'
import type { FileEntry } from './protocol.ts'

export class SnapshotFailed extends Schema.TaggedError<SnapshotFailed>()('SnapshotFailed', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A content-addressed view of a workspace directory, taken from disk so uncommitted and untracked files are included. */
export interface Snapshot {
  readonly id: string
  readonly root: string
  readonly manifest: ReadonlyArray<FileEntry>
  readonly bytes: number
  readonly hashMs: number
  /** Reads a blob back from the working copy and refuses it if the file changed since the snapshot. */
  readonly readBlob: (hash: string) => Effect.Effect<Uint8Array, SnapshotFailed>
}

interface RememberedFile {
  readonly stamp: FileChangeStamp
  readonly entry: FileEntry
  /** Read so soon after its last change that a second write could have kept the stamp: read again next time. */
  readonly racy: boolean
}

/** What the last snapshot of one root read, so the next one reads only the files whose change stamp moved. */
export class SnapshotMemo {
  files: ReadonlyMap<string, RememberedFile> = new Map()
  readonly racyWindowNanos: bigint

  /** `racyWindowMillis`: a write this close to the moment a file was read may share its timestamp tick, so it is read again. */
  constructor(racyWindowMillis = 2_000) {
    this.racyWindowNanos = BigInt(racyWindowMillis) * 1_000_000n
  }
}

/** How a snapshot decides what not to carry; the installation home is refused, every sensitive name is skipped. */
export interface SnapshotOptions {
  /**
   * The installation home a snapshot must never carry: `NOTRECODE_HOME`, else `$HOME/.notrecode`. Defaults to the current
   * process's home; a test passes the home it built.
   */
  readonly notrecodeHome?: string | undefined
  /** A VCS inventory can narrow the regular files sent; it cannot override the home guard or deny-list. */
  readonly files?: ReadonlyArray<string> | undefined
  /** Refuse a snapshot whose files add up to more than this many bytes, before anything is uploaded. Unset carries no cap. */
  readonly maxBytes?: number | undefined
  /** Refuse a snapshot holding one file larger than this many bytes. Unset carries no cap. */
  readonly maxFileBytes?: number | undefined
  /** The memo of this same root's last snapshot; it is updated in place. Unset reads and hashes every file. */
  /** Owned and cleared by the command after transfer. */
  readonly transfer?: Map<string, { readonly stamp: FileChangeStamp; readonly content: Uint8Array }> | undefined
  readonly memo?: SnapshotMemo | undefined
}

const dependencyDirectories = new Set(['node_modules'])
/** VCS internals, as directories and as the `.git` file a worktree has. */
const vcsNames = new Set(['.git', '.jj', '.hg', '.svn'])
/** Credential stores that live in directories of their own. */
const credentialDirectories = new Set(['.ssh', '.aws'])
/** Files whose whole name marks them as keys, tokens or logins. */
const credentialNames = new Set([
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
  'credentials',
  'credentials.json',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'id_rsa',
])
const credentialExtensions = /\.(pem|key|p12|pfx|jks|keystore|der|crt)$/i
const sqliteDatabase = /\.(sqlite|sqlite3|db|db3)(-(wal|shm|journal))?$/i
const envFile = /^\.env/i

/**
 * Names no snapshot carries: SQLite databases (the installation's identity keys live in one), `.env*`, private keys and
 * credential files, and VCS internals. A project that needs one of these on the worker must ship it as an explicit input.
 */
export const deniedFile = (name: string) =>
  vcsNames.has(name) || credentialNames.has(name) || credentialExtensions.test(name) || sqliteDatabase.test(name) || envFile.test(name)

/** A directory a snapshot never descends into; the same names a run's changes are read back without. */
export const deniedDirectory = (name: string) => dependencyDirectories.has(name) || vcsNames.has(name) || credentialDirectories.has(name)

const textEncoder = new TextEncoder()

const failure = (path: string, message: string) =>
  new SnapshotFailed({
    path,
    message,
    hint: 'Check that the workspace root exists and is readable, then retry; a file that changes mid-snapshot is refused rather than sent out of date.',
  })

/**
 * A run that names no workspace ships nothing rather than the coordinator's cwd, which may hold the installation's data.
 * The worker still materializes an empty run directory (a valid snapshot), so a command can run there with no project.
 */
export const emptySnapshot: Snapshot = {
  id: 'empty',
  root: '',
  manifest: [],
  bytes: 0,
  hashMs: 0,
  readBlob: contentHash => Effect.fail(failure(contentHash, 'an empty snapshot has no blobs to read')),
}

const homeVariable = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.mapError(
      error =>
        new SnapshotFailed({
          path: name,
          message: `${name} could not be read: ${error.message}`,
          hint: 'Check the environment the coordinator runs in (NOTRECODE_HOME, HOME), then retry: a snapshot never carries an installation home.',
        }),
    ),
  )

/** The installation home this process belongs to (`NOTRECODE_HOME`, else `$HOME/.notrecode`), when it is knowable. */
const notrecodeHomeOf = Effect.gen(function* () {
  const path = yield* Path.Path
  const explicit = yield* homeVariable('NOTRECODE_HOME')
  if (Option.isSome(explicit)) return path.resolve(explicit.value)
  const userHome = yield* homeVariable('HOME')

  return Option.isSome(userHome) ? path.join(path.resolve(userHome.value), '.notrecode') : undefined
})

/** True when `target` is `base` or a descendant of it. */
const related = (path: Path.Path, base: string, target: string) => {
  const relative = path.relative(base, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * Refuses a snapshot whose root is the installation home, sits inside it, or contains it. It fails closed: the guard
 * would rather stop a run than copy `data/notrecode.sqlite` to another machine (the 2026-11-26 Linux trial did exactly
 * that). A root outside the home is normal; both sides are compared on their real path so a symlink cannot slip past.
 */
const refuseSharedHome = Effect.fn('snapshot home guard')(function* (root: string, options: SnapshotOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const configured = options.notrecodeHome ?? (yield* notrecodeHomeOf)
  if (configured === undefined) return
  const resolved = (target: string) => fs.realPath(target).pipe(Effect.option, Effect.map(Option.getOrElse(() => path.resolve(target))))
  const home = yield* resolved(configured)
  const candidate = yield* resolved(root)
  if (!related(path, candidate, home) && !related(path, home, candidate)) return
  return yield* new SnapshotFailed({
    path: root,
    message: `the snapshot root ${root} overlaps the NOTREcode home ${home}`,
    hint: 'Fleet snapshots never include the installation home. Pass a project folder as `workspace`, or run the command with `placement: "local"`.',
  })
})

/** A size as a refusal reads it: whole bytes, whole KB, or one decimal of MB. */
const sizeLabel = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`

/** The files that make a snapshot big, largest first, so a refusal names what to shrink or exclude. */
const largestFirst = (entries: ReadonlyArray<FileEntry>, count: number) => [...entries].sort((left, right) => right.size - left.size).slice(0, count)

const listedSizes = (entries: ReadonlyArray<FileEntry>) => entries.map(entry => `${entry.path} (${sizeLabel(entry.size)})`).join(', ')

/**
 * Refuses a snapshot the transfer caps allow no room for, before the coordinator asks a worker for any blob: a big
 * workspace over a slow link spends the upload before anyone notices. Both caps are unset by default, so nothing
 * changes for a workspace that fits.
 */
const refuseOversize = Effect.fn('snapshot transfer caps')(function* (root: string, manifest: ReadonlyArray<FileEntry>, options: SnapshotOptions) {
  const maxFileBytes = options.maxFileBytes
  if (maxFileBytes !== undefined) {
    const over = largestFirst(
      manifest.filter(entry => entry.size > maxFileBytes),
      3,
    )
    const [worst] = over
    if (worst !== undefined)
      return yield* new SnapshotFailed({
        path: worst.path,
        message: `${listedSizes(over)} ${over.length === 1 ? 'is' : 'are'} over fleet.maxFileMb (${sizeLabel(maxFileBytes)} per file)`,
        hint: 'Raise fleet.maxFileMb (the fleet option `maxFileMb`), or run this with `placement: "local"` so the file stays on this machine.',
      })
  }
  const maxBytes = options.maxBytes
  if (maxBytes === undefined) return
  const bytes = manifest.reduce((total, entry) => total + entry.size, 0)
  if (bytes <= maxBytes) return
  return yield* new SnapshotFailed({
    path: root,
    message: `the snapshot of ${root} is ${sizeLabel(bytes)}, over fleet.maxSnapshotMb (${sizeLabel(maxBytes)}); largest: ${listedSizes(largestFirst(manifest, 3))}`,
    hint: 'Raise fleet.maxSnapshotMb (the fleet option `maxSnapshotMb`), or run this with `placement: "local"` so the workspace stays here.',
  })
})

/** Walks `root` without descending into ignored directories; paths are `/`-separated and relative to `root`. */
const listFiles = Effect.fn('snapshot list-files')(function* (root: string, inventory: ReadonlyArray<string> | undefined) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const files = inventory === undefined ? undefined : new Set(inventory)
  const directories = new Set<string>()
  for (const file of files ?? []) {
    for (let cut = file.lastIndexOf('/'); cut > 0; cut = file.lastIndexOf('/', cut - 1)) directories.add(file.slice(0, cut))
  }
  const found: Array<string> = []
  const walk = (relative: string): Effect.Effect<void, SnapshotFailed> =>
    fs.readDirectoryEntries(relative === '' ? root : path.join(root, relative)).pipe(
      Effect.mapError(error => failure(relative === '' ? root : relative, error.message)),
      Effect.flatMap(entries => {
        // A fiber per directory, not per file: a workspace has ten times as many files.
        const inside: Array<string> = []
        for (const entry of entries) {
          const child = relative === '' ? entry.name : `${relative}/${entry.name}`
          if (entry.type === 'Directory') {
            if (!deniedDirectory(entry.name) && (files === undefined || directories.has(child))) inside.push(child)
          } else if (entry.type === 'File' && !deniedFile(entry.name) && (files === undefined || files.has(child))) found.push(child)
        }

        return Effect.forEach(inside, walk, { concurrency: 16, discard: true })
      }),
    )
  yield* walk('')

  return found.sort()
})

/**
 * Snapshots the working copy as it is on disk: one sha256 per file, uncommitted and untracked files included. With a
 * `memo`, a file whose change stamp has not moved since the last snapshot keeps its hash without being read.
 */
export const takeSnapshot = Effect.fn('snapshot take')(function* (root: string, options: SnapshotOptions = {}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const stamps = yield* FileStamp
  const hash = (content: Uint8Array) => digest.digestHex(Digest.sha256, content)
  const readWorkspaceFile = (relative: string) => fs.readFile(path.join(root, relative)).pipe(Effect.mapError(error => failure(relative, error.message)))

  yield* refuseSharedHome(root, options)
  const startedAt = performance.now()
  const paths = yield* listFiles(root, options.files)
  const now = yield* Clock.currentTimeNanos
  const memo = options.memo
  const next = new Map<string, RememberedFile>()
  let read = 0
  // Bound both bytes and entries. Prefer small files where opening them again costs more than carrying them.
  const transfer = options.transfer
  let remaining = 32 * 1024 * 1024
  const readEntry = (relative: string, stamp: FileChangeStamp | undefined) =>
    Effect.gen(function* () {
      const content = yield* readWorkspaceFile(relative)
      const contentHash = yield* hash(content)
      // The mode travels with the content: a test that spawns a fixture CLI fails on the worker when it lands as 0600.
      if (
        transfer &&
        stamp &&
        memo &&
        content.length <= 8192 &&
        content.length <= remaining &&
        transfer.size < 16384 &&
        !isRacyStamp(stamp, now, memo.racyWindowNanos)
      ) {
        transfer.set(relative, { stamp, content })
        remaining -= content.length
      }
      const executable =
        stamp?.executable ??
        (yield* fs.stat(path.join(root, relative)).pipe(
          Effect.map(info => (info.mode & 0o111) !== 0),
          Effect.mapError(error => failure(relative, error.message)),
        ))
      read += 1

      const entry: FileEntry = { path: relative, hash: contentHash, size: content.byteLength }
      if (!executable) return entry
      const runnable: FileEntry = { ...entry, executable: true }
      return runnable
    })
  // Taken before any read: a write in between moves the stamp, so the next snapshot reads the file again.
  const stampList = memo === undefined ? [] : yield* stamps.stampAll(paths.map(relative => path.join(root, relative)))
  const entries = new Map<string, FileEntry>()
  const unread: Array<{ readonly relative: string; readonly stamp: FileChangeStamp | undefined }> = []
  for (const [index, relative] of paths.entries()) {
    const stamp = Option.getOrUndefined(stampList[index] ?? Option.none())
    const known = memo?.files.get(relative)
    if (stamp?.kind === 'File' && known !== undefined && !known.racy && sameFileStamp(known.stamp, stamp)) {
      next.set(relative, known)
      entries.set(relative, known.entry)
      // A link's own stamp does not move when the file it points at changes, so a link is never remembered.
    } else unread.push({ relative, stamp: stamp?.kind === 'File' ? stamp : undefined })
  }
  yield* Effect.forEach(
    unread,
    ({ relative, stamp }) =>
      Effect.map(readEntry(relative, stamp), entry => {
        entries.set(relative, entry)
        if (memo !== undefined && stamp !== undefined) next.set(relative, { stamp, entry, racy: isRacyStamp(stamp, now, memo.racyWindowNanos) })
      }),
    { concurrency: 16, discard: true },
  )
  const manifest = paths.flatMap(relative => entries.get(relative) ?? [])
  if (memo !== undefined) memo.files = next
  const pathByHash = new Map(manifest.map(entry => [entry.hash, entry.path]))
  yield* Effect.annotateCurrentSpan({ files: manifest.length, read })
  yield* refuseOversize(root, manifest, options)
  const snapshot: Snapshot = {
    id: (yield* hash(textEncoder.encode(JSON.stringify(manifest)))).slice(0, 16),
    root,
    manifest,
    bytes: manifest.reduce((total, entry) => total + entry.size, 0),
    hashMs: performance.now() - startedAt,
    readBlob: contentHash =>
      Effect.gen(function* () {
        const relative = pathByHash.get(contentHash)
        if (relative === undefined) return yield* failure(contentHash, 'blob is not part of this snapshot')
        const held = transfer?.get(relative)
        if (held !== undefined) {
          transfer?.delete(relative)
          const current = stamps.stampNow(path.join(root, relative))
          if (current._tag === 'Present' && sameFileStamp(current.stamp, held.stamp)) return held.content
        }
        const content = yield* readWorkspaceFile(relative)
        if ((yield* hash(content)) !== contentHash) return yield* failure(relative, 'file changed after the snapshot; take a new snapshot and retry')

        return content
      }),
  }

  return snapshot
})

const lockfileNames = new Set(['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb'])

/** What a folder that outlives one snapshot has to know about the files of the next. */
export class SnapshotFiles {
  /** An install, such as `node_modules`: a snapshot never carries it. */
  static isInstall(name: string) {
    return dependencyDirectories.has(name)
  }

  /** The directory whose install the file at `file` describes, or none when it is no lockfile. `''` is the workspace itself. */
  static lockfileRoot(file: string): Option.Option<string> {
    const cut = file.lastIndexOf('/')
    return lockfileNames.has(file.slice(cut + 1)) ? Option.some(cut === -1 ? '' : file.slice(0, cut)) : Option.none()
  }

  /** What turns the files of one manifest into those of another: entries to write, and paths to remove. */
  static difference(from: ReadonlyArray<FileEntry>, to: ReadonlyArray<FileEntry>) {
    const before = new Map(from.map(entry => [entry.path, entry]))
    const changed: Array<FileEntry> = []
    for (const entry of to) {
      const old = before.get(entry.path)
      before.delete(entry.path)
      if (old === undefined || old.hash !== entry.hash || old.executable !== entry.executable) changed.push(entry)
    }

    return { changed, removed: [...before.keys()] }
  }
}
