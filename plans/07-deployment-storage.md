# Deployment and storage

## Local first (`MUST`)

One-command start, very quick boot, zero external services (T:1681: "think pi / pi-durable"). The local CLI never requires Alchemy, a cluster, Postgres, Redis, a VPN or a running web server. Budgets: [03-harness.md](03-harness.md#performance-budgets).

## Alchemy (`DECIDED`, T:2048 "we will use alchemy")

Alchemy is the deployment and provisioning tool for every non-local profile: switching between Cloudflare, AWS and a VPS should be easy. The repository ships **working Alchemy examples**, at minimum the user's personal deployments:

1. Cloudflare: Workers + Durable Objects control plane, R2 artifacts.
2. VPS: control plane + worker daemon.
3. AWS: control plane + worker (`DEFERRED` 2026-11-23: after Cloudflare and VPS).

Alchemy provisions infrastructure. It does not define runtime semantics: storage, durability and coordination guarantees remain the job of adapter plugins.

## Profiles (`PREFERRED`)

| Profile       | Storage                    | Durability                       | Execution                             | Notes                                                |
| ------------- | -------------------------- | -------------------------------- | ------------------------------------- | ---------------------------------------------------- |
| Minimal local | files / embedded SQLite    | local journal                    | local processes                       | default                                              |
| VPS / AWS     | SQLite or Postgres         | local journal or Effect Workflow | local + workers                       | optional Effect Cluster inside the installation      |
| Cloudflare    | Durable Object storage, R2 | Durable Objects                  | **external workers** for OS processes | Workers cannot spawn arbitrary processes or open UDP |

The same contracts run in every profile; capabilities differ and are advertised honestly.

## Storage capabilities (`OPEN`)

No giant SQL-shaped abstraction (T:1965). Adapters advertise specific guarantees: atomic append, compare-and-swap, transactions, leases, blobs, secondary indexes, full-text search. Operations declare which guarantees they need; configuration fails fast if a profile cannot provide them. Artifacts: filesystem, S3, R2.

## Storage engine and replication (`DECIDED`, 2026-12-20, owner approved the per-resource log, Litestream on servers and a Turso re-check at 1.0)

Keep SQLite through the native drivers; no engine migration ([research/sqlite-storage-2026-12-19.md](../research/sqlite-storage-2026-12-19.md)). Turso 0.8.4 failed our workload (no FTS5, `WITHOUT ROWID` experimental, a second process refused without experimental `multiprocess_wal`); libSQL/Turso stay an optional driver, re-checked at Turso 1.0. Order, each step reversible:

1. Scheduled backups with a restore drill (`integrity_check`, row counts); a safe restore swap that refuses an open home and keeps the replaced file.
2. Growth control (`DECIDED`, 2026-12-20, owner approved; built): roll up, then archive; never delete what cannot come back. Every deleting pass runs behind a verified backup younger than a day (`installation.recentBackup`, taking one when none is, one at a time per process, the two newest gate backups kept) and refuses with the reason when none can be taken. Daily, on by default: (a) every usage call is summed into its hour as it is stored (`usage_hours`, with its thread and participant; hours older than the table are added up in the background while the server is quiet, and read from their calls until then; no hour is ever cleared), and calls from UTC days older than 30 are written per day to a zstd segment under `<data>/archive/usage`, read back and checked, then deleted; `usage.restore` puts a day back; (b) settled `agent.turn` step results older than 7 days move to `<data>/archive/steps`, restored when a fork, replay or inspect reads them; (c) settled runs older than 30 days are written to `<data>/archive/runs`, counted in `runs_daily` and pruned; (d) the messages of a thread archived more than 30 days ago move to `<data>/archive/threads` (the newest message and every search row stay), written back on read, unarchive and federation export. Shrinking the file: one `runs.compactDatabase` (owner's OK; refused while a run is active, below twice the database in free disk, or without a fresh backup) switches to `auto_vacuum = INCREMENTAL` and truncates the WAL; after it, the daily sweep runs `runs.reclaimSpace` in short `incremental_vacuum` steps. Measured on a copy of the live database: 19.9 s, 1.82 GB to 1.61 GB (-12%). Usage index audit stays.
3. One per-resource application log `(resource, seq, writer_epoch, event_id)` appended in the domain transaction, epoch checked inside it, shadow mode first; it carries federation, browser cache and moves. Not the event bus, not the session extension.
4. Moves fence inside the database before reading the snapshot, never lift a fence after an ambiguous push, and ship only commits that survive power loss.
5. Servers only: Litestream for point-in-time restore. CRDT for drafts when concurrent editing ships.

Engines checked against this plan (2026-12-20). Kvist (kvistdb.org) is the product name of `tantaman/sqlite-mvcc`; one project, not two.

| Option                                          | Maturity                                | License | Concurrent writers                           | Replication                  | Durability                               | Node / Bun                 | FTS5 | Our files                   | Verdict                                                   |
| ----------------------------------------------- | --------------------------------------- | ------- | -------------------------------------------- | ---------------------------- | ---------------------------------------- | -------------------------- | ---- | --------------------------- | --------------------------------------------------------- |
| SQLite + per-resource log + Litestream (/Turso) | 25 years; our current engine            | PD      | one, WAL; batched writes keep the lock short | per-resource log; Litestream | WAL, `synchronous` per profile           | node:sqlite, bun:sqlite    | yes  | as is                       | keep                                                      |
| Kvist / sqlite-mvcc                             | early beta, ~11 commits, Racket runtime | MIT     | yes, SSI MVCC; conflicts retry (517)         | logical CDC slots, S3/R2     | group commit, power-loss trials (theirs) | N-API listed; Bun unlisted | no   | own format: dump and replay | watch; re-check when it has FTS5, a 1.0 and a Bun binding |

### BloodDB (read 2026-12-23, `REJECTED` as our engine; its branches are a `CANDIDATE` idea)

[BloodDB](https://github.com/0xkernveil/BloodDB) v0.4.1 is a one-file versioned document store written in Blood: an append-only log, copy-on-write 4 KiB pages, named snapshots, writable branches, diff, three-way merge. Judged on its code and documents, not on its age; nothing of it was run here.

| Question             | What it does                                                                                                                        | For us                                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Query                | get, scan, one scalar index, exact vector search. A SQL engine is out of its scope by its own roadmap                               | Loses SQL, joins, FTS5 and `effect/sql`, which our plugins' tables are written against              |
| Writers              | one per file; a lock conflict fails at once and one command opens and closes the file; a branch does not add a second writer        | Loses the WAL's readers beside a writer, and the wait on a busy lock                                |
| Hosts                | tested on macOS arm64 only; C ABI, Python and wasm, no Node binding; the browser build keeps the file in memory, 64 MiB at most     | Loses Bun, Linux servers and Durable Objects, whose storage is SQLite                               |
| Durability           | syncs before and after the root is published; faults are simulated, real power loss is not tested                                   | No gain over SQLite's WAL                                                                           |
| History and branches | a branch copies no values, `diff` lists what differs, `merge --dry-run` lists conflicts, `--if-head` refuses a write on an old view | The gain: an agent works on its own view of shared data and a person sees the merge before it lands |

What to take, without the database: a **view per agent** for data several agents edit (memory, settings, plans), as rows `(view, key, revision, value)` over one base revision in SQLite. Reading falls back to the base, merging is a query that lists the keys changed on both sides, and a write names the revision it read. It waits in [31](31-deferred.md) for a case where two agents overwrote each other.

## Operations

Backup with tested restore, export/import, local-to-cloud migration without changing resource identity, rolling upgrades with versioned protocols, a plugin lockfile.
