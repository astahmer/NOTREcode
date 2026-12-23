# Web page: load only what is needed, fetch less

> Status (2026-12-04): **Slices L1, L2, L3 and L4 implemented, one revision each.** Owner ask r15-brief item 5: most things
> lazy and invisible to the user (smooth, instant), fetch requests optimized. Measured on this M-series Mac (Node
> 24.11) at `main@origin` `914f64c7`.

## Baseline, measured

| What                                      | Command / fixture                                                     | Number                                                                                |
| ----------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Entry chunk                               | `node apps/web/src/bundle-size.ts`                                    | 58 067 B gz (budget 58 200)                                                           |
| Initial chunks (entry + static imports)   | same                                                                  | 362 109 B gz in 48 files (budget 362 200)                                             |
| Whole build                               | same                                                                  | 1 579 800 B gz                                                                        |
| Built page, first paint                   | scratch `up`, built `apps/web/dist` served by the kernel, Playwright  | 52 requests (50 scripts), 402 006 B transferred                                       |
| Built page, first 5 s                     | same, reload                                                          | 158 requests (154 scripts), `/catalog.json` twice                                     |
| Operation calls opened by the shell       | same, WebSocket frames, first 5 s                                     | 54–56 (≈ 41 invokes, 15 streams)                                                      |
| Opening one thread                        | same, click a sidebar row                                             | 57–63 calls, 20 script requests                                                       |
| Opening Settings                          | same, `#open-settings`                                                | 9 calls, 4 script requests                                                            |

The probe is a throwaway Playwright script against one scripted scratch instance (`verify-notrecode`): it records every
request, every `Invoke`/`Stream` frame with its input and the time of its first answer. It is not committed; slice L9
turns it into `verification/bench/web-boot`.

## Findings

### Bundle

1. **The `@effect/ui` and `@effect/ui/html` barrels keep every module they name in the page.** Rolldown does not drop
   an `export * as X from` re-export that no importer uses, so `import { Html } from '@effect/ui/html'` (≈ 170 files)
   puts `Markdown` + `markdownEntities` (67 kB rendered), `HtmlHydrate` + `hydrateRun`, `Canvas`, `HtmlServer`,
   `HtmlHead`, `BrowserRouter` in the initial `html` chunk, and `import { Component } from '@effect/ui'` keeps
   `Router`, `Query`, `MessageLog`, `Route`, `Validation`, `stateRestore`, `serialize`, `prefetch`. Evidence: the
   app's only static path to them is `@effect/ui/dist/html/index.js` (importer trace through Vite's
   `getModuleInfo`); a redirect to a module naming only what the app imports gives initial **312 885 B gz (−49 224,
   −13.6 %)** and the whole build −51 kB, while the same redirect naming every barrel export gives back 362 450.
   `@effect/ui-kit` and `effect` measured the same way gain nothing (−13 B, −41 B): leave them.
2. `apps/web/src/web/entry.ts:3` and `login/session.ts:1` take `BrowserSocket` from the `@effect/platform-browser`
   barrel, which reaches `BrowserCrypto` → `effect/crypto/Aead` and `BrowserKeyValueStore`. Deep import: initial
   −454 B gz, entry −52 B.
3. `effect/dist/Schema.js` imports `crypto/Aead` (+ `chacha` 20 kB), `crypto/KeyFormat` and `net/*` statically:
   117 kB of the `vendor` chunk's 906 kB rendered is crypto, net and socket code the page mostly never runs. Not
   fixable here (Effect 4.1.5 is pinned); an upstream report, not a slice.
4. The built page fetches 154 scripts in its first 5 s; 30 of the initial files are under 1 kB gz
   (`bundle-size.ts` output: `params` 122 B, `rolldown-runtime` 154 B, `client` 173 B…). Each is a request and a
   modulepreload entry in the entry chunk.

### Reads at boot (operation calls, first 5 s)

5. **`config.get` seven times, `config.changes` four times** — one per `web.*` key: `shell-subscriptions.ts:174`
   (`onConfig`: `web.settingsOpensIn`, `web.regions`), `theme-part.ts:116` (`web.theme`, `web.fontSize`),
   `thread/thread-view-part.ts:1198` (`web.toolCalls`, `web.busyEnter`), the status chips (`web.statusChips`). Each
   follower re-reads on **every** setting written anywhere, though `ConfigChange` carries the key
   (`plugins/config/src/contracts.ts:389`).
6. **The inbox opens `inbox.watch` six times (four with `{}`) and `inbox.counts` four times** at boot:
   `plugins/inbox/src/ui/bell.ts`, `notifications.ts`, `row-badge.ts` each follow on their own.
7. **Identical reads in flight at the same moment**: `projects.list` ×2 at the same millisecond
   (`views/thread-list-component.ts`, `views/project-picker-component.ts`); `threads.watch` ×2 (`shell-subscriptions.ts`
   and the thread list); `onboarding.status` ×3–4 (`shell/chrome-parts.ts`, `views/onboarding-component.ts`,
   `views/discover-component.ts`); `web.accessRequests`, `reviews.list` ×2. The transport client sends every call it
   is given (`packages/transport/src/client.ts`, `invoke`), nothing coalesces.
8. Slow reads on the boot path: `installation.updates` 250–1 930 ms (`plugins/plugin-manager/src/ui/update-chip.ts`),
   `processes.count` 100–430 ms, `threads.facts` 130–500 ms. They do not gate the first frame but hold a server fiber
   each and compete with the reads that do.
9. `server.clients` every ~3 s while the page is open (`plugins/server-clients/src/ui/clients-chip.ts`), visible or not.
10. `docklayout.set` writes the layout after boot and after each open even when nothing the user did changed it.

### Opening a thread

11. **57–63 calls for one thread**: `agent.events` ×4 (`thread-view-part.ts`, `live-work-component.ts`,
    `thread-context-component.ts`, `meter-line-component.ts`), `messages.watch` ×5 (whole, `tail: 80`, `tail: 1` ×3),
    `accounts.list` ×4, `accounts.thread` ×3, `processes.list` ×3, `todos.get`, `threads.get`, `threads.model`,
    `delegation.activity`, `annotations.watch` ×2.
12. Opening a thread re-issues the status bar's reads (`installation.updates`, `keepAwake.status`,
    `agentPresets.list`, `accounts.working`, `runs.watch {fromNow}`, `server.clients`): their islands remount with the
    thread's tab. Cause not confirmed; the first step of L6 is to find which region remounts.
13. Nothing is prefetched: the first thread open fetches 20 script chunks, the first Settings open 4, after the click.

### Calls at boot after L2, L3 and L4 (2026-12-04)

Same probe (Invoke/Stream frames the page sends in its first 5 s, 1280×800, one warm-up load first), on one scratch
instance per side with three threads made by `notre threads new`, this Mac. Vite dev page (`verification/src/scratch`
`up`), not the built page: the frames are the same, the script requests are not, so only calls are compared.

| Operation          | `main@origin` `692d94d9` | After L2+L3+L4 | Slice |
| ------------------ | ------------------------ | -------------- | ----- |
| All calls          | 55, 55, 55               | 41, 41, 40     |       |
| Streams            | 13                       | 5              |       |
| `config.get`       | 7                        | 2              | L2    |
| `config.changes`   | 4                        | 1              | L2 L3 |
| `inbox.watch`      | 4                        | 1              | L4 L3 |
| `inbox.counts`     | 4                        | 3              | L3    |
| `threads.watch`    | 3                        | 1              | L3    |
| `onboarding.status` | 3                       | 2–3            | L3    |

Left for later slices: `inbox.counts` ×3 (one per bell `Changed`, not in flight together), `projects.list`,
`web.accessRequests`, `reviews.list` and `server.clients` ×2 each (not in flight together, so no join; why each is
asked twice is not checked yet), and the second `config.get` (not checked; `plugins/ai-accounts/src/ui/status.ts`
reads `web.statusChips` by id).

## Targets

| Measure                         | Baseline           | Target                         | Slices          |
| ------------------------------- | ------------------ | ------------------------------ | --------------- |
| Initial chunks                  | 362 109 B gz       | ≤ 314 000 (budget lowered)     | L1              |
| Entry chunk                     | 58 067 B gz        | ≤ 58 200 (held)                | L1, L3          |
| Calls at boot (first 5 s)       | 54–56              | ≤ 32 (40–41 after L2–L4)      | L2, L3, L4, L6  |
| Calls to open a thread          | 57–63              | ≤ 35                           | L3, L5, L6      |
| Scripts in the first 5 s        | 154                | ≤ 100                          | L8              |
| First thread open after hover   | 20 chunk fetches   | 0 on click (fetched on hover)  | L7              |
| Time to first `threads.list`    | not measured alone | baseline then −20 %            | L9 first        |

## Slices, ranked by user value

Each slice is one revision with its own failing-first test. File sets are disjoint except where named.

### L1 — Narrow the Effect UI barrels in the build (done in this batch)

Files: `apps/web/src/vite-config.ts`, `apps/web/src/web/entry.ts`, `apps/web/src/web/login/session.ts`,
`apps/web/src/bundle-size.ts`, `apps/web/test/bundle-budget.test.ts`.

1. A `pre` Vite plugin, build only, resolves `@effect/ui` and `@effect/ui/html` imported from the app's own sources
   (not from `node_modules`) to a virtual module that re-exports, by deep path, only the namespaces the app uses.
2. A name the app imports that the narrowed module does not export fails the build, naming the list to extend.
3. Deep-import `BrowserSocket` in the two files above.
4. Test first: `bundle-budget.test.ts` asserts no `@effect/ui/dist/(Router|Query|MessageLog|html/HtmlHydrate|html/Markdown)`
   module in an initial chunk (fails on main: all five are initial).
5. Proof: bundle-size before/after; the built page served by a scratch kernel boots, opens a thread and Settings with
   the same calls as before (Playwright probe). Lower the initial budget with the measured number.

### L2 — One follower for the page's `web.*` settings (done)

Done as `plugins/threads/src/ui/web-settings.ts` (`followWebSettings`): a refcount over a `SubscriptionRef` per connection,
not `Stream.share`, which cost the initial chunks 2.5 kB gz. Test: `apps/web/test/web-settings.test.ts`.

Files: new `plugins/threads/src/ui/web-settings.ts`; `shell/shell-subscriptions.ts`, `shell/theme-part.ts`,
`shell/thread/thread-view-part.ts` (the `preferences` stream only).

1. One `config.get { plugin: 'web' }` and one `config.changes` stream, shared by the page (`Stream.share` with a
   `SubscriptionRef` of the last values); each follower selects its key and `Stream.changes`.
2. A change re-reads only when its key starts with `web.`.
3. Test first: an `@effect/vitest` test over a real kernel with the config plugin counts the calls the shell's three
   followers make at start and after `config.set other.key` (today 6 reads and 3 streams; after: 1 and 1, and 0 re-reads
   for the unrelated key).

### L3 — Coalesce identical queries in flight in the transport client (done)

Done, and identical subscriptions share one server stream too: refcounted, the last subscriber to leave cancels it. A
newcomer joins a shared stream only while it has sent nothing; after that it opens its own, so a change feed
(`*.watch`, `*.changes`, `*.events`) never replays past events as new ones (a replayed `threads.watch` `Removed` would
close the tab of a thread restored since). A snapshot-style feed whose events fold in order opts in with
`StreamOptions.replay` (up to 128 elements): only `inbox.watch` does, for the row badges. A write or a call by id (kind
unknown) ends every join. Test: `packages/transport/test/client-coalesce.test.ts`.

Files: `packages/transport/src/client.ts`, `packages/transport/test/client-coalesce.test.ts`.

1. `invoke` of a `kind: 'query'` operation with the same operation id, the same encoded input and no `pin` or
   `correlationId` joins the call already in flight (a `Map<string, Deferred>` cleared on completion). Commands and
   streams are untouched.
2. Test first: two concurrent `invoke(projectsList, {})` against a real `server` send one `Invoke` frame (count frames
   on the server side) and both get the result; a failure reaches both; a command is never coalesced.
3. The client is in the entry chunk: measure; the change must fit under 58 200 or move a byte elsewhere.

### L4 — One inbox follower per page (done)

Done through L3: every inbox island asks `inbox.watch {}` (`plugins/inbox/src/ui/inbox-feed.ts`), the row badge keeps its
thread's rows. A per-client cache in the plugin would not work: each slot island gets its own wrapped client
(`apps/web/src/web/shell/plugin-island.ts`). `inbox.counts` is not shared yet. Test:
`plugins/inbox/test/inbox-feed.effect.test.ts`.

Files: `plugins/inbox/src/ui/bell.ts`, `notifications.ts`, `row-badge.ts`, new `plugins/inbox/src/ui/inbox-feed.ts`.

1. One `inbox.watch {}` and one `inbox.counts` shared by the three islands; the per-thread badge filters that feed
   instead of opening `inbox.watch {thread}` per row.
2. Test first: mount the bell and two row badges on a real kernel; count `inbox.watch` subscriptions (today 3+, after 1).

### L5 — One thread feed for the thread's views

Files: `shell/thread/thread-view-part.ts`, `views/live-work-component.ts`, `views/thread-context-component.ts`,
`views/meter-line-component.ts`.

1. The thread view keeps the one `agent.events {threadId}` and `messages.watch {tail: 80}` it opens and hands the
   lazy children a scoped feed (a `PubSub` per thread in the panel's scope) instead of each child subscribing.
2. Test first: open a thread in `shell-root.effect.test.ts`'s harness and count `agent.events` and `messages.watch`
   per thread (today 4 and 5; after 1 and 1).

### L6 — Keep status chips mounted; defer slow reads to idle

Files: the region that remounts (find first: `shell/regions.ts` / `shell/chrome-parts.ts`),
`plugins/plugin-manager/src/ui/update-chip.ts`, `plugins/server-clients` chip.

1. Find why opening a thread remounts the status bar's islands (finding 12) and key them by slot item, not by tab.
2. `installation.updates` and `processes.count` start after the first frame and the first `threads.list` answer
   (`requestIdleCallback` behind a page-level `idle` signal), not at mount.
3. `server.clients` pauses while `document.visibilityState === 'hidden'`.
4. Test first: opening a thread issues no `installation.updates` (count calls in the shell-root harness).

### L7 — Prefetch on intent (Linear-style)

Files: `views/thread-list-component.ts` (row pointer-enter / focus), `shell/chrome-parts.ts` (Settings button),
`packages/web-plugin/src/chunk-load.ts`.

1. Pointer-enter or focus on a thread row for 80 ms starts the thread panel's lazy imports (timeline, composer,
   header) and `threads.get`; the Settings button does the same for the Settings chunks. Idle after boot prefetches the
   timeline chunk once.
2. Test first: `bundle-budget.test.ts`-style build plus a browser test (`NOTRECODE_SCREENSHOTS=1`) that hovers a row,
   then clicks, and asserts no script request after the click.

### L8 — Fewer, larger lazy chunks

Files: `apps/web/src/vite-config.ts` only.

1. Measure Rolldown's `codeSplitting.minSize` (and a `minShareCount` group for tiny shared modules) against request
   count and bytes; keep a value only when the initial budget holds and the 5 s request count drops.
2. Proof: bundle-size table plus the probe's request count.

### L9 — Keep the probe: `verification/bench/web-boot`

Files: new `verification/bench/web-boot/` (README, script).

1. The Playwright probe used for this plan, against a scratch instance's built page: requests, calls per operation,
   duplicates, time to first `threads.list` answer. Numbers go in the README, never in a test assertion.

## Decision: request dedup and batching (`DECIDED`, lead 2026-12-04)

Lives in the kernel client / transport, in this order: in-flight dedup of identical reads first (L3), then batching
the calls made in the same tick into one frame, then per-kind hover/idle prefetch (reads only, cancelled when the hover
ends; L7). The duplicates measured above (Reads at boot, Opening a thread) justify starting now.

`DECIDED` (notrecode lead, 2026-12-04): the server's contract handshake sends each operation's kind, so `invokeById`
reads can join and merge like `invoke`; only queries merge, never mutations. Next slice, no code yet.

## Upstream notes (not filed, owner 2026-12-04)

The owner asked not to file these upstream; they stay here as notes.

1. Rolldown keeps every module an `export * as` barrel names, used or not; the build-only `narrowEffectUiBarrels`
   plugin (L1) works around it.
2. Effect's `Schema.js` pulls ~117 kB of crypto and network code into the page.
3. effect-ui has no element → component / definition-site link in dev builds (owner round 15 item 9,
   2026-12-04).

## Not slices

1. Effect's `Schema.js` pulling crypto and net code (finding 3): an upstream note, not filed (above).
2. Rolldown not dropping unused `export * as` re-exports (finding 1): an upstream note, not filed (above); L1 is removed
   when it is fixed.
3. `/catalog.json` fetched twice and `docklayout.set` on boot (findings 10, built page): small; fold into L6 if the same
   files are open, else a follow-up.

## Resume here

L1–L4 implemented, one revision each, and integrated on main (boot calls 55 → 40–41 measured before the no-replay
default; `threads.watch` late followers now open their own stream, so remeasure with `verification/bench/web-boot`). Next: the
handshake sending operation kinds (decision above), L5 (one thread feed), then same-tick batching for the reads asked
twice one after the other, then L6.

2026-12-23: L5 is covered by the page's sync layer ([apps/web](../../apps/web/README.md#how-the-page-syncs)): the views of a
thread share one `agent.events` and one new-messages watch. L7's chunks are fetched on hover (`thread-prefetch.ts`); a
prefetch of the messages is dropped by measure (plans/09 "Web page sync").
