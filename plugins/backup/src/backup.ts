import { Clock, Duration, Effect, FileSystem, Option, Path, PlatformError, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { type ArchiveFile, BackupArchive } from './backup-archive.ts'
import { ArchiveInvalid } from './backup-archive-error.ts'
import { BackupFailed, type BackupFile, type BackupInput, BackupManifest, type BackupResult, Migration, type RestorePlan, Skipped } from './backup-contracts.ts'
import { stagedDatabase } from '@notrecode/runtime-contracts/backup'
import { databaseSize } from '@notrecode/runtime-contracts/database-size'
import { freeDiskBytes } from '@notrecode/storage/free-disk'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { type ChildCommand, Child } from './child-command.ts'
import { defaultLevel } from './compression.ts'
import { identityOf } from './copy-folder.ts'
import { aloneName } from './copy-verify.ts'
import { type ChildStarter, databaseCopy } from './database-copy.ts'
import { defaultRetry, Gate, type GateAttempt, type GateRetry, type GateState, recordName } from './gate-backup.ts'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

// `sharing-joined.json` is what a team join enabled (plugin-manager, multiplayer M64): kept out of config.json so an
// older binary still boots, it must still travel with it, or a restored home's back to solo keeps the join's switches.
// `sharing-recognised.json` is whether the home shares, decided once (PR #82 review 2, point 2): without it a restore
// would decide again from the restored rows.
const recognised = 'sharing-recognised.json'
const homeFiles = ['config.json', 'plugins.lock.json', 'trust.json', 'onboarding.json', 'sharing-joined.json', recognised]
const homeDirectories = ['plugins', 'packs', 'skills', 'profiles']
// `archive` holds the cold segments of pruned usage, runs and steps: without it a backup restores their totals but loses their rows.
const dataDirectories = ['config', 'plugin-history', 'archive']
const excluded = [
  'secret values: config keeps `secret:ALIAS` references and env var names only; export the variables on the restored machine',
  'ai-accounts: official CLI logins hold credentials; log in again with `notre accounts`',
  'lkg, cache, backups, processes, logs: rebuilt or machine-local',
]

const failed = (message: string, hint: string, reason?: string) => new BackupFailed({ message, hint, ...(reason === undefined ? {} : { reason }) })

const gigabyte = 1024 ** 3

const timestamp = (millis: number) =>
  new Date(millis)
    .toISOString()
    .replaceAll(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')

/**
 * Every regular file under `root`, with its size, relative to it; symbolic links and `node_modules` are reported, not
 * followed. The size is what the tar header declares, so a file that grows while it is archived fails the backup instead
 * of corrupting the archive.
 */
const walk = Effect.fn('backup walk')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files: Array<{ relative: string; size: number }> = []
  const skipped: Array<typeof Skipped.Type> = []
  const visit = (relative: string): Effect.Effect<void, BackupFailed> =>
    Effect.gen(function* () {
      const absolute = relative === '' ? root : path.join(root, relative)
      const info = yield* fs.lstat(absolute)
      if (info.type === 'SymbolicLink') return skipped.push({ path: absolute, reason: 'symbolic link' })
      if (info.type === 'File') return files.push({ relative, size: Number(info.size) })
      if (info.type !== 'Directory') return skipped.push({ path: absolute, reason: `not a regular file (${info.type})` })
      if (path.basename(absolute) === 'node_modules')
        return skipped.push({ path: absolute, reason: 'dependencies: reinstall with `notre plugins sync` after restoring' })
      const names = [...(yield* fs.readDirectory(absolute))].sort()
      yield* Effect.forEach(names, name => visit(relative === '' ? name : path.join(relative, name)), { discard: true })
    }).pipe(
      Effect.mapError(error =>
        error._tag === 'BackupFailed'
          ? error
          : failed(`could not read ${relative || root}: ${error.message}`, 'Check the permissions of the home folder, then retry.'),
      ),
    )
  if (yield* fs.exists(root).pipe(Effect.orElseSucceed(() => false))) yield* visit('')

  return { files, skipped }
})

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(BackupManifest))
const decodeMigrations = Schema.decodeUnknownEffect(Schema.Array(Migration))

const readError = (what: string) => (reason: ArchiveInvalid | PlatformError.PlatformError) =>
  reason._tag === 'ArchiveInvalid'
    ? reason
    : failed(`could not ${what}: ${reason.message}`, 'Check the permissions and free space of the target folder, then retry.')

/**
 * What a check of an archive answers: when it was made, its sha256, and SQLite's own check of the database inside.
 * Without `check` nobody ever opened that database, and the archive never counts as a verified backup.
 */
const Checked = Schema.Struct({ createdAt: Schema.Number, sha256: Schema.String, check: Schema.optionalKey(Schema.Literals(['quick', 'full'])) })
type Checked = typeof Checked.Type
const decodeChecked = Schema.decodeUnknownEffect(Schema.fromJsonString(Checked))

/**
 * What `<archive>.verified.json` holds: that answer, and the size and mtime the archive had then. A gate trusts an
 * archive whose stat still matches instead of rereading gigabytes.
 */
const ArchiveRecord = Schema.Struct({ ...Checked.fields, bytes: Schema.Number, mtime: Schema.Number })
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(ArchiveRecord))
const recordOf = (archive: string) => `${archive}.verified.json`

const statOf = Effect.fn('archive stat')(function* (archive: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.stat(archive)

  return { bytes: Number(info.size), mtime: Option.match(info.mtime, { onNone: () => 0, onSome: date => date.getTime() }) }
})

const record = Effect.fn('archive record')(function* (options: { readonly archive: string; readonly checked: Checked }) {
  const fs = yield* FileSystem.FileSystem
  const stat = yield* statOf(options.archive)
  const value: typeof ArchiveRecord.Type = { ...options.checked, bytes: stat.bytes, mtime: stat.mtime }
  yield* fs.writeFileString(recordOf(options.archive), `${JSON.stringify(value)}\n`, { mode: 0o600 })
})

/** The recorded check, when the archive's size and mtime still match its record. */
const trusted = Effect.fn('archive trusted')(function* (archive: string) {
  const fs = yield* FileSystem.FileSystem
  const recorded = yield* fs.readFileString(recordOf(archive)).pipe(Effect.flatMap(decodeRecord), Effect.option)
  if (Option.isNone(recorded)) return Option.none<Checked>()
  const stat = yield* statOf(archive).pipe(Effect.option)

  return Option.isSome(stat) && stat.value.bytes === recorded.value.bytes && stat.value.mtime === recorded.value.mtime
    ? Option.some<Checked>(recorded.value)
    : Option.none<Checked>()
})

/**
 * A working folder this attempt owns: a fresh one beside `directory` when nobody named it, else the name its owner
 * recorded (`backup-main.ts` writes both in the gate's record first, so a kill leaves copies the next server can reap).
 * Either way the scope removes it, so a finished attempt leaves nothing behind.
 */
const ownedDirectory = Effect.fn('owned working folder')(function* (input: {
  readonly directory: string
  readonly prefix: string
  readonly given: string | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  if (input.given === undefined) return yield* fs.makeTempDirectoryScoped({ directory: input.directory, prefix: input.prefix })
  const owned = input.given
  yield* fs.makeDirectory(owned, { recursive: true, mode: 0o700 })
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(owned, { recursive: true, force: true })))

  return owned
})

/** A clock may be a little ahead of the one a time came from. Anything later than this was written by a clock that was wrong. */
const clockSlackMillis = 5 * 60_000

/** Free bytes on the file system holding `directory`, or its nearest existing parent. */
const freeBytes = (directory: string) =>
  Effect.mapError(freeDiskBytes(directory), error =>
    failed(`could not read the free space of ${directory}: ${String(error.cause)}`, 'Check that the backups directory is readable, then retry.'),
  )

/** Fails once less than `minFreeBytes` is free, and never ends otherwise. One reading that fails is read again first. */
const spaceRunsOut = (directory: string, minFreeBytes: number) =>
  freeBytes(directory).pipe(
    Effect.retry({ times: 1 }),
    Effect.flatMap(free =>
      free < minFreeBytes
        ? Effect.fail(
            failed(
              `only ${free} bytes are left on the disk while the archive is written; ${minFreeBytes} always stay free`,
              'Free disk space, then retry. The unfinished archive was removed.',
              'low-space',
            ),
          )
        : Effect.sleep('2 seconds'),
    ),
    Effect.forever,
  )

/**
 * Reads the whole archive once and writes nothing: every file against the manifest, and the archive's own sha256. The
 * database inside is not opened again: the manifest's sha256 of it was taken right before SQLite checked that file, so
 * the same sha256 here means that the bytes in the archive are the ones that passed (`snapshotOf`).
 */
const check = Effect.fn('installation check')(function* (options: { readonly archive: string }) {
  const found = yield* BackupArchive.read(options.archive).pipe(
    Effect.mapError(error => (error._tag === 'ArchiveInvalid' ? error : failed(`could not read ${options.archive}: ${error.message}`, 'Retry.'))),
  )
  const invalid = (message: string) =>
    new ArchiveInvalid({ message: `${options.archive}: ${message}`, hint: 'Take a new backup with `notre backup create`, or restore from another copy.' })
  if (found.manifest === undefined) return yield* invalid('it has no manifest.json')
  const manifest = yield* decodeManifest(new TextDecoder().decode(found.manifest)).pipe(
    Effect.mapError(error => invalid(`the manifest is not readable: ${error.message}`)),
  )
  const expected = [{ path: 'database.sqlite', sha256: manifest.database.sha256 }, ...manifest.files]
  const wrong = expected.filter(file => found.digests.get(file.path) !== file.sha256).map(file => file.path)
  if (wrong.length > 0)
    return yield* invalid(`checksums do not match for ${wrong.length} entr${wrong.length === 1 ? 'y' : 'ies'}: ${wrong.slice(0, 5).join(', ')}`)

  return {
    createdAt: manifest.createdAt,
    sha256: found.sha256,
    ...(manifest.database.checked === undefined ? {} : { check: manifest.database.checked }),
  } satisfies Checked
})

/** `check` in a child under `nice -n 19`, so a full reread never competes with the server for CPU. */
const nicedCheck = Effect.fn('installation niced check')(function* (options: { readonly archive: string; readonly starter: ChildStarter }) {
  const { starter } = options
  const child = yield* Child.of({ entry: Child.check, execPath: starter.execPath, script: starter.script })
  if (child === undefined)
    return yield* failed(
      `this build cannot check ${options.archive} in a child: it ships neither check-archive-main.ts beside its modules nor a bundle to re-enter`,
      'Reinstall NOTREcode, then retry.',
    )
  const run = yield* captureProcess({
    command: 'nice',
    args: ['-n', '19', child.execPath, '--no-warnings', ...child.args, options.archive],
    timeout: '2 hours',
    maxBytes: 16_384,
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, starter.service),
    Effect.mapError(error => failed(`could not start the check of ${options.archive}: ${error.message}`, 'Check that `nice` is on PATH, then retry.')),
  )
  if (run.exitCode !== 0)
    return yield* new ArchiveInvalid({
      message: `${options.archive} failed its full check: ${run.stderr.trim().split('\n').at(-1) ?? `exit ${String(run.exitCode)}`}`,
      hint: 'A new backup is taken in its place; restore from another copy if this one was the only one.',
    })

  return yield* decodeChecked(run.stdout.trim()).pipe(
    Effect.mapError(error => failed(`the check of ${options.archive} answered unreadably: ${error.message}`, 'Retry.')),
  )
})

/** Room the archive may take beside the copy, as a share of the database: it measured under a quarter at the default level. */
const archiveShare = 0.25

/** Whether the copy comes from a child: Bun's SQLite client cannot leave a file's journal alone, so it keeps `VACUUM INTO`. */
const copies = (starter: ChildStarter | undefined): starter is ChildStarter => starter !== undefined && !('Bun' in globalThis)

/** Asks a file nobody writes to, on a connection of its own that writes nothing beside it. */
const onFile = <A, E>(file: string, ask: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
  Effect.flatMap(SqlClient.SqlClient, ask).pipe(
    Effect.provide(
      'Bun' in globalThis ? SqlitePlatform.open({ filename: file, readonly: true }) : SqlitePlatform.plain({ filename: aloneName(file), readonly: true }),
    ),
  )

/**
 * The database as of one moment, in a file nobody else uses, after SQLite's own check of that file, with the sha256 it
 * had right before that check. The manifest takes this sha256, so a file changed afterwards fails the archive's check.
 *
 * With a starter, `databaseCopy` makes it: the live database is held for one short read and never written. Without one
 * (a bare kernel, a worker, Bun), `VACUUM INTO` on the connection in the context writes it, which holds a read for as
 * long as it takes and needs the database's size free.
 */
const snapshotOf = Effect.fn('installation snapshot')(function* (options: {
  readonly home: string
  readonly sqlite: string
  readonly scratch: string
  readonly name: string
  readonly starter: ChildStarter | undefined
  readonly minFreeBytes: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const hint = 'Check the permissions and free space of the target directory, then retry.'
  if (copies(options.starter)) {
    const databaseBytes = yield* databaseSize(options.sqlite).pipe(
      Effect.mapError(error => failed(`could not read ${options.sqlite}: ${error.message}`, 'Retry.')),
    )

    return yield* databaseCopy({
      home: options.home,
      sqlite: options.sqlite,
      databaseBytes,
      name: options.name,
      starter: options.starter,
      minFreeBytes: options.minFreeBytes,
      reserveBytes: Math.ceil(archiveShare * databaseBytes),
    })
  }
  const sql = yield* SqlClient.SqlClient
  const file = path.join(options.scratch, 'database.sqlite')
  yield* sql
    .unsafe(`VACUUM INTO '${file.replaceAll("'", "''")}'`)
    .pipe(Effect.mapError(error => failed(`the database snapshot failed: ${error.message}`, hint)))
  const sha256 = yield* BackupArchive.hash(fs.stream(file, { chunkSize: BackupArchive.chunkSize })).pipe(
    Effect.mapError(error => failed(`the database snapshot could not be read: ${error.message}`, hint)),
  )
  const said = yield* onFile(file, own => own.unsafe<Record<string, string>>('PRAGMA quick_check')).pipe(
    Effect.mapError(error => failed(`the database snapshot could not be checked: ${error.message}`, hint)),
  )
  const answer = said.map(row => String(Object.values(row)[0])).join('; ')
  if (answer !== 'ok')
    return yield* failed(
      `SQLite's check of the snapshot says: ${answer.slice(0, 400)}`,
      'Keep the backups you have and check the live database.',
      'check-failed',
    )

  return { file, sha256, check: 'quick' as const, lowSpaceSeen: false }
})

/**
 * Writes the archive from a checked copy of the database (`snapshotOf`), reads it back in full, and only then gives it
 * its name: a file called `notrecode-….tar.gz` is a finished one. Every file is read twice — once to hash it for the
 * manifest, once to write it — and never held: the archive is a stream, so a home of hundreds of MB costs one chunk.
 */
const backup = Effect.fn('installation backup')(function* (options: {
  readonly home: string
  readonly dataDir: string
  readonly sqlite: string
  readonly input: typeof BackupInput.Type
  /** The level of the archive's gzip; `undefined` takes the one measured in `verification/bench/backup/compression.ts`. */
  readonly level?: number | undefined
  /**
   * The two working copies this attempt owns, when its owner has already named them (`backup-main.ts` writes them in the
   * gate's record before it starts, so a kill leaves copies the next server can reap). A backup without them makes its
   * own, beside the archive.
   */
  readonly paths?: { readonly scratch: string; readonly stage: string } | undefined
  /** Reads the snapshot before it is archived. Only a backup in a process of its own passes one: the read holds the process. */
  readonly measure?: ((snapshot: string) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path | SqlClient.SqlClient>) | undefined
  /** Starts the child that copies the live database (`snapshotOf`). */
  readonly starter?: ChildStarter | undefined
  /** Free bytes the backup leaves on the disk; it stops before it takes them. */
  readonly minFreeBytes?: number | undefined
  /** Reads the archive back in a niced child, for a caller that is the server. Needs `starter`. */
  readonly checkInChild?: boolean | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const createdAt = yield* Clock.currentTimeMillis
  const minFreeBytes = options.minFreeBytes ?? 0
  const io = (what: string) => (error: { readonly message: string }) =>
    failed(`${what}: ${error.message}`, 'Check the permissions and free space of the target folder, then retry.')
  const hashOf = (file: string) => BackupArchive.hash(fs.stream(file, { chunkSize: BackupArchive.chunkSize }))
  const archive = path.resolve(options.input.out ?? path.join(options.home, 'backups', `notrecode-${timestamp(createdAt)}.tar.gz`))
  const destination = path.dirname(archive)
  // A backup never takes the place of a file that is there: that file may be the last good backup.
  const nameIsFree = Effect.gen(function* () {
    if (yield* fs.exists(archive).pipe(Effect.mapError(io('could not look at the archive name'))))
      return yield* failed(`${archive} exists already; nothing was changed`, 'Pass a file name that does not exist yet.')
  })
  yield* nameIsFree
  yield* fs.makeDirectory(destination, { recursive: true, mode: 0o700 }).pipe(Effect.mapError(io('could not create the backup folder')))
  // Older archives in the gate's folder are removed by age. One a person asked for must not lie among them.
  const idOf = (folder: string) => Effect.option(identityOf(folder))
  const [here, gate] = yield* Effect.all([idOf(destination), idOf(path.join(options.home, 'backups', 'gate'))])
  if (options.paths === undefined && Option.isSome(gate) && Option.getOrNull(here) === gate.value)
    return yield* failed(
      `${destination} is where NOTREcode keeps its own daily backups and removes the older ones; nothing was written`,
      'Pass a file in another folder, or leave the file name out.',
    )
  const scratch = yield* ownedDirectory({ directory: destination, prefix: 'notrecode-backup-', given: options.paths?.scratch }).pipe(
    Effect.mapError(io('could not create a scratch folder')),
  )
  const copy = yield* snapshotOf({
    home: options.home,
    sqlite: options.sqlite,
    scratch,
    name: `${timestamp(createdAt)}-${WallClock.randomId().slice(0, 8)}`,
    starter: options.starter,
    minFreeBytes,
  })
  if (copy.lowSpaceSeen) yield* Effect.logWarning('backup: free space fell under the limit while the copy was checked; the check went on and passed')
  const snapshot = copy.file
  // From the copy, not the live database: the two may already differ by a migration.
  const migrationRows = yield* onFile(snapshot, sql => sql`SELECT plugin, id FROM _migrations ORDER BY plugin, id`).pipe(Effect.orElseSucceed(() => []))
  const migrations = yield* decodeMigrations(migrationRows).pipe(Effect.orElseSucceed(() => []))
  const databaseBytes = Number((yield* fs.stat(snapshot).pipe(Effect.mapError(io('could not read the snapshot')))).size)

  if (options.measure !== undefined) yield* options.measure(snapshot)

  const collected: Array<{ path: string; file: string; size: number }> = []
  const skipped: Array<typeof Skipped.Type> = []
  const take = (prefix: 'home' | 'data', root: string, relative: string) =>
    Effect.gen(function* () {
      const found = yield* walk(path.join(root, relative))
      skipped.push(...found.skipped)
      for (const file of found.files)
        collected.push({
          path: [prefix, ...relative.split(path.sep), ...file.relative.split(path.sep)].filter(part => part !== '').join('/'),
          file: path.join(root, relative, file.relative),
          size: file.size,
        })
    })
  for (const file of homeFiles) {
    const absolute = path.join(options.home, file)
    if (yield* fs.exists(absolute).pipe(Effect.orElseSucceed(() => false))) yield* take('home', options.home, file)
  }
  for (const directory of [...homeDirectories, ...(options.input.artifacts === true ? ['artifacts'] : [])]) yield* take('home', options.home, directory)
  for (const directory of dataDirectories) yield* take('data', options.dataDir, directory)

  // The manifest is the archive's first entry, so every digest is known before the first byte is written.
  const files = yield* Effect.forEach(collected, entry =>
    Effect.map(
      hashOf(entry.file).pipe(Effect.mapError(io(`could not read ${entry.path}`))),
      sha256 => ({ path: entry.path, bytes: entry.size, sha256 }) satisfies BackupFile,
    ),
  )
  const manifest: BackupManifest = {
    format: 'notrecode-backup',
    version: 1,
    createdAt,
    source: { home: options.home, dataDir: options.dataDir, sqlite: options.sqlite },
    database: {
      bytes: databaseBytes,
      sha256: copy.sha256,
      migrations,
      checked: copy.check,
    },
    files,
    artifacts: options.input.artifacts === true,
    skipped,
    excluded,
  }
  const sources: ReadonlyArray<ArchiveFile> = [
    { path: 'database.sqlite', file: snapshot, size: databaseBytes },
    ...collected.map(entry => ({ path: entry.path, file: entry.file, size: entry.size })),
  ]
  // A staging directory of this attempt's own, beside the destination: the rename stays on one filesystem, two attempts
  // never share a path, and the scope removes the stage when the backup fails or is interrupted.
  const stage = yield* ownedDirectory({ directory: destination, prefix: '.notrecode-backup-', given: options.paths?.stage }).pipe(
    Effect.mapError(io('could not create a staging folder')),
  )
  const staged = path.join(stage, path.basename(archive))
  const writing = BackupArchive.write({
    target: staged,
    mtime: Math.floor(createdAt / 1000),
    level: options.level ?? defaultLevel,
    entries: [{ path: 'manifest.json', bytes: new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`) }, ...sources],
  }).pipe(Effect.mapError(readError('write the archive')))
  const written = yield* minFreeBytes > 0 ? Effect.raceFirst(writing, spaceRunsOut(destination, minFreeBytes)) : writing
  // Read back before it gets its name, and before anything older may go.
  const checked = yield* options.checkInChild === true && options.starter !== undefined
    ? nicedCheck({ archive: staged, starter: options.starter })
    : check({ archive: staged })
  if (checked.sha256 !== written.sha256)
    return yield* new ArchiveInvalid({
      message: `the archive reads back differently from what was written to ${staged}`,
      hint: 'Check the disk, then retry. The archive was removed; the backups you have are untouched.',
    })
  // Asked again: the copy and the archive take minutes.
  yield* nameIsFree
  yield* fs.rename(staged, archive).pipe(Effect.mapError(io('could not write the archive')))
  // The new name itself, on the disk too. Not every file system can do this for a folder, and the archive's bytes are safe.
  yield* Effect.ignore(Effect.scoped(Effect.flatMap(fs.open(destination, { flag: 'r' }), folder => folder.sync)))
  yield* record({ archive, checked }).pipe(Effect.mapError(io('could not record the archive checksum')))
  yield* Effect.annotateCurrentSpan({ files: files.length, bytes: written.bytes })

  return {
    archive,
    bytes: written.bytes,
    sha256: written.sha256,
    createdAt,
    files: files.length,
    database: { bytes: databaseBytes, migrations: migrations.length },
    artifacts: manifest.artifacts,
    skipped,
    excluded,
  } satisfies BackupResult
}, Effect.scoped)

const DataLocation = Schema.Struct({ dataDir: Schema.optionalKey(Schema.String), sqlite: Schema.optionalKey(Schema.String) })

/**
 * Whether `child` is `parent` or inside it, by path components rather than by string prefix: `…/home-sibling` is not
 * inside `…/home`, and neither is a `..` that climbs out. `Path.relative` answers exactly that.
 */
const contained = (path: Pick<Path.Path, 'relative' | 'sep' | 'isAbsolute'>, parent: string, child: string) => {
  const relative = path.relative(parent, child)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** Where the restored config puts the data directory and the database: the runtime's own defaults (`data/notrecode.sqlite`). */
const locationsOf = Effect.fn('locations of')(function* (options: { readonly home: string; readonly config: Uint8Array | undefined }) {
  const path = yield* Path.Path
  const parsed =
    options.config === undefined
      ? {}
      : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DataLocation))(new TextDecoder().decode(options.config)).pipe(Effect.orElseSucceed(() => ({})))

  const dataDir = path.resolve(options.home, parsed.dataDir ?? 'data')
  return { dataDir, sqlite: path.resolve(dataDir, parsed.sqlite ?? 'notrecode.sqlite') }
})

/**
 * Reads and verifies an archive, and works out where each entry lands in `home`. Writes nothing but its own scratch
 * copy of the decompressed tar, which stays open for the restore that follows it; every entry is hashed as it streams.
 */
const plan = Effect.fn('installation restore plan')(function* (options: {
  readonly archive: string
  readonly home: string
  readonly current: { readonly home: string; readonly sqlite: string }
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const archivePath = path.resolve(options.archive)
  const opened = yield* BackupArchive.open(archivePath).pipe(
    Effect.mapError((reason: ArchiveInvalid | PlatformError.PlatformError) =>
      reason._tag === 'ArchiveInvalid'
        ? reason
        : failed(`could not read ${archivePath}: ${reason.message}`, 'Pass the path of a .tar.gz written by `notre backup create`.'),
    ),
  )
  const manifestBytes = yield* opened.bytesOf('manifest.json').pipe(Effect.option)
  if (Option.isNone(manifestBytes) || !opened.ranges.has('database.sqlite'))
    return yield* new ArchiveInvalid({
      message: `${archivePath} is not a notrecode backup (no manifest.json or database.sqlite)`,
      hint: 'Pass an archive `installation.backup` wrote.',
    })
  const manifest = yield* decodeManifest(new TextDecoder().decode(manifestBytes.value)).pipe(
    Effect.mapError(
      error =>
        new ArchiveInvalid({
          message: `the manifest is not readable: ${error.message}`,
          hint: 'The archive is from another tool or a newer notrecode; restore it with the build that wrote it.',
        }),
    ),
  )
  const expected = [{ path: 'database.sqlite', sha256: manifest.database.sha256 }, ...manifest.files]
  const checked = yield* Effect.forEach(expected, file =>
    Effect.map(
      opened.streamOf(file.path).pipe(
        Effect.flatMap(BackupArchive.hash),
        Effect.orElseSucceed(() => ''),
      ),
      sha => ({ path: file.path, ok: sha === file.sha256 }),
    ),
  )
  const mismatched = checked.filter(each => !each.ok).map(each => each.path)
  if (mismatched.length > 0)
    return yield* new ArchiveInvalid({
      message: `checksums do not match for ${mismatched.length} entr${mismatched.length === 1 ? 'y' : 'ies'}: ${mismatched.slice(0, 5).join(', ')}`,
      hint: 'The archive was changed or truncated after it was written; restore from another copy. Nothing was written.',
    })

  const home = path.resolve(options.home)
  const locations = yield* locationsOf({
    home,
    config: Option.getOrUndefined(yield* opened.bytesOf('home/config.json').pipe(Effect.option)),
  })
  // A config may name absolute `dataDir` and `sqlite` paths, and a restore joins nothing onto those: restoring a foreign
  // archive would then write its database over the installation that wrote it, still in use elsewhere. So an archive
  // from another home only counts as portable when both paths resolve inside the destination.
  const sourceHome = path.resolve(manifest.source.home)
  if (sourceHome !== home) {
    const escaped = [
      { key: 'dataDir', target: locations.dataDir },
      { key: 'sqlite', target: locations.sqlite },
    ].filter(each => !contained(path, home, each.target))
    if (escaped.length > 0)
      return yield* new ArchiveInvalid({
        message: `${archivePath} comes from ${sourceHome} and its config puts ${escaped.map(each => `${each.key} at ${each.target}`).join(' and ')}, outside ${home}`,
        hint: `Restoring it there would overwrite the installation that wrote it. Export a copy from a home whose config uses relative \`dataDir\` and \`sqlite\` paths (the defaults), then restore that archive into ${home}. Nothing was written.`,
      })
  }
  const targetOf = (file: string) => (file.startsWith('home/') ? path.join(home, file.slice(5)) : path.join(locations.dataDir, file.slice(5)))
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  // A file counts as unchanged when its bytes hash to what the manifest recorded: the copy on disk is read, never held.
  const actionOf = (target: string, sha256: string) =>
    Effect.gen(function* () {
      if (!(yield* exists(target))) return 'add' as const
      const current = yield* BackupArchive.hash(fs.stream(target, { chunkSize: BackupArchive.chunkSize })).pipe(Effect.option)

      return Option.isSome(current) && current.value === sha256 ? ('unchanged' as const) : ('change' as const)
    })
  const restored = yield* Effect.forEach(manifest.files, file =>
    Effect.map(actionOf(targetOf(file.path), file.sha256), action => ({ path: targetOf(file.path), entry: file.path, action })),
  )
  // The only file a restore removes: the target's kept sharing answer was decided for the database being replaced, so an
  // archive without one (an older build's) leaves the restored rows to be recognised at the next start (D189).
  const answer = path.join(home, recognised)
  const stale = !manifest.files.some(file => file.path === `home/${recognised}`) && (yield* exists(answer))
  const files = stale ? [...restored, { path: answer, entry: undefined, action: 'remove' as const }] : restored
  const fresh = !(yield* exists(path.join(home, 'config.json'))) && !(yield* exists(locations.sqlite))

  const atRestart = path.resolve(options.current.sqlite) === locations.sqlite
  return {
    archivePath,
    manifest,
    opened,
    files,
    plan: {
      archive: archivePath,
      home,
      fresh,
      createdAt: manifest.createdAt,
      sourceHome: manifest.source.home,
      verified: true,
      database: {
        target: locations.sqlite,
        action: (yield* exists(locations.sqlite)) ? ('change' as const) : ('add' as const),
        migrations: manifest.database.migrations.length,
        atRestart,
      },
      files: files.map(file => ({ path: file.path, action: file.action })),
      skipped: manifest.skipped,
      excluded: manifest.excluded,
      applied: false,
      next: `Run installation.restore with confirm: true (\`notre backup restore ${archivePath}${home === path.resolve(options.current.home) ? '' : ` --home ${home}`}\` --yes\`) to apply it.`,
    } satisfies RestorePlan,
  }
})

const preview = (options: { readonly archive: string; readonly home: string; readonly current: { readonly home: string; readonly sqlite: string } }) =>
  Effect.map(plan(options).pipe(Effect.scoped), each => each.plan)

/** Writes each file through a sibling temporary file and a rename, so an interrupted restore never leaves a half-written file. */
const restore = Effect.fn('installation restore')(function* (options: {
  readonly archive: string
  readonly home: string
  readonly current: { readonly home: string; readonly sqlite: string }
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const planned = yield* plan(options)
  const io = (target: string) => (error: { readonly message: string }) =>
    failed(
      `could not write ${target}: ${error.message}`,
      'Check the permissions and free space of the target home, then run the restore again; it is safe to repeat.',
    )
  const put = (target: string, source: Stream.Stream<Uint8Array, ArchiveInvalid | PlatformError.PlatformError>) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* Stream.run(source, fs.sink(`${target}.restoring`))
      yield* fs.rename(`${target}.restoring`, target)
    }).pipe(Effect.mapError(io(target)))
  yield* Effect.forEach(
    planned.files.filter(file => file.action !== 'unchanged'),
    file =>
      file.entry === undefined
        ? fs.remove(file.path, { force: true }).pipe(Effect.mapError(io(file.path)))
        : Effect.flatMap(planned.opened.streamOf(file.entry), source => put(file.path, source)),
    { discard: true },
  )
  const target = planned.plan.database.target
  const database = yield* planned.opened.streamOf('database.sqlite')
  if (planned.plan.database.atRestart) yield* put(stagedDatabase(target), database)
  else {
    // A WAL left by the previous database would be replayed onto the restored one.
    yield* Effect.forEach([`${target}-wal`, `${target}-shm`], file => fs.remove(file, { force: true }), { discard: true }).pipe(Effect.mapError(io(target)))
    yield* put(target, database)
  }
  yield* Effect.annotateCurrentSpan({ files: planned.files.length, atRestart: planned.plan.database.atRestart })

  return {
    ...planned.plan,
    applied: true,
    next: planned.plan.database.atRestart
      ? 'Restart NOTREcode (stop `notre serve` and the web server first): the restored database is swapped in at the next start.'
      : `Restored. Use it with NOTRECODE_HOME=${planned.plan.home} notre status; export the secret variables the config references, then run \`notre plugins sync\` if plugins had dependencies.`,
  } satisfies RestorePlan
}, Effect.scoped)

const archiveName = /^notrecode-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.tar\.gz$/u
/** How often a join looks at the record, and how long it waits before answering with its own next step. */
export const gateWait = { every: '5 seconds', waitFor: '2 hours' } as const

/**
 * One attempt's child: the arguments it takes, and the exit code this server waits for. The real one runs the command this
 * build resolved (`child-command.ts`) and detaches it (`backup-main.ts`) so a restart cannot kill it; a test names its own.
 */
export interface GateLaunch<R = never> {
  readonly launch: (input: {
    readonly args: ReadonlyArray<string>
  }) => Effect.Effect<{ readonly pid: number; readonly exitCode: Effect.Effect<number> }, BackupFailed | ArchiveInvalid | PlatformError.PlatformError, R>
}

/**
 * Starts `child` under `nice -n 19`, detached, and lets go of it: the spawn's scope is closed at once, and an unref'ed
 * child is not the scope's to kill, so a restart lands on a live backup instead of a corpse.
 */
const nodeLauncher = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service'], child: ChildCommand): GateLaunch => ({
  launch: input =>
    Effect.gen(function* () {
      const handle = yield* Effect.scoped(
        spawner
          .spawn(
            ChildProcess.make('nice', ['-n', '19', child.execPath, '--no-warnings', ...child.args, ...input.args], {
              stdin: 'ignore',
              stdout: 'ignore',
              stderr: 'ignore',
              detached: true,
            }),
          )
          .pipe(
            Effect.tap(handle => handle.unref),
            Effect.mapError(error => failed(`could not start the backup child: ${error.message}`, 'Check that `nice` is on PATH, then retry.')),
          ),
      )

      return {
        pid: Number(handle.pid),
        exitCode: handle.exitCode.pipe(
          Effect.map(Number),
          Effect.orElseSucceed(() => 1),
        ),
      }
    }),
})

/** What the gate's pacing is over: the cut backoff, the join's patience and the archive's level. */
export interface GatePacing {
  readonly retry: GateRetry
  readonly every: Duration.Input
  readonly waitFor: Duration.Input
  readonly level: number
  /** Verified gate backups that stay once a new one passed its check, the new one included. */
  readonly keep: number
  /** Free bytes a backup never takes. */
  readonly minFreeBytes: number
}

/** What a caller may override; every field it leaves unset keeps `gateDefaults`. */
export interface GateOptions {
  readonly retry?: Partial<GateRetry> | undefined
  readonly every?: Duration.Input | undefined
  readonly waitFor?: Duration.Input | undefined
  readonly level?: number | undefined
  readonly keep?: number | undefined
  readonly minFreeBytes?: number | undefined
}

/** Ten minutes after a cut and doubling, a join that looks every 5 s for two hours, level 3, two backups, 3 GB left free. */
export const gateDefaults: GatePacing = {
  retry: defaultRetry,
  every: gateWait.every,
  waitFor: gateWait.waitFor,
  level: defaultLevel,
  keep: 2,
  minFreeBytes: 3 * gigabyte,
}

/** The archives in `folder`, with the time their name says. */
const archivesIn = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => []))

  return names.flatMap(name => {
    const [, year, month, date, hour, minute, second] = archiveName.exec(name) ?? []
    return year === undefined ? [] : [{ file: path.join(folder, name), at: Date.parse(`${year}-${month}-${date}T${hour}:${minute}:${second}Z`) }]
  })
})

/**
 * The archives in `folder` whose record still matches and names SQLite's check, newest first. Reads no archive. One dated
 * in the future was made while the clock was wrong: it is a good backup of an unknown day, so it comes last.
 */
const verifiedIn = Effect.fnUntraced(function* (folder: string) {
  const latest = (yield* Clock.currentTimeMillis) + clockSlackMillis
  const found = yield* Effect.forEach(yield* archivesIn(folder), each =>
    Effect.map(trusted(each.file), known =>
      Option.isSome(known) && known.value.check !== undefined
        ? [{ file: each.file, createdAt: known.value.createdAt, dated: known.value.createdAt <= latest }]
        : [],
    ),
  )

  return found.flat().toSorted((a, b) => Number(b.dated) - Number(a.dated) || b.createdAt - a.createdAt)
})

/** When the newest verified backup of this home was made, a person's or the gate's, without one dated in the future. Reads records only. */
const newestVerified = Effect.fn('installation newest verified backup')(function* (home: string) {
  const path = yield* Path.Path
  const directory = path.join(home, 'backups')
  const found = [...(yield* verifiedIn(directory)), ...(yield* verifiedIn(path.join(directory, 'gate')))].filter(each => each.dated)

  return found.reduce<number | undefined>((newest, each) => (newest === undefined || each.createdAt > newest ? each.createdAt : newest), undefined)
})

/**
 * The newest verified `notrecode-*.tar.gz` in `<home>/backups` or the gate's own `<home>/backups/gate`, when it was
 * created within `maxAgeMillis`; else a gate backup into `backups/gate`. Verified: its checksums hold and its database
 * passed SQLite's check. An archive whose size and mtime match its record is trusted: checking a 1.7 GB archive costs
 * minutes, and the daily passes ask once each. The rest get `check`, in a niced child when the plugin can spawn one.
 *
 * Once a new gate backup is verified, only the newest `keep` verified gate backups stay. A backup a person took, and an
 * archive nobody could verify, are never counted and never removed.
 *
 * The attempt itself runs in a child that outlives this server (`backup-main.ts`, `gate-backup.ts`): a restart lands on a
 * backup that is still running and joins it instead of killing it and starting over, an attempt whose owner is dead is
 * cleaned up and paces the next one, and a prune still only ever follows a verified archive.
 */
const recentBackup = Effect.fn('installation recent backup')(function* (options: {
  readonly home: string
  readonly dataDir: string
  readonly sqlite: string
  readonly maxAgeMillis: number
  /** Fails instead of taking a backup when none is young enough. */
  readonly reuseOnly?: boolean | undefined
  /** Runs the full check and the backup in niced children; without it both run in this process. */
  readonly spawner?: ChildStarter | undefined
  readonly gate?: GateOptions | undefined
  /** Starts the attempt's child; the spawner's own `nice` child unless a test names one. */
  readonly launcher?: GateLaunch<FileSystem.FileSystem | Path.Path | SqlClient.SqlClient> | undefined
  /** Whether a recorded pid is still the gate backup; `ps` on a host that can spawn one, always-true without it. */
  readonly alive?: ((pid: number) => Effect.Effect<boolean>) | undefined
  /** Free bytes beside the archives; `statfs` unless a caller says otherwise. */
  readonly freeBytes?: ((directory: string) => Effect.Effect<number, BackupFailed>) | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const pacing: GatePacing = {
    retry: {
      firstMinutes: options.gate?.retry?.firstMinutes ?? defaultRetry.firstMinutes,
      maxMinutes: options.gate?.retry?.maxMinutes ?? defaultRetry.maxMinutes,
    },
    every: options.gate?.every ?? gateDefaults.every,
    waitFor: options.gate?.waitFor ?? gateDefaults.waitFor,
    level: options.gate?.level ?? gateDefaults.level,
    keep: options.gate?.keep ?? gateDefaults.keep,
    minFreeBytes: options.gate?.minFreeBytes ?? gateDefaults.minFreeBytes,
  }
  const directory = path.join(options.home, 'backups')
  const gate = path.join(directory, 'gate')
  const stateFile = path.join(gate, recordName)
  const freeBytesOf = options.freeBytes ?? freeBytes
  const spawner = options.spawner
  // Where this build can start the backup from: the source file in a checkout, the running bundle re-entered otherwise
  // (`child-command.ts`). A spawner that can reach neither is answered out loud, never by silently working here.
  const backupChild = spawner === undefined ? undefined : yield* Child.of({ entry: Child.backup, execPath: spawner.execPath, script: spawner.script })
  const aliveOf = options.alive ?? (spawner === undefined ? undefined : Gate.ownedBy(spawner.service))
  const launcher = options.launcher ?? (spawner === undefined || backupChild === undefined ? undefined : nodeLauncher(spawner.service, backupChild))
  /** The recorded check of an archive, else a full one, which is then recorded. */
  const verify = (archive: string) =>
    Effect.gen(function* () {
      const known = yield* trusted(archive)
      if (Option.isSome(known)) return known.value
      const checked = yield* spawner === undefined ? check({ archive }) : nicedCheck({ archive, starter: spawner })
      yield* Effect.ignore(record({ archive, checked }))

      return checked
    })
  const now = yield* Clock.currentTimeMillis
  // A date in the future is not young: a clock set back would otherwise stop every backup until it caught up.
  const young = (createdAt: number) => createdAt <= now + clockSlackMillis && now - createdAt < options.maxAgeMillis
  // By the time in its name first, so an old archive is never read to learn that it is old.
  const candidates = [...(yield* archivesIn(directory)), ...(yield* archivesIn(gate))].filter(each => young(each.at)).toSorted((a, b) => b.at - a.at)
  for (const each of candidates) {
    const known = yield* Effect.option(verify(each.file))
    if (Option.isSome(known) && known.value.check !== undefined && young(known.value.createdAt))
      return { archive: each.file, createdAt: known.value.createdAt, taken: false }
  }
  if (options.reuseOnly === true)
    return yield* failed('there is none, and this ask takes none', 'Run `notre backup create`, or wait for the next pass that takes one.')
  const databaseBytes = yield* databaseSize(options.sqlite).pipe(
    Effect.mapError(error => failed(`could not read ${options.sqlite}: ${error.message}`, 'Retry.')),
  )
  yield* fs
    .makeDirectory(gate, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(error => failed(`could not create ${gate}: ${error.message}`, 'Check the permissions of the home folder.')))
  // An archive that verifies ends the gate's pacing: the next ask wants its own archive, not this one's cut.
  const finished = (archive: string, taken: boolean) =>
    Effect.gen(function* () {
      const checked = yield* verify(archive)
      if (checked.check === undefined)
        return yield* failed(`${archive} holds a database nobody checked`, 'Nothing older was removed. Run `notre backup create` to take a checked one.')
      // Only now may an older one go, and only one this feature made, recorded and checked. Each is removed by its name.
      const older = (yield* verifiedIn(gate)).filter(each => each.file !== archive).slice(pacing.keep - 1)
      yield* Effect.forEach(older, each => Effect.ignore(Effect.andThen(fs.remove(each.file), fs.remove(recordOf(each.file), { force: true }))), {
        discard: true,
      })
      yield* Effect.ignore(Gate.removeState(stateFile))

      return { archive, createdAt: checked.createdAt, taken }
    })
  const cut = (state: GateState, removed: number, at: number) =>
    Effect.gen(function* () {
      yield* Effect.logInfo(Gate.cutLine({ state, retry: pacing.retry, now: at, removed }))

      return yield* failed(
        Gate.cutLine({ state, retry: pacing.retry, now: at, removed }),
        'Nothing is pruned without a verified backup; `notre backup create` takes one now.',
      )
    })
  // A record the gate cannot write is its own refusal, never a platform error leaking into the operation's error type.
  const unrecorded = (error: { readonly message: string }) =>
    failed(`the gate's record could not be written: ${error.message}`, 'Check the permissions and free space of the backups folder, then retry.')
  const attemptOf = (state: GateState | undefined) => state?.attempt
  const current = yield* Gate.readState(stateFile)
  const alive = attemptOf(current) === undefined ? false : aliveOf === undefined ? true : yield* aliveOf(attemptOf(current)?.pid ?? 0)
  const decided = Gate.decide({
    state: current,
    alive,
    now,
    freeBytes: yield* freeBytesOf(gate),
    // A file clone takes no room at first; every other copy takes the database's size. The copy looks again by itself.
    needBytes: pacing.minFreeBytes + Math.ceil((archiveShare + (copies(spawner) && spawner.platform === 'darwin' ? 0 : 1)) * databaseBytes),
    retry: pacing.retry,
  })
  if (decided._tag === 'Reap') {
    // The cut is dated when the dead owner was found, not when this ask began: a wait measured from the wrong end is short.
    const at = yield* Clock.currentTimeMillis
    const reaped = yield* Gate.reap({ gate, record: stateFile, state: { ...current, attempt: decided.attempt }, now: at }).pipe(Effect.mapError(unrecorded))
    // It said why before it ended, and nobody was there to hear it: this is the first caller who can.
    if (decided.attempt.phase === 'failed') {
      yield* Effect.logInfo(Gate.cutLine({ state: reaped.state, retry: pacing.retry, now: at, removed: reaped.removed.length }))

      return yield* failed(
        decided.attempt.message ?? 'the gate backup failed without saying why',
        decided.attempt.hint ?? 'Run `notre backup create` to see the failure.',
        decided.attempt.reason,
      )
    }

    return yield* cut(reaped.state, reaped.removed.length, at)
  }
  if (decided._tag === 'Wait')
    return yield* cut({ cut: { at: decided.until - Gate.backoffMillis(pacing.retry, decided.attempts), attempts: decided.attempts } }, 0, now)
  if (decided._tag === 'Full')
    return yield* failed(
      `only ${decided.freeBytes} bytes are free beside ${gate}; a backup of the ${databaseBytes}-byte database needs ${decided.needBytes}`,
      'Free disk space, then retry.',
      'low-space',
    )
  if (decided._tag === 'Join') {
    const joined = yield* Gate.waitForAttempt({
      record: stateFile,
      attempt: decided.attempt,
      every: pacing.every,
      timeout: pacing.waitFor,
      ...(aliveOf === undefined ? {} : { alive: aliveOf }),
    })
    if (joined._tag === 'Finished') return yield* finished(joined.archive, false)
    if (joined._tag === 'TimedOut')
      return yield* failed(
        `${joined.attempt.archive} is still being written by the gate backup pid ${joined.attempt.pid}`,
        'It keeps running on its own; `notre backup recent` answers once it finishes.',
      )
    // The attempt ended badly: its owner died, or its child wrote why. Either way its working copies go, the cut it leaves
    // keeps the cuts before it, and this caller learns what happened instead of waiting for a record nobody will update.
    const at = yield* Clock.currentTimeMillis
    const ended = joined._tag === 'Lost' ? joined.attempt : decided.attempt
    const reaped = yield* Gate.reap({ gate, record: stateFile, state: { ...current, attempt: ended }, now: at }).pipe(Effect.mapError(unrecorded))
    if (joined._tag === 'Lost') return yield* cut(reaped.state, reaped.removed.length, at)
    yield* Effect.logInfo(Gate.cutLine({ state: reaped.state, retry: pacing.retry, now: at, removed: reaped.removed.length }))

    return yield* failed(joined.message, joined.hint, joined.reason)
  }
  const archive = path.join(gate, `notrecode-${timestamp(now)}.tar.gz`)
  // A spawner that cannot reach its own entry would have to back up inside a server a restart kills: refuse out loud.
  if (launcher === undefined && spawner !== undefined)
    return yield* failed(
      'this build cannot start the gate backup in a child: it ships neither backup-main.ts beside its modules nor a bundle to re-enter it',
      'Reinstall NOTREcode, then retry.',
    )
  // No way to start a child at all (a bare kernel, a worker): the attempt runs here, and names its working copies all the
  // same, so a kill leaves exactly what the next boot reaps.
  if (launcher === undefined) {
    const token = WallClock.randomId().slice(0, 8)
    const scratch = path.join(gate, `notrecode-backup-${process.pid}-${token}`)
    const stage = path.join(gate, `.notrecode-backup-${process.pid}-${token}`)
    const attempt: GateAttempt = { phase: 'running', pid: process.pid, startedAt: now, archive, scratch: [scratch, stage] }
    yield* Gate.writeAttempt(stateFile, attempt).pipe(Effect.mapError(unrecorded))
    const written = yield* backup({
      home: options.home,
      dataDir: options.dataDir,
      sqlite: options.sqlite,
      input: { out: archive },
      paths: { scratch, stage },
      level: pacing.level,
      minFreeBytes: pacing.minFreeBytes,
    }).pipe(Effect.tapError(error => Effect.ignore(Gate.writeAttempt(stateFile, { ...attempt, phase: 'failed', ...Gate.why(error) }))))
    yield* Gate.removeState(stateFile)

    return yield* finished(written.archive, true)
  }
  // The claim names this server, and the child replaces it with its own pid and its working copies within a second: a
  // sibling server that reads it in between joins the claim instead of starting a second backup. It keeps the record's
  // cut, so a boot inside a cut's wait still counts the cuts before it when this attempt is cut too.
  yield* Gate.writeAttempt(stateFile, { phase: 'claiming', pid: process.pid, startedAt: now, archive, scratch: [] }).pipe(Effect.mapError(unrecorded))
  // Not this server's to kill: the child finishes its archive even when this server goes, which is the whole point.
  const started = yield* launcher
    .launch({ args: [options.home, options.dataDir, options.sqlite, archive, gate, stateFile, String(pacing.level), String(pacing.minFreeBytes)] })
    .pipe(
      Effect.mapError(error =>
        'hint' in error
          ? error
          : failed(`the backup child could not start: ${error.message}`, 'Check that `nice` is on PATH and that NOTREcode may spawn processes, then retry.'),
      ),
    )
  const ended = yield* Effect.timeoutOption(started.exitCode, pacing.waitFor)
  if (Option.isNone(ended))
    return yield* failed(
      `${archive} is still being written by the gate backup pid ${started.pid}`,
      'It keeps running on its own; `notre backup recent` answers once it finishes. If this repeats, end that process, then retry.',
    )
  const exitCode = ended.value
  if (exitCode !== 0) {
    const failedState = yield* Gate.readState(stateFile)
    const at = yield* Clock.currentTimeMillis
    const reaped = yield* Gate.reap({ gate, record: stateFile, state: failedState ?? {}, now: at }).pipe(Effect.mapError(unrecorded))
    yield* Effect.logInfo(Gate.cutLine({ state: reaped.state, retry: pacing.retry, now: at, removed: reaped.removed.length }))
    return yield* failed(
      failedState?.attempt?.message ?? `the gate backup exited with ${exitCode} without saying why`,
      failedState?.attempt?.hint ?? 'Run `notre backup create` to see the failure.',
      failedState?.attempt?.reason,
    )
  }

  return yield* finished(archive, true)
})

/**
 * `recentBackup`, with anything the platform itself raised answered as the gate's own refusal: a full disk, a directory
 * it may not write, a child it may not start. The operation's error is `BackupFailed` or `ArchiveInvalid`, so a caller
 * (a prune, a compact) always learns the gate's reason and its next step.
 */
const recent = (options: Parameters<typeof recentBackup>[0]) =>
  recentBackup(options).pipe(
    Effect.mapError(error =>
      'hint' in error
        ? error
        : failed(`the gate backup could not run: ${error.message}`, 'Check the permissions and free space of the backups folder, then retry.'),
    ),
  )

export class InstallationBackup {
  static readonly backup = backup
  static readonly preview = preview
  static readonly restore = restore
  static readonly recent = recent
  static readonly check = check
  static readonly newestVerified = newestVerified
  static readonly defaults = gateDefaults
}
