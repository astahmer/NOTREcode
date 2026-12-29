---
work: plan
id: rempages
workstream: rcjhw814
short: SharedPanels
audience: internal
---

# Panels people share live, and pages that remember

## In one minute

Pi Roam lets several people use the same thing at once: a drawing board, a document, or a small page an agent made. We
have most of those features. **What we lack is the one simple part under them** that makes any panel of any plugin
shared: each of ours that shares something wrote its own store, its own saving and its own "changed elsewhere".

**So we build that part once.** A plugin says in a few lines "this panel is shared". Then what people do in it is saved, shows
on every device and for everybody in the thread, survives a lost connection, and can be read by the agent.

**Its first two users:** the small pages an agent makes (tick a box, reload, still ticked, also on the phone), then the
whiteboard, which today says "Changed elsewhere" when two people draw.

**Then** NOTREui cards; who has a panel open, live cursors and following somebody's view; the agent that hears what
changed, and a page that prepares a message. Last, the sandboxed panels of other plugins. What the whiteboard and the cards built for themselves goes as they move.

**What stays a person's act:** sending. A page may prepare the text; the person sees it and presses send.

Order: (the owner, 2026-12-27 18:49, ask 6aazpwzb): "do we have somth similar? shouldnt we? lets see everything that they
have that we dont that we should & then megacook it".
Order: (the owner, 2026-12-27 20:54, ask n0evg2bb), on one common way for any plugin panel to be shared live: "yeah
exactly; we can then refactor the other stuff we already have using that i guess".
Order: (the owner, same time, ask cc4vy4f5): "what we dont have (from what i understand) is the primitive that makes it
super easy to share stuff in multi etc; basically we have the features but lack some primitives".
Order: (the owner, same time, ask gmcz6735), on live cursors, following a view and pages that send in a person's name: "we
will want that too".

## Work lines

- [ ] Find what Pi Roam has that we lack, decide what to take, and build it. Closes when slices 1 to 6 are on main or refused (ask 6aazpwzb) ^pagekeep
- [x] Step 0: ten pages by agents, before any code. Shows whether agents keep names and keys stable when they change a page. Proof: nine of ten with fresh agents on 2026-12-27, see "What step 0 showed" (from pagekeep) ^pgtest0a
- [x] Slice 1: the shared part for any panel, and its first user: a page keeps what people set, on every device, and the agent can read it. Proof: on main as 8692a9be687 on 2026-12-28, with green unit, browser and preflight runs before it (asks n0evg2bb, cc4vy4f5) ^pgkeep1a
- [ ] Finish the slice 1 checks for a page an agent made, including its saved values and the text shown when scripts cannot run. Resume here when fleet verification is allowed again. The lead reviews the result before handover (ask 6aazpwzb) ^pgfrm5hx
- [ ] Slice 2: the whiteboard is saved per shape and followed live, the second user. Its design is accepted ("Slice 2 in detail"). Two steps are left, in this order: a small trial of the check per shape, then the code. Waits, because nothing new starts before the repairs of the cache and of the notices are live; starts when the lead of the work says so (ask n0evg2bb) ^pgdraw5e
- [ ] The old drawing column of the whiteboard (`scene_json`, renamed `scene_before_sharing` by slice 2) is removed. Kept through slice 2 as the original its copy is compared with; it copies the boards nobody opened, then removes both columns. Starts two weeks after slice 2 is on main (from pagekeep) ^pgsc3ne8
- [ ] An installed plugin's server code sets values, only for the kinds it declares itself, with the rights of the call it is answering and signed with the plugin's name. Left out of slice 2 by its council, which no board needs it for. Starts when slice 2 is on main (from pagekeep) ^pgsrv8et
- [ ] After a lost connection a panel is sent only what changed since (`since` on `sharedPanels.watch`). Its answer must also say when it is complete, or own changes would wait for ever. Left out of slice 2 by its council: sending everything is correct. Starts when a measurement shows that opening large boards again is slow (from pagekeep) ^pgsnce4r
- [ ] Slice 3: NOTREui cards use it and their own state tables go; one value per person, so a page can say "your vote", which it must not promise before. The owner is then asked inside the write itself: today `check` runs just before it, which is harmless for a page and wrong for a lock. Starts when slice 2 is on main (ask n0evg2bb) ^pgcards2
- [ ] Slice 4: who has a panel open, live cursors, and following somebody's view, for any shared panel; guests. Starts when slice 2 is on main and a council has read its design (ask gmcz6735) ^pgface4d
- [ ] Slice 5: the agent hears about changes, can change values, and learns of a page's script errors; a page prepares a message that the person sends. Starts when slice 3 is on main and a council has read its design (ask gmcz6735) ^pghear3b
- [ ] Slice 6: a plugin's sandboxed panel gets the same functions as a page. Starts when slice 4 is on main (ask n0evg2bb) ^pgmv8rst
- [ ] A change made without a connection survives a reload of the browser tab (`packages/web-plugin/src/outbox.ts` with `keep: 'tab'` could hold it). Kept under the installation and the signed-in person: another sign-in in the same tab never reads or sends it, signing out says what is unsent and then deletes it, and after 30 days it is gone. Left out of slices 1 and 2 to keep them small; until then the panel says to keep the tab open. Starts when slice 2 is on main (from pagekeep) ^pgkeept5
- [ ] An installed plugin that imports a module the host does not provide is told which one: today `notre plugins add` says only "Fix counter's setup" (`packages/plugin-host/src/isolation/isolated-plugin.ts`), and the guide's example view (`plugins/reviews/src/ui/review.ts`) imports parts that are not lent. Found with the counter; left out to keep slice 1 small. Starts when slice 1 is on main (from pagekeep) ^pgerrs7x
- [ ] Check whether one wrong panel entry of an installed plugin keeps the whole page from opening, and if so skip that entry and name it. Seen while the counter was built: with an `instanceKey` that was not in `params`, sign-in did not finish; the cause is likely, not proven. Starts when slice 1 is on main (from pagekeep) ^pgbadent
- [ ] A plugin says beside its own operation which right on the thread it needs, so the list has one home per plugin; starts with slice 4 (from pagekeep) ^pgrght6f
- [ ] In an organization, who may read a thread but not approve its tool calls does not see an agent's page: the card is drawn from the tool's result, which D24 (`plans/work/multiplayer.md`) hides from them: viewers, guests and the default share. Not in slice 1: it changes a security rule. Proposal: the answer of `artifacts.put` (id, name, type) stays readable for whoever reads the thread, its arguments hidden. Starts with a decision on that rule, by slice 4 (guests) at the latest (from pagekeep) ^pgseen7a

## The comparison

Pi Roam at revision `295ba95` (MIT), read and never run, against our main at `8837f48d`. "Yes" under Ours means a user can
do it today; "off" means the plugin ships switched off.

### Shared live

| What a user can do in Pi Roam | Ours | Proof | Should we |
| --- | --- | --- | --- |
| Use a page an agent wrote, and it keeps its values (`pi.state`) | No | `packages/web-plugin/src/sandboxed-page.ts`: the frame reports its height only | **Yes, slice 1.** Helps one person alone |
| The agent reads and changes those values | No | same | **Yes, slices 1 and 5** |
| Use a card the agent declares, and it keeps its values | Partly | `plugins/notreui/src/store.ts`: kept, but not live, and the agent cannot read them | **Yes, slice 3** |
| A page's script error reaches the agent | No | same frame | **Yes, slice 5.** The agent repairs its own page |
| A page sends a message to the agent as that person (`pi.send`) | No | same frame | **Yes, slice 5, one step short of theirs:** the page prepares the text, the person sees it and presses send (golden rule 12) |
| A page saves a file after a question (`pi.download`) | No | same frame | Later. The agent can hand over a file with `artifacts.deliver` |
| See who has a page open | Partly | `plugins/presence/src/here.ts`: people in a thread, on a fixed list of places | **Yes, slice 4** |
| Draw on a board together, with cursors and strokes as they happen | Partly, off | [`plugins/whiteboard`](../../plugins/whiteboard/README.md): saved, not live | **Yes:** per shape and live, slice 2; cursors, slice 4. A stroke shows when it is finished |
| Follow somebody's view on a board | Partly | `plugins/presence/src/web/follow.ts`: follows a person to their thread, panel and message, not inside a board or page | **Yes, slice 4** |
| The agent draws on the board and reads it | Yes, off | `whiteboard.draw`, `whiteboard.read` | Nothing to do |
| Send part of a board to the agent with a note | Partly, off | the agent reads the whole board | Later, with slice 2 |
| Write a document together, live | Yes, off | [`plugins/spaces`](../../plugins/spaces/README.md) | Nothing to do |
| Write a prompt together, live | Yes | [`plugins/drafts`](../../plugins/drafts/README.md) | Ours goes further |
| Comment on a passage and send it to the agent | Yes | [`plugins/annotations`](../../plugins/annotations/README.md) | Nothing to do |

### People and access

| What a user can do in Pi Roam | Ours | Proof | Should we |
| --- | --- | --- | --- |
| Invite people, give them roles | Yes | [`plugins/members`](../../plugins/members/README.md), [`plugins/invites`](../../plugins/invites/README.md) | Nothing to do |
| Keep a place private | Yes, per thread | `threads.share`, `threads.access` | Nothing to do; no "places" |
| Choose per board who looks, draws or clears | Partly | the thread's rights apply | **No.** One set of rights per thread is easier to explain |
| Reach the machine from anywhere through a relay | Yes | [`plugins/tunnel`](../../plugins/tunnel/README.md); [`plugins/relay`](../../plugins/relay/README.md) and `carrier-iroh`, both off | Nothing to do |
| Open a port of the machine to others | Yes, off | [`plugins/portals`](../../plugins/portals/README.md) | Nothing to do |
| Mention a person | Yes | [`plugins/comments`](../../plugins/comments/README.md): `@name` reaches their inbox | Nothing to do |

### Agents and work

| What a user can do in Pi Roam | Ours | Proof | Should we |
| --- | --- | --- | --- |
| Start subagents, let agents write to each other | Yes | [`plugins/delegation`](../../plugins/delegation/README.md), [`plugins/agent-mail`](../../plugins/agent-mail/README.md) | Nothing to do |
| Search all sessions by their text | Yes, off | [`plugins/sessions`](../../plugins/sessions/README.md) | Nothing to do |
| Review changes with comments for the agent | Yes | [`plugins/reviews`](../../plugins/reviews/README.md) | Nothing to do |
| Keep a terminal across a restart | Yes | [`plugins/terminal`](../../plugins/terminal/README.md) | Nothing to do |
| Use MCP servers | Yes | [`plugins/mcp`](../../plugins/mcp/README.md) | Nothing to do |
| Work on a machine over SSH | Yes, off | [`plugins/compute-ssh`](../../plugins/compute-ssh/README.md) | Nothing to do |
| Keep prompts for reuse | Yes, off | [`plugins/prompt-stash`](../../plugins/prompt-stash/README.md) | Nothing to do |
| Switch tools and skills on or off per place | Partly | per agent preset: [`plugins/agent-presets`](../../plugins/agent-presets/README.md) | Later. Nobody asked; a preset covers it |
| Classify text with a chosen model | Partly | [`plugins/decide`](../../plugins/decide/README.md) answers yes or no | Nothing to do |
| Make images with a chosen model | Unknown | no operation found by name; not searched further | Not part of this question |

### Running and extending it

| What a user can do in Pi Roam | Ours | Proof | Should we |
| --- | --- | --- | --- |
| Back up and restore | Yes | [`plugins/backup`](../../plugins/backup/README.md) | Nothing to do |
| Back up on a schedule | Partly | a trigger that calls `installation.backup`; nothing sets it up | Later. One switch in Settings would do |
| Keep secrets out of files | Yes | `plugins/secret-stores`; password managers through [`plugins/secret-vaults`](../../plugins/secret-vaults/README.md), off | Nothing to do |
| Create, check, install and switch a plugin | Yes | [`plugins/plugin-manager`](../../plugins/plugin-manager/README.md) | Nothing to do |
| Test a plugin with a ready kit, page included | Partly | [`packages/conformance`](../../packages/conformance/README.md) checks a plugin; its page needs our own test packages | Later, with the design for plugins that ship as source |
| Arrange panels in a grid | Yes | [`plugins/docklayout`](../../plugins/docklayout/README.md) | Nothing to do |
| See the thread's title in the browser tab | Yes | `apps/web/src/web/shell/shell-view.ts` | Nothing to do |
| Use it in another language | No | no translation found | Later, and only when a user asks |
| Rules an administrator sets for a machine | Partly, off | [`plugins/policies`](../../plugins/policies/README.md): a person's rules refuse calls; no machine-wide file | Later, when a company asks |

A panel of ours can be live today, but each one builds it alone: a table, a `subscription` operation, a right on the thread
(`pgrght6f`), a way to save, and an answer to "somebody else changed it". That is the part to build once.

## The shared part

A **shared panel** is one thing people share inside a thread: one page, one board, one card. A plugin declares its kind; the
rest is the same for all.

**What a plugin writes**, next to its own operations:

```ts
sharePanel({
  kind: 'whiteboard',        // one owner per kind; a second one is refused when the plugins load
  value: BoardElement,       // the Schema each value is checked with, on the server
  writers: 'anyone',         // or 'people' (the default): an agent is refused
  limits: { keys: 5_000, valueBytes: 64_000, totalBytes: 8_000_000 },
  resolve: ({ thread, id }) => …,   // optional: which stored state this id stands for, and why it is closed for writing
})
```

**What its panel writes:** `const board = yield* openSharedPanel({ thread, kind: 'whiteboard', id })`, then `board.values` (a
stream, the saved values first), `board.set(key, value)`, `board.remove(key)` and `board.notice` (not connected, only reads,
a newer value won). Waiting, retrying and giving way are in there, once.

| Operation of the new plugin `shared-panels` | Kind | Right on the thread | What |
| --- | --- | --- | --- |
| `sharedPanels.get` | query | read | What is stored for a thread, for one kind or for one panel. Agents, CLI, MCP |
| `sharedPanels.watch` | subscription | read | One panel: its values, then what changed |
| `sharedPanels.set` | mutation | queue | One or more values of one panel, saved together |
| `sharedPanels.kinds` | query | | The declared kinds as data: owner, writers, limits |
| `sharedPanels.check` | query, internal | | Asked before a read or a write: the owner says which state `(thread, kind, id)` stands for, whether it is closed, and whether the values fit its Schema |
| `sharedPanels.refresh` | mutation, internal | | The owner says that this answer changed, so open panels ask again |

`sharePanel` makes two contributions: an entry in `kinds`, and the `impl` of `check` for its own kind only (`matchKey`, as
`backlog` does per source). The kernel refuses two owners of one kind by itself. The check runs in the owner's plugin because
a Schema cannot travel in an answer. The declaration lives in `packages/runtime-contracts`, so a plugin shares a panel
without importing `shared-panels`, and nothing breaks while that plugin is off.

**Why a store of its own, beside what we have.** When two people change one value at once, the server must put them in order,
check each value against the kind's Schema and tell the one who lost. Yjs (`plugins/drafts/src/document.ts`) joins the letters of
a text: for one value it keeps one of the two without telling anybody, and it cannot refuse a change. The page's sync engine
([web-sync-engine](web-sync-engine.md)) keeps answers fresh in the browser and stores nothing of record, and
`packages/outside-sync` compares our work items with an outside tracker. So long text in a shared panel is a draft the panel
names by its id, and the store of `page-state` becomes this one instead of a fourth.

**Whom it reaches.**

| Who | Slice 1 | What the others need, without a change to these operations |
| --- | --- | --- |
| People on the same server, on a computer or a phone; agents, CLI, MCP | Yes | |
| Guests | No, refused | The `guest` exposure and a choice per kind (slice 4) |
| Somebody on a paired server or another installation | No | A route beside the thread's others (`plugins/paired-servers/src/server-thread-routes.ts`, `plugins/federation/src/remote-thread-routes.ts`); the thread's server keeps the only copy |
| A Cloudflare Worker | Unknown | The store uses only `SqlClient`, which has a Durable Object layer; not tried |

For that, four rules hold from the start. `thread` is a field of its own in every input, because both routes rewrite that field
and nothing else. No thread id goes into a key or a panel's id. The writer is read from the call, never from its input. Two
writes are kept apart by the database, not by a lock inside one process.

**Why the first version of the contract was too narrow.** It was built and tested on 2026-12-27 as `pageState.*`, and nothing
of it is on main. Eight things are corrected before anything else uses it; the fourth review found the repeated write and the transaction, reading the built code found the late call:

| Too narrow | Now |
| --- | --- |
| A panel was named by a stored artifact, and only by one | `(thread, kind, id)`; the page's kind resolves its artifact |
| The errors said "not a page" and "an older version" | One reason, `closed`, with the words the kind gives |
| Only people could write, so `whiteboard.draw` could not | The kind says who may write |
| One value per call, so a group of shapes moved in pieces, and nothing could be removed | A call holds up to 500 changes. One that is refused refuses the whole call; a held-back one that gives way (rule 3) gives way alone, and the answer says so per change. A change without a value removes the key |
| Fixed limits, and any JSON | The kind's limits, under a ceiling of the installation, and the kind's Schema |
| A repeated write was recognised only while nobody else had changed the key since, so a late repeat could undo a newer change | The server keeps, per panel and browser tab, the last write it counted and its answer. A repeat gets that answer again |
| A call that came after a later one of the same tab was answered as saved, and was not | Refused as late; a panel sends one call at a time |
| The current value was read in one step and the new one written in another | One database transaction |

**Added later, each a new optional field, so slice 1 stays small:** a write that names the revisions it depends on and is
refused whole when one changed (slice 2: an agent's `draw` moves shapes it has read); going on from a revision after a lost
connection instead of sending every value (`^pgsnce4r`); a panel that belongs to a project (slice 2); the values a kind's check must
see, such as a card's lock (slice 3); one value per person, whose key the server makes (slice 3); a kind's own measure of a place (slice 4).

Every element of `watch` has a tag, `Values` today, so slice 4 adds `People` without changing the first. **A kind nobody
declared cannot be watched or written**, and the refusal names the step: nobody can say which state an id stands for, or what fits.
`get` still lists what is stored and says that its owner is off. **A shared panel belongs to one thread**, because the thread's
rights say who may read and write; everybody who may read the thread may read all of it.

**What moves onto it.** Read in the code on 2026-12-27:

| Feature | What goes | What stays | Slice |
| --- | --- | --- | --- |
| Whiteboard | the autosave in `plugins/whiteboard/src/ui/canvas.ts` and the "Changed elsewhere" state in `src/ui/boards.ts`; the `scene_json` column and the write that names a revision in `src/store.ts` | the boards list, `draw`, `read`, `export` | 2 |
| NOTREui cards | the tables `notreui_cards` and `notreui_shared` with `getState`, `putState` and `unanswered` in `plugins/notreui/src/store.ts`; `notreui.state.get` and `.put`; the refused-write branch in `src/ui/card.ts` | saved cards; the lock and the answer, as values the server checks; "no secret is stored", from then on refused by the server too; `notreui.closed.watch`, which is about messages | 3 |
| A plugin's sandboxed panel | nothing: `plugins/docklayout/src/ui/frame-protocol.ts` can call an operation but not follow one, so it gains `notre.state` | the rest of its protocol | 6 |

**What does not move, and why:** the carets of shared drafts (a draft can exist without a thread, and its place is a point in a
Yjs text) and "is typing" (the thread list reads it, and presence decides who is seen): the first version of this list moved both, and both
reviewers found the reason against it. The curve that smooths a cursor, `plugins/drafts/src/ui/perfect-cursor.ts`, does become one shared
module when slice 4 draws cursors. Also the text of drafts and spaces (two people type inside one value; Yjs joins letters);
one person's unsent text (`plugins/drafts/src/kept-store.ts`: private to its writer, joined with the last agreed text); comments,
annotations, goals and workstream items (records with their own rights and history, live already); presence itself (it
covers terminals, paired devices and agent runs, and it owns who may be seen).

## Slice 1 in detail

**What a user can do.** Tick a box on a page an agent made; it is still ticked after a reload and on the phone. Ask "what is
left?" and the agent knows.

**What a plugin author can do.** Share a panel with one declaration and `openSharedPanel`, without a table, an operation or a
line about reconnecting.

**What an agent writes.** `<meta name="notre-page" content="trip-checklist">`, then
`notre.state.on(values => draw(values))` and `notre.state.set('done/passport', true)`. `on` is called once with the saved
values and again after every change, also one from another device, so a page has one way to draw. A `set` before that first
call is refused, or a page's defaults would overwrite what was saved. One key per item, never a list. A page without the
tag draws as it does today.

**How it works.** `shared-panels` keeps the values and knows nothing about pages. The `artifacts` plugin declares the kind
`page`: it keeps which stored artifact is which page, and its `resolve` answers from that.

1. **The server decides which page it is.** A `finalize` step on `artifacts.put` reads the tag from the stored bytes and notes
   `(thread, page) → newest artifact` before the call answers, so the card never asks too early (an observer runs beside the
   call and could be late). The thread is the one the call runs in, or the one the put names when it runs in none. A
   counter orders the versions, because storing the same bytes again keeps the first date. A failure here is logged and never fails the put; the
   card then says it is not saved. The card sends its thread (from the slot, never from the artifact) and its artifact.
   A name inside a frame message is ignored.
   This naming lives in `artifacts`, in its own table. When it changes, `artifacts` says so, and every open panel of that thread asks
   again which page it is.
2. **Only the newest version writes.** An older one shows the values and says "A newer version of this page is below".
   **Two pages never share values by accident.** A changed page says that it goes on from the earlier one:
   `<meta name="notre-page" content="trip-checklist" data-continues>`. Without that word, a different page under a name the
   thread already has gets a name and values of its own (`trip-checklist-2`), and the answer to the put tells the agent both
   names and what to add if it meant the earlier page. So a forgotten word starts an empty page and is said at once; the
   earlier page and its values stay as they were.
3. **One row per value**, `(thread, kind, panel, key) → value, revision, updated_at`. A removed key keeps its row
   without a value, so a late write still meets the newer revision. The server orders the writes; between two sent at once, the later one wins. A held-back write is compared first, as below. Not Yjs: a value is replaced whole, and CRDTs
   are kept for drafts and pages written together ([multiplayer](multiplayer.md)).
   **An old page never undoes a newer tick:** a write sent at once always wins. One held back while the connection was gone
   says so and names the revision it saw; it gives way when somebody else changed the key since, and the card shows the
   newer value and says so. Each write has an id, so sending it twice counts once, also when somebody else changed the key in
   between, and a page's own earlier write never beats its later one.
   **A write nobody pressed for gives way too.** A page that converts old values on opening writes by itself. The bridge sends
   a `set` made without a recent press or key like a held-back one, with the revision it saw. Two people opening the page at
   once convert once, and a late conversion never undoes what a person set. For somebody who may only read, the bridge sends
   nothing: the page draws the change in that window alone, and the card says it is not saved. Only the last held value of a key is sent. Writing the value that is already there does nothing.
4. **What is written belongs to the page, not to a person.** A script can write without a press, so no name is kept and the
   agent is told "written by the page", which is never an answer or an approval. That is this kind's rule: a kind may say otherwise. A vote that counts per person needs keys the server makes; that is slice 3.
5. **The bridge** goes into the page's own document beside its height reporter, because `document.open` drops anything the
   frame held before. Values travel by message, never by loading the page again. Full screen is a second frame, so waiting
   writes are sent before the switch.
6. **Never a silent loss.** With the plugin off, no connection, no right to write, or no scripts, the card says "Changes on
   this page are not saved".
7. **Limits** of a kind that names none, and of a page: key 200 characters, value 16 kB, 1,000 keys and 256 kB per panel. Removed keys do not count; past the limit on keys the oldest of them are forgotten.
   Values go when the thread is purged, by the way drafts do it (`packages/runtime-contracts/src/thread-purge.ts`). A thread
   that moves to another server and back starts without them. A page has no values in a fork: its card says
   they are not saved until the agent shows the page again. One stored while `shared-panels` was off keeps them once it is on.
8. **Only the card in the thread** has the bridge. File previews, Deliverables and question previews do not. No guests (the
   operations do not declare the `guest` exposure) and no other installation.

**Why not NOTREui's own table.** It saves a whole card at once, refuses a late write, holds locks and answers, and strips
secrets. Starting there would mix four changes in one. That is the written reason golden rule 15 asks for, and it ends with
slice 3, which moves the cards and deletes the old tables.

**Size:** medium. About 800 lines of code and 700 of tests, most of it one plugin and `openSharedPanel`; the rest is `sandboxed-page.ts`,
`render-card.ts`, the rights lists in `members`, the paragraph for agents (`artifacts.put` and
`plugins/agent-loop/src/settings.ts`) and the lists every new plugin joins. An estimate, not a measurement. The executor
briefs: store and operations; identity and purge; the frame's side of a page; the contract made general; `openSharedPanel`; the card;
registration and the paragraph.

**Tests, each red first:**

1. A value set through one connection reaches a second, and is there after the store is opened again.
2. Two connections set different keys at once: both stay. Same key: the later one, on both. A phone ticks while the laptop
   is offline with an older value of that key: the tick stays when the laptop is back. Tick, lose the
   answer, untick: it ends unticked. Tick, lose the answer, somebody else unticks, the tick is sent again: it stays unticked,
   and the first person is told that somebody changed it since.
3. A new version with the same name keeps the values; the older version's write is refused. The same
   when another agent stored the newer one. A different page with the same name and no `data-continues` shares nothing, and
   the put's answer says so.
4. The same bytes stored in two threads keep two sets of values.
5. A frame message that names another page or thread changes nothing there; a put that names another thread than its own
   binds nothing there.
6. Somebody who may only read gets the values and a refused write; the card says it is not saved. A page that converts on
   opening draws the converted values for them and sends no write. Opened by two people at once, it converts once, and a value
   a person set in between stays.
7. A purged thread leaves no value, also when the purge stops half way.
   Two connections write through two stores on one database file: none is lost and no revision is given twice.
8. A plugin written inside the test shares a counter with one declaration and `openSharedPanel`; two devices see each other, one
   goes offline and comes back, and neither its code nor the contract holds a word about pages. A kind nobody declared is refused
   and the answer names the step. A value its Schema does not take is refused. A removed key is gone on both devices. Of a call with
   one bad change, nothing is saved.
9. A page without the tag opens no subscription. With the plugin off, the page draws as today.
10. In two browsers at once, desktop and phone: a tick in one shows in the other; tick, reload, still ticked; tick, full screen, still ticked; a page that tries to
   navigate away with its values is stopped.

**Done when** (conditions of the orchestrator, 2026-12-27):

1. The repeated tick is tested on its end value: A ticks, the answer is lost, B changes it, A's tick arrives again; B's value
   stands and A is told. Red on the code before.
2. The two seats that reviewed the contract read the corrected contract together with the built code and score again. Under 7
   from either: its finding is named and repaired, and the scores are not averaged.
3. It holds only the shared part, pages, and the counter as proof. What goes past that is cut and named in the handover.
4. Two copies of the counter side by side at 1280 and one at 390 are photographed for the orchestrator.

**Step 0, before the code.** Give ten agents the paragraph and a small task each, then ask for a change ("add two items,
reword one"). The pages are read, not run: the tag, the `on` and `set` calls and their keys. Pass: at least nine of ten keep the page name and every key of an unchanged item. Below that, change the
paragraph and try once more. If it fails again, stop: no store can repair ticks that land on the wrong item.

### What step 0 showed

Two runs on 2026-12-27 with DeepSeek V4.1 Flash, judged by reading both versions of each page, never in a browser.

| Run | Name kept | Rows passed | What failed |
| --- | --- | --- | --- |
| First, one agent for all ten pages | 10 of 10 | 9 of 10 | A saved 80 kg was read as 80 lb. The sentence about meaning was added for this |
| Repeat, ten fresh agents, six new kinds of page | 10 of 10 | 9 of 10 | Tom moved out and Mila took the room: all of Tom's chores were drawn as Mila's, and the page did not say so |

In the repeat all four changes of unit or scale were handled: people to pots, five stars to ten, hours to minutes, kilos to
pounds. One model was tried; other models are unknown.

**The paragraph for agents**, word for word as it passed in the last of three more rounds:

> A page can keep what people set in it: after a reload, on their other devices, and you can read it later. Give it a
> name in its head, `<meta name="notre-page" content="lisbon-may-packing">`: a short name that says what the page is
> about. Then call `notre.state.on(values => draw(values))` once. It is called with the saved values (an object, empty
> the first time) and again after every change, also one made on another device, so draw everything from it. Save with
> `notre.state.set('done/passport', true)`; only after that first call. Save at every change, each typed letter too,
> straight from the event: only the newest value is sent, so the page needs no timer. Use one key per item, never one
> key for a list. A key says which item it is, not its position and not its wording. When you change a page later, send
> the whole page again with the same name and `data-continues` beside it, `<meta name="notre-page"
> content="lisbon-may-packing" data-continues>`: only then it goes on with the values saved so far. When they want
> another one besides and keep the first, make a second page with a name of its own, without that word, and leave the
> first as it is. Keep the key of every item that is still on a changed page, also when its text changes. A saved value
> keeps its meaning too: when what it stands for changes, its unit or its scale for example, give it a new key. To carry
> the old value over, read the old key and convert it while you draw, or save the result under the new key only: saved
> under the old key, it would be converted again at the next opening.

These rounds tested the word `data-continues` on a changed page (rule 2), a second page beside the first, and that a converted
value is saved under a new key only. Each had six fresh agents of the same model; the pages were read, not opened in a browser.

| Round | Name and word right | Converted value right | What failed, and what changed |
| --- | --- | --- | --- |
| 1 | 6 of 6 | 3 of 3 | A typed comment was never saved: the page's own timer lost it. Added: save each typed letter straight from the event |
| 2 | 5 of 6 | 3 of 3 | A second packing list was put on the first page. Added: another one besides is a second page with its own name |
| 3 | 6 of 6 | 3 of 3 | Nothing against the criteria |

After round 2 one criterion was corrected, before round 3 began: a name that becomes part of the keys may be saved when the
person confirms it, not at each letter.

**What the pages showed besides, for slice 1:**

1. Two pages saved their converted values by themselves on opening. So a `set` right after the first `on` is normal, and one
   that is refused, for a person who may only read, must not break the page.
2. Counters save the old number plus one: two presses at the same moment on two devices count once.
3. Votes are keyed by a typed name, so two people with the same name share a vote. This is the vote per person that comes
   with slice 3.
4. A saved filter changes the screen of everybody who has the page open.
5. In round 3 the film vote saved the typed name under one key for everybody. When a second person types their name, the first
   person's field changes to it and their next vote counts for the second person. The paragraph does not prevent this yet.
   Until there is one value per person, a page must not promise "your vote". Slice 3 closes this: it brings the value per
   person, and then tells agents to use it for votes and names (`pgcards2`).

**No month of waiting.** The first plan let slices 4 and 5 wait for proof that pages are opened again. The owner wants them
(gmcz6735), so they follow in order.

## Slice 2 in detail: the whiteboard

A design, read against the code on 2026-12-28; nothing of it is built. A council read it once (5 and 5 out of 10) and this text holds
its repairs; the table at the end says what became of each finding. Building starts when slice 1 is on main.

**What a person gets.** Two people draw on one board and both drawings stay. An agent's `draw` appears while they draw. "Changed
elsewhere" and "Load newer version" are gone, because nobody has to choose between two boards any more. Old boards open as before.

**What is one value.** The kind is `whiteboard`, the id is the board's, `writers: 'anyone'`.

| Key | Value |
| --- | --- |
| `shape:<id>` | One Excalidraw element, whole, with the same id inside. A removed one stays, marked `isDeleted`, as Excalidraw does |
| `file:<id>` | The picture's address in the file store and its type, never its bytes |
| `view:background`, `view:grid` | The two settings a board stores today |

The boards list keeps its table (title, project, thread, dates, deleted). A board's revision becomes the panel's, and may be 0.

### Which change stays

**The one the store took first; the other is told, and puts its own change on top when both fit.** The store decides alone, inside its transaction,
and every screen shows what is stored. Excalidraw's version numbers decide nothing, and its `reconcileElements` is not used: a change that wins by its
number throws away one that was already answered as saved, without a word to whoever made it.

```ts
startsFrom: 'shape:'   // for these keys a change names the revision it was made on; the others keep slice 1's rule, the last write stays
```

1. A change of a shape names the revision it was made on (`from`; 0 for a new shape). When that is still the stored one, it is taken.
2. Otherwise it gives way, and the answer brings the kept value and its revision. That holds for a removal too, for a change made on a shape that was
   removed meanwhile, and for one made without a connection; slice 1's `held` is not needed for these keys.
3. Changes that belong together (a box, its label, an arrow with its two ends) go in one call with `together: true`: when one gives way or is refused,
   none is saved. Such a call is never taken apart, as slice 1 does with single values.
4. A change without a value is refused for these keys: a removed shape stays, marked. The owner's check is given the key with the value, and refuses a shape
   whose id is not the one in its key.

**After giving way the canvas tries to keep both.** It compares what this person changed with what the other one did, by these parts of a shape: place, size, angle and
points together; text and its size together; place in the drawing order; the list of arrows and labels tied to it, joined by id; each other
setting by itself, such as a colour. Parts only this person changed go on top of the kept value and are sent again from its revision, three times at
most. So somebody can drag a box while an agent ties an arrow to it or another person colours it. When both changed the same part, or the shape was removed,
the kept one stays and the panel says so: "1 shape you changed was changed by somebody else at the same time" or "… was removed by somebody else".

A tab sends one call at a time. A change made while one is under way starts from the revision that call's answer brings. A call whose answer was lost is sent again and
gets its first answer, as in slice 1. A large paste goes in parts of at most 500 changes, cut between groups; when a part is refused the
rest is not sent, and the panel says how many shapes are not saved.

### The canvas

1. It draws what is stored, with this person's own unsent changes on top. That is what `openSharedPanel` gives already. After an
   answer that says "gave way", what fits goes on top of the kept value, and the rest of the own change goes.
2. It sends only shapes this person changed, when they let go; a text when its field closes. Strokes are not sent while they are drawn.
3. A shape in the hand (dragged, resized, drawn or its text open; the canvas notes this itself, Excalidraw's own guard knows only two of the four) is not replaced
   until it is let go.
4. What arrives does not enter the undo history: undo takes back my own change, never somebody else's. It is not sent back either, nor are
   the repairs Excalidraw makes when it loads elements.
5. The drawing order follows from what is stored alone: `index`, then the shape's id. When two people add a shape at the same moment, both get the
   same `index`; the canvas and `export` then give the editor distinct places by one and the same rule, without a new version. Who puts a shape between two such
   neighbours stores the neighbours' distinct places in the same call, as changes that belong together; otherwise the shape would jump. When a neighbour changed
   meanwhile, the place is worked out again from the new values.

### Agents

`draw` reads the board, gives each new shape a place after the last one (`index`, with the fractional indexing Excalidraw itself uses, adopted), and
binds arrows by changing the shapes they touch: one group, each change from the revision that was read. The id of a removed shape is refused like one in use. When a shape changed
meanwhile, `draw` reads again, three times at most; then it changes nothing and its error names those shapes, by id and by their text. The server
raises Excalidraw's `version` and `versionNonce` on every shape it changes, because the editor sees by them that it has to draw anew.

`draw` takes an optional `idempotencyKey`. It is kept with the write and its answer (the store's record of repeated writes, 30 days), so a call sent again after a lost answer
returns the ids of the first one and does not draw twice. Without it a repeat draws again, as today, and the description says so.

`whiteboard.update` changes the shapes it is given and removes the ids it is given; it no longer replaces the whole drawing. It must name the revision
of each one, and is refused whole with the names of those that changed, so an agent never writes over a person's newer change.

### Whose board it is

`sharedPanels.*` name one owner: a thread, a project or the installation (`scope`, a column the store has already). A board with both follows its
thread. **Nobody may read or change more than today, and nobody who reads a board today loses it.** The right is asked by `shared-panels`
itself, on every `get`, `watch` and `set`, also when the whiteboard plugin is off. A picture's address is only taken from somebody who may read that file. One test per
operation (`list`, `read`, `create`, `update`, `draw`, `export`, `remove`, `restore`, and `get`, `watch`, `set`), each for all four sorts of board, as owner, as
a member with the right, as a member without it and as a guest.

**When its thread is deleted for good, a board stays**, as today. Before the thread's values go, the board moves to the installation, for whoever manages
it; not to the project, because that could show it to more people. The preview of the deletion names it. A board whose thread is gone already when it is
copied goes the same way.

### Pictures

The canvas stores the bytes with `artifacts.put`, then sets `file:<id>` and the shape. The board holds the file (`artifacts.hold`) as long as it exists. Somebody
who sees the shape first sees Excalidraw's placeholder until the file is there.

### Old boards

1. The start copies nothing, and nothing is copied in the background. `list`, `read` and `export` use the original until there is a copy.
2. A board is copied when it is opened in the panel or first drawn on: pictures into the file store, then all values with one internal call, in one transaction. Until then its panel is closed,
   so nobody writes into half a copy, and a copy that broke off is simply made again. Two that come at once copy it once.
3. A missing `index` is given in the order of the elements. The copy is compared with the original: ids, number and content. When it
   does not match, the board opens read-only from the original, says why and offers **Try again**.
4. Then the original moves from `scene_json` to a second column, for this board alone.

**When an older version of the plugin comes back** (`plugins.revert`, or by itself after faults), it still lists every board and opens those that were not copied. A copied one it cannot open,
because its `scene_json` is empty: it reports a storage error, and neither shows an old drawing nor saves over the new one. The newer changes stay in
the shared panel, `sharedPanels.get` reads them, and they are back with the newer version. The old version's hint is misleading there (it speaks of the
database file); it cannot be changed any more. A test runs the older code against a copied board. A later line copies the last boards and removes both columns (`^pgsc3ne8`).

**Without `shared-panels`** the list still opens, and so does a board that was not copied, to look at; any other says that it needs that plugin and offers to turn it on.

### Limits and the first load

20,000 shapes, 1 MB for one shape and 8 MB for one board without its pictures, or `maxSceneBytes` where somebody set that higher. Removed shapes stay and
count; a full board says so. All three are above slice 1's defaults or near them, and hold only if the trial shows it.

**The first load does not grow.** The code goes into the chunk a board loads by itself (`src/ui/canvas.ts`). The limit of 425,000 bytes is not
raised; the existing budget test is the proof.

### The trial, before the store is fixed

On a scratch home, not kept as product code:

| Question | It passes when |
| --- | --- |
| Two editors and a `draw` loop change the same ten shapes 1,000 times, some removed, with drops of the connection | Both screens and the store end equal, no removed shape comes back by itself, and every change is either in the store or was reported to whoever made it |
| Boards of 5,000 and 20,000 shapes: open, move 500 at once, one write | 5,000 opens no slower than today; if 20,000 does, the limit goes down to what holds |
| The owner's check inside the write (slice 3 needs it) | A lock set between check and write refuses the write, and no two calls wait for each other |

### Tests that must exist

Two browsers draw at once and both keep everything. Each rule of "Which change stays"; two change one shape in different parts and both stay; in the same part and the second is told. A shape in the hand, for all four ways. Undo leaves the other person's shape. Two
shapes with one `index`, and a third put between them, end in one order on both screens and in `export`. A refused box arrives neither with nor without its label.
A `draw` sent again with its key draws once. A tab away for a day brings nothing back. An old board with a picture opens the same; a copy that fails can be tried again. A board
outlives its thread. Two panels of one board stay in step. One phone run at 390 px. The slice 1 follow-up (`^pgfrm5hx`) covers pages: **a page that points its own frame at another address stays
where it is, and no request leaves**, on a local listener that counts requests.

**In this order, each its own line:** the tests of rights; the trial; the store (owners, `startsFrom`, groups); old boards and pictures; the canvas;
`draw` and `update`.

**Not in it, each with its line or slice:** sending only what changed after a lost connection (`^pgsnce4r`), changes that survive a reload (`^pgkeept5`), the call for an installed
plugin's server code (`^pgsrv8et`), cursors and names (slice 4), strokes while they are drawn, joining two people's letters inside one text shape: the text saved first stays, and the other person is told.

### What the council found

Two seats, Opus 5.6 and Astra 6.3, read design and code on 2026-12-28 and ran nothing.

| Finding | Raised by | What became of it |
| --- | --- | --- |
| Deleting a thread for good would delete its boards | Opus | The board moves to the installation first |
| A removed shape can come back from a tab that was away | Astra | Rule 2; removed shapes are no longer forgotten |
| An agent's change without new numbers is dropped | both | Numbers no longer decide |
| `update` with old values overwrites a person | Opus | It must name the revisions |
| `reconcileElements` works against our order, and at equal numbers keeps the screen's copy | both | Not used; the store's answer counts |
| A shape put between two with one place jumps | Opus | The neighbours' places are stored with it |
| Copying on opening had no way in, and could be written into | Opus | One internal call, one transaction, closed until then |
| The rule did not fit pictures and settings, and removing went round it | both | It holds for the shapes' keys only; the check sees the key |
| Groups are sent in pieces after a refusal | both | Groups are never taken apart |
| `held` is a second rule | Opus | Replaced for these keys |
| An answer with only the changes would leave own changes waiting for ever | Astra | Not built here; noted at `^pgsnce4r` |
| With its plugin off, a board's rights would not be asked | Astra | `shared-panels` asks them itself |
| An empty board has revision 0, which the contract refuses | Opus | Allowed |
| Renaming the column closes every board to the older version | Opus; Astra would accept it | Per board, when it is copied |
| 256 KB for a shape can be less than an old board holds | Opus | 1 MB |
| Too much in one slice: kept changes, `since`, installed plugins, copying in the background | both | Lines of their own, or gone |

Astra then looked only for a sequence of two screens and an agent that ends different or loses a change without a word. It found three, and none for the copying of old boards:

| Sequence | What became of it |
| --- | --- |
| A's red is saved and answered; B's move, made without seeing it, wins by its number; A is never told | The rule of the numbers is gone: what was saved first stays, both parts are kept where they fit, and otherwise the second is told |
| Somebody puts a shape between two neighbours while an agent changes one; the agent's text is undone | The neighbours' places are changes that belong together, each from the revision that was seen |
| The answer to a `draw` is lost, the agent sends it again, and the drawing is there twice | `idempotencyKey` |

## The later slices

Each has a council before its code.

| Slice | A user can | Size | Main tests |
| --- | --- | --- | --- |
| 2 | Draw at the same time as somebody else and lose nothing | Medium | Two people add shapes at once: both stay; the shape in your hand is not replaced; an agent's `draw` shows live; old boards open as before |
| 3 | Fill in a card on the laptop and see it on the phone at once, without "changed elsewhere" | Medium | Two cards, two fields, no refusal; locked and answered cards refuse; a secret is still never stored |
| 4 | See who has a page or board open, see their cursor with their name, and press their face to follow what they look at | Medium to large, with a rights review | Below |
| 5 | Write "what is left?" and the agent already knows three values changed; press a button on a page and find its text ready to send; see the agent repair a page whose script failed | Small to medium | The line cards already add to the next message (`plugins/notreui/src/unsent.ts`) also names pages, and never starts a turn; a prepared text is never sent by itself; an error reaches the agent once; the agent's write shows live |
| 6 | Use a plugin's sandboxed panel together, like a page | Small | A sandboxed panel shares a value and cannot name another thread |

**Slice 2** has its own section above, "Slice 2 in detail". Nothing is ported from Pi Roam: no code of theirs is used.

**Slice 3.** A card's lock and its answer are checked on the server inside the write, or a second window could write past
them; a small trial of that check comes before slice 2 fixes the store.

**Slice 4, what is settled before its council:**

1. **One operation, nothing stored.** `sharedPanels.show` says where this tab points and what it looks at; `watch` gives it to the
   others as `People`. It is kept per open panel, not per tab, and goes when that panel's `watch` ends. With presence off, nobody is shown. At most ten a second per tab, the latest one always sent: this is how the
   carets of drafts work today.
2. **The server puts the name on it**, from the signed-in person, never from the page.
3. **Presence decides who is seen.** The server enforces it, not the page. Somebody who chose Invisible is shown to nobody; with "Hide where I am" a face shows and
   no cursor or view (`presence.setStatus`).
4. **A place is told in the content's own measure** (a point on the board, an item of the page), never in screen pixels, so a phone and a
   desktop agree. A page gets cursors only by telling its items; otherwise it has faces.
5. **Following adds to what we have** (`plugins/presence/src/web/follow.ts`): the same press on a face, the same frame and Stop, and your
   own scroll or key ends it, also inside a page's frame, which has to report it. Presence knows five places by name today and
   needs the kind and the id. Nobody is moved who did not choose it (multiplayer D2, D7).

**Slice 5, a page that prepares a message.** `notre.compose(text)` after a press puts the text in the thread's composer, where the person
reads, changes and sends it. A text already there is kept. It works for a person only, in the composer of the thread the card is in, is limited in length and
how often, and says that the page wrote it. The council decides what happens while several people write that draft. The page is never told whether it was sent. This is the orchestrator's line of
2026-12-27 until the owner says otherwise.

**Slice 5, what the agent hears.** The server keeps, per agent, the last revision it was told, or it would repeat or miss changes.

## Refused, and why

| Refused | Why |
| --- | --- |
| A page that sends by itself in a person's name | Sending belongs to a person (golden rule 12), and the host cannot prove a press. It prepares the text instead (slice 5) |
| Strokes shown while they are drawn | A finished stroke shows at once; the rest costs a message per movement. Slice 2's council may reopen it |
| "Places", "things" or any other new word | The post's main complaint, and golden rule 20 |
| Rights per shared panel | The thread's rights are enough |
| One Yjs document per shared panel | Merges long text; here a value is replaced whole, and an agent would have to read a CRDT |
| The whiteboard on by default, a marketplace for pages | Nobody asked |

## How it was decided

The `megacook` chain on 2026-12-27; the sources are in [the research note](../../research/pages-that-remember-2026-12-27.md).

1. The need was described without our name or design to Claude Opus and DeepSeek Flash. Both put saved values the agent can
   read first, and cursors last.
2. Seven references were read. The closest are Webxdc, Pi Roam and MCP Apps.
3. Both then reviewed our first design against the code and gave it 6 and 5 out of 10. What they found, each checked on main:

| Finding | Raised by | What became of it |
| --- | --- | --- |
| A page's name is only a claim, and old versions keep writing | both | The server ties the name to the stored page; only the newest version writes |
| A script can write in the viewer's name | both | No name is kept; no vote per person in slice 1 |
| Going on from a revision misses removed values | both | Every value is sent on each connection; no remove in slice 1 |
| A second store beside NOTREui's | both | Opus: a neutral store, cards after it. Flash: extend NOTREui's. Taken: Opus's, with the cards moved right after slice 1 |
| An old page can undo a newer tick | Flash | A write names the revision it saw |
| Identical bytes in two threads share one artifact row | Opus | The thread comes from the timeline, never from the artifact |
| Slice 1 was too large | Opus | Remove, the agent's writes and names are out |
| Will agents keep their keys stable? | Opus | Step 0, before any code |
| Guests with a read right could read the values | Flash | Not so: an operation has to declare the `guest` exposure |

The same two then read the changed plan and gave it 7 and 8 out of 10; each said its own points, once closed, would add one
or more. All were checked on main and are in the text above:

| Finding | Raised by | What became of it |
| --- | --- | --- |
| An observer runs beside the call, so the card could ask before the page is known | both | A `finalize` step, before the call answers |
| Reading values once does not draw a later change | Opus | One listener, `on`, called with the saved values and after every change |
| A held-back press could be dropped without a word | both | The card shows the newer value and says so |
| A put can leave its thread out | Flash | The thread the call runs in is used |
| Another agent can reuse a page's name | Flash | First accepted; closed after step 0 with `data-continues` (rule 2) |

The owner then made the general part the aim (2026-12-27 20:54). The same two reviewed that design: 6 and 4 out of 10 for the
contract, 5 and 5 for the later slices. What they found, checked in the code:

| Finding | Raised by | What became of it |
| --- | --- | --- |
| A late repeat of a write can undo somebody else's newer change | both | The server keeps the last write per tab; one transaction |
| Two plugins cannot both answer one operation, and a Schema cannot travel in an answer | both | `check`, answered per kind by its owner; `kinds` lists them as data |
| A group of changes that depends on what was read | Opus | A write names the revisions it depends on, with slice 2, its first user |
| A lock must hold on the server; one value per person | both | With slice 3, their first user, as optional fields |
| A board can belong to a project or to nothing | both | A project beside the thread, with slice 2; the store has room for it now |
| Values whose owner is off should still be listed | both | `get` lists them and says so |
| Everybody who reads the thread reads every value | Flash | Accepted and written down; a private value does not belong in a shared panel |
| Carets of drafts and "is typing" do not fit | both | They stay where they are |
| The name `shared-state` | both | `shared-panels` (Opus); Flash proposed `shared-values`. A person sees a panel, and showing who is there is not a value |

The same two then read the corrected contract with the built code (2026-12-28): 7 and 7 out of 10. No earlier finding was
closed wrongly. What they found new, checked in the code:

| Finding | Raised by | What became of it |
| --- | --- | --- |
| The warning of a refused value goes when another key is saved | Opus | Repaired in slice 1: the warning belongs to the change |
| "Changed elsewhere" goes with the next saved change | Opus | Repaired in slice 1: it stays until the person changes something |
| A page's own conversion can overwrite a newer value the page has not seen yet | Opus | Repaired in slice 1: the page says which values it knew |
| A call refused as late would be sent again in pieces | Flash | Repaired in slice 1; the view cannot reach it |
| The owner is asked before the write, not inside it | Flash | Harmless for pages; with slice 3, where a lock needs it |
| An installed plugin's server code cannot set a value | both | Written in the README; `^pgsrv8et` |
