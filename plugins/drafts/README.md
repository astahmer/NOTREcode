# @notrecode/drafts

Shared drafts: several people and agents edit one prompt, plan or note at the same time, without a conflict. The content
is a CRDT, so two editors that never saw each other's writes merge instead of one overwriting the other; the plugin
stores and replays CRDT bytes, it never merges text itself.

Gap row VT18 ([plans/14](../../plans/14-gap-audit.md#18-recommendations-from-the-vision-intent-check-2026-11-24),
`CANDIDATE` with the user leaning `MUST`, [plans/09](../../plans/09-decisions.md)); VISION 6.12. On by default (invite-collab lead decision, 2026-11-26): a thread's
composer binds to one shared draft as soon as two people watch it; `notre plugins disable drafts` turns it off.

## What it provides

| Entry                         | Exports                                                                                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@notrecode/drafts`           | `draftsPlugin`, `makeDraftsPlugin`, `makeFollower`, `makeStore`, `draftsTopic`, every contract, the bounds and their defaults                                 |
| `@notrecode/drafts/contracts` | Operation definitions, Schemas (`DraftSummary`, `DraftDocument`, `DraftEvent`), errors, `operations`: schema-only, so a page or another plugin imports no Yjs |
| `@notrecode/drafts/settings`  | `DraftsOptions`: the config Schema the runtime's settings registry reads                                                                                      |
| `@notrecode/drafts/text-diff` | `textDiff(before, after)`: the one replaced span between two texts, shared by the web editor binding and the server-side page writes                          |

| Operation          | Kind         | What                                                                                                                                                                                                                                |
| ------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drafts.create`    | mutation     | Creates a draft from an optional text, optionally linked to a thread and a message (references, not copies). An `owner` marks it owned by another operation. The title defaults to the first line. Returns the whole state, base64. |
| `drafts.open`      | mutation     | Opens a thread's shared composer draft: get-or-create, so however many editors open it at once there is one draft per thread. `drafts.list` leaves it out.                                                                          |
| `drafts.cursor`    | mutation     | Announces the caller's live caret in one draft, as Yjs relative positions. Nothing is stored; it reaches the other watchers as a `Cursor` element of `drafts.watch`.                                                                |
| `drafts.get`       | query        | One draft's metadata, its whole text and its CRDT state. `Y.applyUpdate(doc, state)` opens it for editing.                                                                                                                          |
| `drafts.list`      | query        | Named drafts, most recently edited first; `search` matches the title or the id, `thread` keeps one thread's drafts, `limit` caps the rows. An owned draft is not listed.                                                            |
| `drafts.update`    | mutation     | Applies one edit: a CRDT update as base64 (one `doc.on("update")` delta). Concurrent editors never conflict. Returns the new log position.                                                                                          |
| `drafts.watch`     | subscription | A snapshot (whole state, base64) then one `Updated` per edit in log order; reconnect with the last `seq` (`after`). Ends with `Removed`.                                                                                            |
| `drafts.snapshot`  | mutation     | Folds the update log into a snapshot now and returns the compacted state. The plugin also does this on its own, so this is for a caller that wants it earlier.                                                                      |
| `drafts.remove`    | mutation     | Deletes the draft and its log; `confirm: true` is required.                                                                                                                                                                         |
| `drafts.kept`      | query        | The caller's own unsent text of one thread: the text, its `seq`, and why it is empty (`sent`, `deleted`, `moved`). Nobody else's can be named.                                                                                      |
| `drafts.keep`      | mutation     | Keeps that text, written over the `seq` it was edited from; a stale one answers `kept: false` with the draft as it is. A repeated `write` id is the same write.                                                                     |
| `drafts.keptWatch` | subscription | The kept draft now, then each change by another device or a send.                                                                                                                                                                   |

A draft is one Yjs document with two parts: its body (a text) and its title (a map), so a rename is an ordinary edit
that travels the same way as the body and merges the same way. The thread and message links are plain reference columns:
stored by id, never a copy, and the draft does not change when the message does.

## The kept draft

What one person typed in a thread's composer and did not send is kept on the server for all their devices (`draft_kept`,
`src/kept-store.ts`; the page side is `src/ui/kept-draft.ts`, plans/09 "The kept draft"). It is not a shared draft: plain
text with a counter, private to its person, and no Yjs.

1. **Alone, the field and the server agree.** The page keeps the text once it was still for a second, every 5 s while it
   changes, and at once when the field or the page is left. `drafts.keptWatch` brings what another device kept.
2. **No write is blind.** `drafts.keep` names the `seq` it was edited from; a draft that moved on is answered, and the page
   joins both against the text they last agreed on (`src/kept-merge.ts`): edits in different places both apply, two
   wordings of one place both stay, and a small notice says so. A word an input method is composing is never rewritten.
3. **A stored message empties it, an empty box does not.** The server clears the draft when `messages.send` or
   `agent.queue.add` succeeds with its words, so a failed send loses nothing and a message that waited in the queue leaves
   what was typed since.
4. **Company takes over.** Once a second person watches, the field is the shared draft, and the private one is emptied when
   the shared draft holds its words.
5. **Limits.** Attached pictures and files stay on the device that holds them, and so does the draft of a thread not
   created yet. Text switched away from by keyboard within a second of the last key is kept at the next visit from that
   browser. `composer: 'off'` draws no binder, so it also keeps drafts in the browser only.

## CRDT choice: Yjs (adopted)

| Candidate       | Verdict  | Why                                                                                                                                                                                          |
| --------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Yjs 13.6.33** | adopted  | Pure TypeScript (no WASM, no async init), one binary update format whose merge is the whole product, small API (`encodeStateAsUpdate` / `applyUpdate`), deterministic ordering by client id. |
| Automerge       | rejected | Its core is WASM: roughly doubles the install size and the load path, and its API is asynchronous, for a feature that needs neither.                                                         |
| Built here      | rejected | A correct text CRDT (interleaving, tombstones, causal readiness) is a multi-month library, not a plugin detail.                                                                              |

The exact version is pinned in `package.json`; the types were read from `node_modules/yjs/dist/src/*.d.ts`, not from a
README. Recorded in [plans/09](../../plans/09-decisions.md).

## Storage and the bounded log

SQLite, through `@notrecode/storage` (`migrate({ plugin: 'drafts' })`), WAL and a 5 s busy timeout so several
processes on one home share it. Base64 is stored as TEXT, not BLOB, because the `node`, `bun` and Durable Object drivers
disagree on binary values and a draft is small next to a portable contract.

| Table             | What                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `draft_documents` | Metadata, the log head (`seq`) and the compaction watermark (`compacted_through`)                                           |
| `draft_snapshots` | One row per draft: the compacted CRDT state at `seq`                                                                        |
| `draft_updates`   | The re-read window: one CRDT update per log position, the rows a watcher resumes from                                       |
| `draft_kept`      | One row per person and thread: the unsent text, its `seq`, the last write id and why it is empty. The row outlives its text |

1. **The log is a resume window, not a history.** Every edit appends one row and bumps `seq` (the watch cursor). Once the
   unseen span passes `maxLogUpdates` (default 64), the merged state replaces the snapshot at that position and the folded
   rows are deleted, in the same transaction. The log therefore stays bounded however long a draft is edited.
2. **One writer at a time, across processes.** `drafts.update` allocates its position with a single
   `UPDATE draft_documents SET seq = seq + 1 … RETURNING`, as the first statement of the transaction, so two processes can
   never assign the same `seq`; SQLite's write lock orders them. Inside one process a semaphore serializes writes.
3. **A re-read, not a lost edit.** A watcher holds its own cursor; it reads the log rows after it from the store rather
   than from bus payloads, so a dropped notice costs a re-read. A cursor that fell into the folded range gets a fresh
   `Snapshot` instead of silence (tested by driving the follower directly).
4. **Bounded memory.** Materialized documents are cached per process (LRU, `maxCachedDocuments`, default 32) and only
   trusted when their position _and_ compaction watermark match the row, so another process's write is never papered
   over. A reload or a second process rebuilds from snapshot + log.
5. **Base64 in the contract, bytes in the CRDT.** Decoding happens once at the boundary (`document.ts`); a payload that is
   not base64 is a `DraftInputInvalid`, never a crash.

## Every channel

The unary operations are marked with `exposeTools` (`plugin.ts`), so from that one declaration they are agent tools,
MCP tools, generated `notre drafts …` commands (flags from their Schema, the draft id as the first argument, completed from
`drafts.list`) and web
palette actions. `drafts.watch` and `drafts.keptWatch` are subscriptions, so like every other watch in the harness each is an `Internal` exposure
(`tools are unary calls`) and `drafts.watch` gets the hand-written `notre drafts watch` command plus the client exposure
(its `exposure` audience on the contract), so a remote view follows it too.

`drafts.snapshot` and `drafts.remove` stay out of the default client exposure: compaction is a storage detail and removal
is destructive, both for the caller that asked.

## Owned drafts

A body another plugin addresses by id (a space page body) is a draft too, but not a draft a person listed. `drafts.create`
with an `owner` (a lowercase operation name, today `spaces`) stores it in `draft_documents.owner`, and:

1. **`drafts.list` leaves it out**, next to the `purpose` rows: the operation that owns it indexes it itself, so a person's
   list stays the list of shared drafts they made.
2. **`maxDrafts` counts named drafts only** (`WHERE owner IS NULL`), so a page tree never spends the quota a person's drafts
   need.
3. **It is still a draft**: `drafts.get` / `drafts.update` / `drafts.watch` / `drafts.cursor` reach it by id, with the same
   CRDT merge, the same bounded log and the same character bound.
4. **`project` names the scope** an owned draft belongs to, so a member guard can decide an edit on the page's project
   without reading the owning plugin. The members side of that guard ships with the spaces chunk, not here: today any caller
   that may invoke `drafts.*` may still edit any draft, owned or not (see Not built 2).

The columns come from the `003` migration (`owner`, `project`, an index on `owner`); an installed database keeps its rows
with both null, and nothing reads them for a named draft.

## Shared composer and live cursors

1. **One composer draft per thread.** `drafts.open { thread, purpose: 'composer' }` is the get-or-create every editor of that
   thread binds to: the first call creates the draft, every later one returns the same row. Concurrency is the store's job,
   not a read-then-insert: the `002` migration adds `draft_documents.purpose` plus a partial unique index on
   `(thread, purpose) WHERE purpose IS NOT NULL`, and `openForThread` runs `INSERT … ON CONFLICT DO NOTHING` then `SELECT`,
   so two opens racing in two processes land on the same draft. A named draft of the same thread is never reused, and
   `drafts.list` excludes every `purpose` row: the composer is not a named draft.
2. **Cursors are live, never stored.** `drafts.cursor { draftId, session, anchor, head }` puts one announcement on the
   `drafts.cursors` bus topic and writes nothing: no log row, no column, no table. The participant comes from the
   invocation, never from the input, so a caller cannot announce a caret as somebody else. Repeats inside 100 ms for the
   same draft and session are held and only the latest leaves when the 100 ms end, so a loaded server that reads two
   paced calls in one tick never loses a caret's final place (after a blur, its only one). A lag on that topic drops a
   caret rather than costing a re-read.
3. **Cursors join the draft's stream.** `drafts.watch` merges the cursor topic into the same stream as the edits: a
   `Cursor` element carries the participant, the session, the two relative positions and their time. A watcher filters by
   draft and by its own `session` (input field), so an editor never receives its own caret back. The event has no `seq`,
   so it leaves the resume cursor where it was.
4. **A left editor leaves no caret behind.** The plugin keeps the announced sessions in memory only, and when a watcher's
   stream ends it publishes a `Cursor` for that session with `anchor` and `head` null: the other viewers drop the caret
   instead of rendering a departed participant. A viewer also drops a caret it stopped hearing about, using `at`.
5. **Switchable.** `plugins.builtin.drafts.config.composer` is `auto` (the default: the thread composer binds to the shared
   draft) or `off`; with `off`, `drafts.open` fails with reason `composer-off` and a hint naming the setting.

## Configuration

`plugins.builtin.drafts` (`config.json`). The built-in is **on by default** (invite-collab lead decision, 2026-11-26):
a thread's composer binds to its shared draft once two people watch it, so co-editing needs no command. Its tables
migrate at setup and it opens no draft until a thread is co-edited; `enabled: false` (or `notre plugins disable drafts`)
turns it off, and nothing else is required.

| Field                | Default | Meaning                                                                                                                                                |
| -------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxCharacters`      | 200 000 | Characters one draft holds; a write past it is refused with `DraftTooLarge`.                                                                           |
| `maxLogUpdates`      | 64      | CRDT updates the log keeps before folding into a snapshot.                                                                                             |
| `maxDrafts`          | 500     | Drafts one installation keeps; creating past it is refused with `DraftLimitReached`.                                                                   |
| `maxUpdateBytes`     | 8 MiB   | Decoded bytes one `drafts.update` may carry.                                                                                                           |
| `maxCachedDocuments` | 32      | Materialized documents kept in memory for the co-edited drafts.                                                                                        |
| `composer`           | `auto`  | `auto` shares the thread composer as the thread's one draft; `off` keeps it local to the browser, shared and kept drafts both (reason `composer-off`). |

## Use

```ts
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { draftTextName, draftsCreate, draftsGet, draftsUpdate, draftsWatch } from '@notrecode/drafts'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Stream } from 'effect'
import { Base64 } from 'effect/encoding'
import * as Y from 'yjs'

const invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'local' }

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([draftsPlugin])
  const call = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(withInvocation(invocation))

  const created = yield* call(kernel.invoke(draftsCreate, { text: '# Plan\n', thread: 'thread-1', message: 'message-9' }))

  // The state is a real Yjs document: edit it with Yjs and send each delta back.
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Base64.decode(created.state).success)
  doc.on('update', update => {
    void Effect.runPromise(call(kernel.invoke(draftsUpdate, { draftId: created.draft.id, update: Base64.encode(update) })))
  })
  doc.getText(draftTextName).insert(doc.getText(draftTextName).length, '- step\n')

  // Another editor follows the same draft live.
  const events = kernel.stream(draftsWatch, { draftId: created.draft.id }).pipe(Stream.provideService(CurrentInvocation, invocation))
}).pipe(Effect.provide(SqlitePlatform.node({ filename: 'notre.db' })), Effect.scoped)
```

`drafts.watch` declares `resume: { cursor, from }` and `onGenerationChange: 'restart'`: a dropped socket or a plugin
reload resumes from the last `seq` and re-sends the snapshot, so the client's view is replaced, never replayed.

## Tests

`pnpm exec vitest run plugins/drafts` (in-process, a temp SQLite file per test, real Yjs clients — no mocks, no sleeps):

1. a draft is created with a derived title, its references and its state, which opens as a real Yjs document;
2. listing is newest-first, filters by thread and searches title/id; an empty draft gets `Shared draft`;
3. removal needs `confirm: true` (the contract refuses anything else) and the draft is then not found;
4. an edit applies and a draft past `maxCharacters` is refused, changing nothing and taking no log position;
5. a rename travels as a CRDT update and the mirrored title column follows it;
6. **two clients editing at the same time converge to the same text**, both edits present, and the stored draft is that
   text (not one editor winning);
7. **an offline client merges on reconnect**: it pushes a stale-based delta, both edits survive and both editors agree;
8. `watch` sends a snapshot then the deltas (the delta applies to a peer), and a reconnect at a cursor gets a snapshot
   holding what was missed;
9. **two processes on one database see each other's edits through the events-bus** (two connections, two buses, one file);
10. a payload that is not base64 is refused, changing nothing;
11. **the update log stays bounded after compaction**: 50 edits with `maxLogUpdates: 8` keep ≤ 8 rows, the text is intact,
    snapshot + retained rows rebuild it, and a fresh process reads it from the store alone;
12. `drafts.snapshot` folds now and returns a state usable as a fresh base;
13. a watcher whose cursor fell into the folded range gets a fresh snapshot (driven on `makeFollower`, deterministic);
14. two editors sharing one bounded log converge, with every edit present;
15. removing a draft ends its watcher with `Removed`;
16. **`drafts.open` returns one draft per thread**, creating it on the first call and the same row on every later one, while
    a named draft of that thread stays listed and the composer stays out of every list (also the thread filter);
17. **two concurrent opens over one SQLite file create exactly one row** (two kernels, two connections, the unique index);
18. `composer: 'off'` fails `drafts.open` with reason `composer-off` and a hint naming the setting;
19. **a caret reaches the other participant with the caller's identity**: the session's own announcement is not echoed,
    another draft's caret is not delivered, the latest repeat inside 100 ms leaves when they end (a caret right after a blur included), nothing is
    written (no log row, no position, no table), and a departed participant's caret is cleared with a null anchor and head;
20. **an owned draft stays out of `drafts.list` and out of `maxDrafts`** (one named draft still fits a cap of one, a second
    is refused), its `project` round-trips through `drafts.get`, and two owned drafts of the same thread coexist;
21. `textDiff('abc', 'aXc')` is `{ index: 1, remove: 1, insert: 'X' }`, the delta both the editor and a server-side write
    send;
22. the kept draft: another device reads it and another person cannot, a stale write changes nothing, a repeated write id is
    one write, a stored message empties it only with its own words (`kept-draft.test.ts`), the joins (`kept-merge.test.ts`)
    and the field's side on a test clock (`kept-draft-field.test.ts`); on a real server, a desktop and a phone of one person
    share it and a send empties both (`kept-draft.system.test.ts`), and `notre drafts kept` and `keep` are recorded in
    `artifacts/kept-draft.txt` (`kept-draft-cli.system.test.ts`).

The CLI channel has recorded evidence next to it: [drafts-session.txt](../../plugins/drafts/artifacts/drafts-session.txt) is one
session that enables the built-in, creates a draft linked to a thread message, applies an editor's CRDT delta through
`notre drafts update`, then shows a second process's `notre drafts watch` printing that snapshot and the delta line, then
compacts and removes it. That is the two-OS-processes case the tests cover with two connections in one process.

**Proven to fail without the fix** (recorded 2026-11-25, this machine): with the compaction trigger in
`store.ts#applyUpdate` disabled, tests 11, 13 and 14 fail — `the log keeps at most 8 rows after compaction, saw 50`,
`the automatic compaction folded rows the cursor still needs`, `the log stayed bounded with two writers`. Restored, all
pass.

## Not built

1. **A web editor view.** A standalone panel for a draft was built 2026-11-25 and removed 2026-12-07: with "Share as draft"
   gone (DSH-parity thread, 2026-12-02) and annotations, members and spaces using the CRDT through their own views, nobody
   opened it on its own. A draft is edited in the thread composer, through this plugin's `thread.composer.binder` item
   (`src/ui/composer-binder.ts`, apps/web README design decision 21).
2. **Per-draft permissions.** Any caller that may invoke `drafts.*` may read any draft, like the backlog board; the
   members plugin guards threads and messages, not drafts. Sharing a draft is sharing its id. An owned draft carries `owner`
   and `project` so a guard can decide it on the owning scope: the members side (a `drafts.update` on a page body denied on
   the page's project) ships with the spaces chunk.
3. **A socket transport for remote installations.** Watchers share one home through the events-bus `sqlite` backend; the
   bus's transport for a remote installation is an open item of `@notrecode/events-bus`, so a draft does not yet follow a
   remote peer.
4. **Body search.** `drafts.list` searches the title and the id only, so a keystroke never rewrites the whole body into a
   search column.
5. **Undo, comments and presence.** Cursors are built (§Shared composer and live cursors); a CRDT makes undo
   (`Y.UndoManager`) and comments possible, none is built.

## Provenance

Yjs 13.6.33 (MIT, `yjs/yjs`). Nothing ported from another project: the storage, the bounded log, the resume contract and
the events-bus notices are written against notrecode's own contracts (`@notrecode/kernel`, `@notrecode/storage`,
`@notrecode/events-bus`, `@notrecode/mcp`).
