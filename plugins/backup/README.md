# @notrecode/backup

Back up a whole installation to one archive, and restore it.

| Operation                     | What it answers                                                                                                                                                                                                 |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `installation.backup`         | one `.tar.gz` of a consistent SQLite snapshot (`VACUUM INTO`), config, the plugin lockfile, installed plugins, packs, skills, trust, onboarding state and thread settings, with a manifest of SHA-256 checksums |
| `installation.restorePreview` | what restoring an archive would do to a home: every checksum verified, each file added, changed or unchanged, the database added or replaced. Writes nothing                                                    |
| `installation.restore`        | applies that plan after `confirm: true`; restoring this installation's own open database stages it and the runtime swaps it in at the next start                                                                |

The runtime's `backup` built-in (on by default, free until called) loads this package and hands it the installation's
home, data directory and database. CLI: `notre backup create [--out] [--artifacts]`, `notre backup preview <archive> [--home]`,
`notre backup restore <archive> [--home] --yes`, generated from the exposures (`src/backup-plugin.ts`); Settings › Backup is
the plugin's own island (`src/ui/backup.ts`).

`installation.databaseSizes` (`notre backup sizes`) answers how large each table and its indexes are, their rows, their growth
per day and how much of the live file is free. The gate backup's child measures it on the copy it just made, because SQLite's
`dbstat` reads the whole file and would hold the server; a backup taken with `notre backup create` runs in the server and
measures nothing. The last 400 measurements stay in `<home>/backups/database-sizes.jsonl`: names, counts and sizes, no content.
Growth is counted from the oldest measurement of the last 30 days, at least half a day before the newest.
Settings › Backup draws that answer under the backups (`src/ui/database-sizes-view.ts`): the file and its free part, the tables
largest first with their indexes, and what measures next when nothing is measured. The page only reads: it never measures.

## What one archive holds

`installation.backup` writes one `.tar.gz` (plain ustar + gzip through the Web `CompressionStream`, so `tar -tzf` lists it
and no `node:` module is needed): `manifest.json` first (format, version, source paths, SHA-256 and size of every entry,
the `_migrations` rows, what was skipped and what is never copied), then `database.sqlite` from `VACUUM INTO` on the
runtime's own connection (consistent while runs write), then an allowlist: `home/{config.json,plugins.lock.json,trust.json,onboarding.json}`,
`home/{plugins,packs,skills}/`, `data/{config,plugin-history,archive}/` (`archive` holds the cold segments of pruned rows), and `home/artifacts/` with `artifacts: true`.

Never copied: `ai-accounts/` (official CLI logins hold credentials), `lkg/`, `cache/`, `backups/`, `processes/`, logs,
symbolic links and `node_modules/` (reported in `skipped`; `notre plugins sync` reinstalls). Secret values are never on disk:
config keeps `secret:ALIAS` and env var names.

`installation.restorePreview` (query) and `installation.restore` verify every checksum before writing anything, then write
each file through a sibling temp file and a rename; a restore never deletes files the archive does not hold. Data lands
where the restored `config.json` puts it (`dataDir`/`sqlite`, defaults `data/notrecode.sqlite`).

`test/backup.test.ts` proves a backup restored into a fresh home boots there with the same threads and the secret
reference (env var name), skips `node_modules`, `ai-accounts` and artifacts, and a second preview is all `unchanged`;
artifacts on request; restoring over the open database stages it and the next boot sees the pre-backup threads (fails
without the boot swap); a changed entry fails the checksum check before anything is written.

## Known limits

1. **Backups are built in memory.** The whole archive (database included) is held once compressed and once uncompressed,
   which [`test/backup-large.system.test.ts`](test/backup-large.system.test.ts) bounds from below: a home holding a 256 MB
   file is backed up and its restore previewed, each in a child capped at 128 MB. A streaming tar writer would lift that
   ceiling. No scheduled
   backups yet: a trigger calling `installation.backup` would do it.
2. **The staged swap is the runtime's.** `installation.restore` writes `<sqlite>.restore`; the boot swaps it in before
   SQLite opens (`packages/runtime/src/backup-staged.ts`), because that step must run with this plugin off or absent. The
   file name is the contract both sides read (`@notrecode/runtime-contracts/backup`). A boot while another process holds
   the database (`notre serve`, the supervisor) leaves the restore staged for the next start, and the swap keeps the
   replaced file as `<sqlite>.pre-restore`.
