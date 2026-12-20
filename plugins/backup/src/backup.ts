import { Clock, Effect, FileSystem, Option, Path, PlatformError, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { type ArchiveFile, BackupArchive } from './backup-archive.ts'
import { ArchiveInvalid } from './backup-archive-error.ts'
import { BackupFailed, type BackupFile, type BackupInput, BackupManifest, type BackupResult, Migration, type RestorePlan, Skipped } from './backup-contracts.ts'
import { stagedDatabase } from '@notrecode/runtime-contracts/backup'

const homeFiles = ['config.json', 'plugins.lock.json', 'trust.json', 'onboarding.json']
const homeDirectories = ['plugins', 'packs', 'skills', 'profiles']
// `archive` holds the cold segments of pruned usage, runs and steps: without it a backup restores their totals but loses their rows.
const dataDirectories = ['config', 'plugin-history', 'archive']
const excluded = [
  'secret values: config keeps `secret:ALIAS` references and env var names only; export the variables on the restored machine',
  'ai-accounts: official CLI logins hold credentials; log in again with `notre accounts`',
  'lkg, cache, backups, processes, logs: rebuilt or machine-local',
]

const failed = (message: string, hint: string) => new BackupFailed({ message, hint })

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
          : failed(`could not read ${relative || root}: ${error.message}`, 'Check the permissions of the home directory, then retry.'),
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
    : failed(`could not ${what}: ${reason.message}`, 'Check the permissions and free space of the target directory, then retry.')

/**
 * Writes the archive. `VACUUM INTO` runs on the runtime's own connection, so the snapshot is consistent even while
 * runs write, and the live file is never copied byte by byte. Every file is read twice — once to hash it for the
 * manifest, once to write it — and never held: the archive is a stream, so a home of hundreds of MB costs one chunk.
 */
const backup = Effect.fn('installation backup')(function* (options: {
  readonly home: string
  readonly dataDir: string
  readonly sqlite: string
  readonly input: typeof BackupInput.Type
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const sql = yield* SqlClient.SqlClient
  const createdAt = yield* Clock.currentTimeMillis
  const io = (what: string) => (error: { readonly message: string }) =>
    failed(`${what}: ${error.message}`, 'Check the permissions and free space of the target directory, then retry.')
  const hashOf = (file: string) => BackupArchive.hash(fs.stream(file, { chunkSize: BackupArchive.chunkSize }))
  const archive = path.resolve(options.input.out ?? path.join(options.home, 'backups', `notrecode-${timestamp(createdAt)}.tar.gz`))
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-backup-' }).pipe(Effect.mapError(io('could not create a scratch directory')))
  const snapshot = path.join(scratch, 'database.sqlite')
  yield* sql.unsafe(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`).pipe(Effect.mapError(io('the database snapshot failed')))
  const migrationRows = yield* sql`SELECT plugin, id FROM _migrations ORDER BY plugin, id`.pipe(Effect.orElseSucceed(() => []))
  const migrations = yield* decodeMigrations(migrationRows).pipe(Effect.orElseSucceed(() => []))
  const databaseBytes = Number((yield* fs.stat(snapshot).pipe(Effect.mapError(io('could not read the snapshot')))).size)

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
    database: { bytes: databaseBytes, sha256: yield* hashOf(snapshot).pipe(Effect.mapError(io('could not read the snapshot'))), migrations },
    files,
    artifacts: options.input.artifacts === true,
    skipped,
    excluded,
  }
  const sources: ReadonlyArray<ArchiveFile> = [
    { path: 'database.sqlite', file: snapshot, size: databaseBytes },
    ...collected.map(entry => ({ path: entry.path, file: entry.file, size: entry.size })),
  ]
  const destination = path.dirname(archive)
  yield* fs.makeDirectory(destination, { recursive: true }).pipe(Effect.mapError(io('could not create the backup directory')))
  // A staging directory of this attempt's own, beside the destination: the rename stays on one filesystem, two attempts
  // never share a path, and the scope removes the stage when the backup fails or is interrupted.
  const stage = yield* fs
    .makeTempDirectoryScoped({ directory: destination, prefix: '.notrecode-backup-' })
    .pipe(Effect.mapError(io('could not create a staging directory')))
  const staged = path.join(stage, path.basename(archive))
  const written = yield* BackupArchive.write({
    target: staged,
    mtime: Math.floor(createdAt / 1000),
    entries: [{ path: 'manifest.json', bytes: new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`) }, ...sources],
  }).pipe(Effect.mapError(readError('write the archive')))
  yield* fs.rename(staged, archive).pipe(Effect.mapError(io('could not write the archive')))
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
  const files = yield* Effect.forEach(manifest.files, file =>
    Effect.map(actionOf(targetOf(file.path), file.sha256), action => ({ path: targetOf(file.path), entry: file.path, action })),
  )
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
    file => Effect.flatMap(planned.opened.streamOf(file.entry), source => put(file.path, source)),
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

export class InstallationBackup {
  static readonly backup = backup
  static readonly preview = preview
  static readonly restore = restore
}
