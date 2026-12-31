# 39 — Two people typing in one text field

Status: `CANDIDATE` (2026-12-30) until the owner validates. Building block 4 of 5. The `text` merge type of plan 35.

Resume here: T1 is with the landing lead, unverified (owner's order 416mw5f0). T3 (an agent's text write merged from the
revision it read) is being built on T1. T2 waits on plan 36 P6; plan 35 S6 follows T1 on main.

## 1. The question

How does a plugin declare a text field in a shared document so that two people (or a person and an agent) typing at
once keep every word, with carets, on every device?

## 2. What exists

Shared values are last write wins per key, so two people typing in a page's text field lose words. Yjs exists only in
`plugins/drafts` (`document.ts`, `store.ts`, `ui/draft-sync.ts`), where it already merges people and agents: an agent edit
is a server-side delta computed from a text diff (`plugins/drafts/src/text-diff.ts`; spaces has `text-ops.ts`). An earlier
council rejected a "keep yours" prompt for text fields changed from an old revision (`s3-text-from`): a text merge is
the answer to that finding.

## 3. The design

1. A kind declares a key as text: `value: SharedText` in `sharePanel({ … })`. The server keeps a Yjs document per text
   key in the engine's log (plan 35), with drafts' snapshot, but compaction follows plan 38 SH4 (opt-in), not drafts' automatic pruning: a text key's
   history is what H3 reverts from.
2. The view gets a binding: `panel.text(key)` returns the text, a stream of changes and `edit(delta)`; the kit binds it to
   an input or textarea, and the caret goes into the presence room as a relative position (plan 36).
3. An agent writes text as today: `…change` on a text key takes the new text, the server computes the diff and applies
   it as a Yjs delta, so a person typing meanwhile keeps their words. An agent reads plain text, never Yjs bytes.
4. Offline edits are Yjs updates in the outbox (plan 35 S3) and merge on reconnect.
5. History and undo of text use Yjs `UndoManager` scoped to this client (plan 38 H5).

## 4. Decisions

| Id  | Decision                                                                         | Status      |
| --- | -------------------------------------------------------------------------------- | ----------- |
| ST1 | Text is plain text (`Y.Text` without formatting) in this plan                    | `CANDIDATE` |
| ST2 | Yjs stays the library (installed, used, works on every runtime we target)        | `CANDIDATE` |
| ST3 | Agents never see Yjs: they read and write plain text through the same operations | `CANDIDATE` |
| ST4 | A text key's size limit is a setting of the kind, with a recovery message        | `CANDIDATE` |

## 5. Slices

| Slice | What                                                                                                                                                                                                                                              | Proof                                                                                                                                                                         |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1    | `SharedText` key type, server Yjs document per key in the engine log                                                                                                                                                                              | unit: two clients insert at the same spot concurrently, both words survive in the same order on both and on a fresh read                                                      |
| T2    | View binding and kit input/textarea; caret in the presence room (after plan 36 P1 and P6)                                                                                                                                                         | web-testing: two tabs type at once, no word lost, carets drawn; 390 px screenshot                                                                                             |
| T3    | Agent writes on text keys as a delta against the revision the agent read (a base revision); a write on a stale base is diffed against that base and rebased by Yjs, never as one span against the current text (`text-diff.ts` replaces one span) | unit: a person's pending insert and an agent's rewrite of another paragraph both survive; a stale rewrite made from an older revision does not erase an insert accepted since |
| T4    | Pages' text fields switch to `SharedText` (`plugins/artifacts/src/pages.ts`)                                                                                                                                                                      | migration test: an existing page's JSON string reads back as the same text                                                                                                    |
| T5    | Offline merge                                                                                                                                                                                                                                     | unit: client A edits offline, B edits online, A reconnects, both edits kept                                                                                                   |

## 6. Out of scope

Rich text and ProseMirror; Markdown-aware merging; comments inside text (anchoring is plan 37).

## 7. References studied

| Reference                          | What we take                                                  | Source                                                                        |
| ---------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Liveblocks LiveText / Yjs (leader) | A text type inside a room's storage, undoable through history | read: Liveblocks React API reference, History section (2026-12-30)            |
| Google Docs, Figma text (leaders)  | Carets with names, no lost words                              | _(recall)_                                                                    |
| Yjs (open source)                  | `Y.Text`, updates, `RelativePosition`, `UndoManager`          | read: `node_modules/.pnpm/yjs@13.6.33/node_modules/yjs/dist/src/utils/*.d.ts` |
| Our drafts                         | Server deltas from a diff, snapshots, compaction              | `plugins/drafts/src/store.ts`, `text-diff.ts`                                 |

## Council

Seats Claude Opus 5.6 and GPT 6.3 Astra, read-only, invented data only; rounds kept in `.tmp/council/2026-12-30/r1` and
`r2` of the planning workspace (`council:check` passed both). Two seats: the DeepSeek Flash seat was skipped by the
orchestrator's decision (2026-12-30), and the owner read the plans on these two.

| Round                 | Opus | Astra | Median |
| --------------------- | ---- | ----- | ------ |
| 1 (first draft)       | 7    | 6     | 6.5    |
| 2 (round 1 folded in) | 7    | 8     | 7.5    |

Every round-2 finding was checked against the code and folded in this revision. Open: T3's base revision and the opt-in compaction depend on 38; a stale-base test is the falsifier.
