# Blind council: can our SQLite storage be trusted, and can it carry a per-resource log? (2026-12-19)

**Both answers came back 5/10. The engine and the migration ledger hold up. What falls short: restore is unsafe while
another process has the file open, nothing backs up on a schedule and there is no point-in-time restore, and the move
fence races the snapshot. A per-resource log needs one shared
write helper, because every store today opens its own transaction.** These findings feed
[plans/07 storage engine and replication](../plans/07-deployment-storage.md) and
[research/sqlite-storage-2026-12-19.md](sqlite-storage-2026-12-19.md).

Snapshot: the repo, renamed "Harness X", minus plans, research, `.tmp`, agent files and SQLite files. The seats were GPT
Astra (`codex exec -s read-only`, `CODEX_HOME` set to the codex-alex2 profile) and Opus (`claude -p`, Read/Grep/Glob
only). The answers are kept verbatim in `.tmp/megacook/2026-12-19/storage/blind/q{1,2}/`. Both rounds pass
`node --run council:check`.

| Question                                                               | Astra                                              | Opus                | Median |
| ---------------------------------------------------------------------- | -------------------------------------------------- | ------------------- | ------ |
| q1 How durable and recoverable is local SQLite today                   | 6/10 overall, high confidence (the checker read 5) | 5/10, medium        | 5      |
| q2 Can the code carry the per-resource log, fencing and backups design | 5/10, high                                         | 4.5/10, medium-high | 4.75   |

Failed seats: DeepSeek Flash and MiMo Flash hit their free-tier limits. The first q1 Astra run was interrupted and
rerun; the partial transcript is kept as `q1-astra.interrupted.out`.

## Checked against main

1. ✓ Restore swap: `packages/runtime/src/backup-staged.ts:16-17` deletes `-wal`/`-shm` and renames the file. It runs at
   boot (`packages/runtime/src/profiles.ts:358`) and does not exclude other processes. The README admits this
   (`plugins/backup/README.md:42`).
2. ✗ The supervisor opens SQLite without the configured `synchronous`
   (`plugins/processes/src/supervisor/daemon.ts:686`). Its connection opens `processes/processes.db`
   (`plugins/processes/src/protocol.ts:83`), a file of its own, never the installation database, so no write to
   shared rows skips the setting.
3. ✓ The codebase has no `integrity_check` or `quick_check` anywhere, and backups run only when asked.
4. ✓ Runs retention is off by default (`plugins/runs/src/settings.ts:33-41`). Nothing in
   `plugins/observability/src/usage-store-sql.ts` deletes or rolls up usage rows.
5. ✓ The move fence: messages are read at `plugins/federation/src/plugin.ts:976` but the fence is written at :1025,
   the version is computed locally at :1020, and a failed push lifts the fence at :1037 even when the outcome is
   ambiguous.
6. ✓ Publishing to the bus happens after the domain commit, not inside it (`plugins/threads/src/portable.ts:970-971`).
   The bus uses global offsets and prunes by age and count, so it cannot serve as the replication log.
7. ✓ `run_events.seq` is a single global `AUTOINCREMENT` (`plugins/runs/src/journal.ts:50`), not a per-run sequence.
8. ✓ One plugin writes another plugin's rows: `plugins/ai-accounts/src/store.ts:393` updates `usage_entries`.
9. ✓ Writable transactions begin `IMMEDIATE` on both drivers (`@effect/sql-sqlite-node` and `-bun` 4.1.7,
   `beginTransaction`). Opus was right; Astra could not see `node_modules`.
10. ✓ Local writes to a thread do not go through federation routing: the `host_records` fence only redirects peer
    calls (`plugins/federation/src/server.ts`), so the threads store, the CLI and the agent loop on the old host can
    still write a moved thread.
11. ✓ `plugins/backup/README.md:39` says an archive is "built in memory", but `plugins/backup/src/backup.ts:69` streams it.
    The README is out of date.
