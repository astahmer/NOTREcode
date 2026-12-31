---
work: plan
id: bkvrsn01
workstream: rcjhw814
short: Versions
audience: internal
---
# Backlog item versions

**This adds one column to an existing table: `backlog_activity.changes` (JSON, nullable). No new table, no renamed column. Once live it cannot be taken back.**

## What exists

VISION §8 line 17: the Workstreams panel keeps a history of its work items — each operation records the field, old and new value and who called it; a query answers newest first, merged with trunk commits; an Activity view draws it; an earlier value restores as a new edit (`plugins/workstream/src/history.ts`, table `workstream_history`, read by `workstream.history`, written back by `workstream.restore`). The backlog already keeps a per-item timeline, `backlog_activity` (id, item, at, actor, kind, text, on_behalf_of, reason), written by one funnel — `commit` in `plugins/backlog/src/service.ts` — and read by `backlog.get`; its `text` says *that* something changed (`updated title, body`), never what.

## What a version is here, and where it lives

One write that changed a tracked field of one item — title, description, column, priority, labels, assignee, parent, project, estimate, due day — whatever wrote it: a person or agent through `backlog.update` / `backlog.move`, a sync pulling an issue from GitHub or Linear (its actor reads `tracker:<source>`, which is how a row names the sync), or a restore, which is only another edit. A write that changed none of them records nothing.

It lives on the activity row the write already appends: `changes` holds `[{ field, before, after }]`, values as the one string a row prints and a restore reads back. No second table: the item's History reads those rows. Kept as long as the item, deleted with it like its comments; nothing prunes.

A value over `ItemVersions.inlineLimit` (300 characters) is stored whole and travels as its size: `backlog.get` answers `{ field, before: null, after: null, long: { before, after } }`, and `backlog.version { id, change, field }` reads the text when a person asks. Measured on the real store: 50 edits of a 10,000-character description answer 1,022,681 bytes of `backlog.get` before this rule and 24,796 bytes after it (10 KB of that is the item's own description).

## Taken from Linear, Notion and GitHub; what is left out

Linear's issue History: one timeline of the item's life, each row naming actor and time and the fields it changed, old next to new, never a second screen. Notion's page history: an earlier value goes back, and putting it back never rewrites what happened. GitHub's issue timeline: "changed the title" with the difference inline, not two walls of text. Left out: a version browser with a slider, per-field watching and change mail, tracker-side history (GitHub's and Linear's own edit history is not fetched), versions of comments, links, claims and attention, a whole-item diff between two revisions, and any write to GitHub or Linear.

## Why the backlog does not borrow the workstream's table

The shape fits (one row per changed field, old/new, actor, channel, thread) and this keeps it. Its storage cannot hold a backlog item with a small change: a row is keyed by a repository root plus a work-file id, its read walks that repository's trunk commits, its restore rewrites a Markdown line. A backlog item lives only in SQLite, has no repository, and is written by `backlog.update` / `backlog.move`. Sharing the table would either make the board depend on the workstream plugin's migrations (disable it and the board breaks) or leave two plugins owning one table. The board already records who wrote what, so its history belongs on that row.

## The smallest useful slice

1. `commit` diffs the item it writes against the one it read and appends the changed fields with the activity it already writes. No change means no row.
2. The item page draws a History section of its own (`plugins/backlog/src/ui/history.ts`), in two layouts that share the rows and the version body. `DECIDED` (owner, 2026-12-27: "i like both; i think i'll default to list left text right but that could be configurable"): `reader`, the list on the left and the picked version on the right, is the default; `inline`, a version opened under its row, comes from the setting `backlog.historyLayout`; an icon in the History header switches and is remembered (this panel in its URL, the next panel from the device). A phone goes list, version, back.
3. `backlog.restore` puts one field of **any** version back through `backlog.update` / `backlog.move`: a new edit with their rights (an agent still cannot restore an item to done), checked against the item's revision and refusing only a value the item already reads. It previews unless `apply: true`. Our text stays ours; a column that crosses the tracker's own state is what the next sync pushes where the source has `push: true` — a flagged disagreement does not hold it back, because the restore's own move clears the flag — so the version says it beside its Restore, before the press (`Also reopens TRAIL-42 on Linear at the next sync.`), and `backlog.restore` answers the same sentence as `pushes`; every other field says `Only here, not in Linear.` `disagreedState` in `sync.ts` is the rule, and the wording lives in `plugins/backlog/src/tracker.ts` so the page and the preview cannot disagree.
4. Rows a sync of 500 issues adds: **0**. An unchanged issue returns before its item is written; a changed one adds no row, only the change set on the row it already appends; 500 new issues add none either, as a creation is no one's earlier version.

Next, not here: one storage for both histories — the board's and a work item's stay two implementations of one shape until one needs the other's.

## Left for someone else (found here, not started)

- [x] The scene viewer's own build failure reaches the log: `apps/web/sandbox/main.ts` says a `SandboxBuildFailed` on stderr (reason and recovery) before it exits with 1, where `runMain` logged it on stdout, which a page test drops (`apps/web/test/sandbox-build-failure.test.ts`; a viewer with an unresolved import printed `the scene viewer did not build: … [UNRESOLVED_IMPORT] Could not resolve './does-not-exist.ts'` on stderr). ^sbxerr01
- [ ] A picture of a *mirrored* item carrying the status sentence, from the real app's board: the page test restores an unmirrored item, and the mirrored one is drawn only in the scene viewer. Waits because a source whose issue and token are not live data cannot yet answer a page test offline (the fake Linear harness is a unit-test service, not one the app boots); starts again when a page test can boot a source that pushes. ^pxtrack1
- [x] A logical padding or margin side (`marginInlineStart: 1.75`, `paddingBlockStart: 0.5`) takes a spacing step like a physical side, so the step builds instead of failing the stylesheet; a raw length (`'12px'`, `'auto'`) still passes, and a number that is no step is left to the type the preset now binds (`sideSpace` in `packages/design/src/preset.ts`; `packages/design/test/preset.test.ts` "a logical padding or margin side…" failed before with `requires an explicit CSS unit`, passes after; the type refusal of a non-step number is unverified until a typecheck runs). ^csserr01
- [x] A restore to a done column stops for a review that still waits for a decision, as `backlog.move` does: it moves through the same gate (`gatedMove` in `plugins/backlog/src/service.ts`; `plugins/backlog/test/backlog.test.ts` "restoring a done column while a review is pending…" failed before with the item moved to done, passes after). ^srestdn1
