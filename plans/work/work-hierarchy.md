# Work hierarchy: workstreams, phases, plans, items, and a recap computed from what landed

Status: `DECIDED` 2026-12-06 for the rows in §2 (owner ask 2026-12-06; council of three providers converged at
8.5/10 each after three rounds). Slice 1 (§7) is the first build. Research, references and the council's answers
verbatim: [research/work-hierarchy-2026-12-06.md](../../research/work-hierarchy-2026-12-06.md).

Owner: "a thread could have tasks/todos (a checklist), the deepest layer; zooming out, the checklist belongs to a plan;
a plan to a phase; a phase in a work queue (better names welcome); plus goals. Many of each per layer. Then a work
recap or changelog is easy: check what landed, linked to a checklist item of a plan/phase/queue. Each layer can have
0/1/many backends: .md files, GitHub issues, or the plugin's own sqlite. I'd use .md files."

Owner addition (2026-12-06, after the council): "every layer is optional and multiple: a thread may or may not put its
checklist in a plan; several plans at once, in 0/1/many phases; the ONLY mandatory, unique thing is the top layer". It
replaces the council's one-owning-parent rule (old WH5, WH12) and is folded in below as WH18–WH20.

## 1. The model

```
Workstream (exactly one per node) ─┬─ Phase* ─ Plan* ─ Item      * = optional, zero or many
                                   ├─ Plan* (in no phase) ─ Item
                                   └─ Item (a checklist with no plan)
                                 ▲
     thread todos (scratch) ─────┘ a todo may name the item it serves
     goal (a loop in a thread) ── names the node it serves
     done-when conditions ─────── on any node, the plans plugin's Condition
     landed revision ──────────── `Work-Item:` / `Work-Done:` trailers name items
```

1. **Workstream** (the owner's "work queue"; "queue" already names the integration queue and the agent's message
   queue, and Linear's "initiative" is optional where this is not): the one mandatory layer. Every phase, plan and
   item belongs to exactly one workstream; a workstream file may hold a checklist itself.
2. **Phase**: an optional stage of a workstream with an exit. A plan sits in zero, one or many phases (`phases:`).
   Shape Up's cycle bet, Linear's milestone.
3. **Plan**: one markdown file with its checklist (the owner's plan file; Linear's project, Shape Up's pitch with
   scopes as its sections). The `plans` plugin runs a plan: `plans.start { stepsFrom: 'workstream', node }` turns its open
   items into steps, as `stepsFrom: 'todos'` does today (`plugins/plans/src/contracts.ts:324`). One concern, one
   system: a plan document and a plan run are the same plan, written and executed.
4. **Item**: one checklist line, the unit a landed revision completes. An item can take several threads; a thread
   can serve several items.
5. **Todos** stay the thread's scratch list (`plugins/agent-plan/src/contracts.ts:62`): written many times per turn,
   never a layer. A todo may carry `item: <id>` so the thread header and the recap show which item it serves.
6. **Goals** are not a layer: a goal is a loop in one thread (`plugins/goals/src/contracts.ts:136`) and gains an
   optional `node` it serves. A node's own "done when" reuses the plans plugin's `Condition` (`Checks`, `Judge`,
   `Approval`, `Event`); each result is stored with the revision it was checked at and the condition's hash, so an
   edited condition or a revert makes an earlier pass stale.
7. Every layer below the workstream is optional and many: an item may sit in no plan, a plan in no phase or in
   several. Counts and the changelog group by workstream (unique), then plan; a plan in two phases shows under both
   and counts once (totals dedupe by id). No cycles are possible: only plans name phases, and only the workstream is
   a parent.

## 2. Decisions

| #    | Decision                                                                                                                                                                                                                                                                                         | Status    | Why                                                                                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WH1  | Layers are Workstream › Phase › Plan › Item (renamed from Initiative by WH18); thread todos are scratch, goals are loops, neither is a layer                                                                                                                                                                                       | DECIDED   | All three seats named the same four layers unprompted (round 1) and put standing objectives beside the tree, attachable anywhere                                         |
| WH2  | A new `workstream` plugin owns the tree index and the recap; backends are contributions to it                                                                                                                                                                                                          | DECIDED   | The backlog stays the SQLite backend and the GitHub/Linear path (it already has parent/children and tracker sync, `plugins/backlog/src/contracts.ts:80`); no second board |
| WH3  | Markdown is the default backend: files under `workstream.roots` (default `["plans"]`) whose front matter has `work: workstream \| phase \| plan`; other files are ignored                                                                                                                              | DECIDED   | The owner's preference; existing plans opt in by adding front matter, nothing is migrated in bulk                                                                         |
| WH4  | Ids: 8 characters of Crockford base32, `id:` in front matter for files, ` ^<id>` at the end of a checklist line (Obsidian's block-id syntax); assigned on first write by `workstream.ids` (preview unless `apply: true`), immutable through rewording and moves; written in chat as `w:<id>`             | DECIDED   | Short ids collide across parallel branches (all three seats, round 2); the line id is editable on a phone and Obsidian links to it                                        |
| WH5  | ~~The owning parent is the child's front matter `parent:`; a parent file listing a child it does not own makes a cross-link; `workstream.check` reports both~~                                                                                                                                          | REJECTED  | One value, one place: a move is a one-line edit; multi-parent counting double counts (Opus, Flash round 2)                                                               |
| WH6  | One owning backend per node; the others mirror it read-only and show drift, never merge it                                                                                                                                                                                                       | DECIDED   | "Conflicts shown" with no owner never resolves (all three, round 2)                                                                                                      |
| WH7  | Evidence is a trailer on the landed revision: `Work-Item: <id>` contributes, `Work-Done: <id>` completes; one line per item; a squash unions them; the lander dedupes by (change id, item)                                                                                                       | DECIDED   | Trailers survive rebase and add up on squash; the trailer seam exists (`workspaces.integrate` `trailers`, `plugins/workspace/src/contracts.ts:473`)                   |
| WH8  | A checkbox is a claim, never proof. Agents do not tick in their revision; after a landing batch the lander may write the ticks as one projection revision with `Work-Projection: ticks` (opt-in per project), which the recap skips                                                             | DECIDED   | Parallel ticks in one file conflict (Opus round 2); the projection revision would otherwise show as unattributed (round 3, all three)                                    |
| WH9  | The lander refuses an id unknown at the landing tip, unless the revision's own diff introduces it; it refuses duplicated ids; deleted ids stay reserved (tombstones from history)                                                                                                               | DECIDED   | Flash's id lifecycle (round 2) and Sol's created-and-deleted-in-one-batch case (round 3)                                                                                  |
| WH10 | Recap is a pure fold over main's whole link history up to `to`, read at the `from` and `to` tips; item states: `done`, `partial` (contributions, no `Work-Done`), `claimed` (ticked, no evidence), `removed`, `moved`; plus unattributed revisions                                               | DECIDED   | Folding the whole history gives a baseline on the first run and lets a revert inside the window cancel a link from before it (Opus, Sol round 3)                         |
| WH11 | Reverts cancel per item, in order: a revert names the reverted revision (jj/git's own line) and cancels its links; a partial revert names items with `Work-Revert: <id>`; a revert of a revert restores                                                                                         | DECIDED   | Sol round 1 and 2: undone work leaves the changelog, partial undo keeps the rest                                                                                          |
| WH12 | ~~Placement: the owning parent at `to` wins; a node whose parent changed in the window reads "moved from …"; a cross-linked node takes its `audience` from its owning parent~~ | REJECTED  | Opus and Flash round 3                                                                                                                                                   |
| WH13 | Output is byte-identical for the same inputs (hierarchy order, then id, then revision order); markdown nodes are read at the tip commits; backlog or GitHub nodes are frozen into a stored recap receipt, which later recaps read instead of live data                                         | DECIDED   | Determinism is the point of the ask; live metadata breaks replay (Sol, Flash round 2–3)                                                                                  |
| WH14 | The changelog is the recap filtered to `audience: user` (front matter on a plan, inherited by its items, an item may override with ` #user` / ` #internal`); the `changelog` skill writes the prose, the line set is the operation's                                                            | DECIDED   | Changesets' rule: data next to the work picks the lines, never commit prose                                                                                               |
| WH15 | Landed and closed are separate: `Work-Done` lands an item; its done-when conditions, when present, close it                                                                                                                                                                                      | DECIDED   | Sol round 2: an approval or event may close later                                                                                                                         |
| WH16 | The `Work-Item` trailers are stamped by a `workstream` contribution on `workspaces.snapshot` / `workspaces.integrate` from the thread's linked items, like the team plugin's `Notrecode-Thread`; until then agents write them in `jj describe -m`                                                       | PREFERRED | Same seam as `plugins/team/src/commit-links.ts:14`; slice 3                                                                                                              |
| WH18 | The top layer is a **workstream**: exactly one per node, mandatory; front matter `workstream: <id>` on every phase and plan file | DECIDED | Owner addition 2026-12-06 (the only mandatory, unique layer); "queue" is taken twice in notrecode |
| WH19 | Phases and plans are optional and many: a plan's `phases:` lists zero or more phases; an item may sit straight in a workstream or phase file; the recap reports `workstream`, `plan` (or none) and `phases` per item | DECIDED | Owner addition 2026-12-06; replaces WH5 and WH12 |
| WH20 | Placement and audience: an item is placed by the file holding it at `to` ("moved from" names the file at `from`); audience is item › file › workstream, never a phase (a plan has several) | DECIDED | Keeps the output deterministic without an owning phase |
| WH17 | Jira, Notion and Gitea backends come through the backlog's provider seam when a real project needs one                                                                                                                                                                                           | DEFERRED  | [22 — DSH ports](../22-dsh-ports.md#still-to-cherry-pick-from-dsh-and-dshfiles) row 9; no project needs one today                                                                                                       |
| WH21 | The plugin is named `workstream`, after its one mandatory layer | DECIDED | Owner follow-up 2026-12-07; renamed in place (pre-release) |
| WH22 | Work files are typed: front matter decodes through a per-kind Schema union that refuses unknown keys, a checklist line through `ChecklistLine` (one `^id`, one `#user`/`#internal`); `WorkstreamCheck.run` (malformed, duplicated id, dangling `workstream:`/`phases:`, a phase of another workstream, a trailer naming an unknown id) is the one rule set behind `node --run plans:check` (in `pnpm run lint`) and `workstream.check` | DECIDED | Owner follow-up 2026-12-07: typesafe and deterministic markdown; built (`plugins/workstream/src/markdown.ts`, `check.ts`, `tooling/plans-check/main.ts`) |
| WH23 | The recap and the changelog are one operation and one command each (`notre workstream recap`, `notre workstream changelog`), the changelog being the recap's data filtered to `audience: user`, on every channel from one exposure | DECIDED | Owner follow-up 2026-12-07; built, CLI recording `apps/cli/artifacts/workstream.txt` |
| WH24 | A thread works on several nodes at once: `workstream.link`/`unlink`/`thread` keep (thread, node) rows with the node's kind, title and file as linked; the context column shows them as the **Work** card, declared as data (`ContextCard`) | DECIDED | Owner follow-up 2026-12-07; built; the card's desktop and phone captures are owed ([plans/17](../17-verification-debt.md) WS1) |
| WH25 | The deterministic landing queue (`integration-queue`: a real queue of entries, batches and verdicts, never a shell loop waiting on a file or a process) consumes Workstream trailers: it runs `WorkstreamCheck.run` on each batch and refuses one naming an unknown id (WH9), stamps `Work-Item` from the thread's links when the revision names none (WH16), writes the tick projection after a landed batch (WH8) and keeps a revision → items receipt the recap reads as its backstop (WH10) | DECIDED | Owner follow-up 2026-12-07; not built: slice 3, recorded in [31-deferred](../31-deferred.md) |
| WH26 | The plugin reads jj itself, read-only (`src/repo.ts`: `jj log` with a template, `jj file list/show` at a commit) instead of `vcs.log` / `vcs.show` | DECIDED | `vcs.log` returns first description lines and `vcs.show` one revision's changed paths: neither gives whole descriptions of many revisions nor file contents at a commit; a `vcs` operation for both would let this move back |
| WH27 | `workstream` ships on by default | DECIDED | Owner ask 2026-12-08 (a daily-driver pass found the Work panel invisible on a fresh install). It spends nothing on its own: no tokens (its operations are agent tools in the deferred catalog, so no schema enters a prompt until an agent searches for one), no repository read (a thread's Work card returns before `jj` when the thread links no node, and the panel's island loads on first open). One migration and its registrations are the whole cost; the Work panel is a palette action and a thread card away |
| WH28 | Several backends at once: the Markdown work files stay the one source of truth, and a tracker (Linear, GitHub Issues) is a projection with per-field ownership. Title, checklist and status go repo → tracker, and status comes from landed trailers. The tracker owns assignee, priority and comments. A tracker edit to a repo-owned field becomes a batched, idempotent intake change to the work file, never an overwrite. Tombstones, never hard deletes. The mapping goes in front matter (`links:` with the tracker instance and the immutable issue id). The sync runs from main after landing, behind a `WorkBackend` seam (slices W4 Linear, W5 GitHub Issues) | PREFERRED | Owner, 2026-12-07: "several at once, e.g. .md AND Linear". Council (Opus, Sol, Flash; 2 rounds, 7/8/8; Linear↔GitHub sync, Unito, git-bug, Jira↔GitHub, Obsidian Tasks): [research](../../research/workstream-backends-2026-12-07.md). Slices and stop-and-ask points: [workstream-backends.md](workstream-backends.md). A two-way mirror was rejected: it needs merge rules for every field and loses the reviewable history agents rely on |
| WH29 | A changelog line is decided at landing: a `Changelog: <sentence>` or `Changelog: none` trailer, several per revision, which the landing agent writes. `workstream.changelog` reads them (W1), `plans:check` reports a landed revision without one (W2, warn first), and the `changelog` skill words the release from them, falling back to subjects (W3). The plan-time `#user` tag becomes a hint | DECIDED | On 2026-12-07's 214 landed revisions `workstream.changelog` gave 0 lines (no `Work-Done` trailer; 74 items `claimed`, 214 revisions unattributed). The `changelog` skill gave 29 lines from the same window. Side by side in the [research](../../research/workstream-backends-2026-12-07.md). Owner said yes on 2026-12-07. Built: the trailer parser, the changelog fold, the `missing-changelog` warning, the skill, and the land-line count with the AGENTS.md and briefs rule |
| WH30 | An **ask** is a line kind, not a layer: a checklist-like line in `plans/work/asks.md` or any work file carrying `^id`, `state:` (`open`, `answered`, `decided`, `built`, `landed`, `closed-by-owner`, `declined`), `seen:` (the message or annotation), `answer:`, `rev:` (a commit `workstream.check` proves is an ancestor of `trunk()`), `owner:`, `dupe:` and `reason:`. An indented sub-list under the line carries each open question with its 2–4 options (a capital-letter label and one line each), the recommended option and, once decided, the chosen option with its date and who; `workstream.asks.decide` writes that decision and moves the ask to `decided`. `workstream.asks.capture` proposes asks from the owner's messages and annotations (preview unless `apply: true`), one confirmation per message and never per ask; a machine writes `open`, `answered`, `decided`, `built` and `landed`, and only the person writes `closed-by-owner` or `declined`. `workstream.asks.stale` flags answered-not-built after 12 h and landed-not-closed after 48 h (agent context: max 5 changed lines per turn; the person: one nudge then weekly, max 3 a day), and 14 days without movement becomes `declined` with a reason. `workstream.asks.get` / `.close` / `.merge` complete the set; the Work panel shows canonical asks by state and the thread's Work card shows the asks it touched. Design, the two rounds verbatim and the numbers: [workstream README](../../plugins/workstream/README.md) | PREFERRED | Owner ask 2026-12-06 ("how do we prevent this from happening again"); the audit found about 200 asks with 13 still open and 3 finished-but-never-queued commits. Both outside seats, round 2, rejected auto-capture per sentence, a state nobody can refuse and a daily-forever reminder, so `declined`, `dupe:`, `owner:` and the caps above are in. Built: the five `workstream.asks.*` operations, `WorkstreamCheck` ask rules with trunk proof, and `plans/work/asks.md` seeded from the 12-07 audit; the Work panel's Asks section is deferred to [31-deferred](../31-deferred.md) for its visual council. |
| WH31 | The **Work** panel (`workstream.work`, any number of instances) shows every item and canonical ask of every known project from one `workstream.board` call: one stage derived from evidence for both (queued, in progress, built, landed, closed), what the person owes as a second axis ("Needs you": decide an ask whose owner is the person and that has not landed; a landed ask no longer needs the person, owner 2026-12-18), the stalled handoff as text, the landing-queue place of a built row. Views: List grouped by stage (default), Board (desktop), Changelog (the landed `Changelog:` lines by week then project, Copy as Markdown); every filter is the panel's URL state. The thread's **Work** card reads the same operation limited to the thread (its linked items, the items of its linked plans and workstreams), is pinned while something needs the person, and opens the panel on a row, where Close and Decline are the person's own commands. No strip over the composer | DECIDED | Owner 2026-12-07 ("a panel that shows every workstream of all threads/projects and per category … with the changelogs"); ask-rephrased and a council of four seats (Flash ×2, Vibe, Sol), design median 7.25, composer strip split 2–2 and dropped: [workstream README](../../plugins/workstream/README.md). Landed 2026-12-10 (`l-r113-workux22`, rounds 9–21 and the Opus review fixes) at a council median of about 7.5, below the bar of 8, with the owner's approval |
| WH32 | `workstream` is on by default with the Work panel reachable from the palette (`Open Work`, `page.workstream.open`) on a fresh installation | DECIDED | Replaces the OPEN row this one superseded (2026-12-08): the per-thread card is free for a thread with no link (one SQLite read, no `jj`), and the board's `jj log` per project is paid only by someone who opens the panel (island, lazy). An empty board before a repository has work files is the panel's own empty state, not a reason to hide the plugin. Evidence: `plugins/workstream/test/work-panel.system.test.ts` (a fresh installation offers Open Work and draws the panel at 1280 and 390) and `apps/web/test/plugin-live-enable.system.test.ts` (a plugin turned on live registers its panel without a reload) |
| WH33 | A plan's rows and cards print its `short:` label (`short: Ledger`) instead of the full title; a plan without one gets a derived label | DECIDED | Lead, 2026-12-09 (Workstreams round 18): full plan titles filled the meta rail; the label is optional data next to the plan, not a UI rule |
| WH34 | The compact changelog nests numbered, sentence-case changes by area within each day and project, without a list frame. The board projects the area from the landed revision's conventional commit scope; no scope is Other changes. Copy as Markdown uses the same grouping. Revision lines still shows the source revisions. | DECIDED | Owner, 2026-12-11. Adapt the lead's numbered recap without inventing topic data; see [workstream README](../../plugins/workstream/README.md). |
| WH35 | Captured asks (`workstream.asks.capture`) are written to the installation's data directory (`<dataDir>/workstream/asks/<repo>-<hash>.md`), outside the checkout; every ask read merges that file with the working copy's work files, and an existing `plans/work/asks.md` is still read. Moving them into a repository work file is the explicit `workstream.asks.export` (preview unless `apply: true`), which never commits. A setup outside a runtime (no `RuntimeLocations`) still captures into `plans/work/asks.md`. | DECIDED | Council verdict, owner-delegated, 2026-12-18: the relay dirtied the installed checkout and `installation.update` refuses a dirty one (`checkout-update.ts`). |
| WH36 | Only a person's messages and annotations are captured as asks. Agent-to-agent mail (`agents.send`) is never captured, even when it quotes the owner: the `relayThreads` relay and its `decide.ask` judge are removed. | DECIDED | Owner, 2026-12-18: an orchestrator's mail to another agent landed as an ask; relayed captures also raced and lost lines. |

## 3. Markdown format

```md
---
work: plan
id: k7f2m9qa
workstream: ws4c9d2e     # the one mandatory layer
phases: [ph3x8a1c]      # zero, one or many
short: Files            # optional one-word label a row or card prints; omit to derive one
audience: user          # inherited by every item; omit for internal
---

# Files panel reads first

## Viewer
- [ ] Highlighted lines with numbers ^a1b2c3d4
- [x] Open at a line from any path ^e5f6g7h8 #internal
```

A phase or workstream file may list its plans as links for reading; the data is each plan's `workstream:` and
`phases:`, and `workstream.check` reports a listing that disagrees. A line with no ` ^id` is an item without an id until `workstream.ids`
assigns one; the recap counts it as "no id" and cannot link it.

## 4. Operations (every channel, from one declaration)

| Operation        | Kind     | What                                                                                                                                         |
| ---------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `workstream.tree`      | query    | The index: nodes, workstreams, phases, per-node `done/total`, backend and drift; filter by node, workstream, state                   |
| `workstream.get`       | query    | One node (`w:<id>`) with its items, linked threads, landed revisions, goals and condition results                                            |
| `workstream.check`     | query    | Lint: missing or duplicated ids, cycles, listing vs `phases:` mismatch, a missing or unknown workstream, a trailer naming an unknown id                      |
| `workstream.ids`       | mutation | Assigns missing ids; a preview of each file's diff unless `apply: true` (golden rule 17); runs only when the user asked                     |
| `workstream.recap`     | query    | `{ from, to }` (revisions, tags or days): the fold of WH10–WH13 as data, with unattributed revisions; stores a receipt when backends are live |
| `workstream.changelog` | query    | The recap's `audience: user` lines grouped by workstream and plan; the `changelog` skill turns them into prose                               |
| `workstream.tick`      | mutation | Writes the projection revision of WH8 for a landed batch; preview unless `apply: true`; lander-only by default                              |

Built (2026-12-07): `workstream.recap`, `workstream.changelog`, `workstream.check`, and the thread links
`workstream.link`, `workstream.unlink`, `workstream.thread` (WH24). The repository is read with jj directly (WH26).

## 5. Recap, step by step

1. Resolve `from` and `to` on main; refuse when `from` is not an ancestor of `to`.
2. Fold every revision reachable from `to` in topological order: collect `Work-Item`, `Work-Done`, `Work-Revert`,
   revert lines; skip `Work-Projection`; dedupe by (change id, item).
3. Build the tree at `from` and at `to` from the markdown read at each tip (plus receipts for other backends).
4. For each item, its state at `to` minus its state at `from`; a placement change is `moved`, a vanished node `removed`.
5. Revisions in `from..to` with no link and no projection trailer are `unattributed`, listed, never guessed.
6. Sort (hierarchy, id, revision); the same inputs give the same bytes.

## 6. UI

1. A **Work** panel (`multiple: true`): the outline from Linear's initiatives view (workstreams at the top), `n/m` beside each node as on
   GitHub sub-issues, rows at DSH density; an item row shows its threads and landed revisions as names with the id in
   the copy action. Selection and filters in the URL. Phone: drill down one layer per screen.
2. A **Recap** view in the same panel: window picker (since last tag, this week, custom), the sections of WH10, a
   Copy as changelog action.
3. The thread header shows the item a thread serves (from its todos or its start), one home for that fact.
4. Scenes and the two-panel independence test ship with the panel (writing plugins rule 7). The `replicate-best`
   visual council scores it before it lands.

## VISION lines (for the lead to add in §8)

1. ◐ Work is a hierarchy: one workstream per piece of work, then optional phases and plans, many of each, down to checklist items, stored as typed markdown files in the repository and checked before they land; a thread can work on several plans and phases at once and shows them beside it. missing: the board, GitHub or Linear as backends, the Work panel, and the card's desktop and phone captures.
2. ◐ A recap or changelog of a window is computed from what landed, one command each: each landed revision names the checklist items it advanced or finished, and the same window always gives the same lines, with unattributed work listed instead of guessed. missing: the landing queue checking and stamping the trailers, and the changelog and recap skills reading the operations first.

## 7. Slices (failing-first tests)

| #  | Slice                                                                                                       | Tests that fail first                                                                                                                                                                                         |
| -- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1  | `plugins/workstream`: pure markdown parser (front matter, `^id`, checkbox, `#user`), trailer parser, recap fold  | parse a plan with ids and states; a line without id; trailers incl. squash duplicates; item created in the revision that lands it; moved item; partial revert; item deleted at `to`; projection skipped; golden output byte-identical |
| 2  | `workstream.tree`, `workstream.get`, `workstream.check`, `workstream.recap`, `workstream.changelog` operations over `vcs.log` / `vcs.show` | a scratch jj repo with three landed revisions gives the golden recap through the CLI; `workstream.check` names a duplicated id                                                                                        |
| 3  | Trailer stamping (WH16) and lander validation (WH9) in `tooling/land` and the integrate contribution        | a revision naming an unknown id is refused; a squash keeps both items                                                                                                                                         |
| 4  | `workstream.ids`, `workstream.tick` with previews                                                                       | preview changes no file; apply writes only the missing ids                                                                                                                                                    |
| 5  | Backlog as a backend (`b:<id>` nodes), receipts for live backends                                           | a backlog item under a markdown phase shows in `workstream.tree`; a recap rerun after a backlog edit gives the same bytes                                                                                           |
| 6  | `todos.write` `item`, `goals.create` `node`, `plans.start { stepsFrom: 'workstream' }`                            | a todo naming an item shows in `workstream.get`; a plan run from a plan file has one step per open item                                                                                                             |
| 7  | Work panel and Recap view, scenes, desktop and phone sheets                                                 | two panels keep their own selection; keyboard-only walk                                                                                                                                                       |
| 8  | `changelog` and `work-recap` skills read `workstream.changelog` / `workstream.recap` first and fall back to today's gathering | skill text check in `tooling/agents-md`                                                                                                                                                                  |
| 9  | Asks (WH30): `AskLine`, the seven states, `workstream.asks.capture` / `.stale` / `.close` / `.merge`, the Work panel's Asks section | a malformed ask line fails the check; a landed ask whose commit is not on trunk fails; 11 h 59 min is quiet and 12 h flags; an agent cannot close or decline |

Resume here: slice 2's `workstream.tree` and `workstream.get`, then slice 3 (the landing queue, WH25), then the asks of WH30 (its own slices in the research note §9). Built: slice 1 (pure core), the typed files and `plans:check` (WH22), recap, changelog, check and thread links as a loaded, on-by-default plugin (WH23, WH24); tests in `plugins/workstream/test/` (28).
