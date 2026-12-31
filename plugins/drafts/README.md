# @notrecode/drafts

Shared drafts: several people and agents edit one prompt, plan or note at the same time, without a conflict. The content
is a CRDT, so two editors that never saw each other's writes merge instead of one overwriting the other; the plugin
stores and replays CRDT bytes, it never merges text itself.

Gap row VT18 ([plans/14](../../plans/14-gap-audit.md#18-recommendations-from-the-vision-intent-check-2026-11-24),
`CANDIDATE` with the person leaning `MUST`, [plans/09](../../plans/09-decisions.md)); VISION 6.12. On by default (invite-collab lead decision, 2026-11-26): a thread's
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
| `drafts.kept`      | query        | The caller's own unsent text of one thread: the text, its `seq`, and why it is empty (`sent`, `deleted`, `moved`). Only that person may call it, no agent.                                                                          |
| `drafts.keep`      | mutation     | Keeps that text, written over the `seq` it was edited from; a stale one answers `kept: false` with the draft as it is. A repeated `write` id is the same write. Only a person may call it.                                          |
| `drafts.keptWatch` | subscription | The kept draft now, then each change by another device or a send. Only a person may call it.                                                                                                                                        |

A draft is one Yjs document with two parts: its body (a text) and its title (a map), so a rename is an ordinary edit
that travels the same way as the body and merges the same way. The thread and message links are plain reference columns:
stored by id, never a copy, and the draft does not change when the message does.

## The kept draft

What one person typed in a thread's composer and did not send is kept on the server for all their devices (`draft_kept`,
`src/kept-store.ts`; the page side is `src/ui/kept-draft.ts`, plans/09 "The kept draft"). It is not a shared draft: plain
text with a counter, private to its person, and no Yjs.

**Unsent text is stored on the server**, as plain text in its database, for whoever runs that server to know:

1. **Only its person gets it.** The three operations go to the page and other full clients (`ui`) and to guests (`guest`),
   not to the default audience, and are marked `personOnly`: the server refuses every caller that is not a person, an agent
   acting for the owner included, whatever channel it comes through. A guest gets their own text, in threads they may read.
2. **It is in no trace, log or error.** The operations are marked `confidential`, so a trigger that watches one learns how
   the call ended and not what it carried, and neither a refused length nor an unreadable row quotes the text.
3. **It goes with its thread.** Deleting a thread for good (`threads.delete`) removes everyone's text on it, also when the
   deletion fails half way or the server stops during it (`src/kept-purge.ts`; the next start finishes). The thread's id
   stays in `draft_kept_purged`, so a page still open on it cannot write its words back (`DraftThreadGone`).

How it works:

1. **Alone, the field and the server agree.** The page keeps the text once it was still for a second, every 5 s while it
   changes, and at once when the field or the page is left. `drafts.keptWatch` brings what another device kept.
2. **No write is blind.** `drafts.keep` names the `seq` it was edited from; a draft that moved on is answered, and the page
   joins both against the text they last agreed on (`src/kept-merge.ts`): edits in different places both apply, two
   wordings of one place both stay, and a small notification says so. A word an input method is composing is never rewritten.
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

| Table               | What                                                                                                                        |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `draft_documents`   | Metadata, the log head (`seq`) and the compaction watermark (`compacted_through`)                                           |
| `draft_snapshots`   | One row per draft: the compacted CRDT state at `seq`                                                                        |
| `draft_updates`     | The re-read window: one CRDT update per log position, the rows a watcher resumes from                                       |
| `draft_kept`        | One row per person and thread: the unsent text, its `seq`, the last write id and why it is empty. The row outlives its text |
| `draft_kept_purged` | Ids of threads deleted for good, on which nothing is kept any more                                                          |

1. **The log is a resume window, not a history.** Every edit appends one row and bumps `seq` (the watch cursor). Once the
   unseen span passes `maxLogUpdates` (default 64), the merged state replaces the snapshot at that position and the folded
   rows are deleted, in the same transaction. The log therefore stays bounded however long a draft is edited.
2. **One writer at a time, across processes.** `drafts.update` allocates its position with a single
   `UPDATE draft_documents SET seq = seq + 1 … RETURNING`, as the first statement of the transaction, so two processes can
   never assign the same `seq`; SQLite's write lock orders them. Inside one process a semaphore serializes writes.
3. **A re-read, not a lost edit.** A watcher holds its own cursor; it reads the log rows after it from the store rather
   than from bus payloads, so a dropped notification costs a re-read. A cursor that fell into the folded range gets a fresh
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

`drafts.kept` and `drafts.keep` are the exception: a person has them as commands and palette actions, and they are left out
of the agent and MCP tools, because unsent words are not something an agent is given.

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

## Any size

A draft has no size limit, and a long one costs a key press nothing extra ([numbers](../../verification/bench/large-draft/README.md)):

1. an editor sends and receives only the change. A watch event carries the delta and the new length, never the text;
2. a large paste travels as several updates, each well under what one request carries, and the draft joins them;
3. the browser keeps a very large draft when typing pauses and when the page goes, not on every key press;
4. the server folds the log into one stored state every `maxLogUpdates` edits. That one write grows with the draft.

## Configuration

`plugins.builtin.drafts` (`config.json`). The built-in is **on by default** (invite-collab lead decision, 2026-11-26):
a thread's composer binds to its shared draft once two people watch it, so co-editing needs no command. Its tables
migrate at setup and it opens no draft until a thread is co-edited; `enabled: false` (or `notre plugins disable drafts`)
turns it off, and nothing else is required.

| Field                | Default | Meaning                                                                                                                                                |
| -------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `maxLogUpdates`      | 64      | CRDT updates the log keeps before folding into a snapshot.                                                                                             |
| `maxDrafts`          | 500     | Drafts one installation keeps; creating past it is refused with `DraftLimitReached`.                                                                   |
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

`pnpm exec vitest run plugins/drafts`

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
the events-bus notifications are written against notrecode's own contracts (`@notrecode/kernel`, `@notrecode/storage`,
`@notrecode/events-bus`, `@notrecode/mcp`).
