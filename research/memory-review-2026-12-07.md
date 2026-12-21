# How should a person review memory changes before they happen? 2026-12-07

Owner ask (2026-12-07, r66): memory actions (purge, clean, distill, purify) "should not act directly after clicking; they
should suggest changes in a UI where the user reviews them (memory dropped / changed / rephrased / shortened…) so no
mistakes happen, and no memory is ever truly deleted — archive it (no longer used, still findable, unarchivable)". The
plan rows are in [plans/work/memory-hygiene.md](../plans/work/memory-hygiene.md) (MH15–MH19).

## References

| Product                                                                                                                                              | What it does for this need                                                                                                                                                                                           | Seen how                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| GitHub suggested changes ([docs](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/incorporating-feedback-in-your-pull-request)) | A review card per suggestion: "Suggested change" header, the old line red with `−`, the new line green with `+`, the reason below; Commit suggestion (one) or Add suggestion to batch then Commit suggestions (many) | docs screenshots (`gh-batch.png`, `gh-commit-suggestion.png` in the sheets' reference column) |
| Linear triage _(recall)_                                                                                                                             | An inbox of proposed items with a count on its tab; accept, decline or snooze one at a time by key; nothing enters the backlog until accepted                                                                        | recall                                                                                        |
| Gmail archive _(recall)_                                                                                                                             | Archive moves a message out of the inbox without a confirmation; a toast says "Conversation archived · Undo"; All Mail and search still find it; Move to Inbox restores it                                           | recall                                                                                        |
| Notion page history and trash _(recall)_                                                                                                             | Deleted pages go to Trash, searchable and restorable; history restores an older version as a new edit                                                                                                                | recall                                                                                        |
| Obsidian file recovery _(recall)_                                                                                                                    | Snapshots kept locally; restore copies a snapshot back, never rewrites history                                                                                                                                       | recall                                                                                        |

## Element by element

| Element                        | Best at it          | notrecode before                      | Verdict                                                                                                                         |
| ------------------------------ | ------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Change shown before it happens | GitHub              | Forget deleted after a dialog         | copy: one card per proposal, one row per item, removed and added lines with `−`/`+` on red and green, reason next to the action |
| Apply one or all               | GitHub batch        | none                                  | adapt: Apply per item, Apply all N and Skip all on the card head (no separate batch step: the card is the batch)                |
| Count of what waits            | Linear triage       | none                                  | copy: a count on the Review tab                                                                                                 |
| Archive, not delete            | Gmail               | `memory.forget` (hard delete, dialog) | copy: Archive with no dialog, notice with Undo; Archived tab lists them with when and why; search finds them on request         |
| Restore                        | Gmail, Notion trash | none                                  | copy: Unarchive per note                                                                                                        |
| History kept                   | Notion, Obsidian    | none                                  | adapt: a rewrite, shorten or merge writes a new note that replaces the old ones; the old ones are archived with the reason      |
| Stale suggestion               | GitHub (outdated)   | none                                  | copy: an item whose note changed since is marked "Not applied: the note changed since" and left alone                           |

None of them: an agent may propose but never apply (`memory.apply` refuses any principal that is not a person), the same
proposal reaches the CLI, MCP and the palette from one declaration, and the deterministic `memory.clean` pass proposes
without spending tokens.

## Captures

`apps/web/artifacts/r66-memory/` (from `plugins/memory/test/memory-review.system.test.ts`): `*-01-notes`, `*-02-review`,
`*-03-applied`, `*-04-archived` at 1280 and 390, and the contact sheets `sheet-review-1280.png`, `sheet-review-390.png`,
`sheet-archived-1280.png`, `sheet-archived-390.png` (main | after | reference).

## Visual council

Seats through the official CLIs, read-only, each round on the current captures next to GitHub's suggested change
(`b1`): Claude Opus 5.5 on the "Claude A" account, GPT 6.2 Sol (Codex), DeepSeek 4.1 Flash (OpenCode Go, pixels).

| Seat           | R1        | R2  | R3  | R4  | R5  | R6    |
| -------------- | --------- | --- | --- | --- | --- | ----- |
| Claude A       | 5.5       | 6   | 7   | 6.5 | 6.5 | 7     |
| GPT Sol        | no score¹ | 7   | 7.4 | 7.5 | 8   | 8     |
| DeepSeek Flash | 7         | 7.5 | 7   | 7   | 7   | 8     |
| **Median**     | —         | 7   | 7   | 7   | 7   | **8** |

¹ Round 1's Sol call put the images before the prompt, so Codex read no prompt; fixed from round 2.

What each round changed: R1 → per-item checkbox and Apply selected, quieter per-item Apply, decided items fold with
View in Archived, word highlights for merges, plural copy, scope shown once. R2 → sticky selection bar, Suggest clean-up
off the cards, "to Archived" / "new note" on each line. R3 → applied rows wrap, a merge's unchanged note shown once as
"kept as the new note", Apply all steady, Archived searches archived notes only and its button reads Restore. R4 (its
Archived capture was stale: the screenshot writer keeps a PNG under 0.1 % changed pixels, so captures are now wiped before
a run) → "✓ Archived / Merged / Shortened" rows, pending first, "=" gutter, Clear in the bar. R5 → long removed notes fold
to three lines with Show all, per-item buttons stay put, Skip all / Apply all step aside while items are checked, the
status line offers View in Archived, the card head counts "N to review · M done". After R6 the idle "N changes to review"
line was dropped (two seats).

Left on purpose, with the reason:

1. The settings header above the tabs (Search settings, Modified) and the plugin switch below the list are the shared
   Settings page, not this island.
2. Search keeps its Search button and runs on Enter, like the rest of Settings › Memory; search-as-you-type is a
   panel-wide change.
3. No Undo on an applied item: the restore path is Archived (Gmail's archive has View message, not Undo, once the toast is
   gone), and reverting a merge needs its own operation (`memory-hygiene.md` MH12).
4. The side labels ("to Archived", "new note") stay on the line; Flash and Sol would move them to a metadata row.
