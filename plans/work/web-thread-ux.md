# Web thread UX: DSH parity (2026-12-02)

Owner ask (2026-12-02, verbatim intent in the thread brief): the web thread looks and works like DSH's (dshfiles) thread,
same style, layout and placement, on notrecode's golden rules (every region a slot, every action a typed command readable
as data, thin view, phone 390 px). One owner (the `agent-web-ux` workspace), one design, landed in vertical slices that
each make the thread visibly better. Frontend UI tests that block the refactor may be deleted (named in the commit
body); golden-rule checks that are not UI snapshots (no node imports, budgets, lint, tokens) still apply.

Reference: DSH core `@deepseek-ai/dsh-client-ui-{conversation,chat,model-selection,attachment,input-trigger,reference,
jobs,plan,goal,schedule}` 0.2.2-rc.2 and the dshfiles forks `rich-composer`, `chat`, `jujutsu`, `ai-accounts`,
`frame-layout` (read for layout and feature lists, not copied). Owner screenshots: DSH composer, context ring + popover;
notrecode's chip/context top-left, preset select, Branches popover, "Wake me when…" popover.

## Feature map

Status: `✓` done here, `◐` partial, `○` not started. Slice = the vertical slice that delivers it (§Slices).

| DSH feature (placement)                                                                 | notrecode before this plan                                              | Plan                                                                                                   | Slice |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----- |
| Composer card: attachment rail → growing editor → one control row inside the card        | one-row pill: attach · textarea · send                                | card anatomy, region `thread.composer.bar` (start/end items) inside the card                            | 1     |
| `+` (attach / commands) at the row's start                                               | paperclip button left of the field                                    | `+` opens the file picker (commands menu later)                                                        | 1     |
| Model seat "model · effort ⌄" beside Send, two-level menu (Model ›, Effort ›)              | model chip top-left of the header; picker anchored to the header       | chip in the bar, picker anchored to the composer, effort row (low/medium/high/provider default)        | 1     |
| Context ring beside Send, popover "N% of context used", ~used / window, legend, compacts in | `5.9%` readout top-left; sheet under the header                       | ring only in the bar; popover above it with the bar, sections and "Compacts in ~N"                     | 1     |
| Header: title/breadcrumbs · actions slot · utilities · ⋯                                   | chip, context, budget, goal, preset select, Branches, Wake, search icon | drop chip, context, Branches, Wake, search icon; preset select moves into the bar's agent menu        | 1     |
| Plan mode chip in the bar                                                                | "Plan" ghost button above the composer                                | Plan toggle in the bar's start group                                                                   | 1     |
| Primary button modes send / steer / queue / stop                                         | Send / Steer / Stop seat + lightning "now"                             | kept; one round seat                                                                                   | 1     |
| "Share as draft" on every message                                                        | hover action on each message                                          | removed from messages (drafts plugin keeps its own panel)                                              | 1     |
| Working placeholder "Working for 12s" with shimmer while waiting                         | nothing until the first token                                         | live row under the last message from send to first event, ticking clock                                | 2     |
| Thinking row collapsed, step titles                                                      | reasoning not drawn                                                   | collapsed reasoning row with shimmer preview                                                           | 2     |
| Finished turn folds its tool rows under "Worked for 1m 12s"                               | every tool row drawn open-able, one per call                          | fold by default (setting `web.thread.toolCalls`: folded or open); failures stay outside                 | 2     |
| Message actions: copy, clock, fork on hover (always on the last turn)                     | none (Share as draft only)                                            | copy + time on hover, fork later                                                                       | 3     |
| Time dividers (new day, >30 min quiet), "Since you left" divider + recap                  | "Model x" divider only                                                | dividers from message timestamps; since-you-left from the last-seen seq                                 | 3     |
| Turn rail / minimap on the right edge, back-to-bottom                                     | none                                                                  | rail of marks per user turn, hidden under 900 px pane width; back-to-bottom button                     | 3     |
| Meter line under the card: In the project · N ahead of base · turns · steps · tokens · cache hit · cost | usage only in the Usage panel                               | `thread.composer.dock` region: location (workspaces), activity, usage, cost items                      | 4     |
| Input dock above the card: todos (0), goal (10), queue (20), live jobs, subagents          | goal chip in header, plan chip in header actions, steers inline        | `thread.composer.dock-above` region; todos, goal, queued steers, processes, delegations as items        | 5     |
| Reminders per thread (header utilities, task card)                                        | "Wake me when…" popover in the header                                 | a Reminders item in the thread menu opening a reminders part (list, add, cancel)                       | 5     |
| Empty state: hero composer; missing config = one specific state + one action               | "Finish setup on the host: notre setup" or a 15-step card               | one line naming what is missing (from `onboarding.status`) and its one action, inside the hero         | 6     |
| Branch / fork from a message                                                             | Branches popover mixing runtimes and threads                          | removed in 1; per-message Fork later (deferred)                                                         | —     |

## Slices

Each slice lands as `web-ux-<n>-<slug>`, with desktop + phone screenshots in `apps/web/artifacts/web-thread-ux/`.

1. **Composer** (`web-ux-1-composer`): the card; region `thread.composer.bar` with core items `core:attach`,
   `core:plan`, `core:agent` (preset), `core:model`, `core:context`, `core:send`; the picker anchors to the composer and
   gains an effort row (`agent.run { reasoningEffort }`, per thread choice like the model); header loses chip, context,
   branches, wake, commands; messages lose Share as draft. Commands: existing `page.picker.*`, `page.composer.*`.
2. **Working state** (`web-ux-2-working`): placeholder row, reasoning row, folded tool calls.
3. **Message chrome** (`web-ux-3-chrome`): copy, time, dividers, since-you-left, rail, back-to-bottom.
4. **Meter line** (`web-ux-4-meter`): region `thread.composer.dock`; location from `workspaces.*`, stats from
   `usage.report`.
5. **Dock above** (`web-ux-5-dock`): todos, goal, queue, jobs, subagents; the reminders part.
6. **Setup state** (`web-ux-6-setup`): the specific missing-thing line.

## Decisions

| #   | Decision                                                                                                                      | Status    |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | --------- |
| 1   | The composer's control row is a slot region drawn by the thread panel, not inside the Composer component: plugins fill it.    | `DECIDED` |
| 2   | Effort is a per-thread client choice sent as `agent.run { reasoningEffort }`, beside the model choice; unset sends none.       | `DECIDED` |
| 3   | Branches popover and per-thread wake popover leave the header; branching returns as a per-message Fork (deferred, plans/31). | `DECIDED` |
| 4   | The search icon in the header goes: ⌘K and `/` in the composer open the palette.                                              | `DECIDED` |
| 5   | The page dialog is an alert dialog only for a destructive question (a danger choice): a press outside asks nothing. Any other question is a plain dialog that a press outside or Escape dismisses as Cancel (lead, 2026-12-03, as DSH). | `DECIDED` |
| 6   | `/` in the composer is DSH's slash menu on the card: a draft starting with `/` lists the skills and a pick writes `/<name> `, which loads the skill into the turn. ⌘K stays the command list; this supersedes QA 2026-11-28 item 7 (`/` opened the palette). | `DECIDED` |
| 7   | While a turn runs, Enter queues the draft for after it, Alt+Enter steers the turn at its next step and Mod+Enter interrupts and sends now; the seat is Queue (DSH's default). Made by the lead without the owner (asleep), as DSH would. | `DECIDED` |
| 8   | `/` stays the skills menu on the card and ⌘K the command list (DSH splits them the same way); kept without the owner's answer. | `DECIDED` |
| 9   | Done (thread list) clears when anyone else posts, the agent included: a thread with news is not done (DSH's "Mark done when idle" is a separate opt-in). | `DECIDED` |
| 10  | Rich references (owner 2026-12-18, council Opus 7/10 and Astra 8/10 after ask-rephrased and replicate-best): an id links only when written with its kind (`land:`, `thread:`, `commit:`, `jj:`, `ask:`) or in a shape that is its own kind (`ask00003`, `^nvcqa71p`, `trg_…`); a bare number never links. The chip keeps the id as written (GitHub `#123`, Linear `ENG-42`), the hover card holds the title and state, a click opens the owning panel, and an id nothing answers stays text. Ids inside fenced code stay code. | `DECIDED` |
| 11 | Only a press opens or closes a strip above the composer (owner, 2026-12-23: the subagents panel "keeps re-opening/closing"). `StripFold` (`@notrecode/web-plugin/strip-fold`) keeps it per strip, tab and thread, so two tabs on one thread fold apart: kept in this browser. How an untouched strip starts: row 12. | `DECIDED` |
| 12 | A strip above the composer is open or closed as the person left it, nothing else (owner, 2026-12-24: "it should just be closed if i closed it and opened if i opened it its rly that simple"). Before any press it starts as a constant says, never by what it lists: the subagents, Working, goal and automations strips closed, the queue open. The choice is the thread's: it holds over new turns, reloads, server restarts and a new tab. A running turn's subagent list keeps its one-line header from the first subagent until the turn ends, so a wake no longer brings it back. Replaces the owner's rule of 2026-12-11 (the line left once all had succeeded) and the state-dependent start of 2026-12-23. | `DECIDED` |

## Progress

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| 1     | ◐     | `web-ux-1-composer` | Card, regions `thread.composer.start`/`.end`, picker above the card with the effort row (`page.models.effort`), ring + popover, header stripped, preset in the row, Share as draft / Branches / Wake removed. Phone: the start group scrolls under the end group (a thread sheet like DSH's is open). |

Tests deleted in slice 1 (they tested removed surfaces): `thread-branches.{effect,system}`, `wake-menu{,-fire}.system`,
`wake-menu.effect`, `palette-budget-wake.system`, `thread-context.{effect,system}` (the old header meter and sheet).

| 2     | ◐     | `web-ux-2-working` | Working line with a ticking clock and the newest thinking line, a reopened active run counts as working (Stop shows), posted reasoning as a closed Thought row, a finished turn's settled tool calls folded under "Worked for … · N tool calls" (failed and waiting calls stay out; `page.timeline.tool.toggle` opens a fold). Missing: the `web.thread.toolCalls` setting (folded is the only mode). |

| 3     | ◐     | `web-ux-3-chrome` | Time dividers (first message, a new day, 30 quiet minutes) that pages do not count, a message's time and Copy (typed `CopyMessage` command) on hover and always on the newest answer and on touch, the turn rail (`thread.rail` region, lazy `TurnRail`, hidden in a narrow pane), back-to-bottom while scrolled up. Missing: "since you left" needs a durable last-seen read per person (an operation), and per-message Fork. |

| 4     | ◐     | `web-ux-4-meter` | Meter line under the card (`thread.composer.meter` region, lazy `MeterLine`): "In the project · <name>" or "Own workspace <name> · N ahead of <base>" from `workspaces.status`/`threads.get`, then turns (`runs.list`), steps, tokens, cache hit and cost (`usage.report`), re-read after each finished turn; a phone keeps the figures and drops the place. Missing: tokens per second, the session-stats dialog, "N behind". |

| 5     | ◐     | `web-ux-5-dock` | `thread.composer.dock` region above the card: the plan's pinned step (agent-plan moved its slot there, before the goal), the goal (out of the header), live work ("1 job running", "2 subagents working", each opening its panel, from `processes.list` and `agent.children`), and the reminders part (armed wakes from `triggers.list` with Cancel; set with `page.thread.remind`, "Remind me in 30 minutes"). Missing: a queue of messages waiting for the turn (notrecode posts a steer at once), and setting a reminder from the part itself. Found: `notre wake <prefix>` stores the prefix, not the thread id, so the web never lists it. |

| 6     | ◐     | `web-ux-6-setup` | A page reached from another machine names the first required setup step the host has not done (title, why, the host command) instead of "Finish setup on the host: notre setup"; only optional steps left draws nothing. Lazy `SetupNotice`. Missing: a screenshot (the scratch instance is loopback, so it draws the local card). |

| 7     | ◐     | `web-ux-8-dialog` | Fleet order U6 folded in: one page dialog host (`shell/page-dialog.ts`, the U2 `@notrecode/ui-control/dialog` host), drawn by the lazy `PageDialogView` (an alert dialog; a bottom sheet with 44 px answers on a phone; caret on Cancel), listed as overlay `dialog` with its id and choices as snapshot rows, answered by `page.dialog.answer` (a person) and `page.dialog.choose` (an agent, refused with `authority` on a person's question). Thread purge asks through it. |
| 8     | ✓     | `l-subagents` | DECIDED (subagents round 4, 2026-12-10): `thread.composer.working`, a slot on the Working row's own line, drawn only while a turn runs, with no core item; its input is `threadId` and the running turn's `runId`. delegation draws "· 3 subagents, 1 running ↗" there (`delegation.working`), so the dock has one running line, and its own dock line (`delegation.rows`) stays quiet until the delegating turn is over. The row's "Open in Runs" stays between its clock and the slot's items (lead, 2026-12-10). Budget: initial 358 100 (358 089 measured). |
| 9     | ✓     | `l-subagents` | DECIDED (subagents round 5, 2026-12-10; start order superseded by row 13): a turn's subagent rows keep their start order (running and failed rows are marked by a bar, accent or danger, never moved); a failed row's line 1 is a verdict from its error's tag or its run's end (`ChildOutcome.verdict`: ModelError → "Failed · the model rejected the request", a timeout → "Timed out", cancelled → "Cancelled", else "Failed"), the raw error only in the opened row. The task line reads at the row's size (13 px) instead of a human title before the slug: a title from the task's first clause would repeat line 2. The Subagents context card stays out of a phone's strip (`strip: false`), the composer stack says the count; on the Working line, Open in Runs drops its arrow while an item is there and hides on a phone. Budget unchanged: initial 358 085 measured against 358 100. |
| 10    | ✓     | `l-subagents` | DECIDED (subagents round 6, 2026-12-10): a turn's subagent row is titled by its task (medium weight, one line on a pointer, two on a phone, whole once open) with its slug as a quiet mono tag after it and the duration on line 1; line 2 is its outcome, a failure's verdict in red, kept when the row opens, the raw error a muted mono detail below. Chevrons point down to open in place and up to fold; ↗ only navigates. The summary reads "3 subagents · 1 failed · 1 running · 1 finished" (failed first). The context column's Subagents card has no count or delta (`ContextCard.summary` is optional now): a link to every subagent while one works; a phone's strip names no card that says nothing. "Subagents reported back" is a 44 px filled target on touch (358 × 44 measured at 390 px). A thread's header state is its own latest turn (`runControl.state`); round 5's "Failed" was the scripted fixture running out of steps for the woken turn, which completes on retry with the same failed child in its report. |
| 11    | ✓     | `l-subagents` | DECIDED (subagents round 7, 2026-12-10): a running row's line 2 says "Running · <its newest tool call>" (`TurnChild.current`, one 20-message read per running notrecode child; a CLI subagent says "Running"); the composer and Working-line link is a plain "3 subagents ↗" with no spinner or running count; `catchUp.recap` carries the newest turn's `runId` and `subagentsRunning`, so its bar reads "done · 1 subagent still running"; a phone row puts the slug tag and duration on line 2; the summary says "succeeded"; the header is 44 px on touch. |
| 12    | ✓     | `l-subagents` | DECIDED (subagents round 8, 2026-12-10): the right-rail Subagents context card is removed: it showed only while a subagent ran and repeated the turn's list. A failed row offers Retry (`runs.retry`) before Open thread, disabled with its reason when the run is cancelled, gone or a CLI subagent's. The composer's "3 subagents ↗" link hides while that turn's list is on screen. A running row names its step through the tool's declared ToolView ("Running · Run sleep 30", not `shell.run`); a phone row gives the outcome its own line, slug and time on a muted last line. |
| 13    | ◐     | `l-x1-subagents` | DECIDED (x1 council r1, lead 2026-12-11): a turn's subagent rows group by state under a quiet heading each, Failed, Running, then Succeeded, each group in start order (Claude Code's agents list); one state draws no heading, the header's counts already name it. Reason: both r1 seats scored the state-grouped list 9 against 7 for start order with bars; a row moves once, when its state changes. A failed Claude Code subagent's row reads "Failed · <the words its CLI reported>"; a one-line answer the outcome line reads whole is not repeated in the opened row; one row draws no header total; a phone keeps the duration on the task's line and the slug in the row's label only. |
| 14    | ✓     | `l-list-subagents` | DECIDED (owner, 2026-12-17, asked before): an opened thread-list row never draws all its subagent threads. It draws `web.subagentsShown` (default 8), running and waiting ones first, then the most recently active; a Show more row under them adds `web.subagentsMore` (default 20) and can be pressed again. The page comes from `threads.list` with `parent` (keyset, newest first), read when the row opens and again by Show more's cursor, so only what is drawn is fetched; folding drops the page. Borrowed from the turn's own subagent pager (`row-subagents`) and Linear's sub-issue list. |

Subagents visual council (`replicate-best`, 2026-12-10): rounds 1–8 on one scripted scratch fixture, light theme, 1280 and 390 px; final median 8.1 (round 8). Captures and seat verdicts per round in `~/resume/subagents/` (`r2/` … `r8/`, round 1 at the top); the committed pair is in `plugins/delegation/artifacts/turn-subagents/`.

Fleet orders handed to this plan (lead, 2026-12-02), from `next-twenty-u14.md`:

| Order | Decision | Why |
| ----- | -------- | --- |
| U6 page dialog host | folded, slice 7 | DSH asks every confirm in one dialog; it replaces the in-place confirm rows and the popovers slice 1 removed. |
| U7 island confirms (plugin manager, MCP servers, skills, memory, invites, team) | done, slice 8 | The same confirm UX everywhere; each island drops its own `role=alertdialog` row. |
| U8 plugin modules and frames ask the page dialog | done, slice 9 | Golden rule 1: a plugin's question uses the page's dialog, not a DOM of its own (policies first). |
| U10 built-in Settings sections as core slot items | deferred (plans/31) | Shell-region conformance, not the thread: it does not change what a person sees in a thread, so it waits for the next regions batch. |

| 8     | ◐     | `web-ux-9-confirms` | U7: plugin manager (pack remove, revert, plugin remove), MCP server remove, skill remove, memory forget, invite revoke and team member remove ask the page dialog (`Ask*` Commands over `shell/ask-person.ts`); their in-row `role=alertdialog` rows, `confirming`/`pending` fields and styles are gone. Left as they are (U7's trap): harnesses, backlog, budgets, portals, checkpoints, triggers, workspaces, improve, approval mode, past sessions, prompts, space media and the palette's destructive checkbox. |

| 9     | ◐     | `web-ux-10-plugin-dialog` | U8: `PageDialog` and the host moved to `@notrecode/web-plugin/dialog` (with `askPerson` in `/ask-person`), so a plugin's island asks like the page's own; a `Module` gets `api.dialog.ask`/`confirm` and a `Frame` sends `notre.ask` and reads `notre.answer`, both asked in the entry's plugin name (`registerContributions({ dialogs })`, `DialogUnavailable` without one). The policies island's rule removal asks through it. Missing: a screenshot of a frame's question (the frame fixtures ask nothing yet). |

Owner review 2026-12-03 (DSH screenshots): three more slices.

| Slice | What | Decision |
| ----- | ---- | -------- |
| 10 | One fold per finished turn: everything between the person's message and the answer (tool calls, failed ones too, thoughts, interim prose, notices) under "Worked for … · N steps", the answer below it; each tool row inside still opens on its own. | DECIDED: plugin cards (a question, a checks receipt) stay outside, as before. |
| 11 | A width handle on the thread column's edge (DSH's `widthHandle`): drag wider or narrower, double-click resets; per panel, remembered for the next panel. | DECIDED |
| 12 | Tool rows drawn by plugins: a `ToolView` contribution names a tool's label, icon, the input field its head shows and the result fields its meta shows, as data (the head draws with no chunk), and an optional body component (Read: lines with numbers, Edit: a diff, Bash: command and output, Grep: matches, images: a thumbnail). The core tools are contributed by their own plugins; a tool nobody describes gets the generic row. | DECIDED: PRINCIPLES 11 and golden rule 1 already require it; the timeline's own `Format.toolLabel` + JSON was the special case. |

| 10    | ◐     | `web-ux-11-fold`  | A finished turn's tool calls (failed ones counted), thoughts and interim text fold above its answer; notices and plugin cards stay out. |
| 11    | ◐     | `web-ux-12-width` | The column's width handle (lazy `ColumnHandle`): drag, arrows, double-click or Home; per panel; `page.thread.width`. |
| 12    | ◐     | `web-ux-13-tool-views` | `ToolView` (a `UiContribution` variant, data only) and the `timeline.tool.body:<tool>` slot; the UI contribution contract moved to `@notrecode/runtime-contracts/ui` (tools-core could not depend on the layout: docklayout → mcp → tools-core); tools-core contributes its nine tools' views; the timeline redraws when plugin UI registers. Missing: bodies (Read's numbered lines, Edit's diff, Run's output, Grep's matches, image thumbnails), icons, and the other plugins' views (goals, skills, delegation, questions, memory, artifacts). |

| 13    | ◐     | `web-ux-14-tool-bodies` | tools-core's `ui/tool-body` island fills `timeline.tool.body:<tool>` for eight tools: a read's numbered lines, an edit, write or patch as a diff, a command with stdout, stderr and exit, a search's matches by file, a glob's paths; a failed or undecodable call shows its text. The page passes the call as the slot's params (`tool`, `input`, `output`, `isError`); the island decodes them with the tool's own contract. Found on the way: a slot island providing its Commands with the default (shared) `Component.provide` read the first instance's params for every row; the body and the checks card now provide theirs `{ local: true }`. Missing: icons, image thumbnails, the other plugins' views. |

| 14    | ◐     | `web-ux-16-queue` | DSH's queue: `agent.queue.{list,add,remove,send}` in agent-loop (SQLite rows until sent; a `runs.watch` follower sends the first queued message when the thread's turn completes, by steering the finished turn so the next one starts; every send claims its row first). The composer queues with Alt+Enter or the clock button while a turn runs (`page.composer.queue`); the dock's lazy `Queue` part lists them with Send now and Remove. A failed or stopped turn sends nothing. Missing: reorder, edit, attachments in a queued message; Enter still steers (owner question). |

| 15    | ◐     | `web-ux-18-plan-row` | Todos/plans at DSH parity: agent-plan's dock item is a full-width row ("Step 2 of 4 · step · time", a drawn disclosure mark) whose steps open in place and push the card down, instead of a pill whose list floated over the composer; the dock stretches its items. With slice 17 (islands read their own params) the row reads the created thread instead of "Plan unavailable — retry". |

| 16    | ◐     | `web-ux-19-live-work` | Background jobs and subagents at DSH parity: the dock's live line is one row per kind that opens in place, each job with its command, how long it has run and Stop (`processes.stop`), each subagent with its state, Open (its own thread in a tab) and Stop (`agent.interrupt`); Stop asks the page dialog. Missing: a browser shot of a real job (no CLI path sets a job's thread; the scene test covers the rows). |

| 17    | ◐     | `web-ux-20-minimap` | Rail/minimap at DSH parity: the turn in view is marked while the transcript scrolls (read per frame from the scroll box, column-reverse aware), hovering or focusing the rail opens the list of the person's messages with the one in view highlighted, and a press scrolls that message to the top, where it becomes the turn in view. A turn that called no tool draws no footer (no lone "4s"). |

| 18    | ◐     | `web-ux-21-automations` | The thread automations part (was "reminders"): every trigger armed for the thread, reminders and recurring prompts alike, with how often it fired, Run now (`triggers.fire`) and Cancel; "+ Remind" arms another wake-up (30 minutes, 2 hours, tomorrow) through the panel's `page.thread.remind` message. A thread with none sets its first from the palette or `notre wake` (the part draws nothing empty). |

| 19    | ◐     | `web-ux-22-plugin-tool-views` | The most used plugin tools describe their own rows: Plan (`todos.write`, its step count and label), Ask (`questions.ask`), Delegate (`agent.delegate`, its task count), Remember and Recall (`memory.note`, `memory.search`). |

## Parity review (2026-12-03)

Every row of the feature map, after slices 1–19. `✓` at DSH parity; `DEFERRED` with its reason (also in
[plans/31-deferred.md](../31-deferred.md#web-thread-ux-dsh-parity)).

| Feature map row | Verdict | Where / why |
| --------------- | ------- | ----------- |
| Composer card | ✓ | slice 1 |
| `+` at the row's start | ✓ attach; `DEFERRED` its commands menu | `/` on an empty composer and ⌘K already open the commands; a second entry in `+` waits for a composer menu that also holds Send later. |
| Model seat with effort | ✓ | slice 1 |
| Context ring and popover | ✓ | slice 1 |
| Header: title · actions · utilities | ✓ | slice 1 (Fork deferred, plans/31) |
| Plan mode chip in the bar | ✓ | slice 1 |
| Primary button send / steer / queue / stop | ✓ | slices 1 and 14 (Alt+Enter or the clock button queues; Enter steers until the owner picks the default) |
| Share as draft removed | ✓ | slice 1 |
| Working placeholder | ✓ | slice 2 |
| Thinking row | ✓ | slices 2 and 10 |
| Finished turn folds | ✓ | slice 10, and slice 21: `web.toolCalls` (`folded` by default, or `open`) in the web built-in's settings; every open page follows a change made through the server (Settings, an agent). |
| Message actions | ✓ copy, time; `DEFERRED` Fork | slice 3; Fork per message is in plans/31. |
| Time dividers, since you left | ✓ dividers and the line; `DEFERRED` the recap | slices 3 and 22. The recap spends a model call per return. |
| Turn rail / minimap, back to bottom | ✓ | slices 3 and 17 |
| Meter line | ✓ | slice 4 |
| Dock: todos, goal, queue, jobs, subagents | ✓ | slices 5, 14, 15, 16 |
| Reminders / automations | ✓ | slices 5 and 18 |
| Setup state | ✓ | slice 6 |
| Branch / fork from a message | `DEFERRED` | plans/31 (existing row) |
| Owner review: fold every detail | ✓ | slice 10 |
| Owner review: width handle | ✓ | slice 11 |
| Owner review: tool rows by their plugin | ✓; `DEFERRED` icons, image thumbnails, the long tail of plugin tools | slices 12, 13, 19. Icons wait for file, terminal and diff masks in the design preset; a thumbnail waits for a tool that returns an image (none of tools-core does); every other plugin adds its `ToolView` next to its tools, as the core ones did. |
| Dialogs (U6–U8) | ✓ | slices 7–9 |

Owner question kept open: Enter queues while a turn runs (DSH's default, steer on Alt+Enter) or steers (today).

| 20    | ◐     | `web-ux-25-dialog-split` | Lead decision: only a destructive question is an alert dialog; any other is a plain dialog a press outside or Escape dismisses. |
| 21    | ◐     | `web-ux-26-toolcalls` | `web.toolCalls: folded \| open`: a finished turn's work starts open when set, and the fold's toggle closes it; the thread view reads it with `config.get` and follows `config.changes` (writes through the server; a CLI process's write applies on the next load, as the theme). |

Lead's order (2026-12-03): thread items first (since you left, @ and / menus in the card, an image gallery for attachments, a phone sheet for the composer pickers), then the remaining in-row confirms (backlog, budgets, checkpoints, triggers, workspaces, portals); then the owner's DSH thread list and the status bar (brief.md, "Owner, 2026-12-03 00:30").

| 22    | ◐     | `web-ux-27-since` | "Since you left": the threads plugin keeps each reader's place (`threads.seen`, `threads.see`, forward only, the caller's own; table `thread_seen`); the thread view reads it once per opened thread and draws an accent line above the first message someone else posted after it, and reports the newest message it shows while the page is in view (a hidden tab reads nothing; coming back reports). |

| 23    | ◐     | `web-ux-28-slash` | The `@` and `/` menus sit on the composer card, as wide as it, and follow it when the page above moves. `/name` loads a skill: the skills plugin supplies each skill a person invoked in the thread as a `skill-loaded` runtime context entry (`agent.context.inject`, selected by id: no cycle; `slash: false` turns it off). The island reads a draft typed before its chunk loaded. |

| 24    | ◐     | `web-ux-29-gallery` | The image gallery: a sent image's thumbnail opens it at full size in a plain dialog; ← → and the side buttons walk the thread's images in the order they were sent, "2 of 5 · name", Close, Escape or a press outside shut it; `page.thread.image.{open,step,close}` and an `items.gallery` snapshot row. Found: two separate pastes can reach the message in either order (each file is read on its own); the test pastes both in one event. |

| 25    | ◐     | `web-ux-picker-sheet` | On a phone the composer's agent, model and effort picker is a bottom sheet (DSH): the whole width on the bottom edge over a dimmed page, rounded top, room for the home bar, a head with its name and a 44 px Close (the same close Escape sends); rows and efforts stay 44 px. A touch screen does not focus the search on open. Desktop popover unchanged; every pick and close is still the picker's page command. Proof: popovers.system (390 px touch and desktop). |

The lead's thread list is done: every row of the parity review is at DSH parity or deferred with its reason (plans/31), and the in-row confirms below ask the page dialog.

The owner's thread list and status bar follow below (Thread list section) and in plans/work/thread-list.md.

## In-row confirms → page dialog (confirms lane, 2026-12-03)

Every yes/no a panel drew in its own row now asks the page dialog through an Ask Command (`askPerson` over
`PageDialog`) whose answer is the message the island already handled; the rows, their styles and their ids are deleted.
Alert (danger) when the answer ends or destroys something, plain otherwise (decision of slice 20).

| Batch | Islands | Landed |
| ----- | ------- | ------ |
| 1 | checkpoints (rewind), triggers (enable/disable), workspaces (integrate/remove), portals (close), backup (restore), budgets (resume), backlog (accept a waiting review) | `fee89f4c4` |
| 2 | self-improve Apply, past sessions Import, Sign out this device, approval mode's full access | `d3e31ecfc` stack |
| 3 | delegation Stop, leftovers Remove, integration queue Cancel | `d3e31ecfc` stack |
| 4 | prompt-stash Remove | `d3e31ecfc` stack |
| 5 | spaces Restore revision, Remove media | `d3e31ecfc` stack |
| 6 | project-checks Run again | `d3e31ecfc` stack |
| 7 | best-of Keep (discard the others), Cancel the attempts | `9c0cbe4c7` |
| 8 | harnesses Update, Update all, Update all machines | `9c0cbe4c7` |

Calls made (DSH's): a list in a question is plain-text lines in the dialog body (`pre-wrap`, ≤ 2000 characters; a longer
harness plan keeps its head and names the panel), so the dialog needs no list or quote variant. Left in the row, on
purpose: improve's Dismiss (a form: it stores the reason typed), portals' Extend (a picker of lifetimes, not a yes or
no), and workspace's pull request review (a review screen whose Confirm sends exactly the title and body shown, byte
for byte; a clamped plain-text body cannot promise that). mcp-servers and policies already asked the page dialog; pools
and compositions have no confirm.

## Thread list (owner, 2026-12-03 00:30; DSH screenshots r2-img2..8)

The rows below compare DSH's sidebar thread list with notrecode's after TL1–TL5 and SB1–SB3 (`plans/work/thread-list.md`).
Every fact is an operation the owning plugin answers; every action is a page command; DSH's call is taken where the owner
left it open ("not every menu item is required; improve where it makes sense").

| DSH feature (placement) | notrecode today | Plan | Slice |
| ----------------------- | ------------- | ---- | ----- |
| Search threads, full width, bordered field | ✓ grey filled field | Bordered field like DSH's | L4 |
| "All projects ▾" picker with search, All / No project / projects | ✓ searchable, projects the list has seen | Add "No project"; read the project list from the server (`threads.projects`), not the loaded pages | L3 |
| "All threads" filters button → popover: Presets with counts (All threads 1364, Working 2, Done 28), Board, Thread list settings, Sidebar settings | Three selects (sort, group by, show) and a Select threads button | One filters button beside the picker; the popover holds presets with server counts (All, Working, Unread, Done, Archived), sort and group as list settings, Select threads; the selects go. Board and Sidebar settings are the shell's own commands, listed when present | L2 |
| Sections Pinned / Active / Idle / Done / Archived with a count pill and a chevron, Idle and Done folded | ✓ sections, counts of the loaded page, plain count | Counts from the server (`threads.counts`, each plugin fills its part like the facts); count in a pill | L2, L4 |
| Row line 1: state glyph (spinner while working, ✓ done, ✕ failed), title, "N notified", age | ✓ (pulse instead of a spinner: DESIGN allows the pulse loop only) | Done rows' title muted, as DSH | L4 |
| Row line 2: project avatar, live activity ("Running timeout 900…", "Thinking", "Using wait agent"), workspace branch icon, "· 1 job", "2 subagents ⌄" | ✓ avatar, activity, jobs, subagents (counts only) | Host (🖥 machine) on idle rows; the workspace icon when the thread runs in its own workspace; "N subagents ⌄" expands the children under the row | L3 |
| Subagent threads nested under their parent; "Parent thread unavailable: 6065bf1e (9) — 9 finished" groups orphans in Archived | Child threads listed as top-level rows | `threads.facts` carries the parent (`threads.link`); children nest under the parent's expand, orphans group by missing parent with an Archive-all | L3 |
| "Empty drafts (4)" group with Archive all | Empty threads are ordinary rows | Threads with no message group at the end, folded, with Archive all | L3 |
| Current row outlined (border), not filled | Filled `bg-active` | Outline the current row | L4 |
| Hover: Done (circle-check icon, tooltip) and "…" | ✓ ✓/↺ glyph and ⋯ | Icon buttons with tooltips | L1 |
| Menu as a floating popover by "…" or right-click, icons and key hints: Unpin P, Done E, Snooze H, Rename, Show in thread panel, Copy thread link, Open in ›, Copy ›, More › | Inline menu that pushes the rows down, text only; snooze as two items | Floating menu (right-click too), icons, key hints that work on the focused row (P, E, H, U), Snooze › submenu, More › submenu | L1 |
| More ›: @Mention thread, Follow-up in a new thread, Mute ›, Mark unread U, Notify when finished ›, Mark done when idle ›, Move to group ›, Referenced by ›, Export…, Archive | Mark unread, Fork, Archive, Purge (archived) | More ›: @Mention thread (writes the thread token into the composer), Fork ("Follow-up in a new thread" is a fork with the last answer quoted: Fork is notrecode's), Mark unread, Export… (`threads.export`), Archive | L1 |
| Open in ›, Copy › (id, title, markdown) | Open to the side | Open in › = this panel / a new tab (Open to the side); Copy › = link, id, title | L1 |
| Mute, Notify when finished, Mark done when idle, Move to group, Referenced by | — | `DEFERRED` (plans/31): Mute and notify need inbox per-thread rules; mark-done-when-idle needs a server trigger on turn end; groups are a new concept; referenced-by needs a backlink index | — |

Calls made (DSH's, the owner asleep):

1. The row menu is ui-kit's `Menu` (one for the list, each row's `⋯` its `MenuTrigger`), floating in the top layer; a right click opens it against the row's `⋯`. Main: Pin, Done, Snooze ›, Rename, Show in thread panel, Copy thread link, then More › (Mark unread, Fork, Archive). An archived row leads with its two real actions, Restore and Purge…, and offers no marks.
2. DSH's "Open in ›" and "Copy ›" fold into Show in thread panel and Copy thread link (notrecode opens a thread in this panel or a new one, and its link is the one thing worth copying). @Mention thread and Export… wait: the first needs the list to write into the focused composer (a page command), the second a download path for `threads.export`.
3. P, E, H and U act on the focused row, as DSH's keys do; H snoozes for an hour.

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| L1    | ◐     | `tl-l1-row-menu` | The floating row menu above, with icons and key hints; hover Done is a circle-check icon with its tooltip. `LoadThreadsPage` became a switch: a page read before an archive could land after it and draw the archived row again (`thread-list-archived` failed 2 runs in 6, then 8 of 8 passed). |
| L2    | ◐     | `tl-l2-filters` | DSH's \"All threads ▾\" beside the project picker: a popover (ui-kit `Menu`, radio items) with the presets and every thread's count (All, Working, Unread, Done, Archived; `threads.counts`, which agent-loop fills with Working), the order and the grouping, Select threads, and Reset. The three selects and the Select threads button go; selection mode is left from its own bar (Done). Section headers count every thread while the list shows all of them, never below the rows drawn. Board and Sidebar settings are not in it: the rail already holds both. |
| L3    | ◐     | `tl-l3-children` | A subagent's thread sits under its parent (the row's ⌄ opens it, one step in, `threads.facts.parent` from `threads.link`); one whose parent is not on the list (archived, or an older page) groups as \"Parent thread 6065bf1e\"; threads nothing was sent in group as \"Empty drafts\" (not a pinned or done one); both groups fold and have Archive all (the batch archive, its Undo). The row's second line names the fleet worker its last turn ran on (`facts.host`). The picker offers No project (`?project=none`; `threads.list` and `threads.counts` read `project: ''` as none). Idle counts only the rows it draws. Not done: the picker's projects come from the loaded pages, not a server list. |
| L4    | ◐     | `tl-l4-style` | DSH's look: the search a bordered field, section counts in pills, the open thread outlined instead of filled (its glyph and a failed row's tint stay readable), a done thread's title muted. The dead select styles go. |

| SB5   | ◐     | `sb-5-chip-menu` | The status bar's chip menu (plans/work/thread-list.md SB5): use for this thread, pin, move, hide, show hidden, short names. |

Parity review (2026-12-03, thread list and status bar): every row of the Thread list table above is landed (L1–L4, SB1–SB5) or deferred with its reason in plans/31. Left out on purpose: the filters popover's Board and Sidebar settings (the rail holds both), the row menu's Mute, Notify when finished, Mark done when idle, Move to group, Referenced by, @Mention and Export, the cards popover's provider tabs, usage history, refresh and add, the bar's total \"N threads working\", the project picker's server-side project list, and a row's workspace on its second line.

## Owner round 3 (2026-12-03, screenshots r3-img1..20, the owner's full text)

The owner's list, in his order ("the thread chat is quite nice!" leads it). Each row is one of his items, DSH's answer (screenshot), notrecode's state and the slice that owns it.

| #   | Owner's item | DSH (screenshot) | notrecode | Slice |
| --- | ------------ | ---------------- | ------- | ----- |
| 1   | A popover's text bleeds through it | opaque popovers (r3-img1) | the project picker's list draws over the rows, transparent | C6 |
| 2   | The account card popover is the wrong width; Vibe/Mistral quota missing | cards with API credit and "Vibe & Studio allowance 77%", resets (r3-img3) | narrow cards, "No quota reading yet" (r3-img2) | C5 |
| 3   | Enable account looked like a button and removed the chip | a switch; the chip shows a provider icon, the remaining % of the most limiting window and its reset, a hover card, then the cards | a styled button; disabling drops the chip; a native `title` tooltip | C5 |
| 4   | The Plan control's purpose is unclear | plan mode is a mode, out of the row until on (r3-img4/5) | a toggle and "Approve plan" | C1 ✓ |
| 5   | Native select in the composer; ban native selects | the tools popover per agent profile (r3-img6/7) | "Agent: default" select | C1 ✓ (popover), C8 (ban) |
| 6   | `+` opens the file input | a list of what plugins offer: commands, skills, attach… in sections (r3-img8..10) | C1 gave a two-entry menu | C2 |
| 7   | Model picker | the chip: provider icon, model, effort; the popover: search models or accounts, Select several, rows with icon, account badge and quota, a right pane (model, account, in use, reasoning effort Auto…Max, fallbacks) (r3-img11) | a plain list (r3-img12) | C3 |
| 8   | Queue vs steer configurable, queue by default, its send icon | the queue icon on Send while a turn runs (r3-img13) | Enter queues, Alt+Enter steers, not a setting | C4 |
| 9   | Turn rail and column edge not found | the minimap with a hover card, filter and arrows (r3-img14); a column edge | a rail from two turns, the edge only on wide panes | C7 |
| 10  | Skills are badly displayed | name and description rows (r3-img9/10) | r3-img15 | C2 |
| 11  | `@` styles | sections (Skills, Threads and files with the narrow hint, Backlog), icons, muted path and age, folders with › (r3-img16/17) | mono text, captions on second lines (r3-img18) | C2 |
| 12  | Image thumbnails | a scrolling strip of thumbnails, ‹ ›, click opens the gallery (r3-img19) | a file chip with a tiny preview (r3-img20) | C4 |
| 13  | "All threads" popover | opens to the right, outside the sidebar | opens below, inside it | C6 |
| 14  | A search popover (combobox) focuses its input | focus in the search on open | the project picker does not | C6 |
| 15  | A draft and its attachments survive a thread switch and a reload | kept per thread | lost | C4 |
| 16  | Done and More actions are coloured squares | icons | the icon masks do not paint on notre-live | C6 |
| 17  | The bottom bar is too tall | a thin bar | taller | C5 |
| 18  | "1 more · 0 running" in the bottom bar opens something invisible | — | the jobs item's popover | C5 |
| 19  | The panel menu (Split right, Split down…) lacks icons | icons per entry | text only | C6 |

Calls made (the owner asked for DSH's calls, no question form):

1. `+` opens a menu (ui-kit `Menu`): Attach files (the thread view's own file picker, `page.composer.pickfiles`) and Plan mode, a checkbox that is enabled once the thread exists.
2. Plan mode is not in the row until it is on; then a Plan chip (its × leaves) and a quiet Approve sit after the tools control. The black primary "Approve plan" goes.
3. The agent preset is DSH's tools control: a wrench and the preset's name ("All tools" with no preset), a warm dot when the thread changed it, and a popover with Switch to (each preset's tools, `@id`), All tools, Reset to the default, and "Applies from this thread's next request". It is an island of agent-presets (`src/ui/tools.ts`) in `thread.composer.start`, replacing the plain-JS `ui/preset-picker.js`.

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| C1    | ✓     | `r3-c1-composer-row` (`3043c8cd9`) | `+` menu (attach, plan), tools popover, plan chip, placeholder. |
| C2    | ◐     | `r3-c2-composer-menus` | DSH's slash menu: plugins contribute `ComposerCommand`s to `ui.contributions` (handle, title, line, icon, section, a page command or an operation on `{threadId}`): side-chat `/btw` (This thread), agent-loop `/plan` (`agent.mode` gains `toggle`) and `/compact`, threads `/archive`, reviews `/diffs`, mcp `/mcp-servers` (MCP servers); the page adds `/file` and `/model`. `/` lists This thread, Commands, MCP servers, then Skills; `+` opens the same menu for no draft (C1's two-entry menu goes). One-line rows: icon, name, muted `/handle` and line cut with an ellipsis. `@` heads threads and files together with the narrowing hint, a thread's project and age, a file's name then its folder. A command matches on its handle and title only. Not done: DSH's `/goal`, `/permission` and the rest of its command list; folders you can step into. |
| C3    | ◐     | `r3-c3-model-picker` | DSH's two panes: search models or accounts; rows with the maker's mark, the model, the account badge (its kind's dot and short name) and what is left of its tightest window, ✓ and ›; the details follow the row under the keys or the pointer (accounts with their quota left, In use, reasoning effort as a segmented Auto/Low/Med/High, and for a native model its `models.fallbacks` chain with Add fallback and ×, written as an installation setting). The chip draws the maker's mark. Maker colours are design tokens (`maker-*`). The effort levels are the selected model's own (2026-12-22). Not done: efforts above High for API-key models, Select several. |
| C4    | ◐     | `r3-c4-composer-keep` | `web.busyEnter` (`queue` by default, or `steer`): Enter does it while a turn runs, Alt+Enter the other, Mod+Enter interrupts; the seat shows DSH's list-plus queue icon (or the steer arrow) and stands alone on a desktop, its alternatives and Stop drawn only for a touch screen. A thread's draft and files are kept in this browser (`draft-store.ts`, per thread and `new`), restored when the thread opens and after a reload; the view keeps them as it draws, so `update` stays pure and replays are unchanged. The tray is DSH's strip: 64 px tiles in one row that scrolls, ‹ › while there is more, × on hover, a file's name on its tile, and an image's tile opens the gallery (pending images join the thread's). |
| C5    | ◐     | `r3-c5-statusbar` | Chips: provider mark (maker tokens), short name, a meter and DSH's remaining % (`QuotaSummary`, ported from DSH's `bindingWindow`: among spent windows the one that resets last, else the least left, ties to the sooner reset; `model` windows bind only without a plan window), reset, low tone at ≤15 %, red at the limit. Off accounts stay, dimmed and "off". Hover card on ui-kit `Tooltip` (every window, In use by this thread, working count). Cards on ui-kit `Popover` in the top layer, 360 px, with OFF / Limit-reached badges, window bars, extra usage, Updated and a real switch. Bar 25 px (touch keeps 44). The "N remote · N running" chip (server-clients) and the portals chip opened below the bar, off screen: both now open an opaque list above it; the clients chip names each session with its calls and an Open for a call's thread. Mistral's bucket reads "Vibe & Studio allowance". |
| C6    | ◐     | `r3-c6-list` | Root cause of the squares and the see-through picker: YumCSS writes its rules after Vite names the stylesheet, so the name never changed and browsers (immutable cache, service worker) kept an old sheet; the build now names the stylesheet after its final content (`apps/web/src/vite-config.ts`, `stylesheet-name.test.ts`). The project picker is ui-kit's `Combobox` with its search in the popup, focused on open (arrows, Enter, Escape back to the button; "All projects" is the value `all`). Popups stay hidden until placed. The filters popover opens right of the sidebar (`inline-end`, below on a phone). The pane menus draw a 16 px icon per entry. |
| C7    | ◐     | `r3-c7-rail` | DSH's minimap: a pill of marks, one per turn (a person's message and its answer), the turn in view long and dark, a turn that changed files darker; above it a filter (only the turns that changed files) and ↑, below it ↓, stepping from the turn in view. A mark's card, left of the rail, says what the turn did (Edited files, Ran commands, Used tools, Answered), the person's words in bold and two lines of the answer. The column edge shows a grip while the pointer is on the thread (`group` hover) and the whole edge on the handle. |
| C7c   | ✓     | `l-rail-whole-thread` | The rail covers the whole thread, not the loaded page (owner, 2026-12-22: "it doesnt seem to show everything thats available so i cant rly jump from 12h to 1h du matin easily"). It is built from `threads.turns`, one light row per turn (id, seq, time, label, what the answer did, failed, question) read through an operation instead of from the messages the page holds, and re-read when a message arrives, one read at a time and only from the newest turn it holds (a whole read per message wrote 317 MB of temporary tables each time and stopped the server on 2026-12-23), so a new turn appears without a reload. A thread of a few turns keeps a mark each; a longer one groups its turns into the finest time slot that fits 40 marks (`rail-buckets.ts`), days drawn as rules with the day, count and time range on the mark's card, hover, focus and touch alike, one Tab stop with ↑ ↓ Home End, and 44 px marks at 390 px. A phone keeps a 44 px gutter for those marks and shows the rail at the newest message too, which is where a reader wants the turn twelve hours back. A press on a turn the page has not loaded reads the page ending at it in one `messages.list` and lands on it, put in place at once rather than after a glide the mounting rows cancel (`call-reveal.ts`); `Back to the newest message` reads the newest page again. |
| C7d   | ✓     | `l-no-white-scroll` | A fast scroll on a busy machine never leaves the visible area empty (owner, 2026-12-22: "scrolling too fast still gives me a white screen"). Reproduced on a fleet host: a 120-message thread of tall turns, CPU slowed six times (`Emulation.setCPUThrottlingRate`), flung both ways 60 frames a way, nine points down the pane's centre line probed every frame — 23 of 97 frames drew something on one of the nine lines and nothing on the other eight (`cover=0.11`, 80 rows drawn at the edge): the reader was inside the height the timeline reserves for the page of older messages it has not read. That reservation now carries a placeholder of its own height, sticky and taking no pointer events (a quiet grid of three-bar rows, the shape Slack and Vercel draw), so the room is drawn while the read is on its way: 0 of 97 frames empty and 37 of them held by the placeholder alone, with `no-white-scroll.system.test.ts` keeping the count at zero. |
| C8    | ◐     | `r3-c8-no-native-select` | `SelectField` (`@notrecode/web-plugin/select-field`): ui-kit's Select drawn as the app's controls, its own open state, one `Changed` event, the trigger keeping the native select's id and label, anchored by that id, hidden until placed. Every native select (twenty, in fifteen files: Settings, backlog, budgets, onboarding, palette tool forms, profiles, traces, members, portals, goals, thread notifications, replay, the design gallery) now draws it; `no-native-select.test.ts` fails on any new one. Tests pick with `pickOption` (browser) or `childEmit(SelectField, …)` (scenes). Entry 49 400 / initial 339 500 B gz for the shared chunk's name in the preload map. |
| C9    | ✓     | `l-hot-status-item-2` | `notre serve --hot`'s indicator leaves the rail's foot and becomes one item of the status bar's own slot (`statusbar.items`, a core item declared as data, drawn with the plugins' chips): one glyph whose shape changes with the state and one word — a cut link and "Disconnected", a warning triangle and "Update failed" (until the next build lands, the rebuild's own 300 ms included), a refresh and "Updating" (only after 300 ms), a check and the change (`Web UI · 84 ms`, four seconds), a quiet bolt and "Live" — last on the bar with one max width, saying a plugin’s own name without its scope or `plugin-` (`integration-queue`) and cutting it itself (`integration-queue-lo…`) so the gap before the duration stays the same for a long name as for a short one, while the state and the duration stay whole, the card above the bar (when, change, file, result; on a failure its error with the file and line it names relative to the checkout and said once, Copy, and "The previous version is still running" only while the page sees the server), a press opening it and keeping one that focus or a hover rest opened, a second press and Escape and Tab out putting it away, failures announced politely (`role="status"`) with the recovery announced only when a change lands after one and successes not, 44 px at 390 px, and nothing at all while the server does not live-update. No spinning: the run guard keeps every mark still. |
| C2b   | ◐     | `r3-c2b-mention-sections` | DSH's `@` sections (item 11, r3-img16/17): Skills, Threads and files (threads, folders, files), Agents, Backlog, with the hint `@t: @f: @agent: @skill: @b:`. Mention kinds gain `skill` and `backlog`; the short prefixes narrow the list. A folder row carries › and a pick steps into it (`@file:<folder>/` lists its files and folders). The loop resolves only files, threads and agents; the skills plugin loads `@skill:<name>` as it loads `/name`, and the backlog plugin gives the turn a mentioned item (`mention` context entry), both through `agent.context.inject`. A section whose plugin is off is left out, not an error. |

**DECIDED (2026-12-11, C7 follow-up):** Keep the turn rail in its named region. Its filter has a one-press User messages lens plus All, Questions, Errors and File edits with counts, borrowing the dshfiles turn map. The scope is a typed page command and per-panel URL value. The stamps stay in their plugin slot; keyboard focus exposes the full date and the phone gets labeled controls.

Resume here: round 3 landed; round 4 below.

## Owner round 4 (2026-12-03, screenshots r4-img1..10, the owner's text in `r4-brief.md`)

The owner's text and screenshots are in `thread-410c9f/.tmp/owner-ux-2026-12-02/r4-brief.md` and `r4-img*.webp`. References are the dshfiles plugins in `~/dev/dshfiles/plugins/@dshfiles/` (`jujutsu`, `main-tabs`, `frame-layout`, `ui-styles`, `workbench`, `thread-sidebar`, `workspace-nav`).

| #   | Owner says | DSH | notrecode now | Slice |
| --- | --- | --- | --- | --- |
| 1   | The model picker offers "default model" rows | an agent's own model only when configured | every agent has a "· default model" row | D1 |
| 2   | Accounts not logged in and models not enabled are listed | only what can run | unavailable rows listed (r4-img1) | D1 |
| 3   | The remote clients popover still sucks | — | a raw list of every stream each session holds (r4-img2) | D1 |
| 4   | The rail's icons have no tooltips and are too big | small icons with tooltips (r4-img4) | larger, untitled (r4-img3) | D1 |
| 5   | The sidebar needs DSH's top bar, and its icon column is too wide | collapse, back, forward, new thread, palette (r4-img5) | none | D2 |
| 6   | A + opens a new tab right of the tabs, whenever there are tabs, vertically centred | DSH's + (r4-img6/7) | none | D2 |
| 7   | The column width hairline sits left of the conversation and shows only near it | — | right edge, shown on any thread hover | D2 |
| 8   | Drag a thread row into the dock to open it there | — | rows are not draggable | D3 |
| 9   | The sidebar's default width is DSH's | — | narrower | D2 |
| 10  | The main view's top bar under the tabs | workspace chip, ⋯ menu, panel toggle (r4-img8) | none | D2 |
| 11  | A VCS history view, jj and git, like DSH's History tab | r4-img9 | none | D4 |
| 12  | Right click a tab for DSH's menu | Pin, Edit title, Show plugin in thread panel, @Mention, Change status, Show in thread panel, Copy, Close / others / right, Layout (r4-img10) | none | D2 |
| 13  | Take DSH's colours, backgrounds, radii and spacing for most elements | dshfiles `ui-styles` | notrecode's own preset | D5 |

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| D1    | ◐     | `r4-d1-picker-clients-tips` | The picker lists an agent only with a model configured for it and only rows an account can run (no "default model", no signed-out or account-less model); an empty list says how to add an account. The clients popover names each session (This page badge, age, address), says what it does per thread (Running a turn / Watching, with Open) and counts its other live updates instead of listing stream names. The rail foot's icons are 30 px squares (`iconHeader`, 44 on touch) named by DSH's dark tip: one page-level bubble (`shell/tips.ts`, lazy) for any `data-tip` element, in the top layer, on hover after 400 ms or on keyboard focus. |
| D2    | ◐     | `r4-d2a-sidebar-head` | Landed: DSH's sidebar head (docklayout `dockTop`: Hide/Show at the left; Back, Forward — `page.history.back`/`forward`, search-only in the palette —, New thread, palette at the right; folded, only Show over the rail), the 60 px rail and the 256 px thread column (DSH's 316 px), the column width handle on the conversation's left edge, its line shown only with the pointer on it, ArrowLeft widening. Found: YumCSS writes `_hover: { '&::after': … }` as `.x::after:is()`, which never matches (the handle's line is now a child under `_groupHover`). Then (`r4-d2b-tabs-top-bar`): a + right after every tab strip's last tab (and under every rail), centred on the tabs, opening a new thread in that group (`page.thread.new { group }`); DSH's tab menu on right click, Shift+F10 or the Menu key: Pin tab (pinned tabs first), Edit title, @Mention thread, Change status ›, Copy ›, Close tab / other tabs / to the right, Layout ›, each a page command (`tab.*`, `thread.rename|mark|copy|mention`). The main view's top bar: workspace's "Own workspace ⌄" chip (its menu opens the Version control panel), the thread's ⋯ (the tab menu hung from it: `tab:<panel>\|<anchor>`), the right panel's toggle (disabled with its reason while nothing is on the right). Not done: DSH's Find in thread and Jump to a turn in the ⋯, Show (plugin) in thread panel (notrecode has no thread side panel). |
| D3    | ◐     | `r4-d3-dnd` | A thread row (mouse or pen) drags into the dock through docklayout's own gesture machine (a `PanelSource`, the tabs' 4 px threshold and drop indicators, a floating title); the drop runs `page.thread.open { to }`, and a thread already open in a tab moves there. Touch keeps scrolling and the long-press menu. Fixed on the way: two tabs opening one thread within 5 s shared a used-up message stream (an empty timeline). Not done: an "Open in → split" entry in the row menu. Budgets: web entry 49 900, docklayout eager 21 700. |
| D4    | ◐     | `r4-d4-vcs` | workspace gains `vcs.log`, `vcs.show`, `vcs.fetch`, `vcs.push` (needs `confirm`), `vcs.undo` for jj (JSON-lines template) and git (`log --decorate=full`, worktrees), a colocated checkout read as jj; the server lays out the lanes (ported from dshfiles `jj-integration` revision-graph-layout). The Version control panel (rail and palette, `vcs-history`, lazy): repository picker, Fetch, Push (confirmed inline), Undo (git: disabled with `git reflog`), Refresh; chips Current, main@origin, main, Default; Filter (revset) and Search; rows with lanes, workspace pills, boxed and dashed bookmarks, muted "No changes", age; a row's details. Lane colours are `graph-1..6` tokens. Not done: Compare, the selected revision in the URL, a ui-scene. |
| D5    | ◐     | `r4-d5-design` | The default theme takes dshfiles' `ui-styles` values (light and dark): warm tones for page, sidebar and surfaces, DSH's text, border, indigo accent, status colours, xl radius 12, UI text 13 / prose 14, DSH's three shadow levels, no resting shadow on controls. Kept off DSH where contrast would fail: the selected-row fill 8 % / 10 % (DSH 10 / 12), dark chips on tone 3. Not done: DSH's 32 px control height and 6 px control radius (view edits), the PWA PNG icons, the docs site theme. |

Resume here: round 4 landed; round 5 below.

## Owner round 5 (2026-12-03, screenshots r5-img1..8, the owner's text in `r5-brief.md`)

| #   | Owner says | DSH | notrecode now | Slice |
| --- | --- | --- | --- | --- |
| 1   | A revision ref in the chat opens a graph popover | `jj:<rev>` chip; hover: "Revision graph · <id>", commit and change id, the graph around it (r5-img1) | refs are plain code | E1 |
| 2   | An image ref in a message previews on hover and opens the gallery on click | r5-img2, r5-img3 | plain links | E1 |
| 3   | An arrow to jump to the newest messages | a round ↓ above the composer's right edge (r5-img4) | `#to-bottom`, not where DSH has it | E2 |
| 4   | A drag-and-drop queue with quick actions on each row | Working row (command, duration, Open in Processes), Ongoing Goal (edit, delete, pause), "N queued · top runs first" rows with a handle, ↑ ↓, edit, send now, delete, send (r5-img5) | a queue component without DSH's rows | E2 |
| 5   | DSH's top bar extras | todo progress "7 done ⌄", Preview, ports, diff stat "+386 −347", workspace "N to land" (r5-img6) | workspace chip, ⋯, toggle | E3 |
| 6   | The composer's ⋯ menu beside the model, and the running tool with its duration | Point at UI, Ask a side question ⌘⌥/, Send later, Agent mode, Saved prompts, Reuse a message ↑, Prompt history, Undo / Redo last turn, Rewind (r5-img7); "bash 43s" (r5-img8) | none | E4 |

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| E1    | ◐     | `r5-e123` | A `<scheme>:<value>` token in a message is drawn by the plugin filling slot `markdown.inline:<scheme>` (DECIDED: a slot, not a new contribution type; unclaimed schemes stay text). workspace claims `jj:`: a chip with the revision's first line, its hover card "Revision graph · id" with commit and change id and the rows around it (shared row drawing with the History panel), a click opens Version control on it (new `revision` panel param, in the URL). Image refs (links, code spans, bare paths and URLs, `artifact:`) preview on hover (~320 px) and open the gallery, which gains a thumbnail strip and walks the images messages name. `fs.readImage` (tools-core): one workspace image as base64, read-only, exposed to the web UI only. The agent prompt asks for `jj:<change id>`. |
| E2    | ◐     | `r5-e123` | The stack above the composer: Working (call, live duration, Open in Runs ↗, steps), Ongoing Goal (edit, stop via the page dialog = `goals.block`, pause/resume), the queue ("N queued · top runs first", drag handle, Alt+↑/↓, ↑ ↓, edit, send now, delete, run next), all through `page.thread.queue` and the new `agent.queue.move`. `#to-bottom` is DSH's round ↓ over the stack's right edge. Not done: attachments on queued messages, the queue rows in page state, a per-run Processes view. |
| E3    | ◐     | `r5-e123` | A `thread.header.lead` slot (left group) and a shared quiet chip (`@notrecode/web-plugin/header-chip`): agent-plan's "1/3 done ⌄" (its steps), processes' "N ports" (named ports of the thread's processes, Open), reviews' "+6 −1" (opens Review), workspace's "Own workspace · N to land". The header wraps on a narrow pane. Not done: Preview (no read says a thread runs an app), confirming a port listens, refreshing the diff stat after a turn. |
| E4    | ◐     | `r5-e4-composer-more` | A ⋯ beside the model lists every `ComposerCommand` with `more: true` (side-chat's Ask a side question, agent-loop's Plan mode, prompt-stash's Saved prompts…, checkpoints' Rewind to an earlier turn…), then the page's Reuse your last message (`page.composer.reuse`). While a call runs (or waits on approval), its name (a shell call's first word) and a live clock sit beside the model. Not done: DSH's Point at UI, Send later, Prompt history, Undo / Redo last turn (no operation behind them yet). |

Resume here: round 5 built and queued for landing (`r5-e123`, the lander host m1-perso offline); round 6 below.

## Owner round 6 (2026-12-03, screenshots r6-img1..5, the owner's text in `r6-brief.md`)

| #   | Owner says | DSH | notrecode now | Slice |
| --- | --- | --- | --- | --- |
| 1   | Folded, the sidebar still shows toggle, ← →, new thread and ⌘K | the head row keeps its width over the stage's top edge; the tab strip starts after it (r6-img1/2) | folded, only Show | F1 |
| 2   | The rail's foot is a slot | + , link, QR, settings, each its own item (r6-img3) | one `core:app-controls` item the shell draws (Board, Install, Notifications, WebMCP, theme, Settings) | F2 |
| 3   | Proper subagent and process banners above the composer | a process row (command, duration, Open in Processes, output, Stop) and a subagent row (name, model, time, tool calls so far, last line, Open beside, Stop subagent) (r6-img4/5) | Working row only | F3 |
| 4   | Every UI piece lives in the plugin that owns it, configurable and extensible through operations | — | to audit | F4 |

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| F1    | ◐     | `r6-f1-folded-head` | Folded, docklayout draws the left area's top bar at its open width (rail + dock) over the stage's top-left corner, above the groups, and pads the top-left group's tab strip by the overhang (DSH's `--dshfiles-sidebar-overhang`); the shell's head keeps every button (Show, Back, Forward, New thread, palette). Not done: DSH's ⌄ recent-history list beside Forward. |
| F2    | ○     | | The rail foot as a slot, each control contributed by its owner (helper). |
| F3    | ○     | | Process and subagent rows in the composer stack, contributed by processes and delegation (helper). |
| F4    | ◐     | | Audit landed (`plans/work/web-ui-ownership-audit.md`): 38 plugins' contracts imported by apps/web, 22 of 25 built-in islands and 12 views show one plugin's operations, 12 plugin page commands and 13 shell model fields hard-wired. DECIDED (owner: \"fix everything\"): W0 adds `PanelKind` params / instance key / placement / palette label and a `PageCommand` contribution (UI contracts, not kernel concepts); then batches B1 (islands into their plugins), B2 (Settings sections, Usage, Traces into plugins), B3 (the Board into backlog), B4 (inbox badges, mention sources, meter stats as seams), B5 (slot overflow and region settings, the plugin author kit). |

Resume here: F1 (lead); F2, F3 and the F4 audit delegated.

## Owner round 7 (2026-12-03, screenshots r7-img1..9, the owner's text in `r7-brief.md`)

| #   | Owner says | DSH | notrecode now | Slice |
| --- | --- | --- | --- | --- |
| 1   | A tab dropped on the sidebar can take half of it, vertically | side areas hold stacked panels | a side area is one group: the drop adds a tab | G1 |
| 2   | Drop the thread list's \"New thread\" row | — (the sidebar head has it) | a row under the filters (r7-img2) | G2 |
| 3   | DSH's AI accounts panel, 100 %, with its tabs and folded parts | r7-img3 (list with marks and status, detail with Models / Settings / Usage, per-model effort, context, show, source, quota recovery) | a smaller accounts view | G3 |
| 4   | DSH's Agent directory panel, 100 % | r7-img4 (handles, glyph, colour, instructions, model, reasoning, tool preset, threads, events) | agents live in agent-loop's config | G4 |
| 5   | DSH's Agent toolkit panel, 100 % | r7-img5 (a thread's tools by source: native, plugins, MCP, memory, skills; filter) | none | G5 |
| 6   | Settings like DSH's: All / DSH / Plugins, grouped sections, search, Modified, inherit/override marks, plugins render their own sections and reusable parts (a provider card, a model picker for a setting); opens as a tab by default, configurable; a section can be kept in the sidebar or moved to a rail folder | r7-img6..9 | a dialog with fixed sections | G6 |

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| G1    | ◐     | `r12-g1` | A sidebar holds two stacked groups (`Dock.stack: { group, edge, split }`, no document version bump): top or bottom third of a sidebar takes a drop as a new half, a draggable handle (arrows, Enter evens), the second group's tabs on the rail after a hairline, closing either half makes it whole; `page.layout.move`, `page.layout.dock.split`. Budgets: docklayout eager 28 860, web entry 56 000, initial 355 450 (measured; a saved stack draws on the first frame). Open: rail folders cover only the dock's own group; a thread in a stacked pane overflows at 220 px. |
| G2    | ◐     | `r7-g2` | The thread list's New thread row draws only on a phone (no sidebar head there); a wide page starts a thread from the head. |
| G3    | ◐     | `r9-g3` | See I6. |
| G4    | ◐     | `r9-g4` | DSH's agent directory in the new `plugins/agents` (agents.save / enable / remove / threads / events; agents stay in `agent-loop.agents`): list, editor with Settings / Threads / Events, icon glyphs, six colours, brief, model, effort, tool preset; Start thread runs the agent (proven by `agents.threads`). Open: a new agent gets the loop's default tools, not `@default`'s. |
| G5    | ◐     | `r10-g5` | DSH's Agent toolkit in `plugins/agent-toolkit` (on by default): `toolkit.describe` (tools with source, owner, access; plugins, skills, MCP servers, memory, next-turn files, gaps naming the plugin to enable), the panel on the shared parts with six tabs and a filter, `notre toolkit describe`. Open: it opens on the given thread else the newest, not the focused one; DSH's APIs section and per-plugin settings button not ported. |
| G6    | ◐     | `r12-g6` | DSH's Settings: `SettingsSection` contribution (webmcp, inbox, leftovers, secrets, ai-accounts Accounts and Harnesses use it), All / notrecode / Plugins with counts, icon nav under headings, big title, search over every setting's label, key and description, Modified with Reset, generic section from a plugin's config Schema, each column scrolls itself, a tab by default (`web.settingsOpensIn: overlay` keeps the dialog); enabling from a view goes through `plugins.enable`. Budgets: entry 57 300, initial 359 200 (measured; a restored Settings tab draws at boot). Open (B2 rest): Usage, Traces, Budgets, Profile still drawn by the shell; the generic form does not use the shared model picker yet. | DSH's Settings, plugin-rendered sections and shared parts, a tab by default (after W0's contracts land). |

### Owner answers (2026-12-03, annotations)

| Question | Answer | Where it goes |
| --- | --- | --- |
| The terminal's `@` list like the web one (skills, backlog, folders) | yes | B4: the TUI reads the same `MentionSource` contributions (helper b4-seams) |
| The Vibe CLI quota, a query listing every project, plan mode on a new thread | ok | slice H (after round 7's helpers): Vibe quota through its runner, `projects.list`-backed project picker, plan mode kept on a new thread's draft |
| Start the right side with a panel | no, the disabled toggle is fine | unchanged |
| Version control in everyone's rail | yes, only while its plugin is on | already: offered only for registered kinds, pruned on load when the plugin is off. Follow-up: a pruned kind leaves the device's offered list, so turning the plugin back on offers the tab again |
| WebMCP authority of the tab/thread commands, and every other open question | ask the lead thread | sent to `session-bec16f09` (10 questions: WebMCP authority, the macOS 27 config-watch test, budget trimming, top-bar chip refresh / ports / presence style, Preview, queue attachments and page state, the VCS tab title, the audit's built-in panels and plans/14, rail folders, the right panel) |

Lead-thread answers received 2026-12-03 (all 10 recorded in the round-7 annotations table's follow-ups below).

## Owner round 8 (2026-12-03, screenshots r8-img1..5, the owner's text in `r8-brief.md`)

| #   | Owner says | DSH | Slice |
| --- | --- | --- | --- |
| 1   | Drop the Version control panel's \"Jujutsu\" heading; DSH's header and chip row (repo picker, Fetch / Push / Undo / refresh / filter / ⋮, Current · main@origin · main · Default · Compare, Filter, search) | r8-img2 | H1 |
| 2   | Hide empty revisions, on by default, except the current one | — | H1 |
| 3   | DSH's interactions: drag a bookmark, tag or jj branch (a run of revisions) onto a revision, and the right-click menu (Compare with ›, Focus history leading here, Hide exclusive history, Show full diff, Select for review, Describe…, Edit this change, New change here, New workspace here…, Duplicate, Revert onto @, Rebase branch onto…, Set bookmark…, Copy revision ID, Abandon…) | r8-img3 | H2 |
| 4   | A click expands a revision and loads its diff lazily (description, Describe / Full diff / Edit this change, changed files Flat / Tree, reviewed marks, Change evolution, Patch) | r8-img4 | H2 |
| 5   | Load more on scroll to the bottom, smoothly | — | H1 |
| 6   | A new tab opens a launcher of global panels with icons, a plugin others contribute to; without it a new tab is a new thread | r8-img5 (without its \"This thread\" group) | H3 |
| 7   | The thread header names the account and model | — | H3 |
| 8   | Helpers on Opus 5.5 at medium effort, never gpt-luna, for UI work | — | process |

### Status 2026-12-03 17:00

1. Landed this afternoon: r7-misc (config-watch test, toggle tip, plans/14 Wave 9), r6-f2-b4 (rail foot slot items; `usage.thread` meter; inbox row badge; top-bar chips re-read on answers; presence quiet chip), r6-f3 (process and subagent rows; a slot item draws nothing while loading).
2. The `claude_work` helper account ran out of quota mid-round; helpers restarted on gpt-luna left partial work (G1, G3, G4, G5 and B4 items 2-3 unfinished, in their workspaces). No Opus route is configured for helpers, so the lead does the UI work in this thread until one is.
3. Next, in order: W0 (finish lint and budget), the trimming slice (the review card into the reviews plugin), H1-H3, then G1, G3-G5, B4 items 2-3, queue attachments and page state.

W0 landed as `r6-w0`: `PanelKind` declares `params`, `instanceKey`, `opensIn` and a palette label; a `PageCommand` contribution (id `page.<plugin>.<name>`, JSON-Schema input decoded on the page, authority, palette rows, an operation or a panel to run; triggers' remind moved there as the proof); an island names its own tab (`IslandEvents.TitleChanged`: Version control reads Jujutsu or Git). The server-side encoder lives in `@notrecode/runtime-contracts/page-commands` and Effect's JSON Schema modules stay out of the page's vendor chunk (6.5 KB gz kept off the first load).\n\nLanded after W0: `r8-route` (H3 item 7: the header names the account and model, ai-accounts' route chip; a wide header keeps five chips). `r8-h1`: H1 (no heading, DSH's header and landmark rows, `vcs.log` `hideEmpty` on by default keeping the current revision and bookmarked ones, 200 more on scroll to the end), plus the CLI's recorded ids and `notre delegation activity`'s table, which main was missing. Baseline on this Mac: `plugins/workspace/test/stack-repair.system.test.ts` fails on main too (macOS 27, to file).

Landed: `r8-h2a` (lazy diffs: per-file counts, Flat / Tree, a file's patch read when opened, `vcs.diff`), `r8-h2b` (the right-click menu; nine `vcs.*` write operations). Not yet: reviewed marks, Change evolution, Compare with, Select for review, New workspace here.

`r8-h2c`: drag a bookmark, a tag or a mutable revision onto a row (`vcs.bookmark.set`, `vcs.tag.set`, `vcs.rebase` source).

`r8-h3`: the new tab's launcher, a plugin of its own (`plugins/launcher`, on by default): DECIDED a `PanelKind` may say `newTab: true` (the strip's `+`, now the page command `page.tab.new`, opens the first such kind, else a new thread) and `description` (the launcher's second line); the page's views reach a plugin view through `@notrecode/web-plugin/page-panels` (like `PageDialog`), less thread views and views of a plugin that is off; a pick emits `OpenPanel { replace: true }`, which opens the view in the launcher's group and closes it. Follow-up: descriptions for the plugin views that lack one.

Resume here: the trimming slice (the review card into the reviews plugin), then G1, G3-G6 and B4 items 2-3 (their partial work waits in their workspaces), queue attachments and page state.

## Owner round 9 (2026-12-03 19:13, screenshots r9-img1..12, the owner's text in `r9-brief.md`)

Answers: helpers may run on Opus (DECIDED: agent `opus`, route claude_work_9388/claude-opus-5-5 medium, preset `standard`); other workspaces' empty working copies stay hidden (DECIDED, owner and lead agree); a dragged revision moves its whole branch (DECIDED, `jj rebase -b`).

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| I1    | ◐     | `r9-nav` | New thread opens its own tab (reuses a blank one); Back resets a tab to the new-thread page; the composer + menu closes on an outside press; archiving several threads closes all their tabs; a dragged revision rebases its branch (lead). |
| I2    | ◐     | `r9-p1` | `every-panel.system.test.ts` opens all 47 kinds on desktop and phone with every plugin on, screenshots in `apps/web/artifacts/panels/`. Fixed: the dev server now proxies plugin frame pages (Agent messages, Tasks, Compositions drew blank there), thread views declare `threadId` so the palette opens them on the focused thread, Workspaces says it is reading. The live server served `ui/messages.html` with 200 after the restart. |
| I3    | ◐     | `r9-p2` | `@notrecode/web-plugin` `PanelParts` / `panelClasses` (header with count and one line, toolbar, segmented filter, search, rows, cards, empty / error / loading states) on every launcher view, the three frame panels copying the look; Activity folds identical rows; the launcher is DSH's centred Choose a view with Views and From plugins; 25 plugin views gained a description. `panels-look.system.test.ts` asserts the header on each. Open: thread surfaces not restyled; frame panels cut at ~500 px; Usage and Traces open in the sidebar so the test does not prove them. |
| I4    | ◐     | `r9-p3` | `PanelKind.badge` (query, input, field, watch, tone): a pill on the rail item, tab, launcher row, rail-foot bell and phone menu, read on the plugin's stream (30 s while visible without one). Badges: Notifications (unread), Access requests, Reviews (pending), Landing queue, Processes (`processes.count`, new). Access requests and approvals already publish inbox rows; deciding a review now closes its row (it stayed counted). Open: unread vs needs-you for Notifications. |
| I5    | ◐     | `r9-p4` | The status row draws every item and wraps (no `…` there; the header keeps its fold, its duplicate items fixed); DSH's gear and a Pair a phone QR item (web-app, `web.login` link made on press); plugin-manager's `installation.updates` (read) / `installation.fetchUpdates` / `installation.update` (owner-only, confirm) behind `Update · N` and its panel. Open: DSH's + and link rail items. |
| I6    | ◐     | `r9-g3` | DSH's AI accounts panel in the ai-accounts plugin (list, detail with Models / Settings / Usage, model table, folds, quota recovery), seven new operations, Settings › Accounts moved into the plugin, reusable parts at `@notrecode/ai-accounts/ui-parts`; the header chip opens it on the thread's account. Open: model display names, a ⌘K hint, the Models table scrolls sideways on a phone. |

Resume here: integrate p1-p4 and g3 as they report; then G1, G4, G5, G6 and B4 items 2-3 on Opus.

## Owner round 10 (2026-12-03 21:58, screenshots r10-img1..10, the owner's text in `r10-brief.md`)

Answers: a new agent starts with `@default`'s tools (DECIDED); Notifications counts unread items (DECIDED by the lead, as the owner left it to judgement: the bell is the inbox's own unread count, and items that need you already wear their own badges on their panels); DSH's rail-foot + and link items are wanted (DECIDED); one-click undo of a turn is dropped (REJECTED by the owner: not wanted); rail folders wait for the owner's answer after an explanation (OPEN).

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| J1    | ◐     | `r11-a1c2` | DONE as briefed: `plugins/annotations` (six `annotations.*` ops, drafts per person and thread in SQLite, attached on `messages.send`, cleared once written), quote parts in threads, composer attachment slot `thread.composer.attachments` (images moved there), CSS Custom Highlights with one numbered pin and one popover each. Send with annotations alone and drafts surviving a reload: `r11-j1b` (generic `SendableChanged` island event from the attachment row; the server refuses only a message still empty after its prepares). Brief: an Annotate button beside selected text (phone too), comment box, `N annotations` chip in a composer attachment slot plugins share, quotes in the sent message that jump back to the text; margin pins with one popover each instead of DSH's stacked ones (helper a1). |
| J2    | ◐     | `r11-a2` | A person's message over 12 lines folds with Show all N lines / Show less (`page.timeline.message.lines`); older messages load as the reader nears the top (sentinel 600 px, anchored, the row stays as the keyboard path); timeline slots `timeline.message.meta`, `timeline.tool.meta`, `timeline.rail.meta`; the `timestamps` plugin (on, `show`: absolute / relative / off) fills them; tool timing shows only the duration. Open: a long message with no line breaks does not fold. |
| J3    | ◐     | `r11-a3` | The goal row moved from the shell into the goals plugin (`goals.row` dock item, live on `goals.watch`; edit, pause / resume, stop through the page dialog: goals have no delete); `stackReadable` shows a dock row's full text on hover (tip), tap or focus (unfolds); rail-foot link copies the server URL (`page.webapp.copyurl`, new `Copy` page-command kind); new agents get the optional plugin tools `@default` gets. DSH's `+` waits for rail folders (K5). |

Resume here: integrate G5 (running), then a1-a3; then G1 and G6.

## Owner round 11 (2026-12-03 ~22:40, screenshots r11-img1..9, the owner's text in `r11-brief.md`)

Answers: rail folders are wanted (DECIDED), made by dragging one rail item onto another as phone apps do, plus a view to organize them; the cut-off line was lazy loading of older messages (as A2 does). DECIDED (owner): UI work without an explicit owner decision borrows from good related software first (AGENTS.md, Writing plugins 9), with DSH's small radii.

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| K1    | ◐     | `r11-c1` | DONE as briefed: radius scale 3/4/6/8/8 (`chrome-radii.system.test.ts` reads computed radii on six surfaces); sidebar column 220 px, no right edge; pills only for dots, badges, toggles, meters; the WebMCP bar redesigned (countdown, copy, Revoke, hide); `usage.threadRoutes` behind the header chip (effort, every route with its turns and time range, a row opens AI accounts); the bell is the inbox plugin's notification center popover (All / Needs you, by day, mark read, archive, Open in a tab). Open: thread titles cut at 220 px. Was: Route chip shows effort, a popover of every account and model the thread used with its time range; the bell opens a Linear-like notification center; the thread-list column loses its border and narrows; corner radii brought to DSH's scale; the WebMCP bar redesigned (helper c1). |
| K2    | ◐     | `r11-a1c2` | DONE as briefed: an inline card under the row for every history move (rebase, bookmark / tag moves, Abandon), the page dialog gone; DSH's lane spacing and curves, one badge per bookmark with a remote marker, badges capped at half the row, fixed age column. Open: lanes through expanded details, a "Rebase here" drag label. Brief: every history move asks in an inline card under the row (helper c2). |
| K3    | ◐     | `r11-c3` | DONE as briefed: chips over the textarea (the raw tokens stay the wire format; atomic Backspace / Delete / arrows), titles from threads.get, agents.list, skills.list, backlog.get; sent messages draw the same chips, a thread chip opens it. Also fixed: a rail offer showed its tab on a phone (the page jumped to Version control). Open: a thread chip is as wide as its uuid token; the skill-loaded system reminder shows as a visible message. Was: @ references as chips in the composer and in sent messages (helper c3). |
| K4    | ◐     | `r11-c4` | DONE as briefed: `plugins/tweet-context`, off by default (its two tools cost prompt tokens and `tweets.context` calls FxEmbed): `tweets.context` (text, photos, quote, same-author replies, video stills, all through `artifacts.put`) and `animations.frames` (timeline, motions with timing curve and loop, key frames) over ffmpeg (`tweet-context.ffmpeg`). Turn on: `notre plugins enable tweet-context`. Was: Port `@dshfiles/tweet-context`: X posts with media, quotes and thread; video / GIF timing and key frames (helper c4). |
| K5    | ◐     | `r11-k5` | DONE as decided: dock `folders` / `hidden` in the layout document (a view leaving the rail leaves its folder, one view left dissolves), drop on an icon's middle makes a folder, tiles stack icons and sum badges, folder popover (rename, grid, Ungroup, Organize), compact rail + list (search, views not on the rail, New folder), Organize rail view, 11 `page.rail.*` commands. Budgets: docklayout eager 27 510, web entry 55 100, initial 354 200 (measured). Open: the phone switcher shows no folders; folder tiles move only from Organize; click-away does not close the popovers; Firefox anchor fallback untested. Was: Rail folders (drag onto another to group, rename, a view to organize), and a better rail `+` than the launcher squeezed into the sidebar; with G6 Settings. |
| K6    | ◐     | `r11-k6` | DONE as briefed: settled adjacent calls fold into one ranked row (\"Ran 3 commands, read 2 files\", `ToolView.activity` per plugin), a line opens the call in place, scrolls to it and washes it (`timeline.calls.toggle`, `timeline.tool.reveal`); delegation draws \"Subagent run completed / failed / stopped <time>\" with the closing message and Open thread through a `timeline.part:<kind>` slot. Was: Timeline: "Ran N commands" groups that expand and scroll to the command; "Subagent run completed" notices that expand. Not there today (checked). After A2. |

Owner answers (2026-12-04): DECIDED rail folders as proposed (drag a rail icon onto another to make a folder, iOS-style, renamed inline, dissolves at one; an \"Organize rail…\" panel to reorder, hide and group; the rail `+` a compact popover with search); DECIDED tweet-context on for notre-live (enabled 2026-12-04, ffmpeg present); DECIDED Send works with only annotations attached, and drafts survive a reload (J1b). DECIDED helpers stay on Opus medium; helpers run staggered (two or three at a time) to cut load-flake reruns.

Resume here: G6 Settings and G1 stacked side panels; K5 follow-ups (phone folders, click-away).

## Owner round 12 (2026-12-04 01:14, overnight queue; screenshots r12-img1..14, text in `r12-brief.md`)

Answers (from the notrecode lead, as the owner asked): DECIDED the phone switcher shows rail folders as collapsible sections; DECIDED the rail's folder and + popovers close on an outside click; DECIDED the thread-list column defaults to 240 px, resizable, width kept per device.

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| M1    | ◐     | `r12-g6` | Folded into G6 (DONE there). Was: DSH's Settings look (nav with counts and icons, grouped rows, human labels, each column scrolls itself) — folded into G6 (helper g6-settings). |
| M2    | ◐     | `r12-l2` | DONE: the unconfigured built-in provider cards are gone; DSH's add-account dialog (provider grid, Connect form with subscription or API key, verify before add through `accounts.enable { verify }`, Cancel removes the half-added account; API keys stored as `secret:` references), opened from the panel, its empty state and the status-bar popover's +; the composer picker is a top-layer popover anchored above the composer card. Open: Copilot cannot be verified from the web; the context popover still uses the old absolute pattern. Was: AI accounts: no unconfigured built-in provider cards, DSH's add-account dialog and connect form, the composer picker popover anchored (helper l2-accounts). |
| M3    | ◐     | `r12-m3` | DONE: one bubble holds quotes, text with chips (agent answers too) and 72 px thumbnails; right-click on any image: Copy image, Download, Show in Finder (`artifacts.reveal`, the installation's own user only; success path not run). Was: Sent messages draw annotation quotes, @ chips and image thumbnails like DSH; right-click on any image: Copy image, Download, Show in Finder. |
| M4    | ◐     | `r12-m4` | DONE: the panel is \"VCS graph\" with a git / jj badge; plain git reads (graph, refs incl. remote main, an uncommitted `@` row with its files and patches) and writes (branch, tag, revert, drag a branch with the inline confirm); jj-only actions hidden on git; `workspace.vcsJj` (default true) reads a colocated checkout through git when off. The plugin is VCS-neutral by name again: folder `plugins/workspace`, package and id `workspace`, config keys `workspace.*` (`l-ws-neutral`), which retires the deferred `plugins/vcs` rename. The VCS verbs the workspace reads and records (status, diff, log, revision, snapshot, changed paths, tracked paths) now go through the `VcsBackend` seam implemented by `plugins/workspace/src/vcs-jj.ts` and `vcs-git.ts` (`l-vcs-seam`). Was: The Version control panel is \"VCS graph\" and works on plain git; jj only when enabled. |
| M5    | ◐     | `r12-m5` | DONE: a hover / focus × hides a rail icon; ⌘ / Ctrl-drag opens a new panel of that kind where dropped (copy cursor, the icon stays; DECIDED threads and the shell's own Threads, Usage, Traces, Settings only focus, not copy); the sidebar's new tab opens the rail list; rail popovers close on an outside press; the phone + sheet shows folders as sections; thread column 240 px per device. Budgets: docklayout 29 950, entry 58 700, initial 361 500 (measured). Was: Rail: × on hover removes an icon, Cmd-drag makes a new panel of that kind where dropped; the + popover scrolls; a new tab in the left sidebar opens the compact list, not the launcher; folders on phone; click-away; 240 px column. After G1. |
| M6    | ◐     | `r12-m3` | DONE: a spinner on a working thread's tab (docklayout `busy`), one calm reconnect bar (countdown, Retry now, Reload when given up; views that failed to load retry), the rail + lists every view and scrolls, toolkit filters stay pinned. Budgets: entry 58 100, initial 361 400 (the bar must be in the entry: it draws while the server is down). Was: Working threads show a spinner in their tab; the reconnecting banner redesigned; views that scroll the wrong element fixed. |
| M7    | ◐     | `m7-folders` | DONE: t3code's projects. `projects.list/add/remove/browse` (threads plugin; CLI `notre projects …`): known folders are the added ones plus those threads name, minus the removed ones; browse lists a typed path's folders (`~/dev/notre`), repositories marked. A remote caller (a grant, neither the owner nor the installation's own participant, artifacts' rule) stays inside the known projects for browse, add and `threads.create`. tools-core's default `workspace.root` follows an absolute thread project, so a thread works in its folder. Web: Add project (+ beside the project picker) and the composer's folder chip are one lazy combobox (t3code's typed-path browse: the folder read once, the name filtered locally, Enter opens, Enter takes; recent projects and the server folder when empty; a bottom sheet on a phone); grouped by project, each header has New thread in it and Remove from the list; `page.thread.new { project }`, `page.composer.folder`. Budget: initial 359 450 (measured). Open: the toolbar squeezes the project picker's label at 240 px (t3code puts Add project inside its scope picker); an existing thread's folder chip is read-only. |
| M8    | ✓     | `r12-m8`, `r12-m8b`, `r12-n1`, `r12-n3` | N3: `MentionSource` contributions (no hard-wired @ list), slots declare `overflowAfter`, `web.regions` hides / orders region items, icons in `@notrecode/web-plugin/icons`, the budget chip and resume commands are the budgets plugin's; web budgets lowered to entry 57 550, initial 358 500. DEFERRED: meter line location split, per-budget palette rows, kind-agnostic chip labels, TUI @ list. Earlier: B2 done in `r12-n1`: Budgets, Usage, Traces, Profile are their plugins' sections / panel kinds through generic island events (`RunCommand`, `Changed`, `LookAsked`); DECIDED Traces joins the rail only while tracing is on. Left: B4 rest (`@` sources contribution, meter split), B5 (slot overflow, hide / reorder core items, web-plugin kit), the budget chip (row 6). | Board → backlog plugin (B3, `backlog.board` panel, plugin URL state via `@notrecode/web-plugin/url-state`); Notifications → inbox, Access requests → web-app, Workspaces → workspace (B1 part); the audit's §0 table re-done with current paths. B1 finished in `r12-m8b` (all 20 remaining built-in views are plugin sections or panel kinds; only Health, Backup, Discover stay core; budgets lowered to entry 58 700, initial 361 000). Left: Usage / Traces / Budgets / Profile (B2, each needs a shell hook first), 48 plugin-view operations in no exposure group (row 21). Was: Ownership review: every feature in its plugin, every relevant element a slot (audit B1, B3, B4 rest, B5). |
| M9    | ◐     | `r12-m9`, `r12-n2` | n2 fixed #5 Retry on a failed turn, #6 one signal while approval waits, #7 quiet footer, #10 panel search keywords, #11 transport heartbeat, #12 phone strip, #13 rail Undo toast, #16, #18, part of #8 and #17. OPEN #10 root cause: the workspace plugin loads only with `--project`, so threads in a jj project without it get no graph (needs per-thread repository resolution; owner to decide). | Dogfood pass (report `plans/work/dogfood-2026-12-04.md`, 22 findings): fixed the unread badge squeezing titles, turn notice titles, 21 on-by-default switches shown Off, \"1 setting\". Open: findings #5-#22 (Retry button on a failed turn, three Working indicators, VCS graph not findable, frozen server unnoticed, phone tab clipping, rail × without undo, onboarding and Settings polish). Was: Dogfooding session over every screen, fixes. Last. |

Resume here: integrate G6, G1, L2 as they report; then M3+M6, M4+M7, M5, M8 (two or three helpers at a time); M9 last.

## Owner round 13 (2026-12-04 10:45; screenshots r13-img1..19, text in `r13-brief.md`)

Answers: DECIDED the VCS graph resolves the repository from each thread's folder (a git worktree / jj workspace or the root), no `--project` needed; DECIDED a thread's tools run in its absolute project folder (project trust still applies per folder); DECIDED no redirects for old `?settings=island:` links (pre-release); DECIDED Copilot is verified server-side through its official CLI's own state; DECIDED `@` chips draw only for kinds a plugin declares; DECIDED Traces joins the rail only while tracing is on; DECIDED (notrecode lead) page commands get query-driven palette rows, budgets' per-budget Resume row first (R13-G).

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| R13-A | ◐     | `r13-a` | DONE: the search row lost its key when the description above it went away on the first letter (remounted, focus lost); `inputs-keep-focus.system` types into every field of every Settings section, panel and the composer; General like DSH's (Basics, Appearance cards, Transcript, Layout open; plugins under one heading, whole-row fold); DSH's nav spacing and per-group icon colours; fixed headers in Settings and every `PanelParts` panel; ⋯ menu (keep in sidebar, move to folder) and ↗ via `SettingsSection.opens`. Rows stack in a narrow docked pane. Open: no Font size setting (DSH has one); only Agent directory has ↗. Was: Settings: the search input that refreshes the page on a keystroke (root cause, plus a test typing in every input of every panel), DSH's General home with settings expanded, DSH's nav (spacing, coloured group icons, per-item ⋯ menu, ↗), columns scrolling under fixed headers (helper r13a-settings). |
| R13-B | ◐     | `r13-b` | DONE: plugin islands stay mounted across a generation that leaves them unchanged (the theme switch writes a setting, which swapped every island); the back-to-newest button sits in a fixed holder (it remounted the composer and the line under it); the width handle clamped inside the pane; rail tooltips with full names; every panel body a width container, `dock-fit.system` opens ~50 views in four docks (130 problems → 0); `chrome-steady.system` records boxes per frame. Open: the model chip shrinks to a letter in a 264 px sidebar thread; the toolkit table is cramped in a sidebar. Was: Chrome: every panel renders in every dock (test over every launcher view in left, right, stacked, centre), theme switch without layout shift, the row under the composer stays painted while scrolling, rail tooltips, the width hairline clamped to the thread pane (helper r13b-chrome). |
| R13-C | ◐     | `r13-c` | DONE: Copilot checked server-side from its config's signed-in user record (never the token); Check again shows Checking… at once, a notice replaces the subtitle (no shift), `unknown` reads Unconfirmed with the CLI's reason; the picker keeps its last list while re-reading (the \"freeze\" was an empty Loading… for up to 5 s per CLI, no long task found); WebMCP pairing renewed by each poll, dropped after 5 min without polls, no countdown. Open: a Vibe account with no local profile stays Unconfirmed. Was: AI accounts Check again (pending state, no shift, status follows the result), Copilot verified server-side, the model picker freeze, the WebMCP bar without its 5-minute countdown (pairing lasts while the tab is open) (helper r13c-accounts). |
| R13-D | ◐     | `r13-d` | DONE: references drawn like DSH's (accent text + icon, no box, per-kind hover card and click declared by each plugin's `MentionSource.chip`; undeclared kinds stay plain text); DECIDED the composer is a small contenteditable editor (not Lexical) whose value is still the raw-token text, so drafts, shared drafts, carets and the @ list kept their contract; the overlay is deleted. Open: a file reference cannot open or reveal its file; composer references are not Tab stops. Was: `@` references drawn like DSH's (inline coloured text with icon, per-kind hover and click through `MentionSource`), declared kinds only. |
| R13-E | ◐     | `r13-e` | DONE: the VCS graph resolves its repository from the thread's workspace, its folder, the server root or the latest project, walking up to `.jj` / `.git`; `vcs.log` returns the checkout (root, jj workspace, git worktree); a non-repo folder names `git init`; the workspace built-in loads the graph without `--project`; one \"⌖ Current ▾\" target menu replaces the four chips; a stale \"Jujutsu\" tab title resets to \"VCS graph\". Open: the rail panel follows the latest project, not the focused thread; a phone redraw forgets the picked repository. Was: VCS graph per thread folder (worktree / workspace / root), \"Jujutsu\" gone from stored titles, the head row redesigned. |
| R13-G | ◐     | `r13-g` | DONE: `PageCommand.rows` (operation, list, when, keywords, label, runWith) read lazily while the palette is open and a typed word starts a keyword; budgets' \"Resume runs held by <id>\" first. Fixed with it (R13-J): a resume re-reads budget definitions another process changed (the engine cached them 5 s and refused the run again). Open: Retry on a refused run skips that re-read. Was: Query-driven palette rows for page commands (modelled on `MentionSource`, lazy), budgets' \"Resume runs held by <id>\" first. |
| R13-H | ◐     | `r13-h` | DECIDED (notrecode lead): step 4, a server started with an explicit `--project` falls back to that repository with no thread focused, labelled Server project · <name> (to do with R13-L). | DONE: `FocusedThread` (`@notrecode/web-plugin/focused-thread`) and `IslandInstance` tell any panel the focused thread and its panel id; the VCS graph reads the pick, else its thread, else the focused thread, else nothing (\"No thread focused\"); the pick lives in `p.vcs-history.root` per panel. Open: after a reload with the graph focused, the shell treats the first thread tab as current. Was: DECIDED (owner): the VCS graph follows the focused thread unless a repository was picked; the pick sticks per panel and lives in the URL. |
| R13-I | ◐     | `r13-i` | DONE: the new-thread start bar (folder chip, In the folder / New worktree · base, This machine / a paired server) from t3code's run-context menu and DSH's start dialog; `workspaces.startOptions / startDefault / startThread`, `web.serverStart`; plain chats (`folder: 'none'`) refuse file and shell tools, workspace root, prompt files and checkpoints with a one-click Pick a folder in the refused row; `threads.setProject` sets the folder later; the last choice is remembered per device. Open: no browser test against a second real server; a remote start ignores No folder. Was: New-thread start bar like t3code / DSH: project, where it works (folder or new workspace / worktree), host (this machine or a paired server). |
| R13-K | ◐     | `r13-k` | DONE: `web.fontSize` 13-18 with live preview (timeline and composer only); `paneTight` folds the folder chip into ⋯ and shortens the model chip (shrinks to six letters, never past the pane); a Vibe account with no local profile never probes, reads No local profile with Adopt this login; the WebMCP copy button says Copied in its tip at once. Open: adopting leaves the profile-less account in place. Was: The notrecode lead's answers: `web.fontSize` 13-18 (default 14) with live preview; folder chip folds into ⋯ below ~22rem; Vibe without a local profile reads No local profile with Adopt this login; WebMCP copy button icon-only with Copied (helper r13k-small). |
| R13-L | ◐     | `r13-l` | DONE: `load-steady.system` (CLS and first-frame theme on a real `notre serve` reload) caught a light frame before a stored dark theme and CLS 0.024-0.036; fixed with a head script painting the stored theme, the layout waiting for the saved one, reserved composer / rail-foot / Settings sizes, no web fonts; `fs.reveal` behind Show in Finder on file reference cards (owner only, inside the workspace, loopback pages); a refused budget call re-reads definitions another process changed; the VCS graph's server-project fallback (DECIDED: a `notre serve` started in a folder counts as chosen, like `--project`). Was: DECIDED (owner): no flash or layout shift on reload (a CLS / first-frame test over restored layouts, both themes, phone); file references get Show in Finder only, previews later. |
| R13-M | ○     | | DECIDED (notrecode lead, for the owner): the CLI keeps the cwd with `--project` to override; the web never assumes a folder, the new-thread bar picks project, where it works and host, remembered per device; a no-project thread's first file tool answers with a one-click \"Pick a folder for this thread\" that sets it later; extra readable roots (Claude `--add-dir`) on the roadmap. Budgets: only resume and Retry re-read limits, and a budget write invalidates the 5 s cache. |
| R13-F2 security | ◐ | `r13-f2` | DONE: owner-rooted check (`callerRootedAtOwner`) on every run start path and on subscription account leases; the external-agent CLI kinds are owner-only; EventBus is a required service (one bus per kernel); `notre backlog reconcile` reports; `no-inline-schema-decode` warns (cap 75); SDK client budget 74 200 (main was 74 100). | DECIDED (notrecode lead): owner-only means a call chain rooted at the installation owner (the owner, or the owner's own trigger, agent, delegated subagent, scheduled task); grant, guest, peer or remote roots are refused. The external-agent CLI run kinds are owner-only; agent.turn is not, but a grant-rooted turn cannot lease a subscription account. |
| R13-N | ◐     | `r13-n` | DONE: the last used thread tab is current after a reload; toolkit rows stack in a narrow pane; the phone strip shows whole tabs only (overflow under More panels); the composer comes first in Tab order and the first-run card folds to one line once a thread exists; composer references reachable by arrows (Enter opens the card); dark-mode contrast pass over every panel and Settings section (one real bug: the sticky Settings head band). OPEN: the composer precedes the timeline in DOM order on every thread (reading order). Was: DECIDED (owner) polish: toolkit narrow layout, keyboard-reachable composer references, phone strip clipping, first-run card order, dark-mode pass over rounds 11-13 screens, focused thread after reload. |
| R13-O | ◐     | `r13-o` | DONE (doc only): the DSH-gap report (removed; open rows in plans/22) ranked 12 PORT / ADAPT rows (terminal panel, viewed files in review, edit-and-rerun a prompt, read-only file viewer, open in app, inline HTML cards, …) and 9 SKIP rows. Open: the live DSH GUI needed a sign-in, so runtime-only menus are not covered. Was: DECIDED (owner): a DSH comparison from features.json and screenshots, cherry-picking only what is worth it (PORT / ADAPT / SKIP). |
| R13-P | ◐     | `r14-a` | DONE: the `notrecode-cache` Worker on R2 is live; mac-1 and m1-perso enrolled; static gates cold 54 s vs warm 3 s across hosts, unit project cold 990 s vs warm 41 s same host. DECIDED (numbers): it does not pay on a normal landing (every rebased tree is new and agents never write), only on retried landings (~50 s); chunk 4 not built. Open: lander reading the cache env, the old emi-wsl key, `keygen --help` printing a seed. Was: DECIDED (owner): deploy the R2 remote cache, run the two-worker proof, measure cold vs warm landings; wire landing to it only if it pays. After the rest. |
| R13-F | ◐     | `01e5c89a`, `9a6a8996` | Land everything across the fleet that has not landed, so main@origin is clean and complete. DONE: the triage (`fleet-unlanded-2026-12-04.md`, deleted since: `jj file show -r uoutknmz plans/work/fleet-unlanded-2026-12-04.md`) classified every unlanded head and re-landed 13 rows. Landing the r15/r16 heads is a standing task ([queue-audit-2026-12-04](queue-audit-2026-12-04.md)). |
| R13-F2 | ○     | | Left from the dropped 11-30 web stacks (`5d1d8997`, drawn against pre-Effect-UI views): the Running elsewhere and Others panels move a caret between rows with the arrow keys and open one with Enter, and draw each place and each live agent as its own card at 390 px. Approval-mode hints and the quota meters (`085da182`, `5efdf619`) are on main. |

Resume here: integrate R13-A/B/C as they report; then start R13-D, R13-E and R13-G (briefs in `owner-ux-2026-12-02/briefs/`); R13-F last.

## Owner round 14 (2026-12-04 ~15:20; `r14-brief.md`, r14-img1..9)

DECIDED (owner): a real polish phase, planned in `web-polish-phase.md` so other models can execute it; Claude quota is nearly out, so executors may be DeepSeek 4.1 flash following the plan. Slices PP1-PP9 live there.

## Owner round 33 (2026-12-06) — r33.4, a status chip reveals the panel it names

DECIDED (owner ask, ledger OW2/`pxg13yb4`): a status bar chip that opens a panel focuses the one already open instead of
adding a tab. The borrowed pattern is VS Code's status bar item, which reveals its view; a panel asking for another panel
still opens a tab (a link navigates the open view, a view opens a view).

| Slice | State | Branch | Notes |
| ----- | ----- | ------ | ----- |
| UX33-1 | ✓     | — (`1b33a9a710fb`, 2026-12-06) | DONE on `main@origin`: a slot item (a status chip, a header button) asking for a panel reveals the open panel of that kind whose params hold what it asks for, and opens one only when none does; a body drawn inside a panel keeps opening a tab (`packages/docklayout/src/ui/update.ts`, the `BodyEmitted` case). Regression test `packages/docklayout/test/chip-opens-existing.test.ts`: two asks from one chip → one panel of that kind, focused; another kind's params → two. |
| UX33-2 | ○     | — | Not done: proof on the running app. The layout part is tested, but no system test or screenshot presses the real Fleet chip (or a header button) twice, and the reveal a chip does by params (ai-accounts' route chip asks `{account}`) has no test. Recovery: `node --run test:remote -- unit packages/docklayout/test/chip-opens-existing.test.ts`, then a `verify-notrecode` pass pressing the chip twice. |

Verified: nothing run in this workspace (helper rule 28, no tests on this Mac); the slice landed on `main@origin` with its test.
Unverified: the chips in the running app, and the reveal by params (golden rule 9, `plans/17-verification-debt.md`).


## Owner task C2 (2026-12-18) — the context column's cards

Megacook run; research and references in [research/context-column-cards-2026-12-18.md](../../research/context-column-cards-2026-12-18.md).

| Row  | State | Decision |
| ---- | ----- | -------- |
| C2-1 | ✓     | DECIDED: the column's cards are arranged from one head button into an edit list (grip, ↑/↓, kit switch), saved once on Done with Reset, in `web.regions` under `context.cards` (`{order, hidden}`), not a new store. A card never placed goes after its old neighbour; a hidden card that needs the person still shows. Page command `context.arrange`. |
| C2-2 | ✓     | DECIDED: the Branch map card draws one row per state that holds a branch (mark, name, count at the end), urgency order, from `branchMap.counts`' `states`; chips declined. Rows open the map unfiltered: a per-state filter is open (VISION 57). |
| C2-3 | ✓     | DECIDED: a card action with `head: true` ends the card's title row from a 21rem card container, an icon with its name as tip unless it is the primary verb; narrower, the footer. Changes (Land, Review, VCS graph) and Branch map's open opt in. |

## Fewer bands over the composer (2026-12-22)

Owner ask (2026-12-22): "sometimes we have too many folded banner above the chat composer which makes it hard to read the
actual chat view.. im not exactly sure on how we could focus more on the chat like a reading mode or w/e but we need it".
Megacook run. Rows marked DECIDED carry the owner's answer of 2026-12-22 14:10; the others are the design run's proposal.
Nothing is built, and the build waits until the four running plans have landed.

The owner on the mock-ups: "i like that we basically collapsed all folded banners into a single line tho that line should
contain a tiny bit more info like goals/automations counts; and it should be somth that is accessible easily wihtout having
to go into zen mode", "always collapse everything into that single line & expand it on click? could work i guess". At 13:22
the same day they had said "we dont wanna touch anything outside of zen mode; i love it all", so whether the line replaces
the bands by default was asked once more and is decided: everywhere (RM-2).

Why zen mode does not solve it: zen lives in the layout (`plugins/docklayout/src/ui/view.ts`, `zenView`). It hides the
other panels and draws the thread panel unchanged, so every band stays; the thread panel never reads the zen state.

| Row  | State | Decision |
| ---- | ----- | -------- |
| RM-1 | ○     | PROPOSED: only a request the run is parked on (question, approval; the host checks it, a plugin cannot claim it) is drawn whole on the composer, in every mode and at every scroll position. Several share one card, "1 of 3", at most 40dvh, scrolling inside. |
| RM-2 | ○     | DECIDED (owner, 2026-12-22, "ok!" to "yes, everywhere; a click shows all the banners again"): the default everywhere, not only in zen; a click on the line shows the bands again. Every other band folds into one borderless line, the last row of the messages: the timeline's own "Working for 12s" row (`timeline-component.ts`), which today repeats the Working band, takes over the context strip's facts. One row, not a third. Scrolling up takes it away with the text: that is the reading mode, with nothing to turn on. No fact and no queue: no line. |
| RM-3 | ○     | DECIDED (owner, 2026-12-22, the counts): the right end of the line counts what is quiet, in plain words: "1 goal paused · 2 automations · 3 queued"; a zero is left out. PROPOSED (the rest): the host picks the facts at the left, two at most and one on a phone: failed (red square), needs you (amber diamond), running (accent dot). "N more" counts only such facts and reads "N need you" when the hidden ones do. Too narrow for every count: the goal goes first, then automations, the queue stays; what was dropped is in Status. |
| RM-4 | ○     | PROPOSED: amber needs a named action the person has not taken: a goal out of budget is amber, a goal they paused is quiet. While a request card is up, the facts of the same run are dropped. A question that does not park the run is an amber fact, answered in Status; this changes where VISION 64 shows it. |
| RM-5 | ○     | DECIDED (owner, 2026-12-22): reachable without zen mode. PROPOSED (how): the line opens **Status**, an overlay above it (a sheet on a phone) with one row per band and its actions; the messages do not move, facts come first, text wraps. A Status button on the composer's control row opens it in every mode, so a goal can be resumed or a process stopped in zen and with no line (the turn's own Stop stays in the composer). Also a palette command and a rebindable key (`Ctrl+Alt+I` proposed: no binding in the source uses it, no keyboard layout was tried); Escape closes it and returns focus. |
| RM-6 | ○     | PROPOSED: scrolled up, the back-to-newest button sits in a reserved gutter on the composer's top edge, never over text or a draft, and says "2 new". While something failed or needs the person, a second button names it and opens Status; in zen that one shows at the newest message too. Each is announced once to screen readers, elapsed time never. |
| RM-7 | ○     | PROPOSED: no second mode. Zen also drops the line and the usage line, and its composer is one row until focused or holding a draft. The 44 px way out zen already has stays. |
| RM-8 | ○     | PROPOSED: a band declares data: `summary`, and checks for `live`, `needs` (with its reason), `failed` and `settled`, in the context cards' format. No priority field: the host orders by state. A band that declares nothing is a quiet row with its title. The person can Quiet a band; a new failure or need breaks through once per incident. |
| RM-9 | ○     | PROPOSED: the composer keeps what it already says: "Queue a message for after this turn" with Stop, and the "Answering" chip during a question. One fix: a draft already in the field when a question arrives stays a message, with the chip off until the person turns it on. Today `send` in `composer-component.ts` would post that draft as the answer (read in the source, not reproduced). |
| RM-10 | ○    | PROPOSED, except its last sentence: "Since you left" is the divider in the messages and a row in Status; its bar goes. No setting restores the old stack. With `triggers.threadAutomations` at `both` (owner, 2026-12-17) the banner becomes the Status row and the card stays, so on a phone or a narrow pane paused goals and automations stay out of sight until Status is opened, but for their count: DECIDED (owner, 2026-12-22, "yes!"). |

Message area, measured in the mock-ups (not the app), today → after: 1440×900 457 → 661 px, 520 px pane 449 → 653, 390 px
phone 391 → 622 (scrolled up 598, zen 694). Today's frames were checked against the committed captures
`apps/web/artifacts/stack-banners/`, `plugins/goals/artifacts/phone-01-paused.png` and
`plugins/catch-up/artifacts/phone-landed.png`; none of them holds all five bands at once.

References: opencode's `composer-lane.tsx` (every pill shares one row in a lane the timeline reserves at its tail, so coming
and going never moves the text; a waiting request takes the composer's place, which we do not copy: a person may still
queue a message); t3code's `ThreadNow` (state as the last rows of the timeline) and `ComposerBannerStack` (only notices about
sending stay on the composer); VS Code's Zen and status bar guidelines; Android Live Updates (the app asks, the system
promotes, the person demotes); WCAG 2.4.11 (a sticky footer never hides the focused item).

Council, three rounds, Claude Opus and GPT Astra: 6/7, 7/8, 7/8. The last median, 7.5, is under the bar of 8. Its
findings are folded into RM-3, RM-5 and RM-9 and drawn, then the drawing was corrected against the app's captures (the
composer's Stop, the timeline's Working row, the phone's bottom bar). No seat scored that last drawing: the built screen goes back to a
visual council before it lands. Declined: leaving out facts the context column already shows (the line is where the eyes
are), and dropping the fold mark.

Slices, in order:

1. Contract: band data on the dock's `SlotItem` (`packages/runtime-contracts/src/ui-contribution.ts`, `ui.ts`, reusing `context-cards.ts`), and the host's pick as a pure function with its tests.
2. The line and Status: `apps/web/src/web/views/context-column-component.ts`, `plugins/threads/src/ui/thread-panel-part.ts`, `thread-regions.ts`, `timeline-component.ts` (its Working row), `packages/web-plugin/src/stack-card.ts`; command, key and Quiet.
3. Each band declares its data in its `ui-metadata.ts` (processes, agent-plan, goals, triggers, workstream, and agent-loop for Questions and the Working rows), plus `plugins/chat-bridge/src/plugin.ts`; `plugins/catch-up/src/ui/bar.ts` goes, its divider stays.
4. Back-to-newest control and announcements: `thread-panel-part.ts`. The draft fix: `composer-component.ts`. The request card and its parked-run check: `plugins/agent-loop/src/ui/question-card.ts`.
5. Zen reaches the thread panel: `plugins/docklayout/src/ui/view.ts`, `apps/web/src/web/shell-actions.ts`, `apps/web/src/web/shell/shell-view.ts`.
6. Proof: 1440, narrow and 390 px screenshots, keyboard only, two panels with independent state, a visual council at 8 or more.

## Left by the tab memory work (2026-12-24, ask00064)

Seen while proving that a tab lets go of far messages. The first and the third are on main without that change too; the second was not checked there.

- [ ] A thread somebody is reading stays open: one minute after the server starts, and then every hour, auto-archive closes the tab of a thread nobody has written to for `archiveAfterDays` (7), also while it is on screen. Measured on plain main: the thread list sends `Removed` and the tab goes (`plugins/threads/src/housekeeping.ts`, `thread-titles.ts`). Probably also why 2 of 24 slowed phone loads lost their thread; those loads kept no event log (ask00064) ^phn7sq4w
- [ ] A phone that reloads on a slow machine draws the phone layout first, not the wide one for a moment (ask00064) ^wde3fr8k
- [x] The space above a long thread has its height with the first rows, a guess from the number of messages above until the rows are measured. Before, a CPU slowed six times drew it 5 to 40 frames after them, and a fast throw hit the end of the range (ask00064) ^kq5tn8xd
