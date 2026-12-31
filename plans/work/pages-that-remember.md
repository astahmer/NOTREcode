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
- [x] Slice 2: the whiteboard is saved per shape and followed live, the second user. Its design is accepted ("Slice 2 in detail"). Two steps are left, in this order: a small trial of the check per shape, then the code. Waits, because nothing new starts before the repairs of the cache and of the notices are live; starts when the lead of the work says so (ask n0evg2bb) On main as 6e9a20d3165 (main@origin, 2026-12-30). ^pgdraw5e
- [ ] The old drawing column of the whiteboard (`scene_json`, renamed `scene_before_sharing` by slice 2) is removed. Kept through slice 2 as the original its copy is compared with; it copies the boards nobody opened, then removes both columns. Starts two weeks after slice 2 is on main (from pagekeep) ^pgsc3ne8
- [ ] An installed plugin's server code sets values, only for the kinds it declares itself, with the rights of the call it is answering and signed with the plugin's name. Left out of slice 2 by its council, which no board needs it for. Starts when slice 2 is on main (from pagekeep) ^pgsrv8et
- [ ] A layout change made less than 400 ms before a reload or a closed tab is kept: the page sends its waiting save at once when the tab is hidden, and the copy the tab keeps records which server layout it was made on, so the next load does not read it as another device's. Found by the counter test's reload (`ctrcpy7m`, recorded on m1, landing lead, 31 Dec). Starts after a council on the design. ^pgsvhdn3
- [ ] After a lost connection a panel is sent only what changed since (`since` on `sharedPanels.watch`). Its answer must also say when it is complete, or own changes would wait for ever. Left out of slice 2 by its council: sending everything is correct. Starts when a measurement shows that opening large boards again is slow (from pagekeep) Server side on main (786adf2898c: `since` on the watch, `upTo` says how far an answer reaches); waits for the client to send `since`, plan 35 S4 ^pgsnce4r
- [ ] Plan 35 S4c, first slice: the transport `optimistic` overlay, in memory only. It settles a guess on a read sent after the write succeeded; an unknown delivery outcome drops the guess and shows the server state. Parked after three council rounds under the bar of 8 (orchestrator, 2026-12-31: no fourth round). Starts again with a design where revisions, not send order, prove a read's snapshot order ^s4cvrt9m
- [ ] Plan 35 S4e: a call whose answer was lost is sent again with its first client and count, in its writer's order, only while the server still keeps its write record. Starts when the first S4c slice is on main waits:s4cvrt9m ^s4ertry7
- [ ] Plan 35 S4f: a restore that follows a removal is recognised across sessions and page cursors, so a removal after it still closes the thread. Starts when the first S4c slice is on main waits:s4cvrt9m ^s4frstr9
- [ ] Plan 35 S4g: pending guesses survive a reload through S3's outbox alone, merged offline, for threads (S4b) and shared panels (S4d). Starts when the first S4c slice is on main waits:s4cvrt9m ^s4gbxq2k
- [ ] When a board's thread is deleted for good, the board moves to the installation before the thread's values go, and the deletion's preview names it ("Whose board it is", accepted with slice 2). The move is written, with a unit test, in the same revision as `draw` and `update` through the panel. Left: the preview naming the board, and a board whose thread is gone already when it is copied going the same way. Starts when that revision is on main (from pagekeep) ^pgwbprg4
- [ ] `whiteboard.draw` takes an optional `idempotencyKey`, kept with the write and its answer, so a call sent again after a lost answer returns the ids of the first and does not draw twice (accepted with slice 2, "Agents"). Left out of the first `draw` through the panel: its description says a repeat draws again, as today. Starts when slice 2 is on main (from pagekeep) ^pgdemp3k
- [ ] Two shapes that got the same place in the drawing order are given distinct places by one rule, on the canvas and in `export`, and a shape put between two such neighbours stores their distinct places in the same call (accepted with slice 2, "The canvas", point 5). Today they are drawn by place, then id, which is stable but does not repair the places. Starts when slice 2 is on main (from pagekeep) ^pgsame7x
- [ ] `whiteboard.list` shows, for a board drawn together, the revision and the number of shapes of its panel: today it shows those of the row, from when the board was copied, while `read`, `draw` and `update` give the panel's. Starts when slice 2 is on main (from pagekeep) ^pgrvsn4b
- [ ] The board's fonts come with notrecode instead of from esm.sh, which the page's security policy blocks today (console errors on the board pages of slice 4a's test; whether text then falls back to another font is unchecked). Bundled, not allowed: loading them from another company's server tells it who opens a board. Seen with slice 4a's board pictures; starts when slice 4a is on main (from pgface4d) ^pgfnt7bd
- [x] Slice 3: NOTREui cards use it and their own state tables go; one value per person, so a page can say "your vote", which it must not promise before. The owner is then asked inside the write itself: today `check` runs just before it, which is harmless for a page and wrong for a lock. Starts when slice 2 is on main (ask n0evg2bb) On main as 5aabc495309 (main@origin, 2026-12-30). ^pgcards2
- [ ] A vote card whose personal values a guest who may only read does not see, as an option of the card's kind; until then the card says that everybody who can read the thread sees each vote. Raised by both seats of slice 3's council; starts with slice 3's guests test (from pgcards2) ^pgbaxt3k
- [ ] A page keeps one value per person and says "your vote": `notre.state` writes `me/` keys, the page is told which `person/<id>/` keys are its own (`you` on `sharedPanels.watch`), the page kind of `artifacts` declares `personal`, and its description teaches agents to use it for votes and names. The server side is in slice 3's first revision; the page side was left out to keep the card line small. Starts when that revision is on main (from pgcards2) ^pgmyvt3k
- [ ] The old NOTREui tables (`notreui_cards`, `notreui_shared`) are removed, after copying into shared panels the cards nobody opened since slice 3; until then `notreui.card.open` copies a card the first time it is drawn. Starts two weeks after slice 3 is on main (from pgcards2) ^pgntab7x
- [x] Slice 4: who has a panel open, live cursors, and following somebody's view, for any shared panel; guests. Starts when slice 2 is on main and a council has read its design (ask gmcz6735) On main as eb7f5741d59 (main@origin, 2026-12-30). ^pgface4d
- [ ] A page an agent made tells its items and how far down from inside its frame (`notre.place`), so who follows a person into a page follows inside it, and the page's own scroll or key stops following; slice 4b follows to the page's card only. Waits for 4b on main (from pgface4b) ^pgscr7wk
- [ ] On a phone, following somebody onto a board shows that board: built in `nwqtyqnu`. The following tag offers Show while the board's tab is behind another; the person's own press brings it forward and keeps the follow (D2 holds), and the board then fits their view. The tag stands above the page's floor (`--notre-phone-floor`) or the bar, not over it. Owner review: question 0577d54d, Good; ticked once on main ^pgphn4vw
- [x] Slice 4b: presence's focus names the shared panel (`shared: {kind, id}`), so the thread's faces follow somebody into a board or page; a page tells its items and how far down, and the host stops following when focus moves into its frame. Slice 4a gives boards their own cursors and following; this waits for it to be on main (from pgface4d) On main as 63ea6245c37 (main@origin, 2026-12-30). ^pgface4b
- [x] Slice 5: the agent hears about changes, can change values, and learns of a page's script errors; a page prepares a message that the person sends. Starts when slice 3 is on main and a council has read its design (ask gmcz6735) On main as 43f222226c8 (main@origin, 2026-12-30). ^pghear3b
- [x] Slice 5b: a page's script errors, rejections and blocked loads are counted per page per day on the server; the card says "The page reported 3 errors today" and its **Tell the agent** posts them, marked as the page's own text, as the person's message. Built on top of 5a (from pghear3b) On main as 618bb136d74 (main@origin, 2026-12-30). ^pgerr5bx
- [x] Slice 5c: `notre.compose(text)` after a press in the page; the card then offers **Put in the composer**, which adds the text, escaped, to the thread's draft and never sends it. Starts once 5b is handed over (from pghear3b) On main as c6ba2e614ca (main@origin, 2026-12-30). ^pgcmp5cq
- [x] A page's own write is recorded as the page open in that person's browser, not as the person, so the agent's notice says which. Starts with 5c (from pghear3b) On main as ea0c9715499 (main@origin, 2026-12-30). ^pgpwr5dm
- [ ] Text a page prepared and a person put in a draft others share carries no mark of who put it in; waits until shared drafts show who wrote what (from pgcmp5cq) ^pgmrk6dz
- [x] A guest invited into a thread keeps a page's card when the page reports an error (from pghear3b). Closed, not done: it cannot be reached as written, because a guest is never drawn a page's card: its tool call's result is hidden from a person who may not approve (browser run 7995e05ba1724a92 on m1). Showing it is `pgcrdg7w`; the reports themselves are kept from people who may post. ^pggst5kw
- [ ] A guest is drawn a page's card: the card finds the page its tool call stored when the call's result is not shown to that person. It shows a guest what a tool call made, a permission change of its own. The lead said no for now (30 Dec): recorded, not built, until the lead or the owner asks for it ^pgcrdg7w
- [ ] A guest sees what people set on a page and keeps what they change on it: `sharedPanels.watch` and `.look` (and `.set` for a guest who may edit) on `@guest`, a permission change of its own. The lead said no for now (30 Dec), as for `pgcrdg7w`: recorded, not built ^pggstv7k
- [x] Opening a page again does not count the same errors again: today every load of the frame reports what the page threw, so a page opened twice reads "4 errors" for 2 faults. Waits for the owner's review of 5b; a load could send one key per report and the server count a key once a day (from pghear3b) On main as ead20362baf (main@origin, 2026-12-30). ^pgdbx5rk
- [x] A page's errors reach the agent with nobody pressing anything, as a notice at its next step, behind a setting that is off. Starts once 5b is on main (from pghear3b). Written, red before the change (run `6928ceb44435e473`), unit files green on m1 (run `4a570796ed6056cf`), not yet landed ^pgerat7k
- [ ] `artifacts.pageErrors.report` takes any artifact id: an unknown one or one of another thread still makes a row, and rows per thread have no limit. Check the artifact belongs to the thread and cap the rows; starts once 5b is on main (the lead's read of 5b) ^pgrpt6kz
- [ ] `artifacts.pageErrors.get` hands the page's texts to the agent without marking them as the page's own words, as `tell` does. Mark them the same way; starts once 5b is on main (the lead's read of 5b) ^pgget7wq
- [ ] The message Tell the agent posts shows the person a raw ```text line, because a person's own messages are not drawn as Markdown. Post the quote in a form a person's message draws; starts once 5b is on main (the lead's read of 5b) ^pgfnc8tx
- [x] A shared panel you may only look at offers **Ask to edit** in the thread's View only line; Allow grants the narrow right `edit` (shared panels only, no message to the agents, a week). Each allowed ask is lent beside the person's own share until its own time, and Share shows when it ends; a share change or Keep private ends it. Built, owner's Good on 522c2d69, landing on 2026-12-30: tick when it is on main (asks n3c8zrqs, thjtmw9r, 33mcpha0) ^pgask9dr
- [x] Slice 6: a plugin's sandboxed panel gets the same functions as a page: on main `a8e6c0a452bf`, landing 4923 (`shared` on a frame source, the helper at `/ui/frame/notre/state.js`, one state port for pages and frames; ask n0evg2bb) ^pgmv8rst
- [ ] Desktop and phone pictures of the line under a plugin's shared panel, and the owner's review, come with the first plugin that declares `shared` on a frame source; nobody sees the line before (orchestrator, ea87f786) ^pgshp6vw
- [ ] A change made without a connection survives a reload of the browser tab (`packages/web-plugin/src/outbox.ts` with `keep: 'tab'` could hold it). Kept under the installation and the signed-in person: another sign-in in the same tab never reads or sends it, signing out says what is unsent and then deletes it, and after 30 days it is gone. Left out of slices 1 and 2 to keep them small; until then the panel says to keep the tab open. Starts when slice 2 is on main (from pagekeep) ^pgkeept5
- [ ] After a change gave way to a newer one, the notice shows the person's own value and offers Use mine, for a whole group at once. Waits: the kept change after a reload (pgkeept5) is on main; its council (30 Dec) asked for it, so that a change made stale by hours is not lost quietly ^pgmyne7k
- [ ] The Use mine notice names each value in the person's words: the panel's own label for the field and on/off for a tick, "Your values: Towels off, Torch off", never a key or true/false (orchestrator, 31 Dec, on the first pictures of pgmyne7k). It goes into pgmyne7k's revision before its review. ^pgmyvb4k
- [ ] A change survives closing the tab, not only a reload: kept for the whole browser, and sent by another tab of the same person once the first one is gone. Waits: pgkeept5 on main and a person losing work after a mistaken close; until then the tab asks before it closes ^pgrcvr4t
- [ ] The sign-out question (Signed-in browsers) reads like jargon: "Its next call is refused", and `notre web sign-in` shows with raw backticks. Plain words, and the command shown as code. The text was already on main before pgkeept5. It waits for nobody: the next slice that touches web-auth's sign-out words starts it (orchestrator, 30 Dec, on the review pictures). ^pgsgnwd3
- [ ] A copied panel can be missing after a reload: `plugins/shared-panels/test/counter.system.test.ts` step 3 found one counter on the page instead of two (twice, once without the kept changes), so the layout, not the number, seems lost. Find out whether the save was cut off or the layout read back too early, and repeat the test until it is proven. The landing lead reruns it on the next batch; a third red starts the repair ^ctrcpy7m
- [ ] An installed plugin that imports a module the host does not provide is told which one: today `notre plugins add` says only "Fix counter's setup" (`packages/plugin-host/src/isolation/isolated-plugin.ts`), and the guide's example view (`plugins/reviews/src/ui/review.ts`) imports parts that are not lent. Found with the counter; left out to keep slice 1 small. Starts when slice 1 is on main (from pagekeep) ^pgerrs7x
- [ ] A plugin whose own file is missing (`import './typo.ts'`) is told "it imports /…/typo.ts, which the host does not provide": Node gives ERR_MODULE_NOT_FOUND with an absolute path, so the refusal sends the person to the host for their own mistake. Say "which is not in the plugin" for a path, with a case in `plugins/plugin-manager/test/missing-import.system.test.ts`. It waits for `pgerrs7x` on main; that land starts it (landing lead, 30 Dec). ^pgpwnf4x
- [ ] Check whether one wrong panel entry of an installed plugin keeps the whole page from opening, and if so skip that entry and name it. Seen while the counter was built: with an `instanceKey` that was not in `params`, sign-in did not finish; the cause is likely, not proven. Starts when slice 1 is on main (from pagekeep) ^pgbadent
- [ ] A plugin says beside its own operation which right on the thread it needs, so the list has one home per plugin; starts with slice 4 (from pagekeep) ^pgrght6f
- [ ] An installed plugin's operation that shows thread data only in its output, or in a call it sets up for later, gets the same rights check as one that names a thread in its input: found by its output schema, or refused until it declares a right. A later slice of `pgrght6f` (rights council round 3); waits:pgrght6f. ^pgrdpt7x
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

### Progress

| Line | State |
| --- | --- |
| The last checks of slice 1 (`^pgfrm5hx`): the page an agent made, its saved values, the text shown when scripts cannot run | Written; browser run on m1 |
| The trial | Written (`plugins/shared-panels/test/trial-board.test.ts`, its own revision, never handed over); numbers below once it ran |
| The store: `startsFrom`, `from`, `together`, the check sees the key | Written, unit tests; owners (project, installation) not yet |
| The browser side: `openSharedPanel` sends `from` and groups, merges what gave way (`merge`), three times at most | Written, unit tests of its steps |
| The merge of one shape by parts (`plugins/whiteboard/src/merge.ts`) | Written, unit tests |
| Owners other than a thread (a project, the installation), rights asked by `shared-panels` itself | Written, unit tests |
| A plugin gives a panel its first values in one call (`sharedPanels.seed`) | Written, unit tests |
| Old boards and pictures: `whiteboard.open` copies a board once, checks it, keeps the original beside it | Written, unit tests green on m1 (run ac30e2e2dce92c21 after two fixes) |
| The canvas: stored values plus own unsent changes, sends a shape when it is let go, never replaces one in the hand | Written; browser test with two pages on one board green on m1 |
| `draw` and `update` through the panel; a board revision is its panel's, and may be 0 | Written, unit tests; `idempotencyKey` left out (`^pgdemp3k`) |
| A board whose thread is deleted for good moves to the installation | Written, unit test; the preview naming it left (`^pgwbprg4`) |
| The whole slice, `skskzotp` to `pvvulkzv` | Handed to the landing lead on 2026-12-30 with preflight `ded9bbbeb471c406` green on m1; lands after the owner's Good on its pictures |
| A board opened by somebody who may only look: the drawing, no tools, and why (`board-look-only.system.test.ts`) | Green on m1 (run `efaa41d6188c62b0`); its desktop and phone pictures are in the owner's review `07deb16b` |

**Resume here:** slice 2 waits for the owner's Good and then the landing queue; tick `^pgdraw5e` with its sha once it is on
main. Slice 3 is built on top of it, from "Slice 3, as its council left it".

### What the trial showed

Run on m1 (`ed43f175c377a063`, 2026-12-30, scratch database, `plugins/shared-panels/test/trial-board.test.ts`, never
handed over).

1. Two editors and an agent changing the same ten shapes, 1,000 steps with lost answers: 235 changes tried, 149 stored,
   86 gave way and were told, none lost; 66 of the clashes touched the same part of a shape; 25 lost answers, 48
   retries. Every screen and the store ended equal.
2. Large boards, per shape against today's one row:

| Shapes | Scene | Load per shape (500 a call) | Open | Move 500 | Today: open | Today: move 500 |
| --- | --- | --- | --- | --- | --- | --- |
| 5,000 | 2.1 MB | 128 ms | 24 ms | 18 ms | 26 ms | 93 ms |
| 20,000 | 8.3 MB | 492 ms, 18,500 kept | 78 ms | 29 ms | 75 ms | 227 ms |

   Opening costs the same; moving 500 shapes is 5 to 8 times faster per shape. At 20,000 plain rectangles the 8 MB a
   board may hold ends the load at 18,500: the size limit, not the 20,000 keys, is what a large board meets first.
3. A check run through the kernel inside the write reads on the write's own connection, and two writers do not wait
   for each other (about 1 ms a call).

**Yjs, weighed again (owner, 2026-12-30: "if yjs proves useful for these; feel free to reconsider", ask xzx4qbjj).** Not for
the shared panels' store: a CRDT keeps one of two changes without a word, cannot refuse a value its owner's Schema does
not take, and gives the agent a document to read instead of values. Both are what this plan rests on. Yjs stays where
it is (the text of drafts and spaces) and is the candidate for one place in slice 2's reach: two people typing inside
one text shape, which today keeps the text saved first and tells the other. That is reopened if the trial's count of
changes to the same part, or the boards in use, show such collisions are common.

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

**Slice 3, as its council left it (2026-12-30, one round: Opus 6.5, Gemini 7; DECIDED unless the owner vetoes).**
A card's lock and its answer are checked on the server inside the write, or a second window could write past them.

1. **One panel per card**, kind `notreui-card`, owner the thread, id the card key; one more panel per thread for the `@`
   variables. One panel per thread would refuse every card of a long thread at about 80 cards (1,000 keys), and a closed
   card is then the panel's own `closed` answer.
2. **One key per variable** (`var/<name>`), plus `locked`, `answered` and `closed`. Initial values are never stored: the
   server reads them from the program, so a client cannot fake what "changed but not sent" compares against.
3. **Last write wins per key, with `held`.** Two people typing in the same field end on the later text; a focused
   field keeps its own text until its write is answered (Linear and Figma property panels). Gemini preferred `from`
   with a "keep yours" choice for text; not taken, because the second person then loses their whole text.
4. **No plugin code inside the write.** The kind declares conditions and the store checks them inside its
   transaction: a key equals a value (`locked` is false unless the same call sets it false, `closed` is absent), or a
   key's revision is the one named (DynamoDB `ConditionExpression`, Firestore preconditions, etcd `Txn`). The kind
   derives them from the keys a call changes, so a client cannot leave them out. SQLite has one write lock per file,
   so a slow owner's check there would stall every writer.
5. **The reply sets the lock on the server**, in the send of the reply message (the `notreui.reply` part names the card
   and its labels), not by the client before it: no card locked without its reply.
6. **"Closed" becomes a value**: a person's own message writes `closed` on the thread's open cards from the send path.
7. **One value per person**: canonical keys `person/<id>/var/<name>`, `<id>` a short hash of the writer pair (person,
   installation), so keys stay under 200 characters. `me/` is only a write alias the server rewrites from the call;
   the feed is the same for every watcher, the client is told its own id, and names are added when read. An agent
   cannot write `me/`.
8. **Secrets** are refused by a check that reads the program, not by the value Schema, which sees only the key.
9. **Open:** a guest who may read sees everybody's personal values, so a secret ballot is impossible; the card says so
   until a kind option exists (`^pgbaxt3k`).

The round is kept under `.tmp/shared-panels/2026-12-30/council-s3/` and in the council archive as `pages-slice3`.

**Slice 3 progress**

| Line | State |
| --- | --- |
| Conditions checked inside the write (refused with reason `condition`), values per person (`me/` rewritten to `person/<id>/`, `you` on the feed, `people` on `get`) | Written, unit tests green on m1 (run `9b2e26ffd7ad0e3d`) |
| `whiteboard.open` needs the right to draw, since it writes the copy | Fixed in slice 2's line, with the thread rights test |
| NOTREui cards in shared panels: one panel per card and one for the thread's `@` values; the send of a message answers, locks and closes; `notreui.card.open` copies an old card once; the old state and closed operations are gone | Written, unit tests green on m1 (run `9779be959ce641dc`) |
| A page's own values ("your vote") | Its own line, `^pgmyvt3k` |
| Somebody who may only read the thread sees a card's answers and that it is closed, and can change nothing | Fixed at the lead's request: red before (run `4f6863f830c9f605`), green after (`7c2ef723b619aa79`) |
| Two windows of one thread: a card answered in one shows answered and locked in the other (`plugins/notreui/test/card-live.system.test.ts`) | Green on m1 (run `69ab28aa9b008b99`); its pictures went to the orchestrator |
| The whole slice, `vpwmtmlq` and `qotstmqy` | Handed to the landing lead on 2026-12-30 with preflight `fe27dd3d29e87d2a` green on m1, then again after the reader fix: unit files and typecheck `d236e4859c9b861d`, preflight `de25ed4b4efa8f60`; the cards look as on main (scene captures `16d443de87701333`); lands after slice 2 |

**Resume here (slice 3):** waits for slice 2 and then the landing queue; tick `^pgcards2` with its sha once it is on main.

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

**Slice 4, what its council changed** (Opus 6.5, DeepSeek Flash 6; `.tmp/shared-panels/2026-12-30/council-s4/round.json`):

1. **The watch names a session.** `sharedPanels.watch` takes an optional `session`, random per watch and view, so `show` is
   tied to it and two views of one board stay apart. Only a watch with a session gets `People`: a values-only client and an
   agent pay nothing. The client sends `show` again after each new first `Values`.
2. **Who and where travel apart.** `People` (the whole list) goes out when somebody comes or leaves; a move sends only the
   mover's entry (`Moved`). Clients narrow on `_tag`.
3. **`hide-where` shows no face in a panel**, as presence's thread list and Here now already leave such a person out;
   `invisible` likewise. Following a person whose place goes hidden ends instead of freezing.
4. **`at` is `{point?, item?, offset?, view?, selection?}`**: a board sends board coordinates, its selection and its view,
   followed fit-contain; a page sends an item and how far down it (0 to 1).
5. **Presence's focus gets a typed `shared: {kind, id}`**, filled only for a panel of that same thread.
6. **A page's frame:** the host stops following when focus moves into the frame; the page's own report of a scroll or key
   refines it; a scroll the host made while following never stops it. Rejected: stopping when the pointer rests over the
   frame, since moving across a page is not acting.
7. Deferred to plans/31: `People` lives in one server process, so several processes or a peer see part of the room; a
   per-kind "hide my cursor" setting.

**Slice 4a, as built.** Who looks is its own subscription, `sharedPanels.look {kind, id, session}`, instead of a `session` on
`watch` (points 1 and 2 kept, in another shape): every client of `watch` (cards, pages, `whiteboard.read`, tests) keeps one
element type, and a view that draws nobody never opens it (`openSharedPanel({look: true})`). `sharedPanels.show` is refused
as `not-looking` without that look, and as `people-only` from a program. Presence answers a new internal
`sharedPanels.seen`; without presence nobody is shown, because only presence knows who hides. A room is one view id of one
kind. Members: both need the right to read. The whiteboard draws the others' cursors and selections with Excalidraw's own
collaborators and follows a face pressed in its list, fit-contain; a press or a wheel on the board ends it, and so does the
followed view leaving or hiding.

| Part | State |
| --- | --- |
| Contract (`PanelPlace`, `People`, `Moved`, `look`, `show`, `seen`), rooms, presence's answer, members rights | Written, unit tests and typecheck green on m1 (runs `9779be959ce641dc`, `d59b300cd3d9608f`) |
| Web client `people` and `show`, the board's cursors and following | Written, pure parts tested (`lookers.test.ts`); two people on one board in a real serve, desktop and phone, green on m1 (`board-cursors.system.test.ts`, run `e78631df177ac638`) |
| Found by that test | Presence refused to load without shared panels (its answer now waits for the operation, `status.test.ts`); a board opened where others already look drew nobody until somebody moved (the list is kept and drawn once the scene is loaded; seen on the phone picture, no assertion) |
| Presence focus `shared: {kind, id}` and following from the thread's faces; a page's items and its frame (points 5, 6) | 4b below; a page's own items and scroll wait on `^pgscr7wk` |
| The lead's review | Hiding (Hide where I am, Invisible, or the older `presence.setVisibility {where: false}`) removes the person from every panel they look at at once: presence calls the internal `sharedPanels.seenChanged`, on the server only, whose one effect is to remove; showing again comes back at the next move or look (red without it `a27f9c66f9375a0e`, green `282215daed75306d`; the older call red without it `7e3e31fb3c5f3555`); a page or a guest calling it is refused at the server as not exposed; a reader who hides is not among who looks and nobody without the read right hears a guest's place. The changed files `86ede74715c15f06` and `7e24a4d1ef54475b` |
| The whole slice, `rrxovyst` | Handed to the landing lead on 2026-12-30, again after the lead's reviews with preflight `e33134a2b7cba38c` green on m1; pictures in owner review `e7c2a302`; lands after slices 2 and 3 |

**Slice 4b, as built.** A heartbeat's focus may name the shared panel the person works in, `shared: {kind, id}`: the one
holding the keyboard (a frame inside a page's card too), else the one last pressed, read from `data-shared-panel` and
`data-shared-id` on the element that draws it (a board's open section, a keeping page's card). A board is the place
itself (`panel: 'shared'`, placed "in a shared panel"); a page is its message, so following scrolls to it as before.
Presence keeps it with the lease (migration `011-presence-focus-shared`) and `presence.whereabouts` carries it. The shell
keeps it with the follow and writes `data-following-shared` beside `data-following`; it never opens a panel for it (D2).
A boards panel that is open shows the followed person's board, and its canvas follows their view through a new
`participant` on each `People` entry (presence's name for them), as a press on their face in Excalidraw's list does; it
lets go when the page stops following or they leave the board. A press into a frame ends following: the page loses the
keyboard to it (`blur` with the frame active), a switch to another window does not. Excalidraw also asks to stop
following when it scrolls by itself (a scene loading, a panel resizing); the canvas now ends it only on the person's own
press, key or wheel, which also fixes following from the faces in its list. The canvas says whom it follows in
`data-board-following`, and the board's tab takes the name of the board shown.

| Part | State |
| --- | --- |
| Focus `shared`, kept and given by `whereabouts`; the shell's follow, the board's following | Written; real browsers on a served installation green on m1 (`board-follow.system.test.ts`, `35122ba5aa0b169c`), desktop pictures `plugins/whiteboard/artifacts/wb-follow-desktop-*`; on a phone the tag's Show brings it forward (`^pgphn4vw`, red `1a17b1f69b5b7cfd`, green `abe684afcb790e80`, pictures `wb-follow-phone-*`) |
| A page telling its items and how far down, so a follower follows inside a page | Not built: `^pgscr7wk` |
| The whole slice, `omqtnkrk` | Handed to the landing lead on 2026-12-30 with preflight `e74491e2260ae258` green on m1 (unit files `e6f43a5727e3ff50` and `ca05d6b52e204be5` but one, fixed since); lands after 4a |

**Resume here (slice 4):** 4a waits for slices 2 and 3 and then the landing queue; 4b (`^pgface4b`) is built on top of
`owtwyxml`, handed over, and waits for the owner's review and the landing queue; tick both with their sha once on main.

**Slice 5, as its council left it (2026-12-30).** Seats Opus 7/10 and DeepSeek Flash 5/10, read-only on the design
alone; the round is in `.tmp/shared-panels/2026-12-30/council-s5/`. Both put the same weak point first: text from people
and pages reaching the agent, or the composer, with nobody pressing anything.

1. **What the agent hears.** A notice per shared panel of the turn's own thread that somebody else changed: its title
   (marked as written by its author), the keys, who changed them and the revision of the last change by somebody else,
   so the agent's own write posts nothing. No value is inlined: values come through `sharedPanels.get`, as a tool's
   answer. A per-person key is a count ("2 choices changed"), so nobody reads when a person voted. Notices of one panel are
   bounded per window, so an agent and its page, or two agents, never keep waking each other. On by default
   (`sharedPanels.agentHears: thread | off`): a names-only notice comes only after somebody else's change, like a message.
   Flash wanted it off; the setting turns it off.
2. **The agent changes values.** An agent tool `sharedPanels.change`, on the same write path as `set`, recorded as the
   agent. A kind whose writers are `anyone` takes it; a page takes it under `agent/` only, never people's keys or `me/`.
   A conflict answers only the keys that conflict, with their values. A page's own write is recorded as the page open in
   that person's browser, not as the person.
3. **A page's errors.** The frame document (ours, not the page's) reports errors, rejections and blocked loads, each cut
   short, counted per page per day on the server (not per load). A person sees "The page reported 3 errors" under the
   card, and its **Tell the agent** sends them to the agent that wrote the page, marked as the page's text. Sending them
   on their own is a setting, off.
4. **A page prepares a message.** `notre.compose(text)` only after a press in the frame; the host then shows the text
   under the card with **Put in the composer**, a button the page cannot draw over. That press puts it, as plain text
   (commands and mentions escaped, control and direction characters removed), after any text already there, in the
   composer of the card's thread; with the shared composer on, in the one shared draft, marked with the page and the
   person who pressed, and the mark stays until it is sent. It never sends, and the page is never told what happened.
5. Deferred to plans/31: values a kind types as small closed forms (a choice, a number) inlined in the notice.

**Slice 5 progress.** Split in two: 5a is points 1 and 2, 5b points 3, 4 and the page's own writes.

| Line | State |
| --- | --- |
| 5a: a notice per changed shared panel at the agent's next step (`agent.context.inject`, kind `shared-panel`), never a wake; no panel title exists, so the notice names the kind and the panel; keys of people counted, never named; a new notice only after a newer change by somebody else and at most one per panel per 30 s; `sharedPanels.agentHears` | Written, unit files green on m1 (run `1bae6808c3c5f5ba`) |
| 5a: `sharedPanels.change`, all or none, a conflict answers only the changed keys | Written, same run |
| The whole of 5a, `znokstor` | Handed to the landing lead on 2026-12-30 with preflight `6a1553dfd557990a`; sent back for rights, asking, the feature map and a bounded memo; fixed, hidden writers told as somebody through the internal `sharedPanels.seenOf`, handed again with units `05df86941071e4ad`, `cli.system` `13650e69cfcf8507` (4a `f34db19b95c9c21e`) and preflight `1732a8710e96017f` green on m1; lands after 4b |
| 5a, second review | Seen and seenOf also check the Invisible kept for another installation's people (`invisibleAmong`); tested against presence's real answer; 5a `6c508f65890b`, units `6b87532474016223` green on m1. 4a `2207b384ca88`, docs `e76dd3d5d3d1`, 4b `c1edde11a9ad` accepted by the lead |
| 5b: a page's errors (`^pgerr5bx`) | Designed, being built in `wrrtrkoz`: the frame document (ours) reports `error`, `unhandledrejection` and `securitypolicyviolation`, each cut to 300 characters and at most 20 per load, as `notre.page-error` to the card's port; the port calls `artifacts.pageErrors.report` (thread, artifact); the server counts per page per day in `artifact_page_errors` and keeps the last 5 texts; `artifacts.pageErrors.get` feeds the card line "The page reported N errors today" with **Tell the agent**, which runs `artifacts.pageErrors.tell` and posts them as the person's message, quoted as the page's text. 5c (`notre.compose`) and the page's own writes follow as their own lines. The three operations are served to `@default`: an island call its connection is not served takes the card out of its slot (`plugin-island.ts`), which first hid every card whose page reported an error |
| 5c: a page prepares a message (`^pgcmp5cq`) | Built in `qvqvqqmv`: `notre.compose(text)` in the frame posts `notre.compose` only right after a press in the page (`userActivation.isActive`) and for 1 to 4000 characters; the port keeps the latest text (a new one replaces it, the card reads it once); the card shows "The page prepared a message for you:" with **Put in the composer** and **Dismiss**. Put runs the shell's `composer.type` (append, new paragraph, this thread), the same path as the comments plugin's Quote, after a line `From the page "<title>":`; control and format characters are dropped and `@` becomes `＠`, so the text mentions nobody and hides nothing. Nothing is sent and the page is never told what the person did. Decided against: sending from the page (the person decides), a page-side reply (no channel back), a mark of who put the text in a shared draft (`^pgmrk6dz`) |
| Page's own writes (`^pgpwr5dm`) | Built in `vwsmoxuv` on 5c: a change of `sharedPanels.set` may say `pressed: false`, which the browser sends for each change no person pressed for (only the page port writes so); the store keeps it per value (migration `003-shared-panel-unpressed`), and the agent's notice names "the page open in the browser of <name>" ("the view…" for another kind) instead of the person. A press inside the page still writes as the person. 5c's page title is now cleaned like its text, on one line, after the lead's read |
| Slice 6: a plugin's sandboxed panel shares values (`^pgmv8rst`) | On main `a8e6c0a452bf` (landing 4923); council in `.tmp/shared-panels/2026-12-30/council-s6/` (Opus 6/10, Flash 7/10, folded). A frame source declares `shared: { kind, id? }`; the page opens that kind's panel of the thread the panel is open for, only when the frame's own plugin declared the kind, and answers `notre.state` with the same port as an agent's page (`@notrecode/web-plugin/state-port`, moved out of `page-port.ts`). The host serves the helper script at `/ui/frame/notre/state.js` (one text with the inline copy) and draws one line under the frame when nothing is saved. A frame never calls `sharedPanels.*` and opens panels of its own thread only. Rejected: a server stamp of the writing plugin, a compare-and-set in the server (reasons in the council file). Deferred: `pressed` from inside a frame, a status posted to the frame, a protocol version, presence ([plans/31](../31-deferred.md)) |
| Kept after a reload (`^pgkeept5`) | Built in `oxyznuuu`; council in `.tmp/shared-panels/2026-12-30/council-keep/` (folded). The tab keeps the unsent changes of a panel in `sessionStorage` under the installation and the person, with the writer and its count; a reload sends them again as the same writer, so the server answers a repeat once. A Web Lock keeps a duplicated tab from sending as the same writer: one that finds the lock held starts a writer of its own, and the changes of the page holding it wait aside until that page is gone, then go as held changes (the server skips what it holds already). Signing this device out counts and deletes them; a tab that keeps nothing says to keep it open. The lead's review sent it back for the singular words and an untested lock path that lost changes; both fixed |

**Resume here:** slices 1 to 6, Ask to edit, following onto a board on a phone (`^pgphn4vw`) and a page's error reports kept from people who may post (`^pgerrs7x`) are on main (the last two: landing 4942). `^pggst5kw` is closed as not reachable; `^pgcrdg7w` and `^pggstv7k` are recorded, not built (the lead: no for now). `^pgkeept5` has the owner's Good (question f6d47e61) and is with the landing lead, as is `^pgbadent`. Next: `^pgrght6f`, `^pgsrv8et`, then `^pgsc3ne8`.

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
