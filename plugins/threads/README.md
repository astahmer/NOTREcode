# @notrecode/threads

Threads, messages, search, fork and export/import as a plugin over SQLite. Replaces the retired `poc/multiplayer` (provenance, snapshot + delta watch, presence actor, agent redaction), `poc/deploy-cloudflare` (threads on `SqlClient`) and `poc/startup` (threads operations) spikes for its part; [`packages/transport`](../../packages/transport/README.md) carries the socket, [`deploy/`](../../deploy/README.md) the deployment profiles and [`apps/cli`](../../apps/cli/README.md) the CLI operations.

## What it provides

| Entry                          | Exports                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@notrecode/threads`           | `threadsPlugin` (setup needs `SqlClient`), `makeThreadsPlugin(options?)`, `agentRedactionPlugin(options?)` (optional)                                              |
| `@notrecode/threads/contracts` | Operation definitions, Schemas (`Thread`, `Message`, `MessagePart`, `ParticipantRef`, `ThreadExport`, `ThreadSearchHit`, `Presence`, events), errors, `operations` |

Other plugins and apps import `contracts` only; they never import the implementation.

`makeThreadsPlugin({ search: 'like' })` forces the LIKE search fallback, which tests use to prove both backends agree. The default `threadsPlugin` uses SQLite FTS5 when the build has it.

| Operation              | Kind         | Notes                                                                                                                                                                                                                                |
| ---------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `threads.create`       | mutation     | `createdBy` from the invocation                                                                                                                                                                                                      |
| `threads.get`          | query        | archived or not; shows `forkedFrom` and `importedFrom`                                                                                                                                                                               |
| `threads.list`         | query        | one keyset page: `{ threads, next }`; by `project`; archived left out unless `includeArchived`; `limit` 1–200 (default 50), `cursor`                                                                                                 |
| `threads.search`       | query        | full-text over titles and message text; `{ hits: [{ thread, snippet, matches }] }`; archived left out unless `includeArchived`; `limit` 1–100                                                                                        |
| `threads.watch`        | subscription | `Snapshot` (every listed thread), then `Upserted` / `Removed`                                                                                                                                                                        |
| `threads.export`       | query        | `threadId` → versioned `ThreadExport` document with the thread and every message in seq order                                                                                                                                        |
| `threads.import`       | mutation     | `document` + `asNew: true` → a new thread with new ids, source ids kept as `importedFrom`                                                                                                                                            |
| `threads.adopt`        | mutation     | `document` → the same thread, keeping its id, message ids and seq (a hosting move); refuses a thread already stored here                                                                                                             |
| `threads.fork`         | mutation     | `threadId`, `atSeq?` → a new thread with the messages up to `atSeq`, recording `forkedFrom { threadId, seq }`                                                                                                                        |
| `threads.link`         | mutation     | `threadId`, `parentId`, `kind` (`delegation`, `handoff`, …), `seq?`: records the thread's parent for `threads.tree`; refuses a cycle (`ThreadLinkCycle`)                                                                             |
| `threads.tree`         | query        | `threadId`, `limit?` (default 200) → `{ rootId, focusId, nodes, truncated }`: forks, imports and linked threads as one pre-order tree                                                                                                |
| `threads.diff`         | query        | `threadId`, `otherThreadId?` (default: its parent), `limit?` → each side's messages after the common prefix, `relation`, `common`, `commonSeq`                                                                                       |
| `threads.rename`       | mutation     | reversible by renaming again; reindexes the title                                                                                                                                                                                    |
| `threads.archive`      | mutation     | hidden, read-only, nothing deleted; idempotent                                                                                                                                                                                       |
| `threads.unarchive`    | mutation     | reverses `threads.archive`                                                                                                                                                                                                           |
| `threads.purgeable`    | query        | archived threads whose `archivedAt` is at least `olderThanDays` old (default 30), oldest first, with message counts; the preview a purge takes ids from                                                                              |
| `threads.purge`        | mutation     | deletes archived threads for good (`confirm: true`, 1–200 ids): messages, search entries, lineage links; a thread unarchived since the preview is skipped                                                                            |
| `threads.housekeeping` | query        | whether the auto-archive sweeper runs, its settle/archive delays, and every settled thread with `archivesAt` and why it is kept (`queued`, `run`, `setting`, `held`, `watched`: a person has it open)                                |
| `threads.archiveHolds` | query        | why auto-archive must skip a thread: each plugin's hold (`by`, `reason`, `hint`); the threads plugin adds none, plugins append with `finalize`                                                                                       |
| `messages.send`        | mutation     | `author`, `onBehalfOf`, `chain`, `correlationId` stamped from `CurrentInvocation`; optional `attachments` (path, url, base64, text) stored by the artifacts plugin                                                                   |
| `messages.list`        | query        | cursor pages by `seq`, `order: 'asc' \| 'desc'`, `limit` 1–500 (default 50), `next` or `null`; `around: <message id>` answers the page around one message, oldest first                                                              |
| `messages.watch`       | subscription | `Snapshot` after `cursor`, then `Delta`s; every element carries `cursor` (= seq). Kernel resume contract below                                                                                                                       |
| `presence.get`         | query        | Internal: this process's open `messages.watch` subscribers, the subset the inbox reads; the public answer is `presence.list` (presence plugin)                                                                                       |
| `threads.facts`        | query        | `{ threads }` (≤100): each row's unread place, state and activity, the caller's notices, running jobs and subagents, filled by the owning plugins' `finalize`; one read per page, never one per row                                  |
| `threads.counts`       | query        | each section's count for the caller over every thread: all, archived, pinned, done, unread, working (agent-loop fills `working`); with no `project`, also the rows paired-servers and federation add to the list, unless `localOnly` |
| `threads.countsWatch`  | subscription | `threads.counts` pushed again when a change can move it. A message counts at once when it can turn its thread unread (the first by someone else since the caller's last mark); the ones after it share one count at most every 10 s  |
| `threads.mark`         | mutation     | the caller's own pin, done, snooze (`snoozedUntil`, null wakes) or unread; another reader's list is untouched                                                                                                                        |

## The thread list

The web thread list is DSH's, at DSH's density: sections **Pinned**, **Active**, **Idle**, **Done** (marked) and
**Archived**, each collapsible with its count and its open state in the address bar. A pinned thread marked done stays in
Pinned with a check, so a pin is never lost to a fold; a done mark clears when someone else posts in the thread; snooze
offers an hour and until tomorrow 09:00. Pin, done and snooze are the reader's own marks (`threads.mark`), never another
person's, and a row is drawn from one batched `threads.facts` read per page. The list's remaining DSH tail (row menu
extras, filters popover) is deferred in [plans/31](../../plans/31-deferred.md#the-thread-list-and-account-status-bar).

Errors are typed and say how to recover: `ThreadNotFound`, `ThreadArchived`, `ThreadsInvalidCursor`, `ThreadsStorageFailure`, `MessageAttachmentFailed` (each has a `hint`). Over the wire they arrive as `OperationFailed` with the encoded error.

## Use

```ts
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate, threadsList, threadsSearch } from '@notrecode/threads/contracts'

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([threadsPlugin])
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Fix login' })
  yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'hi' }] })

  const first = yield* kernel.invoke(threadsList, { limit: 20 })
  const rest = first.next === null ? [] : (yield* kernel.invoke(threadsList, { limit: 20, cursor: first.next })).threads

  const found = yield* kernel.invoke(threadsSearch, { query: 'login' })
}).pipe(withInvocation(invocation), Effect.provide(SqlitePlatform.node({ filename: 'notre.db' })), Effect.scoped)
```

Watch from a transport: provide `CurrentInvocation` on the whole stream (`Stream.provideService`), not on the effect that builds it; the kernel reads it when the stream starts.

### Export / import

```ts
const document = yield * kernel.invoke(threadsExport, { threadId: thread.id })
// `document.format === 'notrecode.threads.export'`, `document.version === 1`
const copy = yield * kernel.invoke(threadsImport, { document, asNew: true })
// copy.id is new; copy.importedFrom === { threadId: document.thread.id, exportedAt, messageIds }
```

### Fork

```ts
const branch = yield * kernel.invoke(threadsFork, { threadId: thread.id, atSeq: 4 })
// branch.forkedFrom === { threadId: thread.id, seq: 4 }
```

### Tree and diff

```ts
const tree = yield * kernel.invoke(threadsTree, { threadId: branch.id })
// tree.nodes: [{ thread: root, parent: null, depth: 0, … }, { thread: branch, parent: { threadId: root.id, kind: 'fork', seq: 4 }, depth: 1, … }]
const diff = yield * kernel.invoke(threadsDiff, { threadId: branch.id })
// diff.relation === 'ancestor', diff.commonSeq === 4, diff.left.messages / diff.right.messages: what each side added
```

`notre threads tree <id>`, `notre threads diff <id> [other]`, REPL `/fork [seq]`, `/tree`, `/diff`, the TUI palette's "Branches of this thread" all read these (the web header's Branches sheet left with the DSH-parity thread on 2026-12-02; a per-message Fork is deferred, plans/31). Recorded output: [plugins/threads/artifacts/threads-tree-handoff.txt](../../plugins/threads/artifacts/threads-tree-handoff.txt), [apps/tui/artifacts/branches.txt](../../apps/tui/artifacts/branches.txt), `apps/web/artifacts/{desktop,phone}-branches-*.png`.

## Design

1. **Storage.** `setup` takes `SqlClient` and runs `migrate({ plugin: 'threads' })` from `@notrecode/storage`, so the same plugin runs on Node, Bun and Durable Objects. Tables: `threads`, `messages (thread_id, seq)` primary key, `thread_search_entries`. Message parts and participant refs are JSON columns, decoded with their Schemas on read. `threads.newest_seq` holds the number of a thread's newest message, kept by a trigger on `messages`, so counting the threads reads no messages.
2. **Seq.** `INSERT … SELECT COALESCE(MAX(seq), 0) + 1 … RETURNING` assigns the per-thread seq in the insert itself, so two writers, even on two connections, never share one.
3. **Live updates.** Two topics on the `EventBus` ([`@notrecode/events-bus`](../../packages/events-bus/README.md)): `threads.threads` and `threads.messages`. Without a provided bus, one in-process bus per database (keyed by the `SqlClient` instance, which the entry point provides once for every generation). Mutations publish after commit, under one write permit, so the feed carries each thread's messages in seq order. Subscriptions opened before a kernel reload keep receiving deltas published after it (tested). With `events.backend: sqlite`, every process on the same home receives them live (tested with two runtimes on one home). The bus is bounded: a watcher that falls more than `capacity` events behind gets `Lagged`; `messages.watch` then reads the thread after its last delivered seq and `threads.watch` sends a fresh `Snapshot`, so nothing is lost and nothing buffers per watcher (`test/lag.test.ts`, which fails without the lag branch).
4. **Resume contract of `messages.watch`.** Subscribe to the feed, then read the snapshot: the messages after `cursor`, or the newest `tail` with `earlier` to page back from. An open that names neither gets the newest 50; `cursor: 0` asks for the thread from its start, page by page. Deltas with `seq ≤` the snapshot cursor are dropped. A delta whose seq jumps (a message written by another connection or process, which this process never published) first reads the missing range from the database, so deltas stay contiguous. Reconnecting with the last received `cursor` therefore yields every message exactly once (tested with 20 concurrent sends racing the reconnect, and with a writer on a second connection). The contract is declared on the operation (`resume: { cursor: event => String(event.cursor), from: (input, cursor) => ({ ...input, cursor: Number(cursor) }) }`), so the transport resumes a dropped socket and the kernel resumes a restart with the same numeric seq.
5. **Pagination of `threads.list`.** Keyset, not offset: the cursor is the last row's `(updatedAt, id)` encoded as `"<updatedAt>:<id>"`, and the next page reads `updated_at < ? OR (updated_at = ? AND id < ?)` with `ORDER BY updated_at DESC, id DESC`, backed by the `(updated_at DESC, id DESC)` index. The tie-break by id makes equal timestamps (two creates in one millisecond) stable, so a page walk never repeats or skips a thread. A page fetches `limit + 1` rows to know whether `next` exists without a `COUNT`. Output stays additive: `{ threads, next }` keeps every field a thread already had, and `next` is `null` on the last page. An unparseable cursor fails with `ThreadsInvalidCursor`, whose hint says to pass the previous `next` unchanged.
6. **Search.** `thread_search_entries` holds one row per thread title and one per message whose `Text` parts exist (`kind` is `title` or `message`), so a message is searchable by its text only: tool inputs and outputs are not. `threads.search` parses the query into words, then either runs `thread_search_words MATCH` (an FTS5 table that holds the words of each entry under its rowid and no text of its own, OR expression of quoted words, when the build has FTS5 and the table is filled) or the LIKE fallback over the same entries, and ranks both identically in `ThreadSearch` (pure): more matched entries first, then the most recently updated thread, then id. `snippet` is one clipped line around the best-matching entry; `matches` counts the matched entries, not occurrences. Triggers on `thread_search_entries` write the words in the same transaction as the entry, whichever process writes it, and `ThreadSearchIndex.backfill` runs a minute after a server answers so a database migrated from 001 or a thread row written by another plugin (the federation mirror moves a host) becomes searchable without a reindex; it inserts only what is absent. A query made only of punctuation searches nothing and returns no hits.
7. **Export format.** `ThreadExport` is `{ format: 'notrecode.threads.export', version: 1, exportedAt, thread, messages }`. Version 1 accepts additive fields but no renames; `threads.import` decodes the document, so a document from a newer incompatible version fails as `InvalidInput` before any write. Export reads archived threads too; it is the document, not the list, that carries the state.
8. **Import.** Requires `asNew: true` (no default, so nothing is imported by accident). Every id is new: the thread id and all message ids. Everything else is preserved — title, project, `createdBy`, `createdAt`, `updatedAt`, `archivedAt`, `forkedFrom`, and each message's `seq`, `parts`, `author`, `onBehalfOf`, `chain`, `correlationId`, `at` — and the source ids become `importedFrom: { threadId, exportedAt, messageIds }` on the new thread. A second export of the imported thread equals the first apart from ids, which the round-trip test asserts.
9. **Fork.** Copies the messages with `seq ≤ atSeq` (every message when omitted, clamped to the source's last seq; `3` copies the first 3, `0` copies none) into a new thread with new message ids and the same parts, provenance and chain. The new thread is created by the invoker, unarchived, keeps the source project, and is titled `"<source title> (fork)"`, clipped to the 200-character contract. `forkedFrom.seq` is the last copied seq, so `threads.get` shows where the branch left the source. The source thread is not written; forking an archived thread is allowed because it only creates a new thread.
10. **Parts.** `MessagePart` is a tagged union: `Text`, `ToolCall`, `ToolResult`, `AttachmentRef` (a URI, never the bytes), and `Extension { kind, data }` for kinds the contract does not know yet, so a plugin can add a part kind without forking the contract. `messages.send` also takes `attachments` (at most 16, each exactly one of `path`, `url`, `base64`, `text`); a `prepare` from [`@notrecode/artifacts`](../artifacts/README.md) stores each one and appends an `AttachmentRef` (`artifact:sha256:…`) part, so a stored message holds references only. Left unconverted (no artifacts plugin), the send fails with `MessageAttachmentFailed` and a hint to enable it. A message needs at least one part or attachment. `once` names what a message was made from (one line of a CLI session): the thread stores one message per value, across processes, and a later send with it answers the stored message without announcing it again. Copies stored before `once` existed stay in the store and are left out where a thread is drawn or read back to a model (`withoutRepeats`).
11. **Presence.** One XState v6 actor per watched thread, driven by `messages.watch` subscriptions (a watch registers when it starts and leaves when its stream ends). `attended` means at least one **human** watches; an agent watching its own thread leaves it `unattended`, the state a run must survive. Changed from the retired spike, which counted any connection.
12. **Redaction.** `agentRedactionPlugin` is a `finalize` in the `policy` band matched on `participant: 'agent'`, applied to `messages.watch` (snapshot and every delta, through one projection) and `messages.list`. It redacts text and every string inside tool inputs, tool outputs and extension data; storage keeps the original. `explain` shows it applied for agents and skipped (`participant kind human`) for humans. Patterns and replacement are options.
13. **Outputs use `null`, not missing keys**, for absent values (`project`, `archivedAt`, `onBehalfOf`, `installation`, `next`, `forkedFrom`, `importedFrom`), so a value read back from SQLite equals the one a mutation returned.
14. Archived threads are read-only: `messages.send` and `threads.rename` fail with `ThreadArchived` and a hint to unarchive.
15. **Lineage tree.** A thread's parent edge is, in order: a recorded link (`thread_links`, written by `threads.link`: delegation children, handoff threads), the import source when it exists in this database, the fork source when it exists here. The import comes before the fork because an import keeps its document's `forkedFrom`, so a copy would otherwise hang under its source's parent. `threads.tree` walks up to the root through those edges (a visited set stops a hand-written cycle; `threads.link` refuses one), then down in pre-order, siblings oldest first, from candidates found through the `thread_links` parent index and two expression indexes on `forked_from` / `imported_from` (`004-threads-links`), then counts messages per node in one grouped query. Archived threads are kept and marked; `limit` caps the nodes and sets `truncated`. Forks, imports, subagents and handoffs are one tree because every plugin that creates a thread from another records the relation (t3code's "thread relationship" model); the tree does not read any other plugin's tables.
16. **Branch diff.** `threads.diff` compares by content, not by id: the common prefix is the run of messages with the same author and the same parts, in order, so a fork's copied messages match their source although their ids differ. Both threads are read page by page, only as far as their common prefix and the `limit` that follows it need. `commonSeq` is the last shared seq, each side returns at most `limit` messages after it with `after` counting all of them, and `relation` says how the other thread sits in the tree (`ancestor`, `descendant`, `related`: same root, `unrelated`, `same`). Without `otherThreadId` it compares with the parent and fails with `ThreadHasNoParent` on a root.
17. **Delegation chain.** A message keeps `chain`: every hop above its `author`, nearest first, the last being the person (or service) at the root, so `agent:auditor` acting for `agent:coordinator` acting for `alice` stores `[{ agent:coordinator }, { alice }]`. The column is written from `onBehalfOf` on send and survives fork and import; it is absent, not `null`, when the author acts for nobody, so an old row decodes unchanged. `messages.list` / `messages.watch` return it, and with the tracing plugin each operation span carries `principal.id` (the root's id), so a run's provenance is readable after the fact. Label rule in the web timeline (`src/ui/timeline.ts`): the author is shown as `"<name> for <person>"` when the chain ends at someone other than the author and the local participant. Recorded: [plugins/delegation/artifacts/delegation-chain.txt](../../plugins/delegation/artifacts/delegation-chain.txt), `plugins/delegation/artifacts/{desktop,phone}-timeline-delegation-chain.png`.
18. **Purge.** `threads.purgeable` is the read-only preview: archived threads whose `archivedAt` is at least `olderThanDays` old (default 30; purge age reads `archivedAt`, never `updatedAt`, which archiving bumps), oldest first, capped at `limit` with `more` saying another page exists. `threads.purge` takes the ids from that preview and deletes, per thread in one transaction: its `thread_search_entries` (a trigger takes their words), its `thread_links` rows as a child and as a parent, its messages, then the thread row. It only deletes while `archived_at IS NOT NULL`: a thread unarchived since the preview is skipped (`not-archived`), an unknown id is skipped (`not-found`), and nothing is ever deleted without `confirm: true`. A child whose parent was purged keeps its own record but loses the parent edge, so it shows as a root; lineage recorded through `forkedFrom` / `importedFrom` is cleared on the surviving copy. Runs, workspaces, artifacts and memory notes that name a purged thread are left alone: they belong to their plugin, and the purge is not a cross-plugin cascade.
19. **Auto-archive.** On by default in the built-in configuration (`threads.autoArchive`), because archiving is reversible and deletes nothing. A thread with no write for `settleAfterHours` (default 24) counts as settled: `threads.facts` reports it `settled` (never when pinned, and a new message un-settles it), `threads.counts` counts it under done, and the thread list draws it under Done, also when auto-archive is off. One with no write for `archiveAfterDays` (default 7, total idle, not settled-plus-delay) is archived by the sweep that runs every `sweepEveryMinutes` (default 60), the first one a minute after boot so a one-shot CLI command never pays. A sweep skips a thread whose `keep` says no (the `threads.autoArchive=false` thread setting), one with queued messages in the durable queue when that table exists, and one with a live run (`runs.list` in `queued`, `running`, `waitingApproval`, `waiting`, `paused`, asked only when the runs plugin is loaded; a failed read keeps the thread for the next sweep). It skips a thread a person has open (kept `watched`) until the first sweep after they left. It also skips a thread any plugin holds through `threads.archiveHolds` (kept `held`, with each hold listed): goals holds a thread with a goal that is not complete, the agent loop one whose last turn failed or that has a pending question, workspace one whose workspace has unlanded revisions; `respectHolds: false` turns the holds off. Every skipped archive leaves one log line with the reason and each hold's way out. A sweep failure is logged with a hint and never stops the loop. `threads.housekeeping` reports the state read-only: `enabled`, the delays, and every settled thread with `settledAt`, `archivesAt` and `kept`.
20. **Cold messages.** `threads.archiveMessages` (admin) moves the messages of a thread archived more than `olderThanDays` ago (default 30) to one verified zstd segment under `archive/threads/<month>/` beside the database, recorded in `thread_cold_messages`, and deletes them. Each thread keeps its newest message, so the list's facts read without a restore, and every `thread_search_entries` and FTS row stays, so search still finds a moved message. `messages.list`, `messages.watch` and `threads.unarchive` write the messages back first; `threads.purge` deletes the segment with the thread. The auto-archive sweep runs it with `apply: true` after `archiveMessagesAfterDays` (default 30, `0` keeps them), behind a verified backup younger than a day. An in-memory database moves nothing.

## Migrations

Each id is applied once and recorded in `_migrations`; never rename or edit one.

| Id                        | What it does                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------ |
| `001-threads-messages`    | `threads`, `messages` and the updated-at index                                                         |
| `002-threads-fork-import` | `forked_from`, `imported_from` columns; `(updated_at DESC, id DESC)` index for keyset pagination       |
| `003-threads-search`      | `thread_search_entries` and its thread index, backfilled from existing titles and message `Text` parts |
| `004-threads-links`       | `thread_links` (one recorded parent per thread) and the fork/import source expression indexes          |
| `005-messages-chain`      | `messages.chain` (the delegation chain above the author, JSON; absent on older rows)                   |

The FTS5 table is a migration of its own (`025-thread-search-words`, `searchMigrations`), applied when the SQLite build supports it, so a build without FTS5 still migrates and searches through the fallback. A database without entries gets it at setup. One that has entries gets it from a server, a minute after that answers: 200 entries per transaction, its log copied into the database every five, going on after a restart, while search uses the fallback. It does not start when it would leave less than 5 GB on the disk; it logs what is missing and the next server start tries again. The index of earlier builds (`threads_search_fts`, which kept a second copy of the text) stays a day for a server that hands over or takes its port back, then the next server start drops it in short steps (`dropFullTextTable`, `@notrecode/storage/drop-full-text`).

## Design: the thread header

1. **One home per fact.** Where the thread works lives in the context column's Where card, revisions to land in its
   Changes card (a compact "↑ 2 to land" in the bar only while the card is off screen), the plan step in its Plan card,
   Open in editor and ports in the thread's `⋯`, the model on the header chip, cost and time in the meter line under the
   composer. Header and dock items read where the column stands as a slot param (`context`: `column`, `folded`,
   `strip`) and say with `when` where they draw; no item names another.
2. **The breadcrumb** (`threads.breadcrumb`, `thread.header.lead`) follows dshfiles: a sub-thread reads
   `Parent / Current ⌄ · model`, a root its title with its sub-thread and needs-you counts; the ⌄ lists the parent, the
   siblings with their state glyph and the thread's own sub-threads; deep trees fold to `Root / … / Parent / Current`
   (Finder's path bar). Linked work shows as id chips (Linear, GitHub) and the machine as one chip only when a fleet
   worker ran the thread (VS Code Remote's).
3. **Measures** (`src/ui/header-measures.ts`): on a phone the header keeps the pinned chips that fit its one line and
   moves the rest into the `⋯` (GitHub's and Linear's priority+ bars); the context column's measured place feeds the
   `context` slot param.

## Tests

`pnpm exec vitest run plugins/threads`: 39 in-process tests (`lineage.test.ts`: the tree from any node with forks, an import and a delegation link, archived branches and the limit, link replacement and its refusals, the branch diff with its relation, limit and errors) (including `lag.test.ts`: a watcher lagging past a bus of capacity 3 resumes without loss), each on a fresh temp SQLite file: CRUD, invalid input, archive reversibility, `threads.watch`, durability across kernels, spoofed provenance ignored, parts round-trip, message cursor pagination both ways, watch snapshot + delta, resume without duplicates under concurrency, gap fill from a second connection, presence, a restart after a kernel reload that resumes from the last seq without replaying, agent redaction and its `explain`; `threads.list` keyset pages with an id tie-break, the 50 default and `next` at the boundary, archive filtering per page, invalid limits and cursors; search over titles and message text with snippets and counts, the LIKE fallback returning the same hits, rename reindexing, non-text parts excluded, long-text clipping; fork at a seq, omitted and clamped, empty and unknown-source cases, export shape, the `asNew` opt-in, the export/import round trip with provenance and new ids, fork lineage and archived state surviving a move; the 001 → 003 upgrade backfilling search entries and the second generation not duplicating them.

`pnpm exec vitest run --project system plugins/threads/test/offline.system.test.ts` is the offline proof (VISION §5.11): every `notre` call runs in its own Linux network namespace (`unshare --user --map-root-user --net`) on one scratch home with the scripted model, so the scripted turn, `threads.list`, `threads.show`, `threads.search` and a second turn on the same thread all have to work with no route out — the file first proves the namespace really is offline (`fetch('http://1.1.1.1')` in it exits 3), and a command that reaches for DNS or HTTP either fails with its own stderr or hits the per-call 20 s ceiling that names it. It runs only on Linux: macOS takes the network away per process with `sandbox-exec` (the `@notrecode/host` isolation tests) and a Linux host that forbids unprivileged user namespaces skips the block with its reason in the test name.

## Open

1. Cross-process live fan-out needs `events.backend: sqlite` (or another bus transport); with the default in-process bus, another process's writes reach a local watcher only at the next local delta (gap fill).
2. Hot-reloading this plugin's **code** creates a new module and a new feed; watches opened on the old code stop receiving deltas until the kernel restart resumes them from their last seq, so a message published while the new feed is being built can arrive as a gap fill on the next local delta (not lost).
3. A `messages.list` filter by `extension` without `within` walks back through the thread until its page is full: one that matches nothing reads all of it (about 23 ms on 60,000 short messages). The kinds with an index of their own (model changes, a CLI's session and spending, a subagent's launch) are one statement over the few messages that hold one. A filter by author does the same. Both go in steps of about 10 ms, so other work gets its turn in between; such a page ends at the message that was the newest when it began, and later ones belong to the next read. The span of such a read says how many places it went over (`messagesWalked`).
4. No per-thread authorization: any participant can read and post any thread (limitation carried from the retired spike, belongs to federation/policy plugins as `admit` contributions).
5. A lagged `threads.watch` re-sends a whole snapshot; a very large thread list would want a changes-since query instead.
6. Correlation ids come from the invocation; the transport decides whether a client may choose its own.
7. No message edit/delete; no `role` field (derive it from the author kind and parts until the agent loop needs one).
8. Presence is per process and counts `messages.watch` subscriptions only.
9. `threads.search` scans at most 1000 matched entries per query and builds snippets in process; a very frequent query over a huge database wants an FTS `snippet()`/`bm25` pushdown (ranked per thread) and an index on `thread_search_entries.text`.
10. `threads.adopt` refuses a thread this installation already stores and has no replace mode: a hosting move back to the owner, which keeps its pre-move copy, would need one (today only the owner, while it hosts the thread, can move it).
11. `threads.import` keeps the document's timestamps, so importing a very old thread leaves it at the end of `threads.list`; a `restamp` option was not added until a real workflow needs it.
12. The LIKE fallback is ASCII-case-insensitive only (SQLite `LIKE`), while FTS5 folds Unicode case; a query with non-ASCII uppercase letters can differ between the two backends.
13. `threads.fork` and `threads.export` read every message of the thread into memory before writing or returning; a thread of tens of thousands of messages wants a streamed or paged export.
14. Delegations made before `threads.link` existed have no link row, so their children show as separate roots in `threads.tree`; the delegation plugin could backfill from its own table once.
15. `threads.tree` reads one row per ancestor and one candidate query per node (plus a lookup per imported candidate): fine for hundreds of nodes, not for a forest of thousands; `threads.diff` still reads the whole common prefix of the two threads.
16. `threads.purge` deletes what the threads plugin owns. A future durable `message_queue` (plans/28-goals-queue-todos.md) needs its rows added to the transaction, and a queued-message guard is already probed for: `hasQueued` returns false until that table exists.
17. A purged thread leaves no tombstone: a `threads.watch` with `includeArchived: true` keeps listing it until its next snapshot, and runs, workspaces, artifacts or notes that name it are not pruned. An observer that reacts to a purge is a follow-up, not this implementation.

## Kernel changes wanted

1. First-class `{ snapshot, delta }` projection for subscription decorators, so a finalizer like the redaction cannot forget one side.
