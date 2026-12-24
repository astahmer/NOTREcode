---
work: plan
id: wbsync01
workstream: rcjhw814
short: Sync
audience: internal
---
# Web client sync engine: one cache, diffs only, pages

> Status (2026-12-18, refreshed 16:10 UTC on `main` `ac52f9c2`): **planned; S0 and S1 next.** Option C is
> `PREFERRED` (council of three below); both open questions are answered (Decisions). Owner ask `^n31anv3z`.
> Supersedes the "Next revisions" list of
> [research/web-traffic-2026-12-16.md](../../research/web-traffic-2026-12-16.md) and continues
> [web-load-and-fetch](web-load-and-fetch.md) (L1–L4 landed; its L5 and L7 fold into S5 here).

## The ask

1. The web page keeps one client-side cache of what the server already sent, and a view that mounts again reads it
   instead of asking again.
2. After the first answer, the server sends only what changed (diffs), never the whole list or catalog again.
3. Lists and histories come in pages; the design copies the best existing sync engines (localfirst.fm's landscape,
   Starboard) instead of inventing one.
4. A person's write shows at once in every view that reads the same data (answering a question updates the
   Questions panel, the thread's question card and the inbox count before the server answers), and is undone in
   every one of them if the write fails (owner, 2026-12-18, relayed by the orchestrator).

## Where the earlier work is

| What                                                                               | Where                                                                                          | State                            |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------- |
| HAR + WebSocket recorder (`record --url`/`--dir`), redacted, per-operation summary | `verification/src/traffic/{capture,analyze}.ts`, `1b83646e`                                    | landed                           |
| Traffic audit, panel-by-panel subscriptions, 3 council rounds, 8-step plan         | `research/web-traffic-2026-12-16.md`, `2f691c83`                                               | landed                           |
| permessage-deflate, `{threadId}` placeholders, read-only polls, hidden-tab gating  | same research note, quick wins 2–5                                                             | landed                           |
| In-flight dedupe of identical reads, one hub per streamed read (VISION 16.38)      | `packages/transport/src/client.ts` (`sharingKey`, `queries`)                                   | landed                           |
| Remember a read's last answer (128 answers, page life)                             | `8171ea82`; no caller passes `remember` today, and no write drops an answer                    | landed, unused                   |
| Streams kept across a tab's Subscription restarts (`grace` timer, per key)         | `packages/web-plugin/src/kept-streams.ts` (thread view, run control)                           | landed; S1 owns teardown, see S1 |
| Bounded `threads.watch` snapshot; `runs.watch` per thread                          | `4b3cb0e4`, `ee3f06cf`                                                                         | landed                           |
| Shell thread titles from `threads.watch` instead of `threads.list`                 | `2e8f90c7`                                                                                     | landed                           |
| `packages/sync` (tracker sync engine)                                              | unlanded: `qtmwrnmp` + design revisions `nzuvwkzq`…`lumztpkm` (`keep/plans-revision-5-of-the`) | not this                         |

The older "sync engine" line (2026-12-07: research `nzuvwkzq`, `tskwmsrt`, `twttquwm`; `qtmwrnmp` "the pure core of a
sync engine for local and remote state"; `lumztpkm` "revision 5 of the sync engine design", which adds rows S4–S13 to
`workstream-backends.md`) is a **different engine**: it reconciles a local and a remote state per field for external
trackers (Linear, workstream B4–B9), with an outbox and proposals. None of it is on `main` (`packages/sync` does not
exist there). It has no subscriptions, no revisions and no query keys (council: 2/10 for reuse), so nothing here
builds on it and it stays on its keep bookmark for the workstream owner. Two consequences: this plan's client layer
never takes the name `packages/sync` (it lives in `packages/transport`), and its slice ids (S0–S8) are scoped to this
file, not to the tracker plan's S1–S13.

## Measured baseline

### Refreshed: scratch instance, 2026-12-18 16:08 UTC, `main` `ac52f9c2`

After the day's landed fixes (serve memory, usage dashboard in SQL, Usage page re-read once per 30 s, …). Recorded on
a scratch home (scripted model, no tokens, 8 seeded threads) rather than the live `:7340`: opening a thread tab
writes `threads.seen` and holds presence, which a measurement must not do to live data. Same scenario as the first
capture: `node verification/src/scratch/main.ts record --dir <scratch> --seconds 104 --thread-tabs 1 --out
.tmp/web-sync/2026-12-18/har-scratch` (104 s, 2 tabs, 0 page errors; split by `.tmp/web-sync/scripts/split.py`).
The recorder now opens the Host panel on the list tab (the first capture's attempt failed), so its three polls are
counted apart.

| Measure                                                                                                                                            | Value                                                                                                                                                                                                                                 | First capture                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| WebSocket frames                                                                                                                                   | 411 sent (369 Invoke, 27 Stream, 7 Cancel), 399 received                                                                                                                                                                              | 485 / 635                                         |
| Logical bytes received                                                                                                                             | 6 624.5 kB; 4 192.2 kB without the Host panel's polls                                                                                                                                                                                 | 6 163.6 kB                                        |
| Cancels before any result                                                                                                                          | 7 of 7 (`threads.counts` 2, `budgets.status` 2, `plugins.catalog`, `onboarding.status`, `threads.facts`)                                                                                                                              | 127 / 129                                         |
| Boot, first 15 s                                                                                                                                   | list tab 86 frames sent / 3 628 kB received; thread tab 110 / 556 kB                                                                                                                                                                  | 98 / 1 339; 88 / 774                              |
| Idle (after 30 s), list tab                                                                                                                        | 102.7 frames sent/min, 1 468 kB/min; without the Host panel 16.2 / 25 kB                                                                                                                                                              | 84.7 / 718 kB                                     |
| Idle (after 30 s), thread tab                                                                                                                      | 36.1 frames sent/min, 35 kB/min                                                                                                                                                                                                       | 147.3 / 266 kB                                    |
| Catalogs (`tools.list` 2 038 kB ×1, `ui.contributions` 888 kB ×8, `plugins.catalog` 494 kB ×2, `plugins.list` 155 kB ×2, `ui.operations` 30 kB ×2) | 3 691 kB: 56 % of everything, 88 % without the Host panel                                                                                                                                                                             | 4 488 kB, 73 %                                    |
| Host panel (`host.processes` 50 calls / 2 008 kB, `host.metrics` 50 / 365 kB, `host.limits` 50 / 3 kB)                                             | 2 432 kB, one call each per ~2 s                                                                                                                                                                                                      | panel closed                                      |
| Duplicate polls                                                                                                                                    | `server.clients` 22 / 21 dup; `presence.list` 21 / 20; `installation.updates` 10 / 9; `ui.contributions` 8 / 7; `watchtower.diff` 8 / 7; `processes.count` 8 / 7; `inbox.counts` 7 / 6; `accounts.list` 4 / 3; `threads.counts` 4 / 2 | `threads.counts` 41 / 39; `accounts.list` 31 / 30 |
| HTTP                                                                                                                                               | 1 053 requests, 38 213 kB identity: the scratch instance serves Vite's dev modules, not the built assets, so HTTP is not comparable and not gated here                                                                                | 594 / 717.7 kB                                    |

What changed since the first capture: the duplicate and cancelled reads mostly went (cancels 127 → 7, `threads.counts`
41 → 4 calls), the thread tab idles at a quarter of its frames, and catalogs are still most of the bytes. The
remaining shape is the same: a full catalog body on every boot (`ui.contributions` read 8 times), gauges polled
every 2–5 s whether anything changed (Host panel 2.4 MB in 104 s, `server.clients`, `presence.list`), and no shared
answer past the in-flight one. The scratch home holds 8 short threads, so thread-open and list bytes are far below
live; the S0 budget fixture seeds 200 threads and a 500-message thread for those rows.

### Server operation stats, refreshed (`analytics.operations` on the live store, read-only, 2026-12-18 16:15 UTC)

| Operation                    | Calls | Bytes out | p95 bytes | p95 ms |
| ---------------------------- | ----: | --------: | --------: | -----: |
| `messages.list`              | 1 716 |    432 MB |   1.06 MB |    626 |
| `runs.get`                   | 2 764 |     65 MB |     65 kB |    108 |
| `runs.list`                  |   452 |    7.9 MB |     93 kB |    317 |
| `processes.list`             |    40 |    2.6 MB |    104 kB |  5 965 |
| `delegation.threadSubagents` |    31 |    1.7 MB |     60 kB | 11 915 |
| `threads.list`               |    20 |    1.3 MB |     65 kB |  1 075 |
| `usage.dashboard`            |    27 |    889 kB |     33 kB |  4 376 |
| `accounts.list`              |    42 |    615 kB |     15 kB |     23 |
| `workstream.board`           |    20 |    2.5 kB |     156 B | 10 242 |

`messages.list` still dominates server bytes (S6), and its callers are still unattributed (S0).

### First capture: live `:7340`, 2026-12-18 01:55 UTC, `main` `93e0bbb1`

`node verification/src/scratch/main.ts record --url http://127.0.0.1:7340 --minutes 1 --thread-tabs 1 --out /tmp/web-sync-har-2026-12-18`
(artifact outside the repository; 104 s, 2 tabs: thread list + 1 thread tab, Host panel closed, 0 page errors).

| Measure                                                              | Value                                                                                                                                                                     |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WebSocket frames                                                     | 485 sent (315 Invoke, 129 Cancel, 31 Stream), 635 received                                                                                                                |
| Logical bytes received                                               | 6 163.6 kB (permessage-deflate negotiated)                                                                                                                                |
| Cancels before any result                                            | 127 of 129                                                                                                                                                                |
| Boot, first 15 s                                                     | list tab 98 frames sent / 1 339 kB received; thread tab 88 / 774 kB                                                                                                       |
| Idle (after 30 s), list tab                                          | 84.7 frames sent/min, 718 kB received/min (`plugins.catalog` re-read 505 kB)                                                                                              |
| Idle (after 30 s), thread tab                                        | 147.3 frames sent/min, 266 kB received/min                                                                                                                                |
| Catalogs (`tools.list`, `ui.contributions` ×9, `plugins.catalog` ×2) | 4 488 kB, 73 % of everything received                                                                                                                                     |
| Duplicate polls                                                      | `threads.counts` 41 calls / 39 dup; `accounts.list` 31 / 30 (242 kB); `threads.list` 17 / 14; `keepAwake.status` 13 / 12; `threads.facts` 21 (17 cancelled before result) |
| Thread open                                                          | `messages.watch` 3 streams 205 kB; `threads.watch` 5 streams 207 kB                                                                                                       |
| HTTP                                                                 | 594 requests, 717.7 kB wire, all assets gzip, `/` identity 11.6 kB                                                                                                        |

### Server operation stats (`analytics.operations`, all callers, 2026-12-18)

| Operation        | Calls | Bytes out | p95 bytes | p95 ms |
| ---------------- | ----: | --------: | --------: | -----: |
| `messages.list`  | 2 218 |    573 MB |    986 kB |    444 |
| `runs.get`       | 2 045 |     35 MB |     64 kB |     61 |
| `runs.list`      | 1 117 |    9.2 MB |     76 kB |     77 |
| `threads.get`    |   742 |    237 kB |     363 B |    0.2 |
| `processes.list` |    54 |    4.7 MB |    104 kB |  2 381 |
| `secrets.lookup` |    38 |      9 kB |     404 B |  2 183 |
| `config.get`     |    20 |     22 kB |    7.8 kB |  3 115 |

The owner's earlier read the same day: `threads.get` 2 139, `runs.get` 1 669, `messages.list` 1 582 / 802 MiB,
`runs.watch` 26 long-lived, `workstream.board` p95 5.3 s.

`messages.list` is not read by the web page (it uses `messages.watch`); its callers are server plugins
(`agent-loop` engine, context, queue, questions, mentions; `agent-runtimes`; `checkpoints`; `acp`; `federation`).
The stats do not record the caller, so the split between web, agents and CLI is unknown (S0 adds it).

### Code facts the slices rest on (re-read 2026-12-18 on `ac52f9c2`)

1. The client joins identical reads only while they are in flight; an answered read leaves `queries`, so islands
   polling on their own timers never share (`packages/transport/src/client.ts:216`, `:750–762`).
2. Any write, and any `invokeById` without `readOnly`, clears every join (`client.ts:756`, `:776`); agents write all
   the time, so sharing rarely survives.
3. The key is `operation + JSON.stringify(input)`: key order splits identical inputs and the auth scope is absent
   (`client.ts:216`).
4. A remembered answer (`remember`, `remembered`, `client.ts:779–789`) is never dropped by a write: a view that read
   it after a write would draw the value from before the write. No caller passes `remember` yet, so nothing shows it.
5. A shared stream stops the moment its last listener leaves (`client.ts:729`), so a re-mount sends Cancel then
   Stream again; `packages/web-plugin/src/kept-streams.ts` works around it for two views with its own `grace` timer.
6. `messages.watch` holds human presence for the subscription's life (`plugins/threads/src/portable.ts:1004–1005`):
   a delayed teardown would report a thread as watched after the person left.
7. `threads.watch` sends snapshot, upserts and removals without a revision (`plugins/threads/src/contracts.ts:280–292`);
   thread pages already use keyset `(updated_at, id)` (`plugins/threads/src/store.ts:63`, `:295–309`) and messages
   already page backward and resume by `seq`.

## Replicate-best

| Source                                                  | What it does                                                                                                                                                                     | Take                                                                                               | Leave                                                                                                                                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Starboard** (`~/dev/starboard`, stars.astahmer.dev)   | Worker + D1; the client fetches `/api/workspace` whole and refetches after each change; provider backfill resumes from a stored cursor (`sync_checkpoints`, `listSince(cursor)`) | Resumable cursor per source; "Sync again continues from the saved cursor"                          | The README's "IndexedDB + offline mutation outbox" is not in the checked-out source (no `indexedDB`/`outbox` in `apps/starboard/src`): nothing to port for the client cache |
| **localfirst.fm landscape** (`localfirst.fm/landscape`) | Directory of local-first engines: Rocicorp (Replicache/Zero), ElectricSQL, PowerSync, Convex, Jazz, Triplit, LiveStore, Ditto                                                    | The candidate list for option A below                                                              | Every listed engine owns the schema and replication; ours is an operation protocol                                                                                          |
| **Linear sync engine**                                  | One bootstrap of small models, lazy hydration of big ones, ordered delta packets `{model, id, action, data}` against a `lastSyncId`, full resync on a gap                        | Bootstrap small/lazy big; one ordered change stream per scope; resync on gap                       | Client-side object graph and persisted mutators (writes stay server-side); its optimistic rebase is taken in S1 as overlays                                                 |
| **Replicache / Zero**                                   | Canonical query key; server keeps the version it last sent each client per key and sends a patch; query TTL keeps a subscription after the last view leaves                      | Canonical key; version cookie per key; TTL = delayed teardown                                      | Client-side mutators; Postgres replication (rebase of pending patches is taken, S1)                                                                                         |
| **Kubernetes LIST/WATCH**                               | `list` returns `resourceVersion`; `watch(from)` streams changes; `410 Gone` → relist; bookmarks keep idle watches resumable                                                      | Snapshot watermark + `since` + `Gone` + bookmark ticks                                             | —                                                                                                                                                                           |
| **TanStack Query**                                      | Sorted-key hashing, observer refcount, `staleTime`/`gcTime`, structural sharing, invalidate by key prefix                                                                        | Key hashing, refcount, freshness vs GC timers, keep unchanged rows' identity, per-key invalidation | React binding                                                                                                                                                               |
| **TanStack DB**                                         | Collections + live queries over differential dataflow                                                                                                                            | Revisit when views join several entities client-side                                               | Adoption now: a second reactivity model beside Effect UI, beta, for three hot entities                                                                                      |
| **Convex**                                              | Each query has a server read set; a committed write re-runs affected queries and pushes only when the result hash changes                                                        | Server-side "push on change" for counts and gauges, suppressing unchanged results                  | Their database                                                                                                                                                              |
| **LiveStore**                                           | Event-sourced SQLite in the browser, leader tab owns sync                                                                                                                        | Replayable event fixtures for tests; leader tab idea if cross-tab cost stays                       | Client SQLite / OPFS                                                                                                                                                        |

## Options and verdict

Council round 1 (2026-12-18, read access to the repository, answers verbatim outside the repository in
`/tmp/council-web-sync/r1`): Claude Opus 5.5 (medium), GPT 6.3 Astra (medium), DeepSeek 4.1 Flash (high).

| Option                                                          |  Opus | Astra | Flash | Why                                                                                                                                                   |
| --------------------------------------------------------------- | ----: | ----: | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Adopt Zero/Replicache, LiveStore, Electric/PowerSync, Convex |     3 |     4 |     2 | Reads would bypass the kernel's operations, guards and observers; heavy; blocks the Workers/DO target; replication and write semantics we do not need |
| B. Grow `packages/sync` into the client cache                   |     2 |     2 |     1 | Wrong shape: per-field reconcile, no subscriptions, no revisions                                                                                      |
| **C. Small Sync layer on our transport**                        | **8** | **8** | **7** | Fits operations + streams, server stays authoritative, reuses existing joins, hubs, cursors                                                           |
| D. C with TanStack DB as the store                              |     6 |     6 |     5 | Overkill for three entities today; second reactivity model                                                                                            |

**Verdict: C, `PREFERRED`.** Every seat picked C (option scores 8 / 8 / 7). Their overall score for C _as first
written_ was 7 / 8 / 7 (`node --run council:check` → median 7; the checker reads Astra's answer as 6). The
corrections are folded into the slices:
per-key invalidation instead of the global clear, presence lifetime split from cache lifetime, a snapshot watermark
before any normalized store, caller attribution first, catalogs first (73 % of bytes), server-side cursors for
`messages.list` (most of the 573 MB is not the browser), remembered answers invalidated by writes (Flash), and
replay of snapshots only, never of ordered deltas, which resume by cursor. Flash holds that two visible tabs stay
duplicated without a leader tab; S8 keeps that measured rather than assumed.

## Targets

Measured with the same recorder on a scratch home seeded with 200 threads and a 500-message thread, 2 tabs, 100 s,
logical (decoded) bytes; compressed wire bytes are reported beside them, not gated.

| Scenario                                             |                  Today |                                 Target |
| ---------------------------------------------------- | ---------------------: | -------------------------------------: |
| Catalogs on a reload with nothing changed            |               4 488 kB |         ≤ 10 kB (no full catalog body) |
| Catalogs on a cold boot                              |               4 488 kB |              ≤ 300 kB (tool docs lazy) |
| Cold thread open, newest page (≤ 50 messages)        |  ~205 kB for 3 streams |                           ≤ 150 kB p95 |
| Reopening an unchanged thread within the page's life |        full tail again |                   ≤ 5 kB, 0 list calls |
| Idle visible tab, server unchanged                   | 85–147 frames sent/min | ≤ 2 requests/min (heartbeats excluded) |
| Idle visible tab, bytes received                     |         266–718 kB/min |                            ≤ 10 kB/min |
| Hidden tab                                           |       gated polls only |                    0 periodic requests |
| Same key, ten consumers                              |   1 in flight, N after |                     1 upstream per tab |
| Cancels before any result                            |              127 / 129 |                         ≤ 5 % of reads |
| Archive 1 thread of 200                              |           list refetch |               ≤ 2 kB, 0 `threads.list` |
| `messages.list` server-side                          | 573 MB/day, p95 986 kB |           p95 ≤ 100 kB, bytes/day ÷ 10 |

## Slices

Each slice is one revision (or a short line), lands with the check named, and that check is written first and seen
red on `main`.

### S0 — Baseline gate and caller attribution

`analytics.operations` gains a bounded caller split per operation: the surface the call came in on
(`invocation.channel`: web, cli, mcp, tui…, or none for work a process does on its own), the participant kind (human,
agent, service…) and the enclosing span that made the call (an operation span `op <id>`, or a `<subject> <verb>`
span naming the owner, such as an agent turn). The tracing plugin records the channel on each operation span. The
recorder's summary becomes a budget check: `verification/bench/web-traffic` judges a capture (`traffic.json`) against
the Targets table as data, prints one row per target with the measured value, and fails on any red row. A row the
capture cannot measure (reload, reopen, archive, hidden tab, the seeded 200-thread home) prints `?` with the scenario
it needs, never green.

- Fails first: the budget run on the refreshed capture reports the measurable rows red with today's numbers; an
  `analytics.operations` test expects a `callers` split by channel and calling span that does not exist yet.

### S1 — Canonical keys, per-key invalidation, shared answers, delayed teardown, optimistic overlays

In `packages/transport` (one keyed answer store the client owns, no second cache in a view):

1. **Canonical key**: operation + canonical encoded input (object keys sorted at every depth, `undefined` members
   dropped as JSON drops them). The scope is the client itself: one connection, one participant, one cache.
2. **Per-key invalidation**: an operation declares the reads its writes make stale (`invalidates: ['threads.*',
   'inbox.counts']`, operation ids or `prefix.*`, on the operation definition; an `invokeById` caller passes the same
   list in its request options). A write ends only the joins and remembered answers of matching keys. A write that
   declares nothing keeps today's behavior (every join and remembered answer is dropped): safe by default, narrowed
   one operation at a time.
3. **Shared answers**: a read with `maxAge` is answered from the store while its answer is younger than that, so two
   pollers on offset timers send one request per period.
4. **Delayed teardown**: a shared stream may `linger` after its last listener (default 0, opt-in per call); a
   re-mount inside it re-attaches and sends no Cancel. `messages.watch` does not opt in until its presence moves to its
   own lease (S5), so a lingering stream never reports a person as present. `kept-streams.ts` (two views) moves onto
   `linger` when they opt in, and is then deleted: one teardown timer, not two.
5. **Optimistic overlays** (ask 4): each key's value is its last server answer with the pending patches of writes in
   flight applied in order. `optimistic({ operation, input, patches: [{ operation, input, update }] })` applies the
   patches at once (every reader of those keys sees the new value), runs the write, and on failure removes them (every
   reader sees the old value again); on success it removes them and invalidates the declared keys, so the server's next
   answer replaces the guess. A server answer arriving while a write is in flight becomes the new base and the
   pending patches are re-applied on top (Replicache's rebase, without client mutators or persistence). Readers
   observe a key as a stream (`watch(operation, input)`): the value, then each change from an answer, a patch, a
   rollback or an invalidation.

- Fails first (transport tests, written red on `main`): ten consumers with reordered input keys expect 1 upstream
  (today N once the first answers); an unrelated declared write keeps the join and the remembered answer of another
  key while a matching write drops it (today every join is cleared and no answer is ever dropped); two `maxAge`
  pollers on offset timers expect 1 upstream per period; mount → unmount → mount inside `linger` expects 0 Cancel
  frames and one upstream subscription (today 1 Cancel, 2 subscriptions); two watchers of one key see an optimistic
  patch at once and its rollback when the write fails, and a server answer during the write keeps the patch on top.

**Which slice delivers optimistic writes.** S1 delivers the mechanism and proves it at the transport (the last test
above). The first user-visible use is **S1b**: answering a question shows as answered at once in the Questions
panel, the thread's question card and the inbox count, and comes back with the error if `questions.answer` fails.
S1b moves those three views onto `watch` and declares `questions.answer`'s `invalidates`; its check opens the two
views on one key, answers against a server held open, and expects both updated before the server answers, then both
restored when the answer is refused.

### S1b — Optimistic question answers

As above. Then each further write that a person makes and others watch (archive, rename, mark read) opts in the same
way, one revision each, with the same two-view test.

### S1c — The composer draft survives a serve restart and a page reload

Owner, 2026-12-18: after a serve restart and a reload the composer lost its last line, and the `@Image` reference
in the text broke while the attached image stayed. Today the draft is kept only in this browser
(`plugins/threads/src/ui/draft-store.ts`): written on a draw, never on a thread's first draw, and on a full quota the
image references are cut from the text and the files dropped. Root cause not reproduced yet; candidates to falsify
first: (1) the reconnect after a restart remounts the composer, whose first draw only remembers, so the line typed
across the remount is never written; (2) the reference and the file are keyed apart, so a file restored under a new
`imageRef` leaves the text pointing at the old one. The fix keeps text and files under one key written on input (not
on a draw), and moves the source of truth to the server draft (`drafts.open`) once S1's keys can hold it, with the
browser copy as the fallback.

- Fails first: a scratch serve with a typed two-line draft and one attached image; restart serve, reload the page;
  expects both lines and the `@Image` reference bound to the same attachment (today the last line or the binding is
  lost, per the owner's report).

### S2 — Catalog generations

`tools.list`, `ui.contributions`, `plugins.catalog`, `plugins.list`, `ui.operations` answer with a `generation`
(content hash of the plugin generation + caller's permissions); the client sends `ifGeneration` and gets
`NotModified`; the last body per generation is kept in the browser's Cache Storage keyed by server instance + scope.
Tool documentation becomes a lazy per-tool read.

- Fails first: a contract test calling `tools.list` twice with the first generation expects < 1 kB the second time;
  the S0 budget row "catalogs on reload ≤ 10 kB" (today 4 488 kB); enabling a plugin changes only the generations it
  touches.

### S3 — Conflated latest-value watches for gauges and counts

`threads.counts`, `accounts.list`, `keepAwake.status`, `server.clients`, `host.metrics`, `host.processes`,
`watchtower.diff`, `installation.updates`, `inbox.counts`, `runs.statusLines` become one `*.watch` each (or a
declared `watch` on the status item) that pushes the newest value only when its hash changes, rate-limited, and only
while a visible view holds the key. Server side, Convex-style: recompute on the committed writes that touch the read,
once per batch tick.

- Fails first: S0's idle row (≤ 2 requests/min) and a test that holds `threads.counts` open 60 s with `TestClock`
  and no writes expecting 0 frames (today one poll per interval), then one write expecting exactly one push.

### S4 — Revisioned thread collection

`threads.watch` gains a snapshot watermark (per-scope revision), ordered changes carrying it, `since` resume and a
`Gone` answer when history is too old, plus bookmark ticks. The client keeps one normalized thread table per scope;
the list, counts and pickers derive from it; `Removed` deletes one row; query membership is kept apart from entity
identity. Keyset pages stay as they are.

- Fails first: a property test that delays a page, archives a row, disconnects past the retained history, reconnects
  and injects duplicate deltas expects exact SQLite membership and order, no resurrected row and one relist (today a
  delayed page can resurrect an archived thread); the S0 row "archive 1 of 200 ≤ 2 kB, 0 `threads.list`".
- Owner stars to read first: [wzhudev/reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
  (bootstrap snapshot + `lastSyncId` delta packets, the watermark/`since` shape),
  [neondatabase/electric](https://github.com/neondatabase/electric) (shape `offset`/`handle` resume and the
  must-refetch answer, the `Gone` shape), [TimMikeladze/reflectdb](https://github.com/TimMikeladze/reflectdb) (live
  queries over one WebSocket, membership apart from rows), [tinyplex/tinybase](https://github.com/tinyplex/tinybase)
  (one normalized table, derived indexes and counts).

### S5 — Messages and runs by revision; thread open by delta

`messages.watch({ since: seq })` on reopen sends only new messages (the cached page is kept per thread with its
`seq`); a compact projection drops tool payload bodies above a byte bound (fetched on expand); `runs.watch` replaces
`runs.get`/`runs.list` polling in the thread tab; hover prefetch of the newest page (web-load-and-fetch L7).

- Fails first: reopening a seeded 500-message thread expects ≤ 5 kB and 0 list calls (today the tail again); cold
  open expects ≤ 150 kB p95 with 50 large tool messages; a thread tab held idle 60 s expects 0 `runs.get`.
- Owner stars to read first: [livestorejs/livestore](https://github.com/livestorejs/livestore) (an event log pulled by
  sequence number, the `since: seq` reopen),
  [typeonce-dev/sync-engine-web](https://github.com/typeonce-dev/sync-engine-web) (Effect client sync in a worker),
  [syncular/syncular](https://github.com/syncular/syncular) (cursor-based SQL pull with a TypeScript core),
  [electric-sql/pglite](https://github.com/electric-sql/pglite) +
  [timzolleis/effect-db-collection](https://github.com/timzolleis/effect-db-collection) (TanStack DB collections over
  Effect, for the kept per-thread page). Starboard has no Replicache or Zero entry.

### S6 — Server-side readers read tails, not histories

`messages.list` callers in `agent-loop`, `agent-runtimes`, `checkpoints`, `acp`, `federation` read `after: seq` /
`limit` / compact fields instead of the whole history; the per-call answer is byte-bounded.

- Fails first: a scripted 3-turn run on a scratch home asserts `analytics.operations` `messages.list` p95 bytes
  ≤ 100 kB (today 986 kB live) with S0's caller split showing which plugin read what.

### S7 — Sync inspector

A dev-only panel (and `notre sync status`) lists live keys, subscriber counts, generation/revision, bytes/min and the
last invalidation, as an operation's result.

- Fails first: a two-instance panel test (two inspectors, independent filters) and an operation test listing the
  keys a scripted page holds.

### S8 — Cross-tab (only if still measured)

A leader tab owns the socket and cache through `SharedWorker`, `BroadcastChannel` fallback, per-tab fallback on
Safari/phones. Starts only if S0's "second tab adds ≤ 10 % bytes" row is still red after S1–S5.

- Fails first: that S0 row.

## Order and ownership

S0 → S1 → S1b → S1c → S2 (S2 can run in parallel with S1: different files) → S3 → S4 → S5 → S6 (parallel with S4/S5: server
plugins only) → S7 → S8. Coordinate with the `l-threads-facts` owner (thread `8981d16c`) on `threads.facts`; nothing
here redoes its grouped facts. Thread `6e9fd9dd` owns the server and stream read path (whole-thread re-reads, `messages.watch` leaks, `runs.list`/`runs.get` polling on the server); this plan owns the client cache (keys, invalidation, shared answers, linger, optimistic overlays in `packages/transport`), and S5/S6 start only after agreeing the split with that thread. Agreed with `6e9fd9dd` on 2026-12-18: it takes S6, the thread-view page walks in `thread-view-part.ts` (findRead, seekMessage, reachUnread, LoadReplay), moving views from `runs.list`/`runs.get` polling onto `runs.watch` (no need to wait for the cursor contract), the watches that never close, the server-links token re-read, `accounts.list` per model call, and the artifact card's 200-message read; this plan keeps one shared answer per key so N views of a thread pay one walk (measured on serve 16131, client c7: 1513 `messages.list` calls, 693 MB in 5 min; serve RSS 604 → 1131 MB on one 41-call burst).

## Decisions

| Decision                                                                                                                                                                                              | Status                                                                                                                                                               | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Build a small Sync layer on the transport (option C), not adopt an engine                                                                                                                             | `PREFERRED` (council 2026-12-18, median 8)                                                                                                                           | Operations, guards and observers stay in the path; server authoritative; no offline writes needed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Do not reuse `packages/sync` for the client                                                                                                                                                           | `DECIDED`                                                                                                                                                            | Different shape (per-field tracker reconcile)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| One change counter per scope (per thread, or per collection such as the thread list), sent to the client as one opaque, generation-aware cursor; no server-wide sequence and no dormant global column | `DECIDED` (council 2026-12-18 on the owner's ask "validate with council and pick": Opus A, Astra A, Flash C; round in `.tmp/web-sync/2026-12-18/council-revisions/`) | A server-wide counter needs one writer, which breaks once a scope lives on another host or a Durable Object (CouchDB's `update_seq` became a per-shard vector for that reason), and reopening scope B after watching A past a global mark silently skips B's changes. The cursor stays opaque (Matrix `since`, Replicache cookie) so the client sends back one token for a view over many scopes and the encoding can change; each scope carries a generation and a retention floor, and a cursor older than it relists that scope alone (Kubernetes `410 Gone`). Flash's hybrid column is code for a view nobody has; add it with a migration when one does |
| A composer draft lives on the server (the drafts plugin's per-thread `drafts.open`), with the browser copy as the offline fallback                                                                    | `PREFERRED` (planner, 2026-12-18; S1c measures first)                                                                                                                | The owner lost a draft's last line and an `@Image` reference across a serve restart and a reload; a browser-only copy cannot follow a second device either                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| TanStack DB as the client store                                                                                                                                                                       | `DEFERRED`                                                                                                                                                           | Revisit when a view joins several entities client-side                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Leader tab / SharedWorker                                                                                                                                                                             | `DEFERRED`                                                                                                                                                           | Only if S0 still measures the cross-tab cost after S1–S5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Optimistic overlays on the client store: a pending patch per write, rebased on each server answer, dropped on success, rolled back on failure                                                         | `DECIDED` (owner, 2026-12-18: a mutation shows at once in every view reading the same key)                                                                           | S1 mechanism, S1b first use; the server stays authoritative and a patch is only a guess until its answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Offline writes, persisted client mutators                                                                                                                                                             | `REJECTED`                                                                                                                                                           | Agents write server-side; a write needs the server to happen at all; optimistic overlays above cover the felt latency                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| "local.fm" in the ask is localfirst.fm                                                                                                                                                                | `DECIDED` (owner, 2026-12-18)                                                                                                                                        | Its landscape is the engine list studied above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## Resume here

Inventory against `main@origin` `2f6c24d3`, 2026-12-19. Numbers: `.tmp/sync-engine/2026-12-19/SUMMARY.md` in thread
`c73cb484`. Deferred rests are rows in [31-deferred](../31-deferred.md#web-client-sync-engine-2026-12-18).

| Slice | State                                                                                                                                                                                 | Proof, or what is missing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S0    | landed (budget judge, CI record); channel split DEFERRED                                                                                                                              | Landed: caller-kind split and hourly totals `d7aa4bbb`, `until` window `ee50b968` (`plugins/tracing/test/analytics.test.ts`); recorder `fad2b6a9`, `acaec7d6`; `verification/bench/web-traffic` budget judge on line `l-sync-s0-traffic-budget` (`verification/test/traffic-budget.test.ts`: at-ceiling green, one call over red, idle total 101/100 red). Ceilings from scratch records on `bfa30728` (`.tmp/web-traffic/2026-12-20/`): cold 88 calls / 4 029 kB, idle 5 min panel closed 97 calls / 284 kB (target ≤ 100), panel open 142 / 6 187 kB; the panel record judged as `idle` exits 1 with 7 red rows. CI: `verification/test/web-traffic-budget.system.test.ts` (line `l-sync-s0-ci-record`, `system` job) starts a scratch instance, records `cold` 30 s and `idle-2min` (2 min panel closed, ceiling 93 calls from two runs at 74) and fails on a red row. Split by named participant and calling span: done 2026-12-23 (`topCallers`). Split by channel: DEFERRED in `plans/31-deferred.md` (the web gate needs no channel)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| S1    | landed                                                                                                                                                                                | `bd8f53b4` keys + `invalidates`, `41f127d2` `maxAge`, `1ad141dc` overlays, `95165984` + `52379915` linger (`kept-streams.ts` deleted), `8171ea82` remembered answer, `a692f03f`, `1de5d04b`, `318c9130` (`packages/transport/test/client-coalesce.test.ts`). `questions.answer` is the first operation to declare `invalidates` (S1b)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| S1b   | landed                                                                                                                                                                                | `l-sync-s1b-optimistic-answers`: the Questions panel, the thread's question card and its waiting form answer through the transport `optimistic` overlay and settle at the press, back with the refusal on a failed answer (`plugins/agent-loop/test/answer-overlay.test.ts`, real kernel behind a real socket); `questions.answer` invalidates `questions.*` and `inbox.*` only. The inbox count is not guessed (the page cannot know whether the row was unread): it reads again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| S1c   | landed; server draft as source of truth is ask `^emq0pb4g`                                                                                                                            | `a3f6498c` writes on every edit and renames a lost `@Image` (`apps/web/test/draft-saved-on-edit.test.ts`), `37d16336`, `9e916109`; `a31c514e` a scratch serve with a typed two-line draft and an attached image is restarted and the page reloaded: both lines and the `@Image` binding come back (`apps/web/test/draft-serve-restart.system.test.ts`). The server draft as source of truth for every composer is an owner decision (ask `^emq0pb4g`): only a shared thread binds the composer to `drafts.open` today, because it needs Yjs and a `drafts.update` per edit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| S2    | landed                                                                                                                                                                                | `1de5d04b`, `3b42b959` one catalog read per kernel generation, `ff51475e` onboarding reads the catalog on show; `36098deb` catalog reads revalidate with `ifNoneMatch` and the server answers `NotModified`; `cff58864` the page keeps redacted answers in Cache Storage `notrecode-answers-v1` per participant and server, so a reload or a second tab reads unchanged catalogs from the device (`config.get`, `onboarding.status` never stored; a plugin install bumps the generation and refetches). Tests: `conditional-reads.system`, `answer-store.system`, `offline-shell.system`, `packages/transport/test/client-coalesce.test.ts`. The SignOut cleanup of the stored answers follows once `sqlmqusu` lands                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| S3    | landed; open Host panel poll is ask `^hk5bwfgt`                                                                                                                                       | Pushes instead of polls: `edde95ad` watchtower, `24a9f7c4` + `c17762af` processes, `ac06c7ff` + `aa67d435` installation, `1f3b3058` fleet, `13e182da` budgets, `1ac73ce9` accounts, `f5affa9d` status lines, `24d6461d` 5 min fallback, `8e0ba2d4` counts, `a1244ca7` the host status bar items follow `host.status`, `2db429a1` `threads.countsWatch` pushes the list counts after each change burst, `d20594e6` `keepAwake.watch`, `143e3a44` a panel badge follows only its own kind of inbox change, `1b05cb40` a badge opens its watch before its mount read; `inbox.counts` reads on its declared `inbox.watch` (line `l-lazy-inbox-counts` moves it to the empty `inbox.changes` signal). Live :7340 on `8a5dbe88`, 5 min idle, panels closed: `threads.countsWatch`, `keepAwake.watch`, `budgets.watch` 1 stream each, no counts poll. The open Host panel still reads `host.metrics` every 2 s (10 s untouched): ask `^hk5bwfgt`. No server-side conflation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| S4    | landed (non-owner member resume, pickers, counts DEFERRED)                                                                                                                            | Server: `6f9c0ef2` gives `threads.watch` a cursor `<generation>:<revision>` with a per-scope revision, a `since` resume over 1024 retained changes, `Gone` when history is older (the client relists once) and `Bookmark` ticks; `d2c44be9` puts the `since` cursor on each `threads.list` page (`plugins/threads/test/watch-resume.test.ts`, `pagination.test.ts`, `apps/cli/test/watch-cross-process.system.test.ts`). Client: `80c0a93b` keeps one normalized `ThreadFeed` table per scope; the list derives from it, `Removed` deletes one row, query membership is kept apart from entity identity, keyset pages stay (`plugins/threads/test/thread-collection.property.test.ts`: delayed page, archive, disconnect past retained history, reconnect, duplicate deltas → exact membership and order, no resurrected archived row, exactly one relist; 4 of 5 cases red on main before S4 (`property-red-main.log`), green after; the traffic case "archiving 1 of 200 threads moves under 2 kB on the feed and reads no threads.list page"). `42e4d2ca` keeps rows a refresh pushes below the first page (fail-first in the same file; refresh has no production sender). Resume across processes: `84ae684b` shell titles keep a removed thread out on a resumed watch (`apps/web/test/thread-titles.test.ts`), `3f2ee1c6` an installation owner resumes through members (`plugins/members/test/members.test.ts`), `f09d2e32` the merged web-app watch resumes from each server's cursor (`plugins/web-app/test/server-threads.system.test.ts`), `57f054c3` federation resumes the shared-thread watch (`plugins/federation/test/remote-search-watch.test.ts`), `e3f20de1` the shell titles watch stays open through a reconnect (`apps/web/test/shell-titles-reconnect.test.ts`), each red before its fix. Scratch serve, 200 threads (`.tmp/sync-s4/2026-12-20/` in thread `332a317c`): archive 1 of 200: 5 frames / 1 698 B, 0 `threads.list` → 4 frames / 604 B, 0 `threads.list`; reconnect after 30 s away: 1 `threads.list` and both watches reopened without `since`, 53.0 kB → 0 `threads.list`, one of the two watches resumed with `since`, 49.6 kB; with a paired server B: 0 `threads.list`, both watches resumed with `since`, the row made on B while away shown. Counts stay a server read. DEFERRED in `plans/31-deferred.md` (`b4cd6ff4`): `since` resume for non-owner members; pickers on `ThreadFeed` |
| S5    | landed; hover prefetch DEFERRED                                                                                                                                                       | `0f3a73ee` one shared new-messages watch (`plugins/threads/test/latest-messages.effect.test.ts`), `318c9130` pages read once (`apps/web/test/thread-view-messages-once.test.ts`), `ee3f06cf` `runs.watch` per thread (`plugins/runs/test/runs.test.ts`). Reopen resumes after the kept page (`d9571eeb`, `plugins/threads/test/thread-view-reopen-delta.test.ts`: `cursor: 500, view: 'page'`) and pages carry no tool payload body over 2 kB, read back on open (`1ab482d7`), line `l-sync-s5-delta` seq 2772. Owner stars to read first are listed under S5 above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| S6    | landed: agent-loop tails `31a6d91c`; `maxBytes`, federation and acp (changes `zpytnpyq`, `tpqspopm`, `knwvvtvo`) on main `c5bce2c3`; the prompt's own history read is ask `^0pkq17pv` | Line `l-sync-messages-once` bounds `messages.list` to 4 reads at once, served thread by thread (`plugins/threads/test/messages-list-bound.test.ts`; scratch: limit 200 peak RSS 1054/1012 → 909/832 MB; the 512 MB heap-cap flood survives 3/3, 0 failures). The first S6 line landed only `31a6d91c` (agent-loop); `l-sync-s6-rest` (changes `zpytnpyq`, `tpqspopm`, `knwvvtvo`) carries the rest: `messages.list` takes `maxBytes` (keeps one message, `next` continues from the last one kept); agent-loop reads only the messages carrying a model change (461 → 21 kB) and starts its newest-own-answer scan at 4 messages (252 → 42 kB); federation reads a shared run's reply from the thread's end, clipped to text under 80 kB (856 → 43 kB); acp replays a session in 100-message clipped pages under 80 kB (856 → 43 kB). Tests: `plugins/agent-loop/test/tail-reads.test.ts`, `plugins/threads/test/messages-list-bytes.test.ts`, `plugins/federation/test/last-reply-tail.test.ts`, `plugins/acp/test/session-load-tail.test.ts`, each seen red first. Scratch home, 24-turn 478 kB thread, 3 turns, one run per side: the S6 readers' p95 461 → 41.9 kB, their bytes 2.39 MB → 379 kB, whole run 5.16 → 3.02 MB. The run's p95 stays 461 kB on the prompt's own history read (agent-loop `context.ts` and the injection collector's second read, 2.64 MB of 3.02 MB): bounding it changes what the model sees, so it waits on an owner decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| S7    | landed `a6c78f98524a`, `f78d72aef62`, `62027ce8f6b`                                                                                                                                   | `a6c78f98` the transport lists the keys a client holds live. Panel `f78d72ae`, command `62027ce8`: a dev-only Sync inspector panel and `notre sync status` list, per live key, the canonical op+input, the subscriber count, generation/revision, bytes per minute and the last invalidation. The panel is registered behind `import.meta.env.DEV`, so neither the entry nor its chunk ships in a build, and while open it re-reads the client's `inspect` memory once a second: 0 WS calls, open or closed. `notre sync status [--remote]` reads the same state from a paired tab through the read-only `page.syncStatus` page tool over `page.call`. Known limits: a `watch` view does not count as a subscriber; a query dropped by a write while in flight gets no last-invalidation entry; `revision` is a local count of answers/elements until S4 lands a server revision per key; a second view joining a live (non-replay) feed late opens its own wire stream, so that key shows streams=2. Proof: `apps/web/test/sync-inspector.effect.test.ts` (two page instances, keys and subscriber counts per instance, filters independent), `plugins/webmcp/test/sync-status.test.ts` (a scripted page holds exactly 3 keys, the operation lists those 3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| S8    | not needed after S2; kept as ask `^qtchvvf3`                                                                                                                                          | A second tab adds +12.2 % (291.0 → 326.4 kB over 5 min idle) after S2, against +101 % before (310.1 → 623.7 kB). What remains: `config.get` +9.5 kB, `onboarding.status` +8.7 kB, `server.activity` +5.3 kB. A leader tab is not worth its invariants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| S9    | done: island cache `210baf0a2fe6`, facts trim `522f55d43401` and `threads.many` landed; live idle on `53bb474e` 66 calls in 5 min after boot (161 with it)                          | Owner, 2026-12-20: page-shared data folds into sync collections, no megacook. One keyed collection per scope fed by a `*.watch` with the S4 event shape; every view reads the same collection and counts derive on the client. First: the thread subagents (`delegation.threadSubagents` / `delegation.running`), with the sidebar reshuffle and toggle flicker fix (lines `l-subagents-one-source`, `l-active-subagent-read`, `l-subagents-watch`). Live idle on `8a5dbe88`, 5 min, panels closed: 356 calls, about 211 from the new sidebar's per-row subagent island (`delegation.running` 101, `runs.watch` 37, `messages.watch` 36, `threads.get` 37) Live idle on `928019d4` (2026-12-21), 5 min, panels closed: 152 calls (boot 103, steady 49): every island's own copy of the client split the page-wide host status feed and subagents watch (`host.status` 3, `delegation.subagentsWatch` 10), the Active section read its threads one `threads.get` at a time (14), and one row aging read the facts of all 129 drawn rows again. Fixes: the island cache `210baf0a2fe6`, the facts trim `522f55d43401`, and `l-sync-threads-many` (seq 2925); the live idle count is recorded again once all three run on :7340. Before/after bench (`verification/bench/web-traffic/compare.ts`, cachyos, fresh serve and browser per run, bytes at a TCP proxy): an idle page that reopens its last thread polls 85 more calls in 5 min than a list-only page (`presence.list` 60, `goals.get` 10, `ui.contextCards` 10, `accounts.thread` 5, all thread-view reads), so the bench records both, `idle` and `idle-thread`. Live idle on `53bb474e` (2026-12-22, all three fixes), 5 min, panels closed: 161 calls with the boot, 66 after its first 15 s, 48 after 30 s (was 356 on `8a5dbe88`, 152 on `928019d4`); what is left follows live runs on the owner's home (`threads.facts` 17, `runs.statusLines` 10, `inbox.threadBadges` 9). Bench, `a120d03d` → `9218915d`, 3 runs a side: cold 72 → 56 calls, 281 → 181 requests, 1661 → 1122 kB; warm reload 469 → 17 kB; reconnect 70 → 43 calls, 66.7 → 6.0 kB; list-only idle 160 → 1 call; thread idle 245 → 72. Opening the long thread and switching 5 threads, 5 runs a side alternated on one host: no slowdown under equal load (open 592–1502 ms before, 545–1231 ms after; switch 1694–4764 ms before, 1833–2918 ms after). Opening the long thread alone costs more requests after (49 → 50 or 81: the new view chunks, 81 when the cold load had not fetched them), so read it with the cold load: cold + open-long, 3 runs a side, 330/304/304 → 231/231/262 requests (median 304 → 231) and 1857.8/1773.2/1776.0 → 1324.2/1323.5/1392.6 kB (median 1776 → 1324 kB). Follow-up, not a sync row: with no presence plugin, the drafts composer gate (`plugins/drafts/src/ui/composer-presence.ts`) retries `presence.changed` every 5 s per open thread and each try fails with UnknownOperation; it should wait for the next plugin generation instead. The standard profile ships presence off (`packages/runtime/profiles/standard.json`, `enabled: false`) and drafts on, so every fresh default install polls like this: the fix moves up. Fixed in `l-drafts-presence-wait` (seq 2990): on UnknownOperation the gate waits for the page's next plugin generation instead of the 5 s timer; thread idle on a default-profile scratch home, 5 min, 2 runs a side: 72 → 12 calls (`presence.changed` 60 → 0; left: `ui.contextCards` 10, `threads.list` 1, `goals.get` 1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Lazy loading, all landed: catalogs `ff51475e`, shell remount `46b72800`, hover-card split `2839c9e0`, inbox reads on
`inbox.changes` `46e5509a`, and the open Notifications panel on the same signal, no `inbox.watch` (`1552ad7f`). Cold load on the live :7340 (traffic recorder, 0 thread tabs, Host panel closed, ~23 s):

|                    | before (`8dc160bf`, 2026-12-19) | after (`45c0a53e`, 2026-12-21) |
| ------------------ | ------------------------------: | -----------------------------: |
| WebSocket calls    |                             106 |                             86 |
| HTTP requests      |                             303 |                            183 |
| HTTP wire          |                          731 kB |                         619 kB |
| WebSocket received |                        2 059 kB |                         713 kB |

Next, small and paying: the next writes onto the overlay (archive, rename, mark read).

## Left by the comparison with the localfirst.fm field (2026-12-24)

[The note](../../research/sync-engine-compare-2026-12-23.md) says keep ours, provisionally. Both lines come from ask `n31anv3z`.

- [ ] Finish the comparison: outside rounds, server time per read, and a repeat of the scroll-up case (backlog `fj1z`, ask n31anv3z) ^h4kq7wzt
- [ ] A plugin stream that fails unexpectedly tells the page instead of leaving it waiting: reproduce it in a test, then fix `packages/transport/src/server.ts` (backlog `r3a8`, ask n31anv3z) ^c9vm3xdp

### What settles the three parts (council of 2026-12-24, provisional until measured)

"Not modified" and shared reads stay on in every run; only the named part is switched. Scratch home, on the fleet. Nothing
is removed before the lead has seen the result. The numbers are judgements of the council and the note.

**Page catalogs**

1. Speed: on a loaded page with a 150 ms round trip, open a panel that waits for a catalog, 100 times with and 100 without
   them, from click to drawn.
2. Correctness: change a participant's permissions 100 times without touching a plugin. Checked once on 2026-12-24: the two
   page catalogs are kept after a removal, and equal what the server still answers that person. The plugin and tool lists
   pass the same check on a served installation (`packages/runtime/test/kept-lists-access.test.ts`, bookmark `l-page-use`).
3. **Keep** when the median is at least 50 ms faster and no catalog is outdated after 1 s.
4. **Remove** when it is less than 50 ms faster, or when a permission change leaves an old catalog and cannot be made to
   drop it.

**Stored pages**

1. Use: over two weeks of ordinary use, count (numbers only) the older-page reads and those answered from the device. The
   count (bookmark `l-page-use`) stays in each browser under the `localStorage` key `notrecode.stored-pages.use`, holds
   counts and times only, and stops 14 days after its first read. The time includes the access question. The share is
   `device` over `device + server + refused + unanswered`; `again` is a page the tab already had and does not count.
   **Start:** 2026-12-24 05:11:42 CET, when the live server began to run the access fix (`l-kept-access`) and the count
   (server build f2ef3399). **End:** 2027-01-07 05:11:42 CET. On that day read it, decide, and remove
   `plugins/members/src/page-use.ts` with its calls.
2. Speed: read three older pages, reload, scroll up again, at 150 ms and 5 Mbps, 30 runs each way.
3. Correctness: between the read and the reload, delete the thread, archive its oldest part, make it private, and add a
   guard that hides part of a message.
4. **Keep** when at least 20 % of those reads come from the device (GPT's floor was 10 %), the 95th percentile is at least
   200 ms faster, and no page is drawn that the server would not give now.
5. **Remove** when any of the three fails. A test on 2026-12-24 showed that a stored page was drawn for a person who had lost
   access. The fix (bookmark `l-kept-access`) asks the server before drawing each stored page, for at most 2 s; that
   wait counts in the speed, and if the stored pages then save nothing they go. Asking once per thread and connection would
   be cheaper, but a tab that has the thread closed hears nothing of a removal. The guard case is still open.

**Followed reads**

1. Freshness: change a setting on a second device 100 times, 20 of them during a reconnect of the first and some while a
   read is in flight. Count views still old 1 s after the change, or after the reconnect for those 20, with and without them.
2. Use: replay the recorded page session and count settings and account reads.
3. **Keep** when no view is old with them, and either some are without them or they save at least 20 % of those reads.
4. **Remove** when no view is old either way and they save less than 20 %. A view that is old with them is a fault to fix
   first.

- [ ] Page catalogs: run the speed and permission cases above; keep at 50 ms faster with none outdated, else remove (ask n31anv3z) ^w5tcatgs
- [ ] Stored pages: count their use from 2026-12-24 05:11:42 CET (the access fix is live, server build f2ef3399) to 2027-01-07 05:11:42 CET with the access question in the time, remove the count that day, then run the speed and correctness cases above; keep at 20 % use, 200 ms faster and no wrong page; if they save nothing, remove them (ask n31anv3z) ^w5tpages
  How the owner reads the count on 2027-01-07. No page shows it, and a phone cannot show it by itself (its address bar
  cannot run the line below, the page's script policy refuses it): a phone needs a computer and a cable.
  Every browser, every installed app and every address of the server keeps its own count, so read each one in use.
  (1) Computer, Chrome or Edge: open NOTREcode at the usual address, press Option+Command+J (Ctrl+Shift+J on Windows and
  Linux). Safari: turn on Settings > Advanced > "Show features for web developers", then press Option+Command+C.
  (2) iPhone or iPad, needs a Mac: on the phone turn on Settings > Apps > Safari > Advanced > Web Inspector (older iOS:
  Settings > Safari > Advanced), connect the cable, open NOTREcode on the phone and keep it on screen. On the Mac, in
  Safari's Develop menu, choose the phone, then the NOTREcode page (an installed one is under "Home Screen Web Apps"), then Console.
  (3) Android with Chrome, any computer with Chrome: on the phone tap the build number seven times, turn on Developer
  options > USB debugging, connect the cable and accept the question, open NOTREcode. On the computer open
  `chrome://inspect/#devices`, press Inspect under the NOTREcode page, then Console.
  (4) In the console paste this line, press Enter and send the answer with the name of the device and browser (Chrome may
  first ask to type `allow pasting`):
  `(u => u ? 'first ' + new Date(u.since).toLocaleString() + ', ' + Math.min(14, (Date.now() - u.since) / 864e5).toFixed(1) + ' days, ' + JSON.stringify(u) : 'nothing counted')(JSON.parse(localStorage.getItem('notrecode.stored-pages.use')))`
  It answers the first day, the number of days and the counts, or `nothing counted`.
  Report each browser with its own first day and days; one with clearly fewer than 14 days is named as such and never added
  up as a full one. A Safari tab (not an installed app) can lose its count after 7 days of Safari use without a visit to
  NOTREcode, so a late first day there may be a restart. The steps for phones come from the Apple, WebKit and Chrome
  guides and were not tried on a real phone.
- [ ] Followed reads: run the second-device and replay cases above; keep when they prevent an old view or save 20 % of the reads, else remove (ask n31anv3z) ^w5tfresh

## Open items from the byte work (2026-12-24)

- [ ] Picking a turn in the thread statistics' jump list goes to it also when its row is not loaded yet: `ScrollToTurn` does nothing for a row that is not on the page, while the turn rail loads it first ^n7bjmp11
- [ ] Opening the app asks for the same reads once: the setup check and the first-run card share one `onboarding.status`, the check takes `web.setupOpens` from the settings the page holds, and asks `threads.list` only while setup may still open (`apps/web/test/start-reads.test.ts` counts the requests). Most of the rest were not repeats: the other `config.get` name other settings, and two `threads.list` are pages 2 and 3 ^n7bstart
- [ ] The rail loads the next page of threads only when a person nears its end: a cold start read pages 1 to 3 (9.5 kB each before compression) because rows folded into sections leave the end of the list in view (seen in the scratch recordings; the cause is read from the code, not measured) ^n7brany3
- [ ] Opening a long folded message at the end of a thread keeps the line you pressed in place: the thread is anchored at its bottom edge, so the text grows upward and the page shows the end of it (seen 2026-12-24 in the folded-thread screenshots) ^n7bfd2dd
- [ ] Find in thread scrolls to the line it found: the bar centres the message or the tool row, so in a text taller than the page the marked words can stay out of view (`find-marks.ts` paints and never scrolls; the same before the folding) ^n7bfnd44
- [ ] A jump to the first turn of a thread stays exactly where it lands: 13 px of loading mark and gap above the first row go away about 20 frames later and the turn moves up by them, on desktop and phone, also before the folding (measured on main 93e44996, 2026-12-24); `turn-rail.system.test.ts` fails on it only when the page is slow ^n7bdrft5
