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

| What                                                                              | Where                                                                       | State   |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------- |
| HAR + WebSocket recorder (`record --url`/`--dir`), redacted, per-operation summary | `verification/src/traffic/{capture,analyze}.ts`, `1b83646e`                 | landed  |
| Traffic audit, panel-by-panel subscriptions, 3 council rounds, 8-step plan        | `research/web-traffic-2026-12-16.md`, `2f691c83`                            | landed  |
| permessage-deflate, `{threadId}` placeholders, read-only polls, hidden-tab gating | same research note, quick wins 2–5                                          | landed  |
| In-flight dedupe of identical reads, one hub per streamed read (VISION 16.38)      | `packages/transport/src/client.ts` (`sharingKey`, `queries`)                | landed  |
| Remember a read's last answer (128 answers, page life)                            | `8171ea82`; no caller passes `remember` today, and no write drops an answer | landed, unused |
| Streams kept across a tab's Subscription restarts (`grace` timer, per key)        | `packages/web-plugin/src/kept-streams.ts` (thread view, run control)       | landed; S1 owns teardown, see S1 |
| Bounded `threads.watch` snapshot; `runs.watch` per thread                         | `4b3cb0e4`, `ee3f06cf`                                                      | landed  |
| Shell thread titles from `threads.watch` instead of `threads.list`                | `2e8f90c7`                                                                  | landed  |
| `packages/sync` (tracker sync engine)                                             | unlanded: `qtmwrnmp` + design revisions `nzuvwkzq`…`lumztpkm` (`keep/plans-revision-5-of-the`) | not this |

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

| Measure                                   | Value                                                                    | First capture |
| ----------------------------------------- | ------------------------------------------------------------------------ | ------------- |
| WebSocket frames                          | 411 sent (369 Invoke, 27 Stream, 7 Cancel), 399 received                 | 485 / 635     |
| Logical bytes received                    | 6 624.5 kB; 4 192.2 kB without the Host panel's polls                     | 6 163.6 kB    |
| Cancels before any result                 | 7 of 7 (`threads.counts` 2, `budgets.status` 2, `plugins.catalog`, `onboarding.status`, `threads.facts`) | 127 / 129 |
| Boot, first 15 s                          | list tab 86 frames sent / 3 628 kB received; thread tab 110 / 556 kB     | 98 / 1 339; 88 / 774 |
| Idle (after 30 s), list tab               | 102.7 frames sent/min, 1 468 kB/min; without the Host panel 16.2 / 25 kB | 84.7 / 718 kB |
| Idle (after 30 s), thread tab             | 36.1 frames sent/min, 35 kB/min                                           | 147.3 / 266 kB |
| Catalogs (`tools.list` 2 038 kB ×1, `ui.contributions` 888 kB ×8, `plugins.catalog` 494 kB ×2, `plugins.list` 155 kB ×2, `ui.operations` 30 kB ×2) | 3 691 kB: 56 % of everything, 88 % without the Host panel | 4 488 kB, 73 % |
| Host panel (`host.processes` 50 calls / 2 008 kB, `host.metrics` 50 / 365 kB, `host.limits` 50 / 3 kB) | 2 432 kB, one call each per ~2 s | panel closed |
| Duplicate polls                           | `server.clients` 22 / 21 dup; `presence.list` 21 / 20; `installation.updates` 10 / 9; `ui.contributions` 8 / 7; `watchtower.diff` 8 / 7; `processes.count` 8 / 7; `inbox.counts` 7 / 6; `accounts.list` 4 / 3; `threads.counts` 4 / 2 | `threads.counts` 41 / 39; `accounts.list` 31 / 30 |
| HTTP                                      | 1 053 requests, 38 213 kB identity: the scratch instance serves Vite's dev modules, not the built assets, so HTTP is not comparable and not gated here | 594 / 717.7 kB |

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
| `workstream.board`           |    20 |    2.5 kB |    156 B | 10 242 |

`messages.list` still dominates server bytes (S6), and its callers are still unattributed (S0).

### First capture: live `:7340`, 2026-12-18 01:55 UTC, `main` `93e0bbb1`

`node verification/src/scratch/main.ts record --url http://127.0.0.1:7340 --minutes 1 --thread-tabs 1 --out /tmp/web-sync-har-2026-12-18`
(artifact outside the repository; 104 s, 2 tabs: thread list + 1 thread tab, Host panel closed, 0 page errors).

| Measure                                   | Value                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| WebSocket frames                          | 485 sent (315 Invoke, 129 Cancel, 31 Stream), 635 received               |
| Logical bytes received                    | 6 163.6 kB (permessage-deflate negotiated)                               |
| Cancels before any result                 | 127 of 129                                                               |
| Boot, first 15 s                          | list tab 98 frames sent / 1 339 kB received; thread tab 88 / 774 kB      |
| Idle (after 30 s), list tab               | 84.7 frames sent/min, 718 kB received/min (`plugins.catalog` re-read 505 kB) |
| Idle (after 30 s), thread tab             | 147.3 frames sent/min, 266 kB received/min                               |
| Catalogs (`tools.list`, `ui.contributions` ×9, `plugins.catalog` ×2) | 4 488 kB, 73 % of everything received        |
| Duplicate polls                           | `threads.counts` 41 calls / 39 dup; `accounts.list` 31 / 30 (242 kB); `threads.list` 17 / 14; `keepAwake.status` 13 / 12; `threads.facts` 21 (17 cancelled before result) |
| Thread open                               | `messages.watch` 3 streams 205 kB; `threads.watch` 5 streams 207 kB      |
| HTTP                                      | 594 requests, 717.7 kB wire, all assets gzip, `/` identity 11.6 kB       |

### Server operation stats (`analytics.operations`, all callers, 2026-12-18)

| Operation        | Calls | Bytes out | p95 bytes | p95 ms |
| ---------------- | ----: | --------: | --------: | -----: |
| `messages.list`  | 2 218 |    573 MB |    986 kB |    444 |
| `runs.get`       | 2 045 |     35 MB |     64 kB |     61 |
| `runs.list`      | 1 117 |    9.2 MB |     76 kB |     77 |
| `threads.get`    |   742 |    237 kB |    363 B |   0.2 |
| `processes.list` |    54 |    4.7 MB |    104 kB |  2 381 |
| `secrets.lookup` |    38 |      9 kB |    404 B |  2 183 |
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

| Source | What it does | Take | Leave |
| --- | --- | --- | --- |
| **Starboard** (`~/dev/starboard`, stars.astahmer.dev) | Worker + D1; the client fetches `/api/workspace` whole and refetches after each change; provider backfill resumes from a stored cursor (`sync_checkpoints`, `listSince(cursor)`) | Resumable cursor per source; "Sync again continues from the saved cursor" | The README's "IndexedDB + offline mutation outbox" is not in the checked-out source (no `indexedDB`/`outbox` in `apps/starboard/src`): nothing to port for the client cache |
| **localfirst.fm landscape** (`localfirst.fm/landscape`) | Directory of local-first engines: Rocicorp (Replicache/Zero), ElectricSQL, PowerSync, Convex, Jazz, Triplit, LiveStore, Ditto | The candidate list for option A below | Every listed engine owns the schema and replication; ours is an operation protocol |
| **Linear sync engine** | One bootstrap of small models, lazy hydration of big ones, ordered delta packets `{model, id, action, data}` against a `lastSyncId`, full resync on a gap | Bootstrap small/lazy big; one ordered change stream per scope; resync on gap | Client-side object graph and persisted mutators (writes stay server-side); its optimistic rebase is taken in S1 as overlays |
| **Replicache / Zero** | Canonical query key; server keeps the version it last sent each client per key and sends a patch; query TTL keeps a subscription after the last view leaves | Canonical key; version cookie per key; TTL = delayed teardown | Client-side mutators; Postgres replication (rebase of pending patches is taken, S1) |
| **Kubernetes LIST/WATCH** | `list` returns `resourceVersion`; `watch(from)` streams changes; `410 Gone` → relist; bookmarks keep idle watches resumable | Snapshot watermark + `since` + `Gone` + bookmark ticks | — |
| **TanStack Query** | Sorted-key hashing, observer refcount, `staleTime`/`gcTime`, structural sharing, invalidate by key prefix | Key hashing, refcount, freshness vs GC timers, keep unchanged rows' identity, per-key invalidation | React binding |
| **TanStack DB** | Collections + live queries over differential dataflow | Revisit when views join several entities client-side | Adoption now: a second reactivity model beside Effect UI, beta, for three hot entities |
| **Convex** | Each query has a server read set; a committed write re-runs affected queries and pushes only when the result hash changes | Server-side "push on change" for counts and gauges, suppressing unchanged results | Their database |
| **LiveStore** | Event-sourced SQLite in the browser, leader tab owns sync | Replayable event fixtures for tests; leader tab idea if cross-tab cost stays | Client SQLite / OPFS |

## Options and verdict

Council round 1 (2026-12-18, read access to the repository, answers verbatim outside the repository in
`/tmp/council-web-sync/r1`): Claude Opus 5.5 (medium), GPT 6.3 Astra (medium), DeepSeek 4.1 Flash (high).

| Option | Opus | Astra | Flash | Why |
| --- | ---: | ---: | ---: | --- |
| A. Adopt Zero/Replicache, LiveStore, Electric/PowerSync, Convex | 3 | 4 | 2 | Reads would bypass the kernel's operations, guards and observers; heavy; blocks the Workers/DO target; replication and write semantics we do not need |
| B. Grow `packages/sync` into the client cache | 2 | 2 | 1 | Wrong shape: per-field reconcile, no subscriptions, no revisions |
| **C. Small Sync layer on our transport** | **8** | **8** | **7** | Fits operations + streams, server stays authoritative, reuses existing joins, hubs, cursors |
| D. C with TanStack DB as the store | 6 | 6 | 5 | Overkill for three entities today; second reactivity model |

**Verdict: C, `PREFERRED`.** Every seat picked C (option scores 8 / 8 / 7). Their overall score for C *as first
written* was 7 / 8 / 7 (`node --run council:check` → median 7; the checker reads Astra's answer as 6). The
corrections are folded into the slices:
per-key invalidation instead of the global clear, presence lifetime split from cache lifetime, a snapshot watermark
before any normalized store, caller attribution first, catalogs first (73 % of bytes), server-side cursors for
`messages.list` (most of the 573 MB is not the browser), remembered answers invalidated by writes (Flash), and
replay of snapshots only, never of ordered deltas, which resume by cursor. Flash holds that two visible tabs stay
duplicated without a leader tab; S8 keeps that measured rather than assumed.

## Targets

Measured with the same recorder on a scratch home seeded with 200 threads and a 500-message thread, 2 tabs, 100 s,
logical (decoded) bytes; compressed wire bytes are reported beside them, not gated.

| Scenario | Today | Target |
| --- | ---: | ---: |
| Catalogs on a reload with nothing changed | 4 488 kB | ≤ 10 kB (no full catalog body) |
| Catalogs on a cold boot | 4 488 kB | ≤ 300 kB (tool docs lazy) |
| Cold thread open, newest page (≤ 50 messages) | ~205 kB for 3 streams | ≤ 150 kB p95 |
| Reopening an unchanged thread within the page's life | full tail again | ≤ 5 kB, 0 list calls |
| Idle visible tab, server unchanged | 85–147 frames sent/min | ≤ 2 requests/min (heartbeats excluded) |
| Idle visible tab, bytes received | 266–718 kB/min | ≤ 10 kB/min |
| Hidden tab | gated polls only | 0 periodic requests |
| Same key, ten consumers | 1 in flight, N after | 1 upstream per tab |
| Cancels before any result | 127 / 129 | ≤ 5 % of reads |
| Archive 1 thread of 200 | list refetch | ≤ 2 kB, 0 `threads.list` |
| `messages.list` server-side | 573 MB/day, p95 986 kB | p95 ≤ 100 kB, bytes/day ÷ 10 |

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

| Decision | Status | Why |
| --- | --- | --- |
| Build a small Sync layer on the transport (option C), not adopt an engine | `PREFERRED` (council 2026-12-18, median 8) | Operations, guards and observers stay in the path; server authoritative; no offline writes needed |
| Do not reuse `packages/sync` for the client | `DECIDED` | Different shape (per-field tracker reconcile) |
| One change counter per scope (per thread, or per collection such as the thread list), sent to the client as one opaque, generation-aware cursor; no server-wide sequence and no dormant global column | `DECIDED` (council 2026-12-18 on the owner's ask "validate with council and pick": Opus A, Astra A, Flash C; round in `.tmp/web-sync/2026-12-18/council-revisions/`) | A server-wide counter needs one writer, which breaks once a scope lives on another host or a Durable Object (CouchDB's `update_seq` became a per-shard vector for that reason), and reopening scope B after watching A past a global mark silently skips B's changes. The cursor stays opaque (Matrix `since`, Replicache cookie) so the client sends back one token for a view over many scopes and the encoding can change; each scope carries a generation and a retention floor, and a cursor older than it relists that scope alone (Kubernetes `410 Gone`). Flash's hybrid column is code for a view nobody has; add it with a migration when one does |
| A composer draft lives on the server (the drafts plugin's per-thread `drafts.open`), with the browser copy as the offline fallback | `PREFERRED` (planner, 2026-12-18; S1c measures first) | The owner lost a draft's last line and an `@Image` reference across a serve restart and a reload; a browser-only copy cannot follow a second device either |
| TanStack DB as the client store | `DEFERRED` | Revisit when a view joins several entities client-side |
| Leader tab / SharedWorker | `DEFERRED` | Only if S0 still measures the cross-tab cost after S1–S5 |
| Optimistic overlays on the client store: a pending patch per write, rebased on each server answer, dropped on success, rolled back on failure | `DECIDED` (owner, 2026-12-18: a mutation shows at once in every view reading the same key) | S1 mechanism, S1b first use; the server stays authoritative and a patch is only a guess until its answer |
| Offline writes, persisted client mutators | `REJECTED` | Agents write server-side; a write needs the server to happen at all; optimistic overlays above cover the felt latency |
| "local.fm" in the ask is localfirst.fm | `DECIDED` (owner, 2026-12-18) | Its landscape is the engine list studied above |

## Resume here

Inventory against `main@origin` `2f6c24d3`, 2026-12-19. Numbers: `.tmp/sync-engine/2026-12-19/SUMMARY.md` in thread
`c73cb484`. Deferred rests are rows in [31-deferred](../31-deferred.md#web-client-sync-engine-2026-12-18).

| Slice | State | Proof, or what is missing |
| --- | --- | --- |
| S0 | landed (budget judge, CI record); channel split DEFERRED | Landed: caller-kind split and hourly totals `d7aa4bbb`, `until` window `ee50b968` (`plugins/observability/test/analytics.test.ts`); recorder `fad2b6a9`, `acaec7d6`; `verification/bench/web-traffic` budget judge on line `l-sync-s0-traffic-budget` (`verification/test/traffic-budget.test.ts`: at-ceiling green, one call over red, idle total 101/100 red). Ceilings from scratch records on `bfa30728` (`.tmp/web-traffic/2026-12-20/`): cold 88 calls / 4 029 kB, idle 5 min panel closed 97 calls / 284 kB (target ≤ 100), panel open 142 / 6 187 kB; the panel record judged as `idle` exits 1 with 7 red rows. CI: `verification/test/web-traffic-budget.system.test.ts` (line `l-sync-s0-ci-record`, `system` job) starts a scratch instance, records `cold` 30 s and `idle-2min` (2 min panel closed, ceiling 93 calls from two runs at 74) and fails on a red row. Split by channel and calling span: DEFERRED in `plans/31-deferred.md` (caller kind already splits human from agent; the web gate needs no channel) |
| S1 | landed | `bd8f53b4` keys + `invalidates`, `41f127d2` `maxAge`, `1ad141dc` overlays, `95165984` + `52379915` linger (`kept-streams.ts` deleted), `8171ea82` remembered answer, `a692f03f`, `1de5d04b`, `318c9130` (`packages/transport/test/client-coalesce.test.ts`). `questions.answer` is the first operation to declare `invalidates` (S1b) |
| S1b | landed | `l-sync-s1b-optimistic-answers`: the Questions panel, the thread's question card and its waiting form answer through the transport `optimistic` overlay and settle at the press, back with the refusal on a failed answer (`plugins/agent-loop/test/answer-overlay.test.ts`, real kernel behind a real socket); `questions.answer` invalidates `questions.*` and `inbox.*` only. The inbox count is not guessed (the page cannot know whether the row was unread): it reads again |
| S1c | partial | `a3f6498c` writes on every edit and renames a lost `@Image` (`apps/web/test/draft-saved-on-edit.test.ts`), `37d16336`, `9e916109`. Missing: the scratch serve restart + reload check; the server draft as source of truth stays `PREFERRED` |
| S2 | partial, rest deferred | `1de5d04b`, `3b42b959` one catalog read per kernel generation, `ff51475e` onboarding reads the catalog on show (`packages/transport/test/client-coalesce.test.ts`, `plugins/plugin-manager/test/onboarding.effect.test.ts`). No `ifGeneration` / `NotModified` / Cache Storage |
| S3 | partial, rest deferred | Pushes instead of polls: `edde95ad` watchtower, `24a9f7c4` + `c17762af` processes, `ac06c7ff` + `aa67d435` installation, `1f3b3058` fleet, `13e182da` budgets, `1ac73ce9` accounts, `f5affa9d` status lines, `24d6461d` 5 min fallback, `8e0ba2d4` counts (`plugins/watchtower/test/watch.test.ts`, `plugins/budgets/test/status-item-watch.test.ts`, `packages/web-plugin/test/query-answers.test.ts`). Left: `host.metrics` (owner P2), `keepAwake.status`, `inbox.counts`; no server-side conflation |
| S4 | deferred | Nothing landed. Owner stars to read first are listed under S4 above |
| S5 | partial, rest deferred | `0f3a73ee` one shared new-messages watch (`plugins/threads/test/latest-messages.effect.test.ts`), `318c9130` pages read once (`apps/web/test/thread-view-messages-once.test.ts`), `ee3f06cf` `runs.watch` per thread (`plugins/runs/test/runs.test.ts`). No `since` reopen, no compact projection. Owner stars to read first are listed under S5 above |
| S6 | owned by thread `6e9fd9dd` | No server-side tail read landed in the last 600 revisions. Line `l-sync-messages-once` bounds `messages.list` to 4 reads at once, served thread by thread (`plugins/threads/test/messages-list-bound.test.ts`). Scratch serve, 41 concurrent desc pages on one 600 × 20 kB thread, 5 rounds: limit 200 peak RSS 1054/1012 → 909/832 MB, another thread's open p95 423/294 → 329/261 ms, the burst itself 0.7 → 1.0–1.7 s; limit 50, 10 rounds: 775 → 768 MB, p95 165 → 230 ms. A single unkeyed bound measured 786 MB but p95 842 ms. `6e9fd9dd`'s heap-cap trial (512 MB old space, 40-call bursts × 30 rounds of 200 × 20 kB pages) died of OOM 2/2 before; with the bound it survives 3/3, 1200 calls and 0 failures, flood peak 794–817 MB (1034 MB uncapped before). The permit ends when the read answers, so the transport's encoding is not bounded |
| S7 | deferred | Nothing landed |
| S8 | deferred | Nothing landed |

Next, small and paying: the S1c restart check, then the next writes onto the overlay (archive, rename, mark read).
