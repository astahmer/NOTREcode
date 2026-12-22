import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ArchiveInvalid } from './backup-archive-error.ts'

/** A backup or restore that could not finish; nothing was restored when it fails before writing. */
export class BackupFailed extends Schema.TaggedError<BackupFailed>()('BackupFailed', {
  message: Schema.String,
  hint: Schema.String,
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
  database: Schema.Struct({ bytes: Schema.Int, sha256: Schema.String, migrations: Schema.Array(Migration) }),
  files: Schema.Array(BackupFile),
  artifacts: Schema.Boolean,
  /** What the walk met but did not take (symbolic links, `node_modules`). */
  skipped: Schema.Array(Skipped),
  /** What is never backed up, with the reason. */
  excluded: Schema.Array(Schema.String),
})
export type BackupManifest = typeof BackupManifest.Type

export const BackupInput = Schema.Struct({
  /** Archive file to write. Default `<home>/backups/notrecode-<UTC timestamp>.tar.gz`. */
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
    'Write one archive (.tar.gz) of this installation: a consistent SQLite snapshot (VACUUM INTO), config.json, the plugin lockfile, installed plugins, packs, skills, trust and onboarding state, thread settings and hot plugin history, optionally the stored artifacts, with a manifest of SHA-256 checksums. Secrets stay references (`secret:ALIAS` and env var names); CLI logins and caches are never copied. Runs only when the user asked.',
  input: BackupInput,
  output: BackupResult,
  error: BackupError,
})

export const installationRestorePreview = defineOperation({
  id: 'installation.restorePreview',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Show what restoring a backup archive would do to a home (this one by default, or a fresh directory): checksums verified, each file added, changed, unchanged or removed, the database added or replaced. Changes nothing; installation.restore applies it.',
  input: RestorePreviewInput,
  output: RestorePlan,
  error: BackupError,
})

export const installationRestore = defineOperation({
  id: 'installation.restore',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Restore a backup archive into a home (this one by default, or a fresh directory) after verifying every checksum: overwrites the files it lists and the database; files the archive does not hold stay, except the kept sharing answer (sharing-recognised.json), removed when the archive has none so the restored database is recognised at the next start. Restoring this installation's own open database stages it and swaps it in at the next start. installation.restorePreview shows the same plan first. Overwrites state: requires confirm: true. Runs only when the user asked.",
  input: RestoreInput,
  output: RestorePlan,
  error: BackupError,
})

export const installationRecentBackup = defineOperation({
  id: 'installation.recentBackup',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'The newest backup archive in <home>/backups when its checksums verify and it is younger than `maxAgeHours`, else a new installation.backup, verified the same way. What a pass that deletes rows for good (usage and run archives) relies on. Runs only when the user asked or such a pass needs it.',
  input: Schema.Struct({
    maxAgeHours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 * 30 })).annotate({
      description: 'Reuse a verified backup younger than this many hours; otherwise take and verify a new one (1 to 720).',
    }),
  }),
  output: Schema.Struct({ archive: Schema.String, createdAt: Schema.Int, taken: Schema.Boolean }),
  error: BackupError,
})

export const backupOperations = [installationBackup, installationRestorePreview, installationRestore, installationRecentBackup] as const
