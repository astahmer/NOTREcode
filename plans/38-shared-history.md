# 38 — Undo and history for shared values

Status: `CANDIDATE` (2026-12-30) until the owner validates. Building block 3 of 5. Needs plan 35 S2 (the change log).
Audit row D10 in [plan 34](34-duplicate-systems.md).

Resume here: H1 (change wszwpuvq, on S2b: `sharedPanels.undo` applies one change's logged inverse as a new change,
refused for another writer's change, a revision with no change, or a key changed since) is handed over unverified
(owner's order 416mw5f0). H2, H3a (`sharedPanels.revertRun`), H4 (history list and restore) and H6 (compaction,
a preview unless `confirm: true`) are handed over too, also unverified; revertRun and compact wait on the landing
lead's yes to their names. H3b and H5 wait on plan 39 T1 on main.

## 1. The question

How do a person and an agent undo their own last change in a shared document, see what changed and by whom, and take
back everything an agent wrote in one go, without erasing history?

## 2. What exists

Values keep only the latest revision per key (`plugins/shared-panels/src/store.ts:26`); `shared_panel_write` counts writes
but keeps no values. Undo exists for approved settings (`packages/runtime-contracts/src/approved-changes.ts:70`) and
toasts (`packages/web-plugin/src/toast.ts:18`). Spaces keep page revisions (`plugins/spaces/src/store.ts:57`); drafts keep
snapshots (`plugins/drafts/src/store.ts:43`).

## 3. The design

1. **Undo writes forward.** Undo appends the inverse of my change as a new change (golden rule 17: history is kept).
2. **Only my own changes**: each client has an undo stack per document; it never undoes another person's change.
3. **Grouping**: changes within 500 ms form one step (Yjs `captureTimeout` default); `pause`/`resume` let a drag be one step.
4. **Conflicts**: undoing a key someone else changed since gives way and says who changed it, like `startsFrom` today.
5. **Revert an agent's writes**: `…undo { run }` reverts every change one agent run made in a document, as one change, so
   "take back what the agent did" is one press.
6. **History list and restore**: `…history { document }` lists changes (who, when, keys, never values for an agent's
   context); restore to a point writes the needed inverses as one change.
7. **Text keys** use Yjs `UndoManager` with this client's origin only (plan 39).
8. **Retention**: everything kept by default; compaction is an opt-in setting with a preview.
9. Undo and redo are commands with bindings (golden rule 12), so the keyboard, the palette and an agent call the same thing.

## 4. Decisions

| Id  | Decision                                                                                                                                                          | Status      |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| SH1 | Undo is a new change, never a deletion of history                                                                                                                 | `CANDIDATE` |
| SH2 | Undo covers only the caller's own changes; an agent run's batch can be reverted by people with write rights                                                       | `CANDIDATE` |
| SH3 | 500 ms grouping by default, configurable per kind                                                                                                                 | `CANDIDATE` |
| SH4 | History is kept until an opt-in compaction; compaction previews first. A history starts on the engine: what a pruned log (drafts) already dropped is not invented | `CANDIDATE` |
| SH5 | Spaces revisions move onto this history (plan 41 R7); draft snapshots stay compaction state                                                                       | `CANDIDATE` |

**DECIDED (H4).** List whole writes by final revision, newest first, with an exclusive cursor and no values. Only a person with edit rights can restore keyed values from the page in one new write. Refuse changes involving SharedText. Implementation unverified by owner order 416mw5f0.

**DECIDED (H6).** Only a person on the page may compact history. Use the members manage right restricted to the thread creator or an owner or admin. Preview key changes and UTF-8 payload bytes by default. Confirmation keeps the selected whole write and all later writes. Remember the cutoff and affected run ids to refuse partial reverts. Unverified by owner order 416mw5f0.

## 5. Slices

| Slice | What                                                                                                                                                                                                                                                                                                                                                        | Proof                                                                                                                                                                                                                                                                                                |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1    | Tests and exposes the inverse plan 35 S2 stores (one inverse, not a second)                                                                                                                                                                                                                                                                                 | unit: apply then apply inverse returns the original value for set, delete and `me/` keys                                                                                                                                                                                                             |
| H2    | Per-client undo/redo with grouping, `pause`/`resume`, commands                                                                                                                                                                                                                                                                                              | unit with `TestClock`: three sets within 500 ms undo as one; another client's change is not undone; a conflicting key gives way with the writer                                                                                                                                                      |
| H3a   | `DECIDED` An editor acting as a person reverts keyed writes in one new write. Record the agent invocation's run ID alongside the writer. Leave unattributed history alone and refuse text until H3b.                                                                                                                                                        | Tests written, execution held by order 416mw5f0                                                                                                                                                                                                                                                      |
| H3    | Revert an agent run's writes, server-side and durable. Keyed keys: apply the stored inverses (35 S2). Text keys: the server loads the document from the log, replays the run's updates under the run's origin in a server-side `UndoManager` and undoes that origin, so words people typed between the run's edits stay. Needs write rights on the document | unit: an agent run changes 3 keys, a person reverts, the 3 keys return in one change, a key a person changed after stays and is named; a text key with a person's insert between two agent edits keeps the insert; the revert works after a server restart; a reader without write rights is refused |
| H4    | History list and restore                                                                                                                                                                                                                                                                                                                                    | unit: restore to seq N equals a fresh read made at seq N; the list carries no values to agents                                                                                                                                                                                                       |
| H5    | Text undo through Yjs `UndoManager` in the client for the person's own typing (after plan 39 T1); the agent case is H3                                                                                                                                                                                                                                      | unit: two clients type, client A undoes, only A's text goes                                                                                                                                                                                                                                          |
| H6    | Opt-in compaction with preview                                                                                                                                                                                                                                                                                                                              | unit: without the opt-in the call returns a preview and changes nothing                                                                                                                                                                                                                              |

- [ ] H3a: revert an agent run's keyed writes as one new change (executor thread 328cbd1d, on H2 a58722e2)
      ^h3akyd7v
- [ ] H3b: revert an agent run's text edits through a server-side `UndoManager`, keeping words people typed between them; prove the replay under the run's origin in a test first. Starts when plan 39 T1 is on main
      waits:h3akyd7v ^h3btxt4q

## 6. Out of scope

Undo across documents; undo of operations that are not synced documents (settings keep their own); branching history.

## 7. References studied

| Reference                       | What we take                                                                  | Source                                                                                  |
| ------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Liveblocks History (leader)     | Undo/redo only the current client's operations; pause/resume; canUndo/canRedo | read: liveblocks.io/docs/api-reference/liveblocks-react (History, 2026-12-30)           |
| Figma version history (leader)  | Named points, restore makes a new version                                     | _(recall)_                                                                              |
| tldraw (leader)                 | `mark` a stopping point, undo to it                                           | _(recall)_                                                                              |
| Yjs `UndoManager` (open source) | `captureTimeout` 500, `trackedOrigins`, `stopCapturing`                       | read: `node_modules/.pnpm/yjs@13.6.33/node_modules/yjs/dist/src/utils/UndoManager.d.ts` |

## Council

Seats Claude Opus 5.6 and GPT 6.3 Astra, read-only, invented data only; rounds kept in `.tmp/council/2026-12-30/r1` and
`r2` of the planning workspace (`council:check` passed both). Two seats: the DeepSeek Flash seat was skipped by the
orchestrator's decision (2026-12-30), and the owner read the plans on these two.

| Round                 | Opus | Astra | Median |
| --------------------- | ---- | ----- | ------ |
| 1 (first draft)       | 5    | 6     | 5.5    |
| 2 (round 1 folded in) | 6    | 6     | 6      |

Every round-2 finding was checked against the code and folded in this revision. Open: the weakest plan for both seats in both rounds: the server-side text revert of H3 (replaying a run's updates under its origin) is the load-bearing assumption. Prove it in a test first, before H2.
