# @notrecode/backlog

A board of work items shared by people and agents: items on configurable columns, claims so two agents never take the
same item, **item → thread + JJ workspace + agent run → review gate → done**, `b:<id>` references, receipts of what the
work spent, and two-way sync with GitHub issues (through `gh`) and Linear. Every behavior is a `backlog.*` operation,
so the web board, agents (tools), MCP clients and `notre` call the same thing.

![Board with an item in review (desktop)](artifacts/backlog-desktop-03-in-review.png)

## What we took, and from where

Sources read: `~/dev/dshfiles/plugins/@dshfiles/backlog` (items, statuses, attention, refs, leases, GitHub/Linear
providers, sync engine), `~/.references/vibe-kanban` (`crates/db/src/models/task.rs`, task → attempt → review → merge),
`~/.references/paperclip` (`doc/`, `server/src/onboarding-assets/ceo/HEARTBEAT.md`, issue checkout routes) and
`~/.references/symphony/SPEC.md` (§5 WORKFLOW.md, §7–8 orchestration and reconciliation). Earlier rows in
[plans/15-inspiration.md](../../plans/15-inspiration.md) (VK1–VK4, PC1–PC3, SY1–SY4, GC1) are applied here.

| #   | Source      | Idea                                                                                    | Verdict  | How / why                                                                                                                                                                                  |
| --- | ----------- | --------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | dshfiles    | `b:<id>` short aliases (4–5 Crockford base32 chars with a letter), parsed in any text   | `ADOPT`  | Ported `backlog-reference.ts` + `short-alias.ts` to [src/refs.ts](src/refs.ts) (no legacy numeric ids: notrecode never had them).                                                          |
| 2   | dshfiles    | A `b:` ref in a thread links the item and moves it to doing                             | `ADOPT`  | An `observe` on `messages.send`; both halves switchable (`refs.link`, `refs.moveToDoing`).                                                                                                 |
| 3   | dshfiles    | Fixed statuses `inbox/todo/doing/done/dropped`                                          | `ADAPT`  | Columns are config (`columns`); each has a **category** the lifecycle targets, so renaming or splitting a column never breaks a start or a review. A `review` category is added.           |
| 4   | dshfiles    | Priority `none/urgent/high/medium/low`, tags, parent/child, attention flags             | `ADOPT`  | Same vocabulary; attention gains `review` (a run is held) and `tracker` (the tracker disagrees).                                                                                           |
| 5   | dshfiles    | Capture grammar (`bug:`, `!1`, `#tag` from free text), freshness, triage, peers, Notion | `ADAPT`  | Grammar and triage adopted in round 21 (`backlog.capture`, `backlog.triage`, the Feed layout: see "Views, keyboard and brain dumps"). Freshness, peers and Notion are still out.           |
| 6   | dshfiles    | Leases swept by a background job                                                        | `ADAPT`  | Claims with `until`; `backlog.reconcile` releases expired ones, and renews the lease of an item whose run is still active.                                                                 |
| 7   | Vibe Kanban | Task → attempt (agent run in its own worktree) → review → merge → done                  | `ADAPT`  | `backlog.start` = claim + `threads.create` + `workspaces.create` (workspace) + prompt + `agent.run`. Several attempts per item are links (`relation: attempt`), no attempt table (VK1).    |
| 8   | Vibe Kanban | Merging moves the task to Done                                                          | `ADAPT`  | Accepting the review (with `integrate` when asked) moves the item to done through an `observe` on `reviews.accept` (VK3).                                                                  |
| 9   | Vibe Kanban | The board is the product's center                                                       | `REJECT` | The board is one view (a sidebar "Board" button opening an overlay); threads stay the center (VK4).                                                                                        |
| 10  | Paperclip   | Atomic checkout; a 409 means "someone else has it — never retry"                        | `ADOPT`  | `ClaimConflict` (claims are serialized), whose hint says not to retry; `backlog.start` claims before creating anything.                                                                    |
| 11  | Paperclip   | Assignment to agents or people in one picker                                            | `ADOPT`  | `assignee` and claim holders are participants `{ id, kind }` (MU1).                                                                                                                        |
| 12  | Paperclip   | Per-task budget; spend shown on the task                                                | `ADAPT`  | `budgetMicros` becomes a `budgets.set` thread budget at start (when budgets is loaded); receipts from `usage.report` per attempt, each thread counted once on the item (PC1).              |
| 13  | Paperclip   | Governance: an agent cannot mark work done; review/approval stages                      | `ADAPT`  | Only a person (or an accepted review) moves an item to a done column; review stages are the reviews plugin (PC2), not a second approval system.                                            |
| 14  | Paperclip   | Heartbeats: agents wake on a timer to pick work                                         | `ADAPT`  | `pollMinutes` runs `backlog.reconcile` through the kernel as an automation; picking work is `backlog.list ready: true` + `backlog.start` (PC3). Off by default.                            |
| 15  | Paperclip   | Org chart, CEO agent, company goals                                                     | `REJECT` | A second hierarchy beside participants (PC4). Goals are parent items.                                                                                                                      |
| 16  | Symphony    | Issue-driven runs: the tracker issue is the prompt                                      | `ADOPT`  | A synced issue is an item; `backlog.start` renders it as the prompt.                                                                                                                       |
| 17  | Symphony    | `WORKFLOW.md`: front matter + prompt template, versioned with the code                  | `ADAPT`  | When the project has a `WORKFLOW.md`, its body is the prompt template (`{{ref}}`, `{{title}}`, `{{body}}`, `{{tags}}`, `{{comments}}`). Front matter is ignored for now (SY1).             |
| 18  | Symphony    | Reconciliation each tick; a run ends at a handoff state (Human Review), never Done      | `ADOPT`  | Item runs always end in a review gate (a `finalize` on `reviews.mode`); reconcile moves an ungated completed run to review and flags failed runs; the sync **never marks done** (SY2/SY3). |
| 19  | Symphony    | No database; the tracker is the recovery source                                         | `REJECT` | Durable by construction: our SQLite is the authority for the board; the tracker is the authority for its issue text (SY4).                                                                 |
| 20  | Symphony    | Stall detection, retries with backoff, workspace cleanup of terminal issues             | `REJECT` | Runs already own stalls (leases, recovery) and retries (`runs.retry`); workspace removal stays an explicit `workspaces.remove`.                                                            |

## Views, keyboard and brain dumps

The board follows Linear's issue views (layout, glyph set, card chips, bulk bar, peek, `C` to capture) and dshfiles'
feed, composer and triage accept/dismiss. Not taken: Linear's colour per label and per status (DESIGN.md ships no
identity hue), dshfiles' 12 px composer radius, the capture field's painted copy of the grammar (it broke selection; the
parsed chips sit under the field), voice and attachments (no item file store yet). Deferred: swimlanes and saved views
([plans/31-deferred.md](../../plans/31-deferred.md)); a link is the saved view. An estimate is one integer of points and a
due date a calendar day, never a timestamp.

1. **Board, List, Feed** (`Cmd/Ctrl+B` toggles board and list). Display options group by status, priority, assignee,
   label or parent (or none), order by manual, priority, created, updated or due (reversible except manual), and pick
   the properties a card shows. The project filter beside the search keeps one project's items, or those with none; a
   board opened while the page is on a project starts on it, and what the composer captures lands there. Every option
   and filter is a `p.backlog.board.*` URL parameter, so a link is a saved view.
2. **Keyboard**: `j`/`k` and arrows move, `x` picks, `Shift` extends, `Cmd/Ctrl+A` picks all, `Esc` closes a menu, the
   peek, then the pick. `s`, `p`, `a`, `l`, `Shift+E`, `Shift+D` set status, priority, assignee, a label, the estimate
   or the due day on the picks; digits choose in the status and priority menus. `Space` peeks, `Shift+←/→` moves a
   card one column, `Alt+Shift+↑/↓` sends it to the top or bottom.
3. **Drag**: a picked card carries the pick. Dropping on another group writes that group's value (status, priority,
   assignee, label, parent); dropping between cards writes the shared manual order (`backlog.reorder`).
4. **Item properties**: project (changed from the item page), estimate (points), due day (`YYYY-MM-DD`), manual rank,
   sub-items with their progress.
5. **Brain dumps**: the Feed's capture box sends a text to `backlog.capture`; a list is one inbox item per entry.
   `backlog.triage` flags a suspected duplicate (never closes it), accepts a prioritised bug or task into todo, and with
   `triage: 'decide'` asks the judge whether a kept capture is work. `triage: 'rules'` or `'decide'` triages every
   capture as it lands; the default `off` spends nothing.
6. **Opening an item, Linear's way**: a click or `Enter` opens the item page over the whole board (its properties in a
   sidebar, `j`/`k` or its ↑ ↓ to the next item); `Space` peeks it over the board's right. Neither moves a column: the
   board stays laid out underneath, and `Esc` gives it back.
7. **Writing**: the capture box, the feed's box and the comment box are the page's thread composer (lent through
   `@notrecode/web-plugin/composer`): `@` threads, files, skills, projects and items, `/` and `+` commands, references
   drawn as chips.
8. **Starting a pick, and finding its threads**: the bar's Start each and Start as one are also on a card's own menu
   (right click, the menu key, `Shift+F10`, or a finger held on the card), for the whole pick and through the same sheet.
   A right click on a card outside the pick picks it alone; a held finger adds it, so a phone picks several by holding each.
   Every item shows the threads started on it (its `attempt` links): one press opens the newest, `+n` lists them all, and
   `Thread · 2 items` is one thread shared by a pick.
9. **Show me around**: the board's ⋯ menu and the palette's Show me around the board start a four-step walkthrough of
   the layout switch, search, Display and New, with one ringed control and one sentence at a time; it is never shown on
   its own and stores nothing.

## Lifecycle

```
todo ──backlog.start──▶ doing ──run stops──▶ review ──accept──▶ done
  ▲                       │  (reviews gate)     │
  │                       │                     ├─request changes──▶ doing
  └── run failed (flag) ◀─┘                     └─reject (flag) ────▶ todo
```

1. `backlog.start { id, agent?, model?, project?, instructions?, wait? }` claims the item for the agent (one winner under
   concurrency), creates a thread titled `b:<id> <title>`, a JJ workspace when workspace is loaded and there is a
   project (`project`, else the caller's project scope, which the board and `notre` carry), posts the prompt, runs
   `agent.run`, links thread/workspace/run as attempts and moves the item to doing. A workspace that workspace's
   `autoWorkspace` already made for the new thread is the attempt's (linked, not created twice). An item keeps one link per
   target, and a stated relation (`attempt`, `depends-on`, `blocks`) replaces a noticed one (`discussed-in`, `related`), so
   a mention noted first never hides an attempt or a dependency. Every tool call of the
   attempt, and the AGENTS.md its prompt reads, resolve inside that workspace (`workspace.root` per thread).
2. The reviews plugin decides the gate through `reviews.mode` (a seam this plugin added: its default impl is the old
   rule chain). The backlog raises `off` to `reviewMode` (default `human`) for item attempt threads only.
3. `reviews.open` → item to review, attention `review`; its receipt follows, so a slow usage report never holds the item. `reviews.accept` → done, claim released;
   with `doneWhen: integrated`, done only once the attempt workspace is on its base (the integration `reviews.accept`
   ran, else `workspaces.integrate` as the accepting person), otherwise the item stays in review, attention `blocked`,
   with the reason and what to run.
   `reviews.requestChanges` → doing. `reviews.reject` → todo, attention `blocked` with the reason.
4. `backlog.reconcile` handles what no event announces: a run that completed ungated (→ review), failed or was cancelled
   (→ todo, flagged, unclaimed), an attempt whose run was never recorded (`RunNotFound`: the process that started it
   ended first; → todo, flagged, unclaimed), expired claims (released), then every tracker source.
5. A review opened on the thread of a done or dropped item (a timer woke it) is linked and noted in the activity; the
   item stays where it is until a person moves it back.
6. `workspaces.integrate` on an item's attempt thread gets `description: b:<id> <title>` (a `prepare` contribution),
   so a revision without a description never becomes the new base as `(no description set)`.

A person can still move an item anywhere (`backlog.move`), except to done while its review is pending: that move is
refused with a hint, or, with `acceptReview: true`, accepts the review (`reviews.accept`, people only) and returns the
item the accept moved. Moving to done by hand after an accepted review needs no integration: it is the escape hatch
for `doneWhen: integrated`.

### Earlier versions

An item keeps its earlier versions (`plans/work/backlog-versions.md`, VISION §8 line 28): every write that changed a
field appends the fields it moved — title, description, column, priority, labels, assignee, parent, project, estimate, due day —
to the activity row it records anyway, with the old value beside the new one and who wrote it: a person, an agent, or
the sync that brought the issue (`tracker:<source>`). The item page draws them as its History, newest first; an item
nobody edited reads "This is the only version."

1. Two layouts, one body (`src/ui/history.ts`): `reader`, the default, keeps the list on the left and the picked version
   on the right, and on a phone goes list, version, back; `inline` opens a version under its row. The setting
   `backlog.historyLayout` picks the default, and the icon in the History header switches this panel and is remembered for
   the next one. A title or a description reads whole with its changed lines marked. A text of more than
   `ItemVersions.inlineLimit` characters travels as its size — fifty description edits of ten thousand characters are
   25 KB in `backlog.get`, not a megabyte — and `backlog.version { id, change, field }` reads it when its version opens,
   before anything can be put back.
2. `backlog.restore { id, change, field, apply? }` puts one field of **any** of those versions back (not only the newest),
   as a new edit: it runs through `backlog.update`, or `backlog.move` for a column, so it has their rights (an agent still
   cannot put an item back to done) and its own version records it. It previews unless `apply: true` and refuses a value
   the item already reads.
3. What leaves this copy: our text stays ours, and a column that crosses the tracker's own state is pushed at the next
   sync, where the source has `push: true` — its row says so in words (`reopens NOTRE-142 on Linear at the next sync`),
   and `backlog.restore` answers the same sentence as `pushes`. Once under the history, when the item mirrors one.
4. Nothing is recorded when nothing changed: a sync of a hundred unchanged issues appends no row at all (an unchanged
   issue returns before its item is written), and an import or a capture records one activity per item and no version,
   because a creation is no one's earlier version.

### Dependencies and decomposition

Item links carry the dependency graph. An A → B edge means **A waits on B**, written one of two ways:
`backlog.update { addLinks: [{ type: 'item', target: 'b:<B>', relation: 'depends-on' }] }` on A, or
`relation: 'blocks'` on B pointing at A. A parent → child edge (the child's `parent` field) is an edge too: a parent
with an open child is not ready.

1. `backlog.ready` answers, for one item (`id`) or every open item, whether an agent can start it now and, if not, why:
   `Closed`, `InProgress` (doing or review), `Claimed`, `BlockedBy { item, status }` per open blocker, `OpenChildren`.
   Ready items come first, highest priority then most recently updated; `backlog.list { ready: true }` returns the same
   set as a board filter.
2. A write that would close a dependency loop is refused `ItemInvalid`: an item linking itself, a target that does not
   exist (a `b:` prefix is the same target, stored bare), or a cycle (A depends-on B, B depends-on A, or a child that
   depends on its parent). The message lists the loop as `b:<id> → b:<id> → …`; the hint points at `removeLinks`.
3. `backlog.start` refuses a blocked item, or one with open children, with `TransitionRefused` naming the blockers and
   the opt-out. `ignoreReadiness: true` starts it anyway.
4. `backlog.split { id, children: [{ title }], sequential? }` decomposes an item: each child is created in the todo
   column, with the parent's priority and tags unless the child overrides them, and its `parent` set. `sequential: true`
   makes each child depend on the previous one. A done or dropped item cannot be split (reopen it first).
5. Once every child is closed and at least one is done, the parent rolls up according to `parentWhenChildrenDone`:
   `review` (default: the parent moves to review, attention `review`, with what to do next) or `done`. `off` leaves it
   alone. Children that are all dropped roll nothing up.
6. `readinessAdvice: 'decide'` (off by default) adds a second opinion on an item the rules already call ready: the
   judge (`decide.ask`, reached by id, so no judge plugin is required) is asked _"is this item specified enough to
   start?"_ with the title, body and tags. An underspecified verdict — `fail`, in the seam's words — adds one line to
   the attempt's prompt, `advisor: no acceptance criteria`, and nothing else: the item keeps `ready: true`, its
   dependencies are never waived, and a refused, abstaining or missing judge changes nothing. A missing body is what the
   judge usually objects to; writing acceptance criteria clears it. The question is asked when one item is inspected
   (`backlog.ready { id }`, which is what a person or an agent is about to start) and again at `backlog.start` if the
   revision was not inspected; a whole-board render asks nothing, and every verdict is cached per item revision so an
   edit re-asks and nothing else does.

The done rule has one **attributed branch**, `backlog.done` (internal: not a tool, an MCP tool, a `notre` command or a
palette action): a plugin that verified the work moves the item to a done column **for the person accountable for it**.
The activity entry keeps the real actor, that person as `onBehalfOf`, and the reason
(`verified task b:<id>`), and reads `todo → done on behalf of alice: verified task b:k3f9` on a board. The "only a person
marks done" rule holds through `onBehalfOf`: an agent (or any non-`human` kind) named there is refused
`TransitionRefused`, and a pending review still has to be decided first. `@notrecode/task-collab` is the one caller today
(`doneWhen: verified` after a passing verification); the plain `backlog.move` rule is unchanged.

## Importing another backlog

`backlog.import { source: 'dsh', path?, ids?, dryRun? }` reads DSH's backlog database (`<DSH_HOME>/plugins/backlog/backlog.db`,
`items` and `aliases`, opened read-only through `SqlitePlatform.open`) and stores each non-deleted item, or only the
ones `ids` names (DSH's item id, short reference or legacy number). One item becomes one board item:

1. **Fields.** Title, body, status (`inbox`/`todo`/`doing`/`done`/`dropped`; a status this board has no column for lands
   in its first column), priority, tags (`dshfiles` and `dsh-<ref>` added, DSH's own tags cleaned to the tag grammar), URL
   links as `related` links, and the DSH `createdAt` / `lastActivityAt` as the item's dates. `createdBy` is
   `{ id: 'dshfiles', kind: 'service' }`, never a made-up person.
2. **Body.** A DSH `b:<ref>` token is rewritten to `dsh#<ref>` so it stays readable and never links a random item here,
   then one provenance line is appended (`Imported from dshfiles backlog #<ref> (<item id>) — status …, last activity …`).
3. **Keyed and idempotent.** `backlog_import_keys` (migration `003`) maps `(source, source key)` to the new item; a
   rerun skips every key already there, and `dryRun` reports `would-create` / `existing` without writing. A `created`
   activity records the import on each new item.
4. **Not carried.** DSH comments, events, attachments, its thread/revision/workspace/item links and its own ids: those
   name things this installation does not have. The migration record lists what was imported and what was skipped.

## Tracker sync

Sources are config (`sources: [{ id, kind, … }]`); `kind` selects the impl of the internal `backlog.tracker.fetch` and
`backlog.tracker.push` operations (`matchKey`), so a Jira plugin adds `contribute(backlogTrackerFetch).impl({ match: { keys: ['jira'] } })`
without touching this one.

| Kind     | Transport                                                                             | Config                                                                   |
| -------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `github` | the official `gh` CLI (`issue list/comment/close/reopen`), the user's own login       | `repo: owner/name`, optional `command` (absolute `gh`), `args`, `labels` |
| `linear` | GraphQL over `HttpClient`; the token is `secret:ALIAS`, resolved server-side per call | `team: ENG`, `token: secret:LINEAR`, optional `endpoint`, `labels`       |

**Sending is off until you switch it on**: a linked source is only read, and `push: true` on it sends local comments,
closes and reopens. The first sync after that sends every local comment the item already holds, so read them first when
others can see the tracker.

`backlog.sync` pushes first for a source with `push: true` (local comments, a close when the item is in a done/dropped
column, a reopen when a person moved a closed one back), then pulls: new open issues become items in the first column, remote comments are mirrored,
remote text edits apply unless the item was edited here too (then flagged). A remote **close, reopen or deletion is only
flagged** (`attention: tracker`, with what to do); a person answers by moving the item, and the next sync pushes that.

### Auto-start

`sources[].autoStart` turns a ready issue into an isolated run (`backlog.start { project }`): its workspace, its agent
run, its review gate. It is off unless configured, because it spends tokens on outside input, and it starts nothing
until `agent` or `model` names what runs: without either, the item stays ready and its activity says why, once.

```json
{
  "sources": [
    {
      "id": "lin",
      "kind": "linear",
      "team": "ENG",
      "token": "secret:LINEAR",
      "autoStart": {
        "project": "/path/to/repo",
        "label": "notrecode",
        "mention": { "text": "@notrecode", "authors": ["ana"] },
        "model": "anthropic/claude-opus-5-5",
        "maxActive": 1,
        "budgetMicros": 2000000
      }
    }
  ]
}
```

An open issue starts when it carries `label`, or when a mirrored comment by one of `mention.authors` contains
`mention.text` (case-insensitive); the author allowlist keeps a stranger's mention from spending tokens. An item that already has an attempt is never started twice; a `not ready` item and
one over `maxActive` (default 1) are reported in the sync's `deferred`, with why, and never fail the sync. `project` is
required: a sync run by an automation has no project scope, so without it the start would get no workspace. The
`budgetMicros` of the source caps a start whose item has no budget of its own.

A poll (`pollMinutes`) or a trigger can run the sync. A webhook trigger whose action invokes it keeps outside systems
out of the board until they fire:

```json
{
  "name": "labeled",
  "source": { "type": "timer", "config": { "every": "1h" } },
  "where": [{ "path": "data.action", "equals": "labeled" }],
  "action": { "_tag": "Invoke", "operation": "backlog.sync", "input": { "source": "lin" } }
}
```

## Configuration (`plugins.builtin.backlog.config`)

| Key                      | Default                                   | Meaning                                                                                                                                               |
| ------------------------ | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `columns`                | inbox, todo, doing, review, done, dropped | Board columns with a category; todo, doing, review and done are required.                                                                             |
| `leaseMinutes`           | 120                                       | Claim length without renewal.                                                                                                                         |
| `reviewMode`             | `human`                                   | Gate for item runs no other rule gates; `off` lets them complete (reconcile then moves them to review).                                               |
| `doneWhen`               | `accepted`                                | `integrated`: an accept moves the item to done only after its workspace integrates; else it is flagged.                                               |
| `promptTemplate`         | built in                                  | Used when the project has no `WORKFLOW.md`.                                                                                                           |
| `refs`                   | `{ link: true, moveToDoing: true }`       | What a `b:<id>` in a thread message does.                                                                                                             |
| `sources`                | none                                      | Trackers; configuring one also turns the plugin on.                                                                                                   |
| `sources[].push`         | off                                       | Send local comments, closes and reopens to the tracker; without it a source is only read.                                                             |
| `sources[].autoStart`    | off                                       | Start an isolated run for a ready issue carrying `label` (or a comment `mention`); `project` required.                                                |
| `pollMinutes`            | off                                       | Scheduled `backlog.reconcile` (tracker API quota and machine time).                                                                                   |
| `parentWhenChildrenDone` | `review`                                  | What a parent does once every child is closed and one is done: `review`, `done`, or `off`.                                                            |
| `readinessAdvice`        | `off`                                     | `decide` asks `decide.ask` whether an item already ready is specified enough; an `underspecified` verdict adds an `advisor:` line to its prompt.      |
| `titleRoutes`            | none (off)                                | Models (and optionally accounts) tried in order to title a capture with a description or a first line over 60 characters; the line moves to the body. |

The built-in is **off by default** (its setup migrates SQLite tables), like the prompt library: `notre plugins enable
backlog`, `notre config set backlog.enabled true`, the board's "Turn on" button, or a `sources` entry turns it on.

## Channels

One `exposeTools` declaration makes `backlog.list/get/ready/split/create/update/move/comment/claim/release/start/reconcile/sync/sources`
agent tools and MCP tools, and `backlog.remove` a destructive one. Pass `ids` to preview each item and add `confirm: true` to delete permanently. On the board, pick items and choose Delete to review their titles together. Failed items stay picked with a reason. The web runtime serves them toclients (each declares its audience, `exposure`, in [src/contracts.ts](src/contracts.ts)); `backlog.tracker.*` and
`backlog.done` stay internal (the done rule's attributed branch is called by a plugin, never by an agent directly).
The web board is this plugin's `backlog.board` panel, an Effect UI island at [src/ui/board.ts](src/ui/board.ts) (declared
in [src/ui-metadata.ts](src/ui-metadata.ts) and opened by the rail foot's Board launcher or the palette; its filter is
the URL's `p.backlog.board.filter`): columns,
drag a card or focus it and press ← / →, an item sheet with status, links, spend, comments and activity, "Start agent"
and "Reconcile". Start agent runs nothing until a person sees what will: it opens the composer's model picker (search,
accounts, effort, fallbacks) for the item, with a line naming the model, the account, the effort and the models a
failure moves to, starting from the route this browser last started an item on, else the model it last picked for a new
thread, else Use for new threads; Start stays disabled until a model is picked, and the start carries that route.
`backlog.start` itself refuses a start that is not an agent's own and names no `agent`, `model`, `route` or
`execution` (`notre backlog start b:<id> --model <provider/model>`), so the TUI board's Start and an MCP call get the
same refusal instead of a default. `backlog.watch` starts with `Subscribed` so a reader never misses a change between its read and its
subscription. A `Ready work` panel (an Effect UI island reading `backlog.ready`, [src/ui/ready.ts](src/ui/ready.ts), the
kind declared in [src/ui-metadata.ts](src/ui-metadata.ts)) lists what an agent can start, why every other item waits, and
opens a row into its reasons, the items it depends on and its children.

## Proof

| Claim                                                                                                                                                                                                                                                        | Check                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| start → review → accept → done with links, receipt, claim released; prompt is the item                                                                                                                                                                       | [test/backlog.test.ts](test/backlog.test.ts) `lifecycle`                                                                                                                                                                                                                                                |
| Two runs in one thread count once in what the item spent                                                                                                                                                                                                     | [test/backlog.test.ts](test/backlog.test.ts) `lifecycle`                                                                                                                                                                                                                                                |
| reject → todo flagged; ungated run → reconcile moves to review (idempotent), never to done                                                                                                                                                                   | same file                                                                                                                                                                                                                                                                                               |
| claim conflict (sequential and concurrent), holder renew, release rules, start refused                                                                                                                                                                       | same file `claims`                                                                                                                                                                                                                                                                                      |
| `b:` parsing and minting; refs in messages link + move; agents cannot mark done                                                                                                                                                                              | same file                                                                                                                                                                                                                                                                                               |
| Attempt tools (fs.write, fs.applyPatch, shell.run) and its AGENTS.md resolve in the attempt workspace, with `project`, from the caller's scope, and with autoWorkspace on; same for a plain auto-workspace thread                                            | same file `attempt workspace` (real `jj`; the four placement tests failed before the fix); a non-JJ caller project runs in place and says why                                                                                                                                                           |
| Done with a pending review refused with a hint; `acceptReview` accepts once; `doneWhen: integrated` lands on main or flags                                                                                                                                   | same file `done governance`                                                                                                                                                                                                                                                                             |
| An attributed done (`backlog.done`) records the real actor, `onBehalfOf` and the reason, and refuses an agent standing in for itself                                                                                                                         | same file `done governance`                                                                                                                                                                                                                                                                             |
| GitHub two-way sync against a fake `gh`, remote close flagged not applied, reopen push, deletion                                                                                                                                                             | [test/github-sync.system.test.ts](test/github-sync.system.test.ts) with [fixtures/fake-gh.mjs](test/fixtures/fake-gh.mjs)                                                                                                                                                                               |
| Linear import/close with the secret resolved server-side; missing resolver reports the fix                                                                                                                                                                   | [test/linear-sync.test.ts](test/linear-sync.test.ts) (in-process GraphQL endpoint)                                                                                                                                                                                                                      |
| Readiness reasons (closed, in progress, claimed, blocked by an open item, open children), dependency edges from `depends-on` and `blocks`, and cycle detection                                                                                               | [test/board.test.ts](test/board.test.ts)                                                                                                                                                                                                                                                                |
| A mention noted before the start links its thread still becomes the attempt; a dependency on an item the body names holds the item back                                                                                                                      | [test/start-once.test.ts](test/start-once.test.ts), [test/dependencies.test.ts](test/dependencies.test.ts), [test/board.test.ts](test/board.test.ts) `one link per target`                                                                                                                              |
| Unknown/self/cyclic links refused, `backlog.ready`, `backlog.start` refused on a blocked item, split (sequential), roll-up to review or done, panel contribution                                                                                             | [test/dependencies.test.ts](test/dependencies.test.ts)                                                                                                                                                                                                                                                  |
| Label or mention on a synced issue starts an isolated run, `maxActive` defers the rest, a second sync does not restart                                                                                                                                       | [test/auto-start.test.ts](test/auto-start.test.ts)                                                                                                                                                                                                                                                      |
| The Ready work panel is one panel kind drawn by the plugin's own Effect UI island: three rows with their reasons, every reason wording, a row that opens its item, the empty state, a failed read and its retry, and two panels that keep their own open row | [test/ready-ui.effect.test.ts](test/ready-ui.effect.test.ts)                                                                                                                                                                                                                                            |
| The Ready work panel lists a ready item, a claimed one, an in-progress one and a blocked one with the reason it waits, and opens a row, at 1280 and 390 px, light and dark                                                                                   | captures [desktop light](../../apps/web/artifacts/backlog-ready/desktop-light.png), [phone light](../../apps/web/artifacts/backlog-ready/phone-light.png), [desktop dark](../../apps/web/artifacts/backlog-ready/desktop-dark.png), [phone dark](../../apps/web/artifacts/backlog-ready/phone-dark.png) |
| Web board: turn on, add, keyboard move, comment, start → review, drag/select done → confirm accepting the review → done (desktop + phone)                                                                                                                    | [plugins/backlog/test/backlog.system.test.ts](../../plugins/backlog/test/backlog.system.test.ts), screenshots `artifacts/backlog-*.png`                                                                                                                                                                 |
| A right click or a held finger on a card starts the whole pick through the bar's sheet, and each item opens the threads started on it (desktop + phone)                                                                                                      | `test/board-ui.effect.test.ts`, `test/backlog.system.test.ts`                                                                                                                                                                                                                                           |

Breaking the review-mode finalize, the claim check or the "never mark done" rule fails 5 of these tests.

## Limits

1. Board reads load every item (bounded by `limit`, max 1000): fine for a personal board, not for 100k items.
2. GitHub and Linear sync read at most 10,000 issues per source per pass, and do not map labels back or sync assignees. A
   read that hits that limit, or that `labels` narrows, never reports an issue as gone. Linear leaves archived issues out,
   so an issue archived there reads as gone.
3. `WORKFLOW.md` front matter (tracker, hooks, agent) is not read yet.
4. A blocked parent does not block its children: readiness looks at an item's own blockers and children, not at its
   ancestors. Start the children first; the parent becomes ready once every child is closed.
5. GitHub and Linear sync imports the issue title, body, labels and comments only: a tracker's parent and relation fields
   are not synced, so a hierarchy lives on the board only.
6. Auto-start needs `sources[].autoStart.project`: a sync run by an automation has no project scope, so a start without
   the configured project gets no workspace and is not attempted.

Choose **Picture** in a backlog reply to attach an image with or without a caption. The board keeps its artifact URI. Tracker sync sends only the caption.
