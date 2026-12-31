# spaces

A **space** is a titled tree of Markdown pages that people and agents edit at the same time, scoped to a thread, a
project or the team. The tree and every page's history are this plugin's SQLite rows; a page body is a
[`drafts`](../drafts) document, so an agent edit is a server-side Yjs delta that merges with a person typing instead of
replacing the body.

Run `notre plugins enable spaces` to enable Spaces. The page tree stays available with Drafts or Artifacts off.
Body operations need Drafts. Media operations and removals that release media need Artifacts. Missing providers
return `SpacesDependencyMissing` with the command to enable them and leave the page untouched.

## Addressing

A page is addressed by uuid or by its path: `<space-slug>/<page-slug>[/<child-slug>…]`, for example `launch/plan`. Slugs
come from titles (accents folded, any script kept), are unique among their siblings (`plan`, `plan-2`), and never change
on a rename, so a path an agent or a person already holds keeps working. `spaces.page.move` re-parents a page and changes
its path.

## Operations

Every operation is exposed through `exposeTools`: one declaration gives the agent tool, the MCP tool, `notre spaces …` and
the palette action. `spaces.scopeOf` is internal: members decides a call's right on it, no channel exposes it.

| Operation                                                         | Kind                   | What it does                                                                                                             |
| ----------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `spaces.create {title, scope}`                                    | mutation               | Creates a space for a thread, a project or the team.                                                                     |
| `spaces.list {scope?}`                                            | query                  | Lists spaces without pages or bodies.                                                                                    |
| `spaces.get {space}`                                              | query                  | One space and its whole page tree, no bodies.                                                                            |
| `spaces.remove {space, confirm: true}`                            | mutation, destructive  | Deletes the space, its pages and their bodies.                                                                           |
| `spaces.page.create {space, title, parent?, text?}`               | mutation               | Creates a page and its body, at revision 1.                                                                              |
| `spaces.page.read {page, maxChars?}`                              | query                  | Metadata, body, `version`, newest `rev`; `maxChars` returns a prefix and sets `truncated`.                               |
| `spaces.page.write {page, text, baseVersion}`                     | mutation               | Replaces the whole body; fails `PageChangedSinceRead` when the page moved since the read.                                |
| `spaces.page.append {page, text, under?}`                         | mutation               | Appends at the end, or at the end of the section a heading names.                                                        |
| `spaces.page.patch {page, edits[{find, replace}]}`                | mutation               | Replaces fragments that each match exactly once; otherwise `PatchAnchorFailed` and nothing is applied.                   |
| `spaces.page.history {page, limit?}`                              | query                  | Revisions newest first, each with its whole text.                                                                        |
| `spaces.page.restore {page, rev}`                                 | mutation               | Applies an old revision's text as a new edit, so live editors stay in sync.                                              |
| `spaces.page.move {page, parent?}`                                | mutation               | Re-parents a page, or moves it back to the root.                                                                         |
| `spaces.page.rename {page, title}`                                | mutation               | Changes the title; the path stays.                                                                                       |
| `spaces.page.remove {page, confirm: true}`                        | mutation, destructive  | Deletes the page, its subtree and their bodies.                                                                          |
| `spaces.media.put {page, path\|url\|base64, name, alt?, insert?}` | mutation               | Stores an image, a video or a file and appends the `![alt](artifact:…)` line; `insert: "none"` stores without inserting. |
| `spaces.search {query, space?, limit?}`                           | query                  | Titles and cached bodies; every term must match, a title hit weighs three, each hit carries a snippet.                   |
| `spaces.pin {thread, page, mode?}`                                | mutation               | Pins a page into a thread's instructions: `index` (a line) or `inline` (the line and its text).                          |
| `spaces.unpin {thread, page}`                                     | mutation               | Removes a pin; returns the pins the thread keeps.                                                                        |
| `spaces.pins {thread}`                                            | query                  | The pages a thread pins, with their mode.                                                                                |
| `spaces.link {page, thread, message?}`                            | mutation               | Records that a thread used a page; `spaces.page.read` returns those backlinks.                                           |
| `spaces.watch {space}`                                            | subscription, internal | One element per change in the space (identities and a kind, never text).                                                 |
| `spaces.scopeOf {spaceId \| page}`                                | query, internal        | The thread or project a space belongs to, for a guard.                                                                   |

## Markdown in `Y.Text`

A page body is Markdown inside the draft's `text`, never a second document type. Media is
`![alt](artifact:sha256:…)` and a renderer picks image, video or file from the media type (C5/C7). Agents edit text, the
existing textarea binding already edits text, and the opt-in preview parses the draft with `@effect/ui/html/MarkdownParser`
(no raw HTML) and draws it with `@effect/ui/html/Markdown`. A rich editor is `CANDIDATE` in the spaces rows of
[plans/31](../../plans/31-deferred.md#spaces), not built.

## Server-side edits and co-editing

`write`, `append`, `patch` and `restore` read the draft's CRDT state (`drafts.get`), apply a minimal diff to a `Y.Doc`
(`@notrecode/drafts/text-diff`) and send the delta through `drafts.update`. Yjs merges that delta with whatever a person's
client sends, in any order, so neither side has to lock the page. `plugins/spaces/test/co-editing.test.ts` is the proof: a
real Yjs client types while `append` and `patch` run, and both sides end on one text with all three edits.

A whole-body `write` is the exception that needs a guard: it takes the `version` from `spaces.page.read` as `baseVersion`
and fails `PageChangedSinceRead` (nothing written) when the page moved, so an agent never silently overwrites a person.
`append` and `patch` need no base: they change one fragment that has not moved.

## Media: artifacts a page holds

`spaces.media.put` stores the bytes through `artifacts.put` with `holder: space:<pageId>` and **without** `pinned`: the
hold is what keeps the file for as long as the page exists (`artifacts.prune` skips held artifacts), and releasing the
hold deletes the files no other holder keeps. A picture or recording stays after its page is gone, until it is
removed by its id (`artifacts.remove`). A pin would outlive the page for every kind of file, so none could ever be freed.
`spaces.page.remove` and `spaces.remove` release the hold of every page they delete **before** deleting rows, and a
release that fails aborts the whole removal: nothing is half-deleted, and a page never loses its bytes silently. The
plan's `pinned: true` was written before `artifacts.release` existed; the hold expresses the same intent and stays
releasable.

## Pins: a thread's pages in its agent's context

`spaces.pin {thread, page, mode}` is an `instructions.resolve` `finalize` named `pinned-pages` (the pattern
`references` uses): when the calling thread pins anything, its instructions gain one document,
`notrecode:spaces/<thread>`, listing each page's title, path, revision and characters, followed by the text of the
`inline` pins as of their **last revision** (capped in total by `pinnedInlineChars`, default 4000). A person's keystrokes
only reach it through a checkpoint, so the prefix moves at most every `checkpointSeconds` and the prompt cache is not
invalidated per character. A thread with no pin gets no document; a failed read leaves the instructions as they were
rather than failing a turn.

A thread with no workspace is not a thread without pins (C8): the agent loop asks the workspace root and resolves the
instructions in the thread's scope, so the tools' `installation-root` root answers when no JJ workspace exists for the
thread and the profile has no project at all. `test/prompt-pins.test.ts` is the proof: a live runtime on a scratch home,
no `workspace` and no workspace created, one page pinned `inline` into one of two threads — that thread's prompt
carries `Pages pinned into this thread` and the page's text, and the other thread carries neither. The browser half of
C8 is the co-editing panel (`gn20-spaces-coedit`), not this test.

## Recorded CLI session

`artifacts/cli-session.txt` is one person's `notre` session: one process per command on a scratch home with only
`plugins.builtin.spaces.enabled` set: create a space, create a page, write its body, append a line, read it, list its
history, search a word, create a thread, pin the page into it `inline`, list that thread's pins, and read the space back
as JSON. Slugs, paths, versions and revisions are the durable part; every space, page and draft id, the thread id and
every timestamp are replaced with `<space>`, `<page>`, `<draft>`, `<thread>` and `<time>`.
`test/cli-session.system.test.ts` replays the session and fails on any difference; record it again with
`NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run --project system plugins/spaces/test/cli-session.system.test.ts`.

## Search

`spaces.search` prefilters in SQL (every term appears in the title or in `text_cache`, lower-cased) and ranks in
`src/search.ts`: a title hit weighs three, a body hit one, and each hit carries a 200-character snippet around its first
match. `text_cache` is refreshed by every revision write, so an edit is findable as soon as its revision lands.

## Changes: `spaces.watch`

Every create, move, rename, remove and media store publishes `{spaceId, pageId, kind, at}` on the `spaces.changes`
events-bus topic, and `spaces.watch {space}` filters that feed to one space. The bus is resolved per database
(`EventBuses.resolve(sql)`), so a second process on the same file sees the change; the stream starts at the bus head, so
a caller opens it before acting. Nothing about a change is replayable: a watcher that reconnects reads the tree again
(`spaces.get`).

## History and checkpoints

`space_page_revisions` stores the text of each revision.

1. Every agent edit and every `restore` writes one revision, `kind: agent` / `restore`, authored by the caller.
2. Human edits are checkpointed by an `observe` on `drafts.update`, for page bodies only: one revision when the last one
   is older than `checkpointSeconds` or was written by another author. The decision comes from an in-memory map (one
   storage read per page per process), because it runs on every keystroke.
3. `maxRevisionsPerPage` drops the oldest revisions; a restore of a dropped revision fails `RevisionNotFound`.
4. A restore goes **forward**: it compares the current text to the old revision and applies that as a new edit, so a live
   editor never desyncs and the history keeps every revision either way.
5. A failed checkpoint logs a warning and never fails the person's edit: the edit is already in the draft.

## Configuration (`plugins.builtin.spaces.config`)

| Field                 | Default | Meaning                                                                 |
| --------------------- | ------- | ----------------------------------------------------------------------- |
| `checkpointSeconds`   | 60      | Seconds between two checkpoints of the same author's human edits.       |
| `maxRevisionsPerPage` | 100     | Revisions one page keeps; the oldest are dropped.                       |
| `maxPages`            | 2000    | Pages one installation keeps.                                           |
| `pinnedInlineChars`   | 4000    | Inline characters a thread's pinned pages add to its instructions (C5). |

A page body has no size limit: it is a drafts document.

## Storage

Migration `001-spaces` owns `spaces`, `space_pages`, `space_page_revisions`, `space_pins` and `space_links`. The slug
uniqueness index includes `IFNULL(parent_id, '')` because SQLite treats every NULL as distinct: without it two root pages
of one title would both insert. A body's text is never stored in these tables except as a revision and as
`space_pages.text_cache` (what C5's search reads); the live text is always the drafts document.

Removals fail closed: bodies are removed first, then the rows, in one transaction; any read or removal error leaves the
page or the space as it was, and a draft that is already gone is not a removal failure.

## Authz

This plugin declares the operations and their tool metadata; **members** decides which right a call needs, on the
scope the space names: a thread scope by the thread's rights, a project scope by the project role, a team scope by the
organization role, resolved through `spaces.scopeOf`. A scope that cannot be resolved is refused, never guessed, and a
guest gets no spaces operation in v1.

The exposed family is `@default` (tree and page edits); deleting a space or a page stays `@admin` because it takes the
bodies and their files with it (pictures, recordings, pages, reports, patches and data files stay); `spaces.scopeOf` is in no group at all. `plugins/members/test/spaces.test.ts` pins the
five refusals: a project viewer reads but cannot edit, the same viewer cannot bypass the page through `drafts.update`, a
non-member cannot open a private thread's space, `spaces.list` drops every row the caller cannot read, and an
unresolvable scope refuses the call.

## Provenance

Nothing is ported. The behavior follows the space features of Amp and ChatGPT Spaces (a page tree, agent edits with a
history, pins into context), reimplemented against notrecode contracts: operations, Effect Schema, drafts' CRDT, SQLite
through `@notrecode/storage`. Yjs is adopted (MIT, the version drafts pins) for the same reasons drafts gives.
Decisions and the remaining chunks are in the spaces plan: media, search, pins, links and the change feed (C5), then the
web panel (C7).
