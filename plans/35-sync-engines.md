# 35 — One sync engine for our data, one sync for outside data

Status: building (owner, 2026-12-30: "Yes, in that order"; first block first). The owner asked for exactly two systems: one local-first
sync engine with optimistic requests, and one external data sync that is not a sync engine in the local-first sense.
Audit rows D5, D6, D7 in [plan 34](34-duplicate-systems.md).

Resume here: S1, S2a, S2b (the change log) and S3 are on main; S4a (the client sends `since` on a re-watch,
`^pgsnce4r`) is with the landing lead. S4b waits on S4c: the read (`.tmp/plan35/2026-12-31/S4b.md`) found that the
transport `optimistic` overlay keys a patch by one exact read, so it cannot change every list read of a project (read
all), shape a `threads.watch` feed, share guesses with other views of the page, or send a twice-pressed mark once after
reconnect. S4c is the design step that gives the overlay those, then S4b and the shared-panel views (S4d) move onto it.
Its draft (one ordered pending set per page, authority, reader and session; settled only by a read sent after the write
succeeded, SE11; kept only in S3's outbox) failed its gate: S4 code starts only when both seats score 8 or more, and
three rounds with Opus and Astra (the Flash seat unavailable) scored 6/8, 7/8 and 7/8 (rows and rounds:
`.tmp/s4c/2026-12-31/`). Cut smaller (orchestrator, 2026-12-31): the first slice is the overlay alone, in memory, with
no persistence and no offline merge; it settles on a fresh read and, when a delivery's outcome is unknown, drops the
guess and shows the server state (`^s4cvrt9m`). That slice is scored alone by Opus and Astra, 8 or more from both, in
two rounds at most, before code. The cut slice failed too, in three rounds: 7/7, 7/8, then 7/8
after folding round 2's edits (rows and rounds: `.tmp/s4c/2026-12-31/slice1/`). Both seats' last finding: reads run
concurrently on the server, so the order a client sends them cannot prove the order of their snapshots; a band stays
unless the pending read was sent after the band was admitted or comparable revisions prove it covers the band. S4 is
parked (orchestrator, 2026-12-31: no fourth round); S4b and S4d stay blocked, waiting on `^s4cvrt9m`. Retries bounded by the write record (S4e `^s4ertry7`), restores against removals across
sessions (S4f `^s4frstr9`) and persistence through S3's outbox (S4g `^s4gbxq2k`) wait on it, as do S4b and S4d.
S5 comes after S4 in the order below, so it waits too. E1 (backlog's GitHub tracker on outside-sync) is being built
(not verified, owner's order 416mw5f0); E2 and E3 follow it.

| Slice        | State                     | Revision                  | Proof                                                              |
| ------------ | ------------------------- | ------------------------- | ------------------------------------------------------------------ |
| S1           | on main                   | 9eda6278b8e               | docs only                                                          |
| S2a          | on main (server side)     | 786adf2898c               | fleet preflight babfcc9a38a464d5, unit 7d6fe2e6b5615e63            |
| S2b          | on main (batch 5)         | 3ae81369a777              | fleet unit f6102094d10f60da (104 tests), handover f07c1570601c4388 |
| S3           | on main (thread 784b668b) | 67587373ea4               | in that thread                                                     |
| S4a          | handed over               | lvxttyyy (keep/s4a-since) | fleet unit 139a6d54afaa8808 (70 tests)                             |
| S4c, S4b     | parked, S4b waits on S4c  |                           |                                                                    |
| S5–S7, E1–E3 | not started               |                           |                                                                    |

## 1. The question

What does a write look like from a click to every screen, for data our server owns, and what is the one other path
for data a remote service owns (GitHub, Linear)?

## 2. What exists

| Part                       | Where                                                                                                                             | What it does                                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Read cache                 | `packages/transport/src/client.ts:178-200` (`remember`, `remembered`, `watch`, `invalidate`, `forget`)                            | Keeps the last answer per read, shows it at once, resumes streams with a cursor                                                  |
| Optimistic patches         | `packages/transport/src/client.ts:202-212` (`optimistic`)                                                                         | Shows patches while a write runs; a failure takes them back; a success keeps them until a later read answers                     |
| Durable pending writes     | `packages/web-plugin/src/outbox.ts`                                                                                               | One storage item per entry, id made in the page, sent again after a reload; used by the message queue and drop                   |
| Two more optimistic layers | `packages/web-plugin/src/thread-guesses.ts`, `packages/web-plugin/src/shared-panel.ts`, `plugins/drafts/src/ui/draft-sync.ts:389` | Each keeps its own pending state                                                                                                 |
| Keyed values               | `plugins/shared-panels/src/store.ts:26` (`shared_panel_value`: latest value and revision per key)                                 | Last write wins per key, or revision-checked with `startsFrom`; no change log, so a reconnect gets the whole panel (`^pgsnce4r`) |
| Text                       | `plugins/drafts/src/store.ts:29-55` (`draft_documents`, `draft_snapshots`, `draft_updates`)                                       | Yjs updates appended per document, compacted into snapshots; spaces' page bodies are drafts                                      |
| External sync              | `packages/outside-sync` (contracts, three-way reconcile, store factory) in `workstream`; backlog's `sync.ts` + `trackers/`        | Two reconcilers for the same remotes                                                                                             |

An earlier council (`sync-engine-wide`, kept under the private council home) compared outside engines and voted to
keep ours: none gave resumed, guarded reads for less code. This plan keeps that verdict and unifies what we already have.

## 3. The design

**One engine, two merge types.** A synced _document_ is `(scope, owner, kind, id)` (today's shared panel address). It
holds keys; each key has a merge type declared by its kind as data:

1. `keyed`: today's behaviour, a JSON value per key, later write wins or revision-checked (`startsFrom`).
2. `text`: a Yjs document per key; the server merges updates ([plan 39](39-shared-text.md)).

Every accepted write appends one row to one change log per document (`seq`, writer, client, mutation id, key, the
change and its inverse). The log feeds four readers: resume (`since`), history and undo ([plan 38](38-shared-history.md)),
the agent hearing changes (`plugins/shared-panels/src/hear.ts`), and federation.

**One client path.** A view's write is a _mutation_: an id made in the page, the operation and its input, and a
`predict` patch the view can draw at once. It is kept in the outbox (survives a reload, `^pgkeept5`), drawn through the
transport's `optimistic` overlay, and sent in order per client. The server applies each mutation once (it keeps the last
count per writer and client, as `shared_panel_write` does today and Replicache does with its mutation ids) and answers with the resulting `seq`. When the stream brings a `seq` the
client drops the confirmed patches and draws the rest of the pending ones on top of the new server state (rebase). A
refused mutation is taken back and says why.

Any operation can be a mutation, not only shared values: `threads.mark` (today `thread-guesses.ts`) and the message
queue (today `outbox.ts` callers) move onto the same path. Golden rule 16: the `predict` is declared as data next to the
operation; an operation without one is sent, not predicted.

**External sync stays apart, on purpose.** `outside-sync` reconciles data a remote owns: three-way per field, a per-field
owner, proposals instead of silent overwrites, idempotent creates, no compare-and-set means no automatic update
(`packages/outside-sync/README.md`). It never feeds the local-first engine's log directly; a synced tracker issue becomes
an item through the owning plugin's operations, which may themselves be engine mutations.

## 4. Decisions

| Id   | Decision                                                                                                                                                                                                                                                          | Status                        |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| SE1  | Exactly two systems: the local-first engine for data our server owns, `outside-sync` for data a remote owns. A third needs a plans/09 row                                                                                                                         | `DECIDED` (owner, 2026-12-30) |
| SE2  | The engine is server-authoritative with client prediction (Replicache, Linear), not peer-to-peer CRDT everywhere. Offline merge without a server stays `DEFERRED` (plan 04 req. 6)                                                                                | `DECIDED` (owner, 2026-12-30) |
| SE3  | Yjs is the `text` merge type inside the engine, not a second engine. Keyed values do not become Yjs maps                                                                                                                                                          | `DECIDED` (owner, 2026-12-30) |
| SE4  | One change log per document, with each change's inverse; the latest-value table stays as the read index                                                                                                                                                           | `CANDIDATE`                   |
| SE5  | One client mutation path: outbox + transport `optimistic` + rebase on `seq`; `thread-guesses`, the shared-panel client state and the draft pending queue move onto it                                                                                             | `CANDIDATE`                   |
| SE6  | A mutation is applied once per `(client, count)`: built on the count `shared_panel_write` already keeps (last call per writer and client, late calls refused), not a new id scheme                                                                                | `CANDIDATE`                   |
| SE7  | One federation forwarder for engine documents replaces `remote-drafts.ts`; the host's copy is the only copy and its guards decide                                                                                                                                 | `CANDIDATE`                   |
| SE8  | Backlog's GitHub and Linear trackers move onto `outside-sync`; `backlog_sources` and the tracker push go                                                                                                                                                          | `CANDIDATE`                   |
| SE9  | The name of the engine and its operations (`sharedPanels.*` today) is chosen by `megacook` before S5, the first slice that adds public operation names; S2a adds an input field and S2b an internal table, both renamed in place with the rest (pre-release rule) | `OPEN`                        |
| SE10 | No server rebase of other people's work in the client: a refused or replaced key gives way and says so, as `startsFrom` does today                                                                                                                                | `CANDIDATE`                   |
| SE11 | An ordinary operation outside the engine (`threads.mark`, the queue) is confirmed by "a later read answers", as the transport does today; only engine documents rebase on `seq`                                                                                   | `CANDIDATE`                   |

## 5. Slices

Each lands alone, behind no flag (pre-release), and keeps every current caller working in the same change.

| Slice | What                                                                                                                                                                                                                                                                                                                                                                                  | Proof                                                                                                                                                                                                                                                                                                        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1    | Write SE1–SE3 and the reason for two systems into plans/09 (golden rule 15)                                                                                                                                                                                                                                                                                                           | docs only                                                                                                                                                                                                                                                                                                    |
| S2a   | `sharedPanels.watch` takes `since` (the panel and the newest revision the client holds); the first element then carries only what changed after it, or every entry when the panel changed or `since` is further back than the removed keys a panel remembers; every element says the panel's newest revision (`upTo`), so a client knows its own changes have come back (`^pgsnce4r`) | unit: write 3 changes, watch from revision 1, the first element holds exactly 2 with `all: false` and `upTo` 3; a `since` older than the remembered removed keys answers `all: true`; a `since` for another panel answers `all: true`; nothing changed since answers no entries with `upTo` equal to `since` |
| S2b   | Server change log per document with `seq` and inverse, written in the same transaction as the value table                                                                                                                                                                                                                                                                             | unit: write 3 changes, the log holds 3 rows in order with their inverses; applying the inverses in reverse gives back the first values; a write that gave way writes no row                                                                                                                                  |
| S3    | The shared-panel client keeps each write's `count` in the outbox across a reload; the server rule of SE6 stays the one already in `shared_panel_write` (`^pgkeept5`)                                                                                                                                                                                                                  | unit: A, B, replay A → A refused as late, B kept; same count twice → stored once; two tabs of one client (two client ids) both kept; a crash between apply and answer, replayed → stored once. web-testing: write, reload before the answer, exactly one change in the log                                   |
| S4    | Shared-panel views draw through the transport `optimistic` overlay and rebase on `seq`; `thread-guesses.ts` moves onto the same path with "a later read answers" (SE11); their own pending state goes                                                                                                                                                                                 | unit with `TestClock`: two pending writes, a remote change arrives between them, the view ends equal to a fresh read and never shows the pre-write value; a mark pressed twice offline is sent once after reconnect                                                                                          |
| S4a   | The shared-panel client keeps the newest revision it read (`upTo`) and sends `since` on a re-watch; only the first answer of a watch counts as a fresh read (`^pgsnce4r`)                                                                                                                                                                                                             | unit: a re-watch sends `since` with the revision read; a live change after the first answer leaves `fulls` as it was, so a call lost after it is not taken as read                                                                                                                                           |
| S4b   | `thread-guesses.ts` moves onto the shared-panel pending path with "a later read answers" (SE11)                                                                                                                                                                                                                                                                                       | unit with `TestClock`: a guess stays until a later read answers it, then goes                                                                                                                                                                                                                                |
| S4c   | The transport `optimistic` overlay settles on a revision instead of a timer and carries the count, retries and refusals; the shared-panel views then draw through it and their own pending state goes                                                                                                                                                                                 | the S4 unit above                                                                                                                                                                                                                                                                                            |
| S5    | `predict` declared as data next to an operation; the message queue's outbox moves onto the shared mutation path; queued ordinary operations are deduplicated by the kernel's `IdempotencyStore` (`packages/kernel/src/idempotency.ts:24`, SQL store `packages/storage/src/idempotency-store.ts:31`), not a new rule                                                                   | unit: an operation without `predict` is sent and not drawn early; a queued operation replayed with its key runs once across a restart; tree rule refuses a second optimistic store in `packages/web-plugin`                                                                                                  |
| S6    | Drafts' update log becomes the engine's `text` documents (plan 39 T1 builds the type); drafts keeps its operations as the composer API                                                                                                                                                                                                                                                | migration test: old `draft_updates` rows read back as the same text; the existing drafts tests stay green                                                                                                                                                                                                    |
| S7    | One federation forwarder for engine documents; `remote-drafts.ts` deleted; shared values work across installations                                                                                                                                                                                                                                                                    | system test on a fleet host (two scratch installations): a value set by the guest shows on the host, refused without a write grant                                                                                                                                                                           |
| E1    | `outside-sync` gains backlog's needs (comments, labels, the import key); backlog's GitHub tracker runs on it                                                                                                                                                                                                                                                                          | contract test runs the same cases against `outside-sync`'s in-memory remote and backlog's old tracker; then the old tracker is deleted                                                                                                                                                                       |
| E2    | Backlog's Linear tracker moves the same way; `backlog/src/sync.ts` and `trackers/` deleted                                                                                                                                                                                                                                                                                            | same contract test; `node --run lint:unused` shows the old exports gone                                                                                                                                                                                                                                      |
| E3    | One list of tracker sources across backlog and workstream (`workstream.backends` reads both)                                                                                                                                                                                                                                                                                          | unit: a source registered once appears in both plugins' lists                                                                                                                                                                                                                                                |

Order: S1 → S2a → S2b → S3 → S4 → SE9 name → S5 (S2b stores the inverse that plan 38 H1 tests; there is one inverse, not two); S6 after plan 39 T1; S7 after S6. E1–E3 run in parallel with S2–S5 (other files).

## 6. Out of scope

Peer-to-peer merge without a server; a query language over synced data (Zero's ZQL); syncing whole SQLite tables to
the browser (ElectricSQL); iframe panels (slice 6 of shared panels, another thread); the rename itself (SE9 decides it).

## 7. References studied

| Reference                   | What we take                                                                                                         | Source                                                             |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Replicache (leader)         | Mutators run locally then on the server; pending mutations kept locally; rebase on pull; last mutation id per client | read: doc.replicache.dev/concepts/how-it-works (2026-12-30)        |
| Linear sync engine (leader) | Server-authoritative object graph, transactions queued on the client, sync id per change                             | _(recall)_: talks and posts; not opened today                      |
| Zero (leader)               | Custom mutators shared by client and server                                                                          | couldn't check: its mutator page answered 404 on 2026-12-30        |
| Yjs (open source)           | Update log, snapshots, `RelativePosition`, `UndoManager`                                                             | read in `node_modules/.pnpm/yjs@13.6.33` (`dist/src/utils/*.d.ts`) |
| Our `outside-sync`          | Three-way reconcile, per-field owner, proposals; built after studying Linear, Replicache, ElectricSQL                | `packages/outside-sync/README.md`                                  |

## Council

Seats Claude Opus 5.6 and GPT 6.3 Astra, read-only, invented data only; rounds kept in `.tmp/council/2026-12-30/r1` and
`r2` of the planning workspace (`council:check` passed both). Two seats: the DeepSeek Flash seat was skipped by the
orchestrator's decision (2026-12-30), and the owner read the plans on these two.

| Round                 | Opus | Astra | Median |
| --------------------- | ---- | ----- | ------ |
| 1 (first draft)       | 6    | 7     | 6.5    |
| 2 (round 1 folded in) | 7    | 9     | 8      |

Every round-2 finding was checked against the code and folded in this revision. Open: SE9, the engine's name, goes through `megacook` before S2. Both seats asked for the dedup tests of S3 to be the first thing written.
