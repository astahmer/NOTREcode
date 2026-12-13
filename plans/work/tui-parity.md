# TUI parity check — web features landed on main, 2026-12-09 → 2026-12-12

Scope: `feat(...)`/`style(...)` commits reaching `main@origin` in the last 3 days that add user-visible web
features (`apps/web`, `plugins/*/src/web*`, web panels), checked against the TUI (`apps/tui` + each plugin's
`src/tui` screen declared in `apps/tui/src/app/screens.gen.ts`). With 690 commits on main in the window, rows
group commits by the user-visible feature they deliver, not one row per commit. `plans/work/ui-parity.md` does
not exist on main, so no rows were duplicated from it.

TUI screens are generated from plugin contributions (`node tooling/plugin-surfaces/main.ts` →
`screens.gen.ts`); a screen existing proves the operations are surfaced, not that its presentation matches.

## Table

| Web feature | commit(s) | TUI | evidence |
| --- | --- | --- | --- |
| Subagent rows under a turn (list, failed verdict, nested) | 575fdf6, 2825dab, aace64b, f59df09, 69c8006 | ✓ | `apps/tui/src/app/screens.gen.ts:30` (`subagents` → `agent.children`), `plugins/delegation/src/tui/subagents.ts` |
| Ask a question / answer in place / Questions panel | cd1dda6, 87fdacc, 2d76b05, c5017b1 | ✓ | `apps/tui/src/app/commands.ts:367,381` (`questions.list`, `questions.answer`) |
| AI accounts page grouped by provider with quota windows | c2dabaa, c4a603b, 60fb144 | ✓ | `screens.gen.ts:14` (`accounts`), `plugins/ai-accounts/src/tui/accounts.ts` |
| Leftovers panel (GitHub branches layout) | 14d71ab, 941c0a7 | ✓ | `screens.gen.ts:26` (`leftovers`), `plugins/leftovers/src/tui/leftovers.ts` |
| Review bar + file heads stay while diff scrolls | 9f73d36 | ✓ | `screens.gen.ts:42` (`review` → `reviews.threadDiff`), `plugins/reviews/src/tui/review.ts` |
| Workstream panel rebuilt (board, sheet, cards, rounds 17-21) | 727a7c5, 8a50a40, 3f4e0f4 | ✓ | `screens.gen.ts:64` (`workstream` → `workstream.board`), `plugins/workstream/src/tui/work.ts` |
| Find in a thread's whole history | 29f6b37 | ✓ | `apps/tui/src/app/transcript-find.ts` |
| Model picker lists models by provider with account chips, sets new-thread default | 58ff53e, e13926b, 912f3a7 | ? | `apps/tui/src/app/model.ts:178` (`models` feature); provider grouping/account chips unchecked |
| Idle threads settle into Done, working row spins, waiting count | 0d9f217, 74f3c14 | ? | `apps/tui/src/app/lists.ts`; status vocabulary unchecked against web labels |
| Thread list grouped by machine, offline mark, paired-server rows | a949609, e1db514, d2d8e5f | ? | `apps/tui/src/app/model.ts:477-483` mentions a paired agent; no `machine` grouping found in `view.ts` |
| Thread header names parent, sub-threads, backlog item, issue, PR | 06e2111, be839f4, 09a0e9a | ✗ | no `breadcrumb`/`sub-thread`/`parent` in `apps/tui/src/app/view.ts` or `timeline.ts` |
| Files panel: open any file on the machine | f0a4cff | ✗ | no `files` screen in `screens.gen.ts`; only `mentions.ts` reads files for `@` |
| Composer image attachments, inline `@Image N` chips, thumbnails | 3611200, 5615e8f, 6122143, fe313c8 | ✗ | `apps/tui/src/app/pastes.ts` has no `image`; `timeline.ts` only decodes image parts |
| Markdown list continues on Enter in the composer | 8180090 | ✗ | `apps/tui/src/app/field.ts` has no list-marker continuation |
| Thread turn rail scoped and timestamped | cd45146 | ? | `apps/tui/src/app/timeline.ts` timestamps turns; per-turn rail unchecked |
| VCS graph easier to scan and traverse | 870202e | ? | `plugins/workspace-jj/src/tui/` has `workspaces`/`pull-requests` screens; no graph view found |
| Copying a message copies its annotations and attachments | 4aae721 | ? | no copy-with-annotations path found in `apps/tui/src/app` |
| Plugin ships a prebuilt Effect UI island outside the page bundle | 2c754ef | n/a | web packaging; no TUI counterpart by design |

## Slices to close the gaps

Each slice: failing-first test, then the smallest TUI surface that makes it pass. Run one file at a time on
cachyos (`CI_HOST=cachyos bash lead-tools/briefs/remote-test.sh <ws> ...`); no local test batches.

1. **Thread header carries its context.** Render parent, sub-threads and linked work (backlog id, issue, PR) in
   the TUI thread header from the same read the web header uses.
   Files: `apps/tui/src/app/view.ts`, `apps/tui/src/app/timeline.ts`, `packages/cli-plugin/src/tui/*` (header
   props), `plugins/threads/src/tui/*`.
   Test: `apps/tui/test/thread-header-context.test.ts` — "the header names the parent, its sub-threads and the
   backlog item the thread is linked to".

2. **Thread list keeps machines apart.** Group the sidebar by machine, mark an offline one, and let a paired
   server's thread open like a local one.
   Files: `apps/tui/src/app/model.ts`, `apps/tui/src/app/view.ts`, `apps/tui/src/app/lists.ts`.
   Test: `apps/tui/test/thread-list-machines.test.ts` — "a thread on an offline machine sits under that machine
   with an offline mark".

3. **Files screen.** A `/files` screen backed by `tools-core`'s read roots so any file the web Files panel opens
   opens here too.
   Files: new `plugins/tools-core/src/tui/files.ts`, `apps/tui/src/app/screens.gen.ts` (regenerate via
   `node tooling/plugin-surfaces/main.ts`), `plugins/tools-core/package.json`.
   Test: `apps/tui/test/files-screen.test.ts` — "the files screen lists a read root and opens a file outside the
   workspace".

4. **Composer attachments.** Paste or `@` an image and keep it as an attachment chip (`@Image N`) on send.
   Files: `apps/tui/src/app/pastes.ts`, `apps/tui/src/app/field.ts`, `apps/tui/src/app/timeline.ts`.
   Test: `apps/tui/test/composer-attachments.test.ts` — "an image pasted in the composer sends as an attachment
   chip, not a path".

5. **Markdown list continuation in the editor.** Enter after a `- ` line starts the next item; Enter on an empty
   item ends the list.
   Files: `apps/tui/src/app/field.ts`.
   Test: `apps/tui/test/markdown-list-enter.test.ts` — "Enter continues a Markdown list in the composer".

6. **Turn rail and machine view.** Scope the per-turn rail to the open turn, timestamp it, and give the
   workspace-jj screen a graph view of the same revisions the web graph draws.
   Files: `apps/tui/src/app/timeline.ts`, `plugins/workspace-jj/src/tui/graph.ts` (new),
   `apps/tui/src/app/screens.gen.ts`.
   Test: `apps/tui/test/turn-rail.test.ts` — "the rail's labels belong to the open turn and carry their time";
   `apps/tui/test/revision-graph.test.ts` — "the graph draws a merge revision once, with both parents".

7. **Copy keeps a message's context.** Copying a message in the TUI copies its annotations and attachment names,
   matching the web copy.
   Files: `apps/tui/src/app/timeline.ts`, `apps/tui/src/app/result-content.ts`.
   Test: `apps/tui/test/message-copy-context.test.ts` — "copying an annotated message copies annotation and
   attachment lines".

Unchecked (`?`) rows are the first to verify before building: read the web commit's operation calls and the TUI
screen's operations side by side, then turn each `?` into `✓` or a slice.
