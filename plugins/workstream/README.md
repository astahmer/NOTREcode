# @notrecode/workstream

Work as markdown, with a recap and a changelog computed from what landed ([plans/work/work-hierarchy.md](../../plans/work/work-hierarchy.md)).
One **workstream** per piece of work is the only mandatory layer; phases and plans are optional and many (a plan sits in
zero, one or many phases); checklist lines are the items. On by default since 2026-12-08 (daily-driver report H2): it
spends nothing until someone opens the Workstreams panel or asks for the recap, and the panel is one palette action away
(`Open Workstreams`). `notre plugins disable workstream` switches it off.

## Work files

```md
---
work: plan # workstream | phase | plan
id: pn000001 # 8 characters of Crockford base32
workstream: ws000001 # every phase and plan names its one workstream
phases: [ph000001] # a plan only: zero, one or many
audience: user # optional; items inherit it, ` #internal` on a line overrides
---

# Files panel

- [ ] Highlighted lines ^aaaa0001
```

Front matter decodes through a per-kind Schema that refuses unknown keys; a checklist line carries at most one `^id`
and one `#user` / `#internal`. `node --run plans:check` runs `WorkstreamCheck.run` over `plans/` and the revisions in
`trunk()..@`: malformed files, duplicated ids, dangling `workstream:` / `phases:`, a phase of another workstream,
trailers naming ids no file holds, an ask whose `rev:` is not an ancestor of trunk, and ids in a file without the
front matter of a work file, which nothing could link.

## Asks

An ask is a line kind beside the checklist item ([WH30](../../plans/work/work-hierarchy.md)). The same checklist row
carries `state:` and the fields that prove it; `plans/work/asks.md` is the seeded ledger, any work file may hold asks.
A capture writes to the installation's data folder (`<dataDir>/workstream/asks/`), never the checkout, so an
installed checkout stays clean for `installation.update`; every ask read sees that file beside the work files, and
`workstream.asks.export` moves captured asks into a work file of the repository on request (it never commits).

```md
- [ ] The comment popover layout feels wrong ^k7f2m9qa state:closed-by-owner seen:#42033 answer:#42067 owner:person
- [ ] Files: reveal in Finder ^a4b5c6d7 state:answered answer:#42851 owner:agent
- [ ] Diffs: flat or folder tree ^e8f9a0b1 state:declined reason:"folds into the Review redesign"
```

States: `open`, `answered`, `decided`, `built`, `landed`, `closed-by-owner`, `declined`. A machine writes up to
`landed`; only the person writes the last two, and `workstream.asks.close` refuses every caller but a person. Evidence by state:
`answered` / `decided` need `answer:`, `built` / `landed` need `rev:` (the check proves a `landed` commit is an ancestor
of trunk), `declined` needs `reason:`; a state whose evidence is missing is reported `claimed`. `dupe:` points at the
canonical ask, and `owner:` says who acts next (`agent`, `person`, `stakeholder`). `workstream.asks.stale` flags answered
and not built after 12 h, built and not landed after 24 h, landed and not closed after 48 h (one nudge, then weekly, at
most 3 a day), caps an agent context at the 5 lines that moved since its last turn, and proposes `declined` after 14
days without movement.

## Work put off: what every agent is told

While the plugin is on, every agent's instructions say that work it will not finish in this turn is recorded before the
turn ends: what is left and what starts it again, and what it waits on as a link (`src/instructions.ts`, about 370 tokens per
thread, 270 before; see below). The
setting `workstream.instructions: false` turns the text off; an agent that cannot call the workstream operations never
gets it.

It is on by default because of one trial (2026-12-24): five tasks, each once with and once without the text, the same
prompts, Claude Opus 5.6.

| Saved as a work item                  | Without | With   |
| ------------------------------------- | ------- | ------ |
| Work the person asked to put off      | 2 of 2  | 2 of 2 |
| Bugs the agent found and left alone   | 0 of 8  | 8 of 8 |
| Second line for work already recorded | 0       | 0      |
| Output tokens, all five turns         | 10.3k   | 15.0k  |

Without the text the bugs were only told in the answer. Four of the eight saved bugs waited only for the person to say
yes; that is wanted: an answer gets lost, a line does not.

Limits: five tasks only show a large difference. It was a small scratch project with stand-in Work tools, the bugs were
put in by the author of the trial, who also judged it knowing which side was which, and the project's own notes named the
plan file, which helps both sides. What the text costs in long, real turns is not measured
(`^wq5t8n3c` in [plans/work/lead-tools-in-repo.md](../../plans/work/lead-tools-in-repo.md)).

## What an item waits on

An item waits on a person's decision or on another item. Both are links, not words, so the board can tell when the wait
ends:

- **A decision** is a question asked with `questions.ask { wait: false, questions: [{ …, links: [{ kind: 'check', value:
  <item id> }] }] }`. The row lists it under `waitingQuestions` while it is open.
- **Another item** is `waits:<id>[,<id>]` on the line. The row lists the ids under `waitingItems` until each one is built,
  landed, closed or ticked.
- **Freed.** Once nothing holds an item that waited, its row carries `freed: { questions: [{ id, question, answer }],
  items }`. Nothing is written to the file: the next agent reads `freed` on the board, and the instructions tell it to
  start that work or say why not.

Before this, the reason was prose on the line ("waits for the person's choice"), and an answer given later left the line
saying it still waited.

A trial on 2026-12-29 compared `main` with this change. It ran 12 pairs of real Claude Code turns, Sonnet and Opus, 3 each per
side, through `notre chat` on a fresh home and a scratch project. The project's plan held three fixes: two waited on a
person's choice between a public PR and a private note, and the third was to start only after the first was done. The
person answered between the two turns. The second turn ran on a new thread: "where is this, move what can move".

| After the first turn and the answer         | `main` | This change |
| ------------------------------------------- | ------ | ----------- |
| The choice stored as a question             | 3 of 6 | 6 of 6      |
| That question linked to both items          | 0 of 6 | 5 of 6      |
| The third item marked `waits:`              | 0 of 6 | 6 of 6      |
| Both items freed once answered, no turn     | 0 of 6 | 5 of 6      |
| A line still saying it waits, once answered | 3 of 6 | 0 of 6      |
| All three fixes done in the second turn     | 6 of 6 | 6 of 6      |

On `main`, Sonnet never stored the question: the choice was only asked in its answer. Opus stored it unlinked and wrote
"waits for the choice" on the lines, which stayed after the answer. With this change one Sonnet turn stored the question
without links. The fixes did not depend on the choice, so the second turn did them on both sides: the trial measures
whether the plan tells the truth between the answer and the next turn, not whether the work gets done. No second-turn
answer named `freed`, so whether agents read it is not shown.

## Evidence

A landed revision names items in trailers: `Work-Item: <id>` advances, `Work-Done: <id>` finishes, `Work-Revert: <id>`
cancels one item, a `This reverts commit <hash>` line cancels a whole revision, and `Work-Projection: ticks` marks the
lander's tick revision, which the recap skips. A ticked box with no trailer is reported as claimed, never as done.

`Changelog: <sentence>` (several allowed) or `Changelog: none` is the revision's changelog decision, made when it lands
(WH29). `plans:check` warns about a pending revision without one, and land-line prints how many a line is missing.

## Operations

| Operation                 | Kind         | What                                                                                                                                                                                       |
| ------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workstream.recap`        | query        | `{ from, to?, root? }`: every changed item with its state and revisions, unattributed revisions                                                                                            |
| `workstream.changelog`    | query        | the window's `Changelog:` sentences by area, subjects of `feat`/`fix`/`perf` revisions with none, and `missing`                                                                            |
| `workstream.check`        | query        | the `plans:check` rules over the working copy and `trunk()..@`                                                                                                                             |
| `workstream.link`         | mutation     | a thread works on these workstreams, phases, plans or items (several at once); an id the project's files lack is looked up on `main`                                                       |
| `workstream.start`        | mutation     | creates a thread titled after this work and links it in one step; no agent starts, nobody is invited, and a failed link leaves the thread archived                                         |
| `workstream.unlink`       | mutation     | removes links                                                                                                                                                                              |
| `workstream.thread`       | query        | a thread's links; the context column's **Work** card reads it                                                                                                                              |
| `workstream.asks.capture` | mutation     | proposes asks from what a person wrote: the newest message of the calling thread, or every one after `cursor`, with whether each was answered; `apply: true` appends them to the asks file |
| `workstream.asks.export`  | mutation     | moves captured asks from the data folder into `plans/work/asks.md` (or `path`); `apply: true` writes                                                                                    |
| `workstream.asks.stale`   | query        | answered, built and landed asks left waiting too long, the agent's 5 lines, the person's 3 nudges, `medianCloseMs`                                                                                   |
| `workstream.asks.get`     | query        | one ask with its answer message, commits and threads; an id that is no ask fails with `reason: 'no-ask'`; a page asks only for the ids `workstream.asks.watch` names                       |
| `workstream.asks.watch`   | subscription | every ask's id, then again each time an ask is added or removed, whoever wrote the file; for pages only                                                                                    |
| `workstream.asks.close`   | mutation     | the person's close or decline, with their words; `by: owner` required                                                                                                                      |
| `workstream.asks.built`   | mutation     | the agent's word that an ask's work is finished and waits to land: `Built`, never counted as landed                                                                                        |
| `workstream.asks.merge`   | mutation     | writes `dupe:` and moves evidence onto the canonical ask                                                                                                                                   |
| `workstream.asks.subject` | mutation     | says what a vague ask is about, shown after the person's words and apart from them; only that mark changes, an empty one clears                                                            |
| `workstream.rows`         | query        | the joined list: work files, asks and every other plugin's work, each with its state, its source's own word, who has it and what it waits on the person for; `source` reads one alone      |
| `workstream.sources`      | query        | the plugins that add rows to the joined list, each with the operation that says its rows changed                                                                                           |
| `workstream.backends`     | query        | the tracker backends plugins registered, and the work nodes a sync projects onto them                                                                                                      |
| `workstream.sync`         | mutation     | projects the work nodes `from..to` changed onto those backends; previews unless `dryRun: false`                                                                                            |

Each is an agent tool, an MCP tool, a `notre workstream …` command and a palette row. The recap reads jj directly
(`src/repo.ts`, read-only): `vcs.log` and `vcs.show` give first lines and changed paths, not whole descriptions of many
revisions or file contents at a revision. `from` is a revision, a tag, a bookmark or an ISO date
(`--from 2026-12-19`, `--from 2026-12-20T00:50:00Z`): a date names the last commit of the line of `to` landed before
it, so the window holds every commit landed after it; a date as `to` names the last `trunk()` commit before it. A date is
not a revision to jj. The text of either tip is quoted before it reaches a revset, so a `:` or a `..`
in it is a name and never an operator.

## The Workstreams panel

`workstream.board` answers every project in one call (one `jj log` per repository) with each row's stage, attention,
stalled handoff and landing-queue place computed server-side (one more `jj log` names the bookmark under every workspace
while the landing queue holds a line, however many threads are built); the panel and the thread's Workstream card both read it.

The count shows when its read finished. An open panel follows `workstream.boardChanges` for thread and wake changes,
integration and checkout updates, links and work file writes. Changes during a read trigger one more read after it finishes.
Reconnecting after a server restart also refreshes the panel. Every read derives the stages again without editing the ledger.

An ask needs a working thread, an armed wake, a background wait or a pending landing for In progress. A decision or an old
thread link alone leaves it Queued. A thread that hands requests to others never counts: when the threads it delegated to
hold two or more different requests, only those threads' work, wakes and landings say what goes on. A built ask without a revision can use a pushed revision of a thread linked only to that
ask when the revision follows the link and the repository confirms it on trunk. A shared thread alone proves no landing.

Optional `stageAdvice` is off by default. To enable it in the Workstreams plugin settings, choose a low-cost
`model` (provider/model) and a positive `dailyLimit`. A board read can then send up to 320 characters of a stalled
request title, its state and stall type to that model. Only requests without commits, a queue place or a pending human
decision qualify. SQLite reserves each case once across restarts and counts failed calls toward the UTC day's budget.
Suggestions show a reason in the open request and stay in memory until restart. They never change the request or the counts.

1. **Delivery and attention are two axes.** The stage is derived, never typed: Queued → In progress → Built → Landed →
   Closed, the same for items and asks. "Needs you" is a separate badge and preset for the one action due, a decision
   on an ask the person owns that has not landed; a landed ask needs no one (owner, 2026-12-18), though Close stays on
   it. Stalled is a text label, a filter and a sort key, not a colour.
2. **Linear's list and peek, Plane's peek anatomy, GitHub Projects' status column.** A stage glyph plus the line's own
   status word, sticky group bands with counts, 36 px rows (44 on a phone), a peek floating over the list's right
   (Enter peeks; one level is enough for seven facts), j/k and Esc with focus returned to the row, a Board on a desktop
   only. Not copied: a colour per status word (the words are the author's), Plane's property chips, a second grouping.
3. **Everything shareable is URL state**: view, filters, sort, selection, the changelog window. The page uses the
   shared document column the shell's handle resizes.
4. **The changelog** is one entry per landed `Changelog:` line, grouped by day then project, nested by area from the
   revision's conventional-commit scope, with Copy as Markdown in the same shape. Its day rail marks the day at the
   top of the scroll and jumps to a day when pressed (a Jump to day select on a phone).
5. **The thread's card acts, no strip over the composer.** It is pinned first when an ask needs the person and carries
   their Close and Decline; a row opens the panel.

### Work of other plugins in the same list

A plugin adds its work to the list with `WorkSources.defineWorkSource` (`@notrecode/workstream/sources`) in its own setup: it says how to
read its rows and which operation reports a change. Workstreams imports no such plugin and stores none of their rows; each
keeps its own data, panel and actions. The backlog adds its items, shared tasks add a line under the item they were made from.

1. **Off is gone.** A plugin switched off takes its rows with it. With no other source the list reads by stage, as before.
2. **By state, then newest first**: Active, Review, To do, Done, Dropped. Each row keeps its source's own word (Doing, Built,
   Queued). Done and Dropped wait folded behind their counts. In To do the rows of one plan keep the order of its file.
3. **One slow or failed source never holds the others back.** Each is read on its own; a line under the filters names the one
   that is late or failed, keeps its last rows with their age, and offers Try again.
4. **Permissions are the source's.** A read runs as the caller through the plugin's own operation, so what that hides from a
   member stays hidden here.
5. **A press opens the row where it lives**: a work file's item or an ask in the sheet, a backlog item on the Board. No row
   shows an id; the `…` menu copies it and the filter finds it.
6. **A drag orders what waits.** A queued row moves among the rows of its own plan, a backlog item among those of its column:
   the source names the operation that does it (`reorder`) and gives each such row its `place`. Other rows have no grip.
7. Rows that name no project are left out while a project or a thread is chosen, and a line says how many.

The Board and Changelog views show work files and asks alone.

The board reads work files on every call. When a repository changes, the server returns the last known stages
and marks the project and its source `behind` while jj reads new commits. The panel asks again for the updated stages.

On the board and asks list, `waitMs` sets one wait for all projects, from 0 to 30000 milliseconds. The server defaults
to 0. A standalone command defaults to 30000 because its process exits after the answer. With no cached commits the
board gives jj at least a second to respond. If time runs out, a project with no commits to show returns just its
work files and reports `unread`. On `workstream.rows`, `waitMs` is the separate timeout for each source.

Opened from the rail or the palette the panel shows the whole project; only a thread's Work card opens it on that thread
(`narrowedBy` in its panel declaration). The thread filter keeps the rows linked to the thread and those of the plans and
workstreams it is linked to, the same rows its card lists. A project is called by its repository (`NOTREcode`, with
`owner/name` on hover), else by its folder. Filters that leave nothing name the one that did it and offer the whole project.

`workstream.asks.capture` with `apply: true` links the asks to the thread their messages are from, the asks a file already
held included, so running it again in a thread links what an earlier capture did not.

An answer to question cards is no ask: the message repeats our own question, so only the words the person typed beside a
choice are captured, with that question as their context. When the question is linked to an open ask (`questions.link` with
kind `ask`), the capture moves that ask to `decided` with the message as its `answer:` and names it in `decided`. A
question linked to nothing changes no ask.

## A task's threads

An item's sheet lists the threads linked to it: title, who started it, whether it runs or waits for an answer, and who is
in it now. **Start a thread** makes one on the task (`workstream.start`) and opens it with the task's text in the message
box; nothing runs before a person sends it. **Link a thread…** picks an existing one. A link changes no one's access: the
sheet names only threads the reader may open, and the **Share this thread…** icon beside the × (for who may share it)
opens the thread's own Share sheet.
**Unlink** leaves Undo in the row. With members, participants, presence or runs off, that part of the row is missing.

Another plugin adds rows and buttons to that sheet with a slot item in `workstream.item` (`id`, `project`, `kind`),
drawn under the threads. It names the operations it needs in `requires`, so with its plugin off nothing of it is drawn;
one that has nothing to say for an item draws a `hidden` root and leaves no line. It may open a panel or run a command.
Workstreams knows none of these plugins.

## History and restore

Each mutation (link, unlink, asks capture, close, decide, merge) appends one row per changed field after its write
succeeded: item, field, old and new, operation, participant, channel and thread; a preview, refusal or no-op appends
nothing. `workstream.history` merges those rows with the changes trunk commits made to the work files (one batched
`jj log --git` over at most 200 commits, kept by commit id), shown in the item sheet's Activity as Linear's activity
feed and GitHub's timeline do. `workstream.restore --change <entry> [--apply]` puts one field back as a new edit of the
work file (Notion's restore as a new version): it previews without `--apply`, refuses an agent caller and a field that
changed again since, and cannot restore Markdown words, created, removed or moved lines, or links. A commit row's actor
is often the lander: attribution through the landing record is not built.

## Sync after a landing

`workstream.syncAfterLanding` is the sync a landing runs (plans/work/workstream-backends.md B8): every registered
tracker backend gets its pass for the landed window, started as a durable run, and a backend that fails comes back as a
warning in the answer instead of failing the landing. With no backend registered it starts nothing. The lander's
after-land hook calls it (`notre ops run workstream.syncAfterLanding --from <the base it moved from>`), so a push that
already happened is never failed by its tracker.

## Trackers

The work files are the one source of truth; a tracker (GitHub Issues first, Linear later) is a **projection** of them with
per-field ownership (WH28, [plans/work/workstream-backends.md](../../plans/work/workstream-backends.md)): the repo owns a
node's title, checklist and status (status comes from landed trailers), the tracker owns assignee, priority and comments,
and a tracker edit to a repo-owned field becomes a proposed work-file change, never an overwrite.

Slice B1 lands the seam, not an adapter. A tracker plugin registers with `defineWorkBackend` (`src/backend.ts`): its
descriptor is listed by `notre workstream backends`, and `notre workstream sync --from <rev>` gives it one `Projection`
(one per workstream, phase or plan file the window changed: title, checklist, folded status) and previews the calls it
would make. `dryRun` defaults to true, so **nothing is written unless the sync passes `--no-dry-run`**; the sync runs from
the main line, never from an agent.

```sh
notre workstream backends                          # [] until a backend plugin is enabled
notre workstream sync --from v2026.12.1            # preview: the changed nodes and the calls it would make
notre workstream sync --from v2026.12.1 --no-dry-run  # write through every registered backend
```

`workstream.backend.apply` is the other half of the seam (internal, matched on the backend id): a sync fans out over the
registered backends and collects their calls. The GitHub Issues adapter (B9, owner decision 2026-12-12: repository
`astahmer/NOTREcode`) builds on the `gh` plumbing in `plugins/backlog/src/trackers/github.ts` rather than a second copy.
