# Is there a better embedded database than SQLite for us? (2026-12-19)

**No. Keep SQLite and the native drivers (`node:sqlite`, `bun:sqlite`, Durable Object storage). Spend the effort around
the engine: tested backups first, then one per-resource application log that carries federation, browser cache and
machine moves, with the epoch checked inside the write transaction.** Turso, the strongest challenger, failed our own
workload this week (no FTS5, `WITHOUT ROWID` gated, a second process refused). Status: `DECIDED` (owner, 2026-12-20).

The question, in the owner's words: is there anything better than SQLite (Turso or other) that is durable, multiplayer,
replicable, very fast and light, and not a Postgres-class server.

## What we run today

1. Port `@notrecode/storage` over Effect `SqlClient`; default driver `@notrecode/storage-sqlite` picks `node:sqlite` or
   `bun:sqlite` (`packages/storage/src/platform-sqlite.ts`); a Durable Object driver ships alongside. WAL,
   `synchronous=NORMAL` (FULL opt-in), `journal_size_limit` 64 MiB, busy timeout 5 s.
2. `plugins/storage-libsql` is a measured pilot, not shipped: +7–15 ms cold boot, 3–5× slower per statement in a
   transaction, 7.5 MiB native, refuses read-only opens.
3. Plugins rely on `WITHOUT ROWID` (12 stores), FTS5 (memory, sessions, thread search), `RETURNING` (~67 files),
   `ON CONFLICT` (~72), `VACUUM INTO` (5). No triggers, views, `ATTACH` or `STRICT`.
4. One installation file, read-only `dbstat` on 2026-12-19: 1.68 GB; messages 696 MiB, run activities 200, usage
   entries 177 plus ~150 of usage indexes, run records 85, run events 63. Server, CLI one-shots and the supervisor share
   it; `bus_events` is a cross-process feed polled by offset.
5. Backups: the backup plugin writes a `.tar.gz` of `VACUUM INTO` plus a SHA-256 manifest, streamed, on demand only, no schedule,
   no point-in-time restore. `poc/machine-home-handoff` moves an installation with an external CAS anchor
   (generation/epoch/holder) and a `VACUUM INTO` checkpoint.
6. Federation (plans/04): one authoritative writer per resource with fencing, CRDT only for drafts, offline merge
   deferred.

## Candidates

Source kinds: **measured** (our bench, below), **docs** (upstream README/docs fetched 2026-12-19), **stars** (Starboard
entry), **recall** (not checked).

| Element | Best product | How known | Constraint | Today | Verdict |
| --- | --- | --- | --- | --- | --- |
| Engine | SQLite via `node:sqlite` / `bun:sqlite` / DO | measured | one writer at a time (WAL) | shipped | keep |
| Rust rewrite, MVCC writers | Turso 0.8.4 (MIT) | measured + docs | pre-1.0; FTS5 missing; `WITHOUT ROWID`, triggers, views, attach, multiprocess WAL experimental; open 18–398 ms | none | skip as engine; re-check at 1.0 |
| Embedded replicas / sync | Turso Sync, libSQL | docs | star topology to Turso Cloud, last-push-wins; local sync server documented for dev only; libSQL in maintenance ("new features in Turso") | libSQL pilot | skip; keep pilot as optional driver |
| Continuous backup, PITR | Litestream 0.5.21 (Apache-2.0, beta) | docs | Go sidecar, adds `_litestream_lock` table | none | adopt on servers later, as an optional binary |
| Multi-writer CRDT tables | cr-sqlite, Corrosion, sqlite-sync | docs + recall | native extension, stale (cr-sqlite) or vendor-tied (sqlite-sync); gossip cluster (Corrosion) | none | skip; copy column-LWW shape only if offline merge ships |
| Page-level lazy replica | Graft (alpha) | docs | no JS binding | none | skip |
| FUSE / Raft replication | LiteFS, rqlite | stars + recall | FUSE/Linux only; rqlite is a server | none | skip |
| Row changesets | SQLite session extension in `node:sqlite` | measured + docs | absent in `bun:sqlite`, likely in DO; row diffs, no intent, net changes, no virtual tables | none | skip for shipping; optional Node test oracle |
| Client sync engines | LiveStore, Electric, PowerSync, Zero | stars | own a server or a schema; already rejected for the web client (`plans/work/web-sync-engine.md`) | none | skip |
| Drafts | Yjs / Loro | stars + recall | only for concurrent text | none | when concurrent drafts ship |
| Postgres-class | Postgres, PGlite | owner rule | heavy; PGlite single connection | deferred | out |

## Measured (our bench, `.tmp/megacook/2026-12-19/storage/bench/`)

Loaded laptop, 3 runs, ranges. `engines.mjs`, `mp.mjs`, `ship.mjs`.

| Engine | Open | Autocommit insert | Insert in tx | Point read | Thread page | Features |
| --- | --- | --- | --- | --- | --- | --- |
| node:sqlite | 0.5–8.3 ms | 36–187 µs | 6.7–32.7 µs | 2.7–3.7 µs | 176–261 µs | all pass |
| bun:sqlite | 3.7–5 ms | 62–152 µs | 6.3–35 µs | 5.6–16.4 µs | 80–306 µs | all pass |
| Turso 0.8.4 | 18–398 ms | 86–112 µs | 18–53 µs | 3.5–14.5 µs | 338–659 µs | FTS5 "no such module"; `WITHOUT ROWID` "experimental feature" |

1. Three concurrent writer processes × 2000 rows: `node:sqlite` 6001/6001; Turso default refused processes 2 and 3
   ("File is locked by another process"); Turso with experimental `multiprocess_wal` 6001/6001, file readable by
   `node:sqlite`.
2. Shipping 2000 messages of 450 B between two files (`ship.mjs`):
   1. Application log (resource, seq, epoch, JSON op) written in the domain transaction: write 15–34 µs/row, apply
      10–18 µs/row, 1.03 MB; replay applied 0, stale epoch rejected 1, gap detected at seq 2005.
   2. Session changeset of the same rows: 0.94 MB, apply 3–12 µs/row; replay raised 2000 conflicts and carries no
      epoch or order, so it would need the same envelope anyway.

## Councils

1. `ask-rephrased`, two rounds, two seats each: GPT Astra (`codex exec`) and Opus (`claude -p`); DeepSeek Flash and MiMo
   Flash failed on free-tier quota. Answers verbatim in `.tmp/megacook/2026-12-19/storage/r1-ask/` and `r2-ask/`.
   1. Round 1 both: keep SQLite, Litestream-style recovery, one per-resource sync protocol; split on the session
      extension.
   2. Round 2 both: explicit application log over changesets; skip sealed segments at 1.7 GB (retention and rollups
      first); cut a laptop WAL shipper; fencing is the top correctness risk: an external CAS cannot fence local commits,
      so check the epoch inside `BEGIN IMMEDIATE` and freeze every local writer before a move; plan log compaction
      (snapshot plus truncate) or storage doubles.
   3. Engine-change triggers both named: write contention that short transactions and a single writer cannot fix; Turso
      1.0 with FTS5 and non-experimental multi-process; the product turning hosted multi-tenant.
2. `blind-council` on the code snapshot: see [blind-council-storage-2026-12-19.md](blind-council-storage-2026-12-19.md).

## Staged plan (each step reversible; nothing migrates before the owner approves)

1. **Backups that are proven.** Schedule the existing backup plugin; add a restore drill (restore into a fresh file,
   `integrity_check`, row counts). Reversible: turn the schedule off.
2. **Growth control.** Retention or rollups for run activities and run events (~260 MB), audit the usage indexes
   (~150 MB beside 177 MB of rows). Reversible: retention is config.
3. **Write discipline audit.** Writable transactions already begin `IMMEDIATE` on both drivers
   (`@effect/sql-sqlite-node` and `-bun` 4.1.7 `SqliteClient.js`, `beginTransaction`); what is left is short
   transactions and autocommit hot paths (the bus). The three FTS5 tables store their own text copy (no
   `content=`), ~26 MiB today: not worth a migration yet.
4. **Per-resource application log** in shadow mode: written in the domain transaction, read by nobody, then shipped to
   a second file in a test, then used for the laptop↔VPS move. Epoch checked inside the transaction; freeze and drain
   all local writers before an anchor CAS. Reversible: drop the table.
5. **Servers only:** Litestream as an optional sidecar for point-in-time restore.
6. **Later, behind the driver port:** re-check Turso at 1.0 with this bench; CRDT for drafts when concurrent editing
   ships.

## Couldn't check

1. Durable Object storage behaviour (session extension, `ATTACH`, `VACUUM INTO`) — recall only.
2. Turso Sync self-hosted production server — docs say dev/testing; not run.
3. Litestream on our file and process mix — not run.
4. cr-sqlite maintenance status — recall.
