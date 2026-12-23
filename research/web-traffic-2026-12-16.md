# What is the web app's real WebSocket and HTTP traffic, what is it wasting, and how should the client sync it? (2026-12-16)

Owner report: opening DevTools on the web app's WebSocket showed "terrifying" non-stop traffic while the app sat
idle: repeated `Invoke`/`Cancel` pairs, `threads.list {limit:200}` returning 63.8 kB every few seconds,
`delegation.running`, `threads.see`, `server.clients` at 10.5 kB, `host.metrics`, `installation.updates`,
`watchtower.diff`, `budgets.status`, `goals.get` with a literal `{threadId}` input, `Element`/`Delta` pushes, and
0 % compression (`owner-shots-1216b/img11.png`, `img12.png`). This note records the recorder built to reproduce it,
the measured traffic, the outside answers on the fix direction, and the revision plan.

## Tooling: one command records a real session

`node verification/src/scratch/main.ts record --dir <scratch> --minutes <n> [--thread-tabs <n>] [--switch-every <s>] [--out <dir>]`
(and `record --url <web-url>` against a served page) opens the app, its thread list, its Host panel and N thread tabs,
records for N minutes and writes four files to the artifact directory (default `verification/results/traffic/<time>/`,
gitignored): `traffic.json` (parsed frames and HTTP calls, no payloads), `network.har` (redacted Playwright HAR),
`summary.md` and `summary.json` (per-operation call rate, logical bytes, unique/duplicate inputs, median interval,
frame sizes, cancels before result, subscriptions, unfilled placeholders, HTTP encodings, WebSocket extension
negotiation).

- Recording uses Playwright's `recordHar` plus Chrome DevTools Protocol `Network.webSocket*` and `Network.*` events.
  Redaction is by construction: no headers, cookies, query values, request inputs or response bodies are stored; an
  Invoke keeps operation, id, payload bytes, top-level keys, a stable input digest and any `{placeholder}` tokens, and
  a `Hello` loses its token.
- Reference: `~/dev/dshfiles/.agents/skills/live-performance-audit/scripts/har-capture.mjs` and `har-summary.mjs`
  already recorded redacted HARs and batch-aware summaries for DSH. This recorder adapts that redaction rule and adds
  WebSocket frames, CDP handshake compression negotiation, per-operation rates and placeholders.
- `https://stars.astahmer.dev` (Starboard, the owner's personal source library) is a client-side React app whose
  `/api/*` endpoints require an API token; no public traffic/HAR helper was reachable there. The sync references
  below come from the council answers and their sources.
- Limits: Playwright headless reports every page as `visible`, so the four-tab capture multiplies per-tab status-bar
  polls (a real browser marks background tabs hidden and the new visibility gate pauses their polls). WebSocket
  logical payload bytes are what DevTools reports after inflation; the compressed wire size is proven by the handshake
  extension, not measured here.

## Measurements

### Live `:7340`, read-only note

A fresh local-page session was opened against the running `:7340` page (root plus the Host panel) for 32 s. It was
left un-clicked apart from opening the Host panel; the page persisted its own fresh layout (`docklayout.set` ×2), and
its page errors were 0.

| Measure          | Value                                                                        |
| ---------------- | ---------------------------------------------------------------------------- |
| Window / tabs    | 31.8 s, 1 page, Host panel open                                              |
| WebSocket frames | 398 sent, 1 267 received (1 665 text, 0 binary, 0 unparsed)                  |
| Logical payload  | 53.3 kB sent, 7 032.4 kB received                                            |
| WS compression   | offered `permessage-deflate; client_max_window_bits`, response **none**      |
| Cancels          | 67 sent, 66 before any result                                                |
| HTTP             | 278 requests, 673.2 kB wire: gzip 661.9 kB assets, HTML `/` identity 11.2 kB |
| Page errors      | 0                                                                            |

| Operation            | Calls |  /min | Unique input | Dup |              Received |
| -------------------- | ----: | ----: | -----------: | --: | --------------------: |
| `threads.list`       |    65 | 122.7 |            4 |  61 |            1 219.7 kB |
| `tools.list`         |     1 |   1.9 |            1 |   0 |            2 173.5 kB |
| `plugins.catalog`    |     3 |   5.7 |            1 |   2 |            1 466.4 kB |
| `ui.contributions`   |     6 |  11.3 |            1 |   5 |              796.9 kB |
| `host.metrics`       |     7 |  13.2 |            1 |   6 |              159.4 kB |
| `messages.watch`     |    16 |  30.2 |           15 |   1 |              151.8 kB |
| `threads.watch`      |     2 |   3.8 |            1 |   1 |              152.2 kB |
| `host.processes`     |     4 |   7.6 |            2 |   2 |               90.3 kB |
| `server.clients`     |    10 |  18.9 |            1 |   9 |               72.2 kB |
| `delegation.running` |    51 |  96.3 |           15 |  36 |                2.0 kB |
| `threads.facts`      |    11 |  20.8 |            7 |   4 | 6.7 kB (23.3 kB sent) |

Unfilled placeholders in the live shot: `budgets.status` and `goals.get` with literal `{threadId}` (2 calls each).
The 16 `messages.watch` streams on one page opened around 9 s, matching the multi-tab stream fan-out.

### Scratch instance with realistic data (200 threads, 600 messages)

Same recorder, 60 s after opening 1 thread-list page (with Host panel) + 3 thread tabs against a scratch instance.

| Measure                            |                                      Before |                    After quick wins |
| ---------------------------------- | ------------------------------------------: | ----------------------------------: |
| Window / tabs                      |                             79.4 s, 4 pages |                     79.2 s, 4 pages |
| WebSocket frames                   |              739 sent, 677 received (1 416) |      579 sent, 533 received (1 112) |
| Logical payload                    |          184.9 kB sent, 7 724.3 kB received |   66.7 kB sent, 6 899.7 kB received |
| WS compression                     |                  offered, response **none** | **negotiated** `permessage-deflate` |
| Cancels / before any result        |                                     27 / 25 |                             17 / 14 |
| Unfilled `{threadId}` placeholders |          `agent.context` 12, `goals.get` 12 |                               **0** |
| `server.clients`                   |                          90 calls, 752.8 kB |                  28 calls, 206.1 kB |
| `threads.list`                     |                          32 calls, 462.3 kB |                  12 calls, 306.6 kB |
| `threads.facts`                    |                     50 calls, 636.3 kB recv |              14 calls, 90.0 kB recv |
| `host.processes`                   |                        31 calls, 1 001.4 kB |                31 calls, 1 266.3 kB |
| `host.metrics`                     |                          31 calls, 148.3 kB |                  31 calls, 156.4 kB |
| `threads.watch`                    | 8 streams, 460.0 kB (57.5 kB snapshot each) |                 8 streams, 468.9 kB |
| `messages.watch`                   |                           17 calls, 18.6 kB |                   12 calls, 15.1 kB |
| `tools.list`                       |                          1 call, 1 863.0 kB |                  1 call, 1 863.0 kB |
| `plugins.catalog`                  |                            1 call, 488.8 kB |                   2 calls, 488.8 kB |

HTTP on the scratch dev server was 2 005 requests / 37 MB all `identity` (unbundled Vite modules, not comparable to
the live build's gzipped assets; this is why the recorder defaults to built `notre serve` or scratch only for WS).
The `threads.list`/`threads.facts` drop includes the other executor's land-queued work (`l-threads-facts`); the
`server.clients` drop and 0 placeholders are these quick wins. A later capture with an auto-archive sweep showed
how one archive event becomes 200 `Removed` Elements and 256 `threads.list` calls in 2 s: the `threads.watch`
removal handler invalidates the whole list per element.

## What each panel and status item subscribes to

- **Thread list** (every tab): `threads.list` page (default limit 30; 200 for list pickers), `threads.facts` per row
  set, `threads.counts`, `threads.search`, `threads.watch` (snapshot ~57.5 kB for 200 threads, then upserts/removals),
  `config.changes`, `inbox.watch`, `runs.watch`, `agent.events`, `accounts.watch`; `threads.list` is re-read on every
  `threads.watch` event, including each `Removed` (see sweep above).
- **Thread tabs**: `messages.watch` (tail page + deltas), `agent.events`, `runs.watch`, `goals.watch`,
  `comments.watch`, `annotations.watch`, `threads.get`/`threads.seen`/`threads.see` (mark seen), `threads.facts`,
  `threads.model`, `threads.access`, `presence.list`, `delegation.running` (poll 2 s while rows run), `runs.list`.
- **Status bar (every tab)**: static `StatusItem` queries through `queryAnswers` (30 s poll when no watch; watch when
  declared): `goals.get`, `budgets.status`, `agent.context`, `installation.updates`, `watchtower.diff`,
  `keepAwake.status`, `fleet.hosts`, `inbox.counts` (watch `inbox.watch`), `reviews.list`, `web.accessRequests`,
  `inbox.list` + `web.accessRequests` etc. Panel badges also poll `installation.updates`, `processes.count`,
  `reviews.list`, `inbox.counts`, `inbox.list`, `integrations.list`.
- **Connected-clients chip**: custom `server.clients` poll every 3 s in every tab (7–10 kB response carrying
  `threadTitles` for all threads), hidden when nothing remote/running but still polling; Clients panel polls the
  same operation every 5 s while open, 4× overlapping with the chip.
- **Host panel** (2 s): `host.metrics` + `host.processes` (40 kB each) per tick; hidden-by-default status items
  (5 s): each of CPU/Memory/Disk reads `host.metrics` and `config.get`.
- **Subscriptions that should stay watches/diffs**: `threads.watch`, `messages.watch`, `runs.watch`,
  `inbox.watch`, `integrations.watch`, `goals.watch` already send snapshots then deltas. Gauge/status ops
  (`server.clients`, `host.metrics`, `host.processes`, `installation.updates`, `watchtower.diff`, `processes.count`,
  `keepAwake.status`, `budgets.status`, `agent.context`, `goals.get`) are polled and should become **conflated
  latest-value watches** or small summaries (change-only, rate-limited) instead of versioned event diffs.

## Outside answers (ask-rephrased → ask-council)

Round 1 neutral description (no repository names) went to Claude Opus 5.5, GPT 6.3 Astra and DeepSeek 4.1 Flash;
answers are stored outside the repository (`/tmp/council-web-traffic/round1`, answers verbatim). References
converged on **Convex** (reactive queries/invalidation), **Rocicorp Zero/Replicache** (query-keyed subscriptions,
server-computed patches/version cookie), **TanStack Query** (canonical keys, in-flight dedupe, observer refcounting,
`staleTime`/`gcTime`), **Linear's sync engine** (one ordered bootstrap+delta stream, resync on gap),
**Phoenix LiveView/Channels** (presence and joins/leaves diffs), and **Kubernetes LIST/WATCH** (`resourceVersion`,
410 relist). Copy: canonical query identity, normalized hot entities, snapshots then explicit domain
upserts/removals, cursor pagination, visibility gating, tick batching, permessage-deflate; reject: client-side
mutation rebasing/offline object graph, polling defaults, whole-page universal normalization, generic snapshot
diffing.

Round 2 showed the default (Effect UI `Sync` service keyed by operation + validated input + auth scope, in-flight
dedupe, ref-counted shared subscriptions with replay and delayed teardown; normalized threads/messages/runs;
versioned domain deltas; conflated gauge watches; pagination + compact projections; hidden gating; compression;
placeholder validation; SharedWorker later; dev inspector). Scores: Opus 8/10, Astra 9/10, Flash 7/10.

- Folded in: build the **traffic/subscription inspector and baseline first**; split stream types — append-only
  events get versioned diffs, latest-value gauges get **conflation/rate limits** (diffing gauges saves nothing);
  revisions **per stream/query**, not one global counter; explicit domain operations (`threadUpserted`,
  `messageAppended`, `threadRemoved`) instead of a generic diff engine; include auth scope/identity generation in
  keys and purge on scope change; mutation invalidation for cached answers; migrate one stream type at a time;
  require 10 consumers → 1 upstream subscription, 0 resubscriptions during churn, one changed entity among 1 000 →
  payload proportional to it, dropped revision → one resync, hidden tab → zero periodic requests.
- Down-ranked/dropped: SharedWorker/BroadcastChannel now (Safari/lifecycle cost; measure first), universal
  normalization, and permessage-deflate as a headline (cheap win, not a fix for chatty traffic).

Council round 3 on the measured problem + direction (Claude Opus 8/10, GPT Astra 8/10, DeepSeek Flash 6/10,
median 8, `tooling/council` check passed; answers verbatim outside the repo). Findings ranked by severity:

1. **Thread-list refetch storm** is the worst cost (live 65 `threads.list` calls / 32 s for 1.2 MB; 50
   `threads.facts` calls; a sync layer would hide it if upserts invalidate each row). Make one shared
   `threads.watch` authoritative per page scope; derive rows locally; paginate with a compact projection; stop
   refetching per event. The other executor (`thread 8981d16c`, branch `l-threads-facts`) already cuts
   `runs.list`/`messages.list`/`threads.get`/`threads.list` polling and grouped facts.
2. **`host.processes` sends ~1 MB every 2 s** while the Host panel is open; make it a compact, conflated visible-only
   watch. `host.metrics` similarly; `host.status` items share one read.
3. **Cross-tab duplication** (`server.clients` 90 calls in 4 tabs): page-wide dedupe cannot fix tabs; visibility
   gating shipped (background tabs pause), SharedWorker later only if still measured.
4. **Cancellations before any result** (25/27 early; 14/17 after quick wins): cache/replay the first answer and
   ref-count streams with a 2–5 s delayed teardown; watch for leaked subscriptions; measure completed server work.
5. **Correctness risks in Sync**: canonicalize inputs (missing vs `undefined`, key order), include auth scope and
   purge on change, invalidate cached reads on mutations, keep server-authoritative unread/seen/approvals, define
   snapshot revision and resync-on-gap; conflate state but never drop ordered events/removals.
6. **Boundary**: schemas still accepted literal `{threadId}`; validate placeholders and reject at the boundary.

First slice after quick wins: one **page-wide Sync subscription registry** (canonical key, one upstream
subscription/query, replay latest answer, refcount, delayed teardown) migrating the highest-traffic list first.
Trap: a big generic sync/diff framework or generic normalized store before removing duplicate reads; keep both the
poll and the watch "for safety" rebuilds the same storm.

## Revision plan and status

Landed and queued on this line (one logical change per revision, each with a regression test where code changed):

1. `vykwwnwz` **feat(verification): record redacted HAR and WebSocket traffic from a real web session** — the
   `record` command and artifact (`verification/src/traffic/*`, `verification/test/traffic.test.ts`).
2. `olqwyzsl` **perf(transport): negotiate permessage-deflate on browser WebSocket listeners** — shared
   `browserWebSocketOptions` (`threshold: 1024`) used by the runtime server and transport `serve`
   (`packages/transport/test/websocket-compression.test.ts`).
3. `pukxowsv` **fix(web): fill status item {threadId} inputs from the focused thread** — shared
   `StatusItems.input`, web status item follows `FocusedThread`; `goals.get`/`budgets.status`/`agent.context` send
   real ids or `withoutThread` and never the literal (`apps/web/test/status-item-query.test.ts`).
4. `lrywosyw` **perf(web-plugin): mark declared query reads read-only so identical polls coalesce** — `queryAnswers`
   uses `invokeById(..., { readOnly: true })` (`packages/web-plugin/test/query-answers.test.ts`).
5. `vqlxzxlz` **perf(web): pause polling in hidden tabs and slow the idle clients poll** — `@notrecode/web-plugin/visibility`
   (`pageVisible`, `waitUntilVisible`, `visibleTick`), gate clients chip/panel, Host panel and host status items;
   idle `server.clients` poll 3 s → 10 s; host status `config.get` read-only
   (`packages/web-plugin/test/visibility.test.ts`, `plugins/server-clients/test/clients-chip.effect.test.ts`).

Coordinate with thread `8981d16c` (not redone): it owns cutting `runs.list`/`messages.list`/`threads.get`/
`threads.list` polling, grouped `threads.facts` (`delegation.childCounts`, `inbox.threadCounts`), thread-list
keying/debounce and keep-awake titles; its line is queued as `l-threads-facts`. Its work and this line are disjoint
in files.

Next revisions (proposed, in order after the quick wins):

1. **Sync service + canonical cache** in `packages/web-plugin` (or a new `packages/web-sync` plugin-neutral
   package): canonical key from operation + validated input + caller scope; in-flight dedupe, short answer cache
   with mutation invalidation, ref-counted shared query/subscription entries with delayed teardown; make
   `queryAnswers`, panel badges, `thread-list`, `runs`, `processes`, `host`, `clients` use it. Tests: 10 consumers
   → 1 upstream; 0 resubscriptions across mount/unmount churn; mutation invalidates; auth scope purge.
2. **Gauge/status watches**: add conflated change-only watches or compact summary ops for `server.clients`
   (summary: remote count, active turns, minimal client rows; full titles only when popover/panel open),
   `host.metrics`/`host.processes` (rate-limited newest value; compact process projection; visible-only),
   `installation.updates`, `watchtower.diff`, `processes.count`, `budgets.status`, `agent.context`, `goals.get`.
   Remove the remaining 3 s/5 s/2 s polls; status bar reads once per key.
3. **Authoritative thread list + pagination**: one shared `threads.watch` per page scope (permission/scope
   filtered, snapshot + domain upserts/removals with per-query revision and resync on gap); derive rows and
   counts locally; a `Removed` archives one row, never triggers a list refresh; compact thread projection and
   cursor/limit pagination with a 30-row default; share with thread pickers (no `threads.list {limit:200}`).
4. **List projections and pagination elsewhere**: `threads.facts` (already grouped by 8981d16c), `runs.list`,
   `processes.list`, `goals.list`, messages already tail-paged; drop fields no visible panel reads; default limits,
   infinite scroll/window instead of limit 200.
5. **Server-side conflation/batching and stream hygiene**: per-tick coalescing/backpressure for fanout streams,
   drop superseded gauge frames, keep ordered event cursors; verify `threads.watch` snapshot size and removal
   semantics; audit every `Stream.tick`/command-delay poll (delegation rows/subagents/turn-subagents, catch-up,
   presence) for visibility gating and change-only behavior.
6. **Inspector and traffic budgets**: promote the recorder's summary into a dev-only subscription/traffic inspector
   (active query keys, subscriber counts, bytes/min, last invalidation); add a recorded 4-tab/200-thread replay
   budget test (bytes/min per visible tab by operation, duplicate Sync keys = 0, cancels-before-result near 0,
   hidden tab ~0 frames, single thread-list watch) and a dropped-frame/resync property test. The recorder's
   summary is the baseline.
7. **Compression follow-ups**: keep permessage-deflate on browser listeners; measure compressed wire bytes/CPU at
   scale; serve brotli for static assets and compress the HTML shell (currently identity, 11 kB) alongside the
   existing gzip; `FrameCompression` (`compression.ts` in the transport, deleted 2026-12-23) was dead in production (no caller
   negotiates it or wires it into server/client) — delete it (and its bench setting references) or finish one
   negotiation path; do not keep two compression systems.
8. **Multi-tab transport (only if measured)**: SharedWorker or `BroadcastChannel` leader owning one socket/cache per
   browser profile, with a fallback per tab; defer until visibility gating and Sync show the remaining cross-tab
   cost.

## Verification and decisions

- Quick-win evidence: recorder before/after artifacts (`/tmp/traffic-live-test`, `/tmp/traffic-scratch-before`,
  `/tmp/traffic-scratch-after2`) and the remote unit run recorded in the landing verdict.
- Council answers and round manifests live outside the repository (`/tmp/council-web-traffic/round{1,2,3}`);
  only this decision text lands.
- No plan row is promoted here (owner task: research + safe quick wins). The Sync service, gauge watches and
  authoritative thread list need the usual plan/decision rows when their slices start; `plans/work/` owners should
  coordinate with thread `8981d16c`.
