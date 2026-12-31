---
work: plan
id: wkm7x4hr
workstream: rcjhw814
short: Work
audience: internal
---

# Separate work plugins, one joined view

**In one line.** Backlog, plans, goals and tasks stay separate plugins. Workstream shows what the ones that are on have
in common, on one list, and keeps no copy of their records.

This replaces the first version of this plan (one panel that retired the others), which the owner did not want
(2026-12-27). Status of the design: PREFERRED. The owner agreed with one part of it: workstream calls the others'
operations.

## The owner's two questions

**Should they stay separate?** Yes. Each keeps its own panel, whether workstream is on or off. Turning workstream on
adds the joined list and hides nothing. Three ties between them exist today:

- Plans disappears when Decide is off, though only one kind of step condition needs it (`plugins/plans/src/builtin.ts:29`).
  This gets fixed.
- A goal that waits for an approval or an event starts a plan run (`plugins/goals/src/plugin.ts:575-589`). With Plans off it is
  refused, and the message talks about another open plan. It should say: turn on Plans. Other goals work without Plans.
- Tasks needs Backlog, and that stays: a task is a backlog item offered to several agents
  (`plugins/task-collab/src/builtin.ts:26`).

**Should goals be merged?** No. A goal says when a thread may stop. It is not a piece of work, so it is never a row. It
shows as a line on the work its thread is doing.

**Must workstream use the same operations, so one can be swapped?** A good idea for reading, a bad idea as a replacement.

- Workstream calls the operations of the others. To replace Backlog, answer Backlog's operations, and the joined list keeps
  working.
- Workstream is not another backlog. Work files have no claims, columns or backlog ids. Only one implementation of an
  operation answers, so you would see one source instead of both.
- The four do not share one full set of operations. To add another tool to the list, supply rows.

## What a person sees

| Plugins on | Panels | What is joined |
| --- | --- | --- |
| As installed: goals, plans, workstream | Workstreams, Plans; a goal stays on its thread | work files and asks, as today; later, goals and plan runs as lines on them |
| Backlog alone | Board, Ready work | nothing, and no hint that something is missing |
| Plans alone | Plans | nothing |
| Goals alone | none; a goal shows on its thread | nothing |
| Goals, plans and backlog, no tasks | Board, Ready work, Plans; a goal stays on its thread | nothing, and no word about shared tasks |
| The same three, with workstream | those, and Workstreams | backlog items and work files in one list; later, goals and plan runs as lines on them |
| Everything, with workstream | Workstreams, Board, Ready work, Tasks, Plans | the same, and a shared task is a line inside its backlog item |
| Everything, without workstream | Board, Ready work, Tasks, Plans; goals on threads | nothing; every action still works |
| Workstream alone | Workstreams, exactly as today | nothing |

"Alone" means without the other work plugins. Threads and Runs stay on under all of them.

The finished list, not the first slice. Words on the right are the source's own.

```text
Workstreams                                         Needs you 1 · All
Active
  Fix the login page                                Backlog · Doing
    Shared task · 2 of 3 agents
    Goal · round 4 of 10
  Move the settings file                            Work file · In progress
Review
  Faster search                       Needs you     Backlog · Review
    Shared task verified, item still open           Mark done
Could not read Plans. Try again
```

## The design

1. **Each source is read by itself.** `workstream.sources` lists the sources that are on. `workstream.rows` reads one of them.
   This is the shape workstream already uses for trackers (`plugins/workstream/src/backend.ts:70-86`): a plugin adds its name to
   the list and answers for its own key, by calling its own public operation through the kernel. The panel asks for all
   sources at once and shows each when it arrives. One stuck source delays nothing. An agent that names no source gets
   them all, read side by side with a time limit each.
2. **A row** has a full reference (source and id), a title, a shared state, the source's own word for it, when it changed and
   how to open it. It may add who has it, why it needs you, its project, its threads, the row it belongs to and
   actions. No priority, claims, columns, budgets or step conditions. The row does not show the id: it is in the item's
   sheet, in "Copy id" in the right-click menu, and in what the filter finds. A line inside a row sits close under the
   title and is smaller than it; on the phone only a line with a button is 44 px high.
3. **Five shared states**: to do, active, review, done, dropped. With another source on, the list is grouped by these. A work
   file that is Queued goes under to do, In progress under active, Built under review, Landed and Closed under done, and the
   row keeps its own word. With workstream alone the headings stay as today.
4. **Activity is not a row.** A goal or a plan run names the rows it is about. On several rows it is shown once, with
   "also on 2 others". With no known row it shows in a group "Not on an item", last before Done, only while it runs or
   waits for you; "Needs you" finds it there too. A plan
   run started by a goal shows as the goal, once.
5. **Every source says how its read went**: complete, more not shown, or failed with the reason. A failed source is never
   shown as empty.
6. **Links come from the records.** A task has its item's id, a goal and a plan have a thread, a backlog item has its threads.
   Workstream stores no links between sources and never guesses that two titles are the same work.
7. **The outer row decides the state.** When the inner one disagrees, the row says so in words and offers the owner's action.
8. **Actions run the owning plugin's operation.** Workstream writes only its own work files and asks.
9. **Access follows the source.** Each part is read as the person asking, always through the kernel, so the same access rules
   apply as in the plugin's own panel. A task follows its item: when the item is not in the answer, the task is counted as
   "not shown", without its title and without claiming why.

## What workstream keeps for itself today

Workstream on main `8837f48d` calls none of backlog, plans, goals or tasks, so nothing of theirs is copied into it. It is a second
system beside Backlog, with its own thread links, start, order, history, tracker sync and stages. Most of these stay, because
they belong to work files. The full list with each fate is [at the end](#every-overlap).

**One more is on its way.** The unlanded shared-work line (`0142c9453c80`) puts nine `workstream.shared.*` operations
inside workstream: connect, list, disconnect, preview, share, invite, join, take and hand in. That is a source with its own
claims. By the rule above it belongs in its own plugin that adds rows, like the others. Somebody who only joins a shared list
then does not need workstream.

**What still ties others to our Backlog.** Replacing `backlog.list` works today. Replacing the whole plugin does not: Tasks requires
it by name, the id format and the column categories are fixed (`plugins/backlog/src/contracts.ts:25,35`),
`plugins/workstream-github/src` and `plugins/swarm/src/plugin.ts:2` import from it, and `backlog.import` has no default strength
(`plugins/backlog/src/plugin.ts:296`).

## What moves and what is deleted

**Moves**

- The GitHub adapter that `workstream-github` imports from Backlog, to `packages/outside-sync`.
- Plans' need for Decide, from the whole plugin to the one condition that uses it.
- `workstream.shared.*`, to its own plugin.

**Deleted**

- The earlier proposal to retire Board, Ready work, Tasks and Plans.
- The copied title, kind and path in `workstream_thread_links`.

Nothing in Backlog, Plans, Goals or Tasks is deleted.

## The first small slice

Backlog items and their shared tasks in the Workstreams list, read only, plus Open. Built by Opus 5.6. A drawing for the owner
comes first, desktop and phone. Somebody with the plugins as installed sees no change yet; the goals and plans slice is theirs.

- `workstream.sources`, `workstream.rows` and the parts of work files, Backlog and Tasks.
- A small drawing of its own for rows from elsewhere. Today's row needs a file path and a line
  (`plugins/workstream/src/contracts.ts:747`, `ui/work.ts:1851`), dates itself from commits (`ui/work.ts:1844`) and drags inside a
  file (`ui/work.ts:2387`), so it cannot take them.
- `backlog.list` sorts by priority, then cuts at 1,000 without saying so (`plugins/backlog/src/service.ts:422-431`). Its answer has
  only columns and items (`contracts.ts:206`), so it gains `more: true`. Open items are asked for with `status`, the ids of the
  columns whose category is not done or dropped.
- The list refreshes on `backlog.watch`. A claim or a contribution changes only the task, so that signal misses it. Tasks gets a
  `tasks.watch` for its lines.

Tests that fail first:

1. Backlog off: one source, and its rows are the same work files and asks as `workstream.board`.
2. Backlog and Tasks on: a published item is one row with its task as a line, not two rows.
3. `backlog.list` replaced by another implementation: its rows appear with no change in workstream.
4. A made-up plugin with odd states and no `backlog.*` adds a row, and it shows and opens.
5. Tasks never answers: backlog rows are there before its time limit ends, and then Tasks is named as not read.
6. A member who cannot read the backlog gets no item title and no task title, only the count "not shown".
7. 1,001 items: every open one comes before a done one, and the source says there is more.
8. An agent claims a task: the line changes without a refresh.

**What would prove the design wrong**

- With everything on, people still open Board first to learn what is active or needs them.
- Workstream needs code for one particular source to be correct.
- Nearly every joined row is a backlog item. Then a few chips on the Board would have been enough.

## Later slices

- [x] A drawing of the joined list, desktop and phone, reviewed by the owner before the first slice is built. ^8tv48tq9
      Proof: the owner answered "Good." to the drawings, 2026-12-27.
- [x] First slice: the contract, backlog rows, a shared task as a line inside its item. ^7aega6xe
      Proof: `plugins/workstream/test/work-joined.system.test.ts`, green on the revision that waits to land.
- [x] A row in To do of the joined list is dragged among the rows of its own order. ^dr4gj0wn
      A work file's row in its plan, a Board item in its column. Proof: `plugins/workstream/test/work-joined.system.test.ts`,
      green on the revision that waits to land.
- [ ] Rows of both lists drag through the shared part `packages/web-plugin/src/row-drag.ts` once it is on main. ^dr4gsh4r
      Until then `plugins/workstream/src/ui/work.ts` keeps its own wiring, one for both lists.
- [ ] The joined list draws no rank, kind or queue chips and no group menu. ^jd7rq2xn
      The list without other sources still does. Decide which of these come back.
- [ ] Look into: `notre plugins enable` run beside a dev server started with `--project` did not reach that server. ^pe4vn8ts
      (Seen once on a busy host, cause unknown); enabling through the server itself works.
- [x] The item's sheet has a named place, the slot `workstream.item`, where another plugin adds rows and buttons. ^n4msh7tp
      Workstream imports nothing from that plugin and names none of its operations; with the plugin off nothing of it is drawn.
      Proof: `plugins/workstream/test/work-ui.effect.test.ts`, green on the revision that waits to land.
- [ ] Goals and plan runs as lines. ^v4wys01t
      Goals name a work file only (`plugins/goals/src/contracts.ts:63`), so they need a full reference; `plans.list` gives the
      20 newest unless asked (`plugins/plans/src/plugin.ts:439`), so running ones are asked for by state.
- [x] Plans can be read with Decide off. ^b5z6k0ef
      Proof: `fix(plans): require Decide only when judging a step`, 8a218ec50537 on main, 2026-12-28.
- [x] A goal that waits, with Plans off, says to turn on Plans. ^gw41tpn5
      Proof: `plugins/goals/test/waits.test.ts`, on main as 1dd092e62ea3, 2026-12-28.
- [x] The copied title, kind and path leave `workstream_thread_links`. ^5k3xpz2m
- [ ] The GitHub adapter moves to `packages/outside-sync`. ^9y4859s2
- [ ] Add shared rows to the joined list after the first slice. The plugin and its operations are tracked
      under `shwpkgn2` in `plans/work/workstream-backends.md`. ^y29ppdzb
- [ ] Rows from elsewhere on the Board view of Workstreams, and actions on them. ^mak4temx
- [ ] A repository the board could not read is named in the joined list. ^7pv568ve
      Today `workstream.rows` leaves out `projects[].error` of the board, so the source says it answered in full.
- [ ] `workstream.board` can answer an MCP caller with more than `tools.call` reads, also when only `thread` is given, because its default carries the changelog and every row. Bound it by default (no changelog, the named thread's rows, a page limit) and say in the answer how to ask for more; a test calls it through MCP over hundreds of work files and stays under the limit (orchestrator, mail 8a406ae6). ^bq5rd2wm

## Points for the owner

1. **A Workstreams button in the side bar, beside Board?** Today only Board has one. Recommended: add it and keep Board's. Without
   it the joined list is hard to find.
2. **Is "just the plans" the Plans plugin or the plan files?** Recommended: the Plans plugin, which runs steps with an agent.
   Plan files stay in workstream until something else needs to read them.

Decided here, open to a veto: the shared list gets its own plugin before it lands. Nobody depends on its names yet, so this is
the cheapest moment. It delays that line.

## How this was decided

- **The need, in neutral words**: several tools for work, each useful alone; when several are on, one place that shows it all.
- **References**: VS Code, Home Assistant, Backstage, Android contacts, Apple Health, iCalendar and Linear. What was copied,
  changed and skipped is in [research/one-work-view-2026-12-27.md](../../research/one-work-view-2026-12-27.md).
- **Council**: Claude Opus 5.6 seats only, as asked. Two rounds without our code: 7, 7, 7 on the second. One round
  reading our source: 8, 7, 7.5. One on this page before its last changes: 7, 8, 7.5. Nobody scored the text after them.
- **One voice**: our council checker refuses a round with one provider, so this counts as one model asked several times.
- **Acted on**: each source read by itself, how each read went, the goal that needs Plans, the setup as installed,
  goals and runs apart from rows, dropped apart from done, tasks a member may not see, a separate drawing for foreign rows, a signal when a task changes.
- **Declined**: moving the other panels under Workstreams, a stored table of links, suggested matches, "needs you" as a state,
  and splitting work files into their own plugin now.

Decisions: WH43 to WH45 in [work-hierarchy.md](work-hierarchy.md). Seat answers are in `.tmp/one-work/2026-12-27/megacook/`.

- [x] The design is reconsidered with Opus 5.6 seats and the owner's words of 2026-12-27. ^pr7f6x3k
- [ ] Bring the request-list counting rule onto main as a new branch from `fix/request-stages-2-c298` (three revisions, head 8b87ba2c87e3; the old branch stays). "It lands on its own" (orchestrator, mail 8840ab0d, which holds the rules to check; owner ask `^djc8xmrp`). It waits because it conflicts with main in nine files; it starts again when f952511a6b04, b156d638bbe2 and 99409a1312f7 are on main. Once it is live: the totals before and after ^rqcntw8k

- [x] Repair the stale Questions page for 8f99xdm8. On main the fleet test answered-asks.system.test.ts failed in bd1b5c97aa06e375 and passed in 2fe4970c48ac91ee at desktop and phone widths. ^qst4rfsh
- [x] Show “No date” for undated answers in 8f99xdm8. The Questions scene failed in e90bb2b285dbce03 and passed in 3dbde768de51472f. Desktop and phone passed in c14489a78bc77887. ^qst4date

## Every overlap

WS is `plugins/workstream/src`, BL is `plugins/backlog/src`.

| What | In workstream | In backlog | What happens to it |
| --- | --- | --- | --- |
| Title, kind and path of linked work | copied beside each thread link, `WS/store.ts:17` | links have types, `BL/contracts.ts:54-66` | delete the copy, read it from the work file |
| Thread links | `workstream.link`, same table | the item's links | each keeps links for its own records |
| Start a thread | `WS/plugin.ts:1723` | `BL/contracts.ts:622` | each keeps its own; the shared steps move to one helper |
| Order | `WS/plugin.ts:2005` moves a line in a file | `BL/contracts.ts:478` | stay apart, the storage differs |
| Capture | asks, `WS/plugin.ts:1800` | items, `BL/contracts.ts:412` | stay apart: an ask is a person's words, an item is work |
| Duplicates | `asks.merge`, `WS/plugin.ts:2130` | triage, `BL/contracts.ts:462` | stay apart |
| History | `WS/history.ts:134` | `BL/store.ts:35` | stay apart, the row opens the right one |
| Tracker sync | `WS/plugin.ts:364,861` | `BL/contracts.ts:777,813,826` | already one engine (`packages/outside-sync`), two sets of tables |
| Tracker links | `WS/markdown.ts:38` | `BL/contracts.ts:78` | one parser in the shared package |
| Landing queue position | worked out again, `WS/plugin.ts:1436-1487` | none | should come from the landing queue's own operation |
| Questions | decisions on asks, `WS/plugin.ts:2035` | none | stays; waiting questions are read, not copied (`:1511`) |
| Stage, stale and needs-you rules | `WS/board.ts`, `WS/stale.ts`, `WS/ui/work.ts:374` | columns, `BL/settings.ts:9-16` | rules stay with their source, which reports a shared state |
| "Plan" | a file, `WS/contracts.ts:720` | none | not a plan run; see point 2 for the owner |
| Goals and tasks | no copy found | | |
