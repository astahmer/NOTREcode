import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ArchiveInvalid } from './backup-archive-error.ts'

/** A backup or restore that could not finish; nothing was restored when it fails before writing. */
export class BackupFailed extends Schema.TaggedError<BackupFailed>()('BackupFailed', {
  message: Schema.String,
  hint: Schema.String,
  /** Why the copy of the database ended (`copy-errors.ts`): the name a caller matches. Absent for every other failure. */
  reason: Schema.optionalKey(Schema.String),
}) {}

/**
 * A manifest path is relative to the home (`home/…`) or the data directory (`data/…`), and a restore joins it onto
 * that target: an absolute path or a `..` segment would place the file somewhere else entirely. The manifest decode
 * refuses one, so a crafted archive fails with `ArchiveInvalid` before any target is planned. Both separators are
 * read as separators, because a `path.join` on Windows resolves `home\\..\\x` too.
 */
const withinTarget = (path: string) => {
  const prefix = /^(?:home|data)\//.exec(path)?.[0]
  if (prefix === undefined) return false
  const rest = path.slice(prefix.length)
  return rest !== '' && rest.split(/[\\/]/).every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

const BackupPath = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter<string>(path =>
      withinTarget(path)
        ? undefined
        : `${path} would be restored outside the home: a manifest path starts with \`home/\` or \`data/\` and has no \`..\` segment`,
    ),
  ),
)

export const BackupFile = Schema.Struct({ path: BackupPath, bytes: Schema.Int, sha256: Schema.String })
export type BackupFile = typeof BackupFile.Type

export const Skipped = Schema.Struct({ path: Schema.String, reason: Schema.String })
export const Migration = Schema.Struct({ plugin: Schema.String, id: Schema.String })

/**
 * `manifest.json`, the first entry of every archive. File paths start with `home/` (relative to the home) or `data/`
 * (relative to the data directory), so a restore can place them under another home with another data directory.
 */
export const BackupManifest = Schema.Struct({
  format: Schema.Literal('notrecode-backup'),
  version: Schema.Literal(1),
  createdAt: Schema.Int,
  source: Schema.Struct({ home: Schema.String, dataDir: Schema.String, sqlite: Schema.String }),
  database: Schema.Struct({
    bytes: Schema.Int,
    sha256: Schema.String,
    migrations: Schema.Array(Migration),
    /** SQLite's own check the copy passed before it was archived. Absent: nobody opened it, so it never counts as verified. */
    checked: Schema.optionalKey(Schema.Literals(['quick', 'full'])),
  }),
  files: Schema.Array(BackupFile),
  artifacts: Schema.Boolean,
  /** What the walk met but did not take (symbolic links, `node_modules`). */
  skipped: Schema.Array(Skipped),
  /** What is never backed up, with the reason. */
  excluded: Schema.Array(Schema.String),
})
export type BackupManifest = typeof BackupManifest.Type

export const BackupInput = Schema.Struct({
  /** Archive file to write. Default `<home>/backups/notrecode-<UTC timestamp>.tar.gz`. A file that exists is never replaced: the backup is refused. */
  out: Schema.optionalKey(Schema.NonEmptyString),
  /** Also store `<home>/artifacts` (attachments, screenshots). Off by default because they can be large, yet they are not re-creatable: the database keeps only their hashes, so a backup without them restores rows whose content is gone. */
  artifacts: Schema.optionalKey(Schema.Boolean),
})

export const BackupResult = Schema.Struct({
  archive: Schema.String,
  bytes: Schema.Int,
  sha256: Schema.String,
  createdAt: Schema.Int,
  files: Schema.Int,
  database: Schema.Struct({ bytes: Schema.Int, migrations: Schema.Int }),
  artifacts: Schema.Boolean,
  skipped: Schema.Array(Skipped),
  excluded: Schema.Array(Schema.String),
})
export type BackupResult = typeof BackupResult.Type

const RestoreTarget = {
  /** The `.tar.gz` `installation.backup` wrote. */
  archive: Schema.NonEmptyString,
  /** Home to restore into: an empty or missing directory (a fresh home) or an existing one. Default this installation's home. */
  home: Schema.optionalKey(Schema.NonEmptyString),
}

const RestorePreviewInput = Schema.Struct(RestoreTarget)
const RestoreInput = Schema.Struct({ ...RestoreTarget, confirm: Schema.Literal(true) })

const Action = Schema.Literals(['add', 'change', 'unchanged'])
/** `remove`: only the target's kept sharing answer, when the archive carries none for the database it restores. */
const FileAction = Schema.Literals(['add', 'change', 'unchanged', 'remove'])

export const RestorePlan = Schema.Struct({
  archive: Schema.String,
  home: Schema.String,
  /** The target had neither a config.json nor a database. */
  fresh: Schema.Boolean,
  createdAt: Schema.Int,
  sourceHome: Schema.String,
  /** Every checksum in the manifest matched the archive's contents. */
  verified: Schema.Boolean,
  database: Schema.Struct({
    target: Schema.String,
    action: Action,
    migrations: Schema.Int,
    /** The target is the database this runtime has open: the restored copy is staged and swapped in at the next start. */
    atRestart: Schema.Boolean,
  }),
  files: Schema.Array(Schema.Struct({ path: Schema.String, action: FileAction })),
  skipped: Schema.Array(Skipped),
  excluded: Schema.Array(Schema.String),
  applied: Schema.Boolean,
  next: Schema.String,
})
export type RestorePlan = typeof RestorePlan.Type

const BackupError = Schema.Union([BackupFailed, ArchiveInvalid])

export const installationBackup = defineOperation({
  id: 'installation.backup',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Write one archive (.tar.gz) of this installation: a checked copy of the database as of one moment, config.json, the plugin lockfile, installed plugins, packs, skills, trust and onboarding state, thread settings and hot plugin history, optionally the stored artifacts, with a manifest of SHA-256 checksums. Secrets stay references (`secret:ALIAS` and env var names); CLI sign-ins and caches are never copied. Runs only when the person asked.',
  input: BackupInput,
  output: BackupResult,
  error: BackupError,
})

export const installationRestorePreview = defineOperation({
  id: 'installation.restorePreview',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Show what restoring a backup archive would do to a home (this one by default, or a fresh folder): checksums verified, each file added, changed, unchanged or removed, the database added or replaced. Changes nothing; installation.restore applies it.',
  input: RestorePreviewInput,
  output: RestorePlan,
  error: BackupError,
})

export const installationRestore = defineOperation({
  id: 'installation.restore',
  kind: 'mutation',
  personOnly: 'run `notre backup restore <archive>`',
  exposure: ['admin'],
  description:
    "Restore a backup archive into a home (this one by default, or a fresh folder) after verifying every checksum: overwrites the files it lists and the database; files the archive does not hold stay, except the kept sharing answer (sharing-recognised.json), removed when the archive has none so the restored database is recognised at the next start. Restoring this installation's own open database stages it and swaps it in at the next start. installation.restorePreview shows the same plan first. Overwrites state: requires confirm: true. Runs only when the person asked.",
  input: RestoreInput,
  output: RestorePlan,
  error: BackupError,
})

export const installationRecentBackup = defineOperation({
  id: 'installation.recentBackup',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'The newest backup archive in <home>/backups when its checksums verify, its database passed SQLite’s check and it is younger than `maxAgeHours`, else a new installation.backup, verified the same way. What a pass that deletes rows for good (usage and run archives) relies on. Runs only when the person asked or such a pass needs it.',
  input: Schema.Struct({
    maxAgeHours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 * 30 })).annotate({
      description: 'Reuse a verified backup younger than this many hours; otherwise take and verify a new one (1 to 720).',
    }),
    take: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'false: only reuse one, and fail when there is none young enough. Default true.',
    }),
  }),
  output: Schema.Struct({ archive: Schema.String, createdAt: Schema.Int, taken: Schema.Boolean }),
  error: BackupError,
})

export const DatabaseSizes = Schema.Struct({
  /** When the newest measurement was made; `null` when there is none yet. */
  measuredAt: Schema.NullOr(Schema.Int),
  /** The earlier measurement growth is counted from; `null` until two lie half a day apart. */
  since: Schema.NullOr(Schema.Int),
  /** The live database file, without its log. */
  fileBytes: Schema.NullOr(Schema.Int),
  /** The part of it no row uses; it goes back to the disk only when the database is compacted. */
  freeBytes: Schema.NullOr(Schema.Int),
  /** Largest first, indexes counted. */
  tables: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      rows: Schema.Int,
      bytes: Schema.Int,
      indexBytes: Schema.Int,
      /** Table and indexes together; `null` while unknown. */
      bytesPerDay: Schema.NullOr(Schema.Int),
      indexes: Schema.Array(Schema.Struct({ name: Schema.String, bytes: Schema.Int })),
    }),
  ),
  next: Schema.optionalKey(Schema.String),
})
export type DatabaseSizes = typeof DatabaseSizes.Type

export const installationDatabaseSizes = defineOperation({
  id: 'installation.databaseSizes',
  kind: 'query',
  exposure: ['admin'],
  description:
    'How much space each table of the database and its indexes take, their rows and growth per day, and how much of the file is free. Measured by each automatic backup on its own copy, so asking reads a small file and never the database; `measuredAt` says how old the answer is.',
  input: Schema.Struct({}),
  output: DatabaseSizes,
  error: BackupFailed,
})

export const backupOperations = [
  installationBackup,
  installationRestorePreview,
  installationRestore,
  installationRecentBackup,
  installationDatabaseSizes,
] as const
