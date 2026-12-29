---
work: plan
id: wbsync01
workstream: rcjhw814
short: Sync
audience: internal
---
# Web client sync engine: what is left

> The engine is built. How it works is in [apps/web](../../apps/web/README.md#how-the-page-syncs), its decisions are in
> [plans/09](../09-decisions.md), "Web page sync", and what was put off is in [plans/31](../31-deferred.md). This file
> keeps the open work only. Owner ask `^n31anv3z`.

## Left by the comparison with the localfirst.fm field (2026-12-24)

[The note](../../research/sync-engine-compare-2026-12-23.md) says keep ours, provisionally. The lines come from ask `n31anv3z`.

- [ ] Finish the comparison: outside rounds, server time per read, and a repeat of the scroll-up case (backlog `fj1z`, ask n31anv3z). Left: the outside rounds. ^h4kq7wzt
  Measured on cachyos: the facts of the list's first page take 26 ms p95, three reads of 100 threads at the same moment 183 ms (run 22b93cc632302167). The other eight reads stay under 77 ms p95, also ten at once; ten `threads.facts` of 100 threads at once took 895 ms (run d3b7d60d2c24d059), before 6dced657f421 made that read cheaper. Scrolling up costs 2 calls and 43 kB per older page in two of three runs, 3 calls and 1,143 kB in the third (run 1d162ebd7574a386).
- [x] A plugin stream that fails unexpectedly tells the page instead of leaving it waiting: reproduce it in a test, then fix `packages/transport/src/server.ts` (backlog `r3a8`, ask n31anv3z) ^c9vm3xdp

### What settles the three parts (council of 2026-12-24, provisional until measured)

"Not modified" and shared reads stay on in every run; only the named part is switched. Scratch home, on the fleet. Nothing
is removed before the lead has seen the result. The numbers are judgements of the council and the note.

**Page catalogs**

1. Speed: on a loaded page with a 150 ms round trip, open a panel that waits for a catalog, 100 times with and 100 without
   them, from click to drawn.
2. Correctness: change a participant's permissions 100 times without touching a plugin. Checked once on 2026-12-24: the two
   page catalogs are kept after a removal, and equal what the server still answers that person. The plugin and tool lists
   pass the same check on a served installation (`packages/runtime/test/kept-lists-access.test.ts`, bookmark `l-page-use`).
3. **Keep** when the median is at least 50 ms faster and no catalog is outdated after 1 s.
4. **Remove** when it is less than 50 ms faster, or when a permission change leaves an old catalog and cannot be made to
   drop it.

**Stored pages**

1. Use: over two weeks of ordinary use, count (numbers only) the older-page reads and those answered from the device. The
   count (bookmark `l-page-use`) stays in each browser under the `localStorage` key `notrecode.stored-pages.use`, holds
   counts and times only, and stops 14 days after its first read. The time includes the access question. The share is
   `device` over `device + server + refused + unanswered`; `again` is a page the tab already had and does not count.
   **Start:** 2026-12-24 05:11:42 CET, when the live server began to run the access fix (`l-kept-access`) and the count
   (server build f2ef3399). **End:** 2027-01-07 05:11:42 CET. On that day read it, decide, and remove
   `plugins/members/src/page-use.ts` with its calls.
2. Speed: read three older pages, reload, scroll up again, at 150 ms and 5 Mbps, 30 runs each way.
3. Correctness: between the read and the reload, delete the thread, archive its oldest part, make it private, and add a
   guard that hides part of a message.
4. **Keep** when at least 20 % of those reads come from the device (GPT's floor was 10 %), the 95th percentile is at least
   200 ms faster, and no page is drawn that the server would not give now.
5. **Remove** when any of the three fails. A test on 2026-12-24 showed that a stored page was drawn for a person who had lost
   access. The fix (bookmark `l-kept-access`) asks the server before drawing each stored page, for at most 2 s; that
   wait counts in the speed, and if the stored pages then save nothing they go. Asking once per thread and connection would
   be cheaper, but a tab that has the thread closed hears nothing of a removal. The guard case is still open.

**Followed reads**

1. Freshness: change a setting on a second device 100 times, 20 of them during a reconnect of the first and some while a
   read is in flight. Count views still old 1 s after the change, or after the reconnect for those 20, with and without them.
2. Use: replay the recorded page session and count settings and account reads.
3. **Keep** when no view is old with them, and either some are without them or they save at least 20 % of those reads.
4. **Remove** when no view is old either way and they save less than 20 %. A view that is old with them is a fault to fix
   first.

- [x] Page catalogs: run the speed and permission cases above; keep at 50 ms faster with none outdated, else remove (ask n31anv3z). Kept: median 179 ms against 394 ms without them (run 482774b33777cbaf). Control run ad3cb02cb1ddc033: 20 switches, 0 of 4 kept answers outdated at one second; 100 permission changes, 0 outdated, but only 1 of them changed the answer. Limits: a client on the real kernel, not a browser, looked at one second after the change. ^w5tcatgs
- [ ] Stored pages: count their use from 2026-12-24 05:11:42 CET (the access fix is live, server build f2ef3399) to 2027-01-07 05:11:42 CET with the access question in the time, remove the count that day, then run the speed and correctness cases above; keep at 20 % use, 200 ms faster and no wrong page; if they save nothing, remove them (ask n31anv3z) ^w5tpages
  How the owner reads the count on 2027-01-07. No page shows it, and a phone cannot show it by itself (its address bar
  cannot run the line below, the page's script policy refuses it): a phone needs a computer and a cable.
  Every browser, every installed app and every address of the server keeps its own count, so read each one in use.
  (1) Computer, Chrome or Edge: open NOTREcode at the usual address, press Option+Command+J (Ctrl+Shift+J on Windows and
  Linux). Safari: turn on Settings > Advanced > "Show features for web developers", then press Option+Command+C.
  (2) iPhone or iPad, needs a Mac: on the phone turn on Settings > Apps > Safari > Advanced > Web Inspector (older iOS:
  Settings > Safari > Advanced), connect the cable, open NOTREcode on the phone and keep it on screen. On the Mac, in
  Safari's Develop menu, choose the phone, then the NOTREcode page (an installed one is under "Home Screen Web Apps"), then Console.
  (3) Android with Chrome, any computer with Chrome: on the phone tap the build number seven times, turn on Developer
  options > USB debugging, connect the cable and accept the question, open NOTREcode. On the computer open
  `chrome://inspect/#devices`, press Inspect under the NOTREcode page, then Console.
  (4) In the console paste this line, press Enter and send the answer with the name of the device and browser (Chrome may
  first ask to type `allow pasting`):
  `(u => u ? 'first ' + new Date(u.since).toLocaleString() + ', ' + Math.min(14, (Date.now() - u.since) / 864e5).toFixed(1) + ' days, ' + JSON.stringify(u) : 'nothing counted')(JSON.parse(localStorage.getItem('notrecode.stored-pages.use')))`
  It answers the first day, the number of days and the counts, or `nothing counted`.
  Report each browser with its own first day and days; one with clearly fewer than 14 days is named as such and never added
  up as a full one. A Safari tab (not an installed app) can lose its count after 7 days of Safari use without a visit to
  NOTREcode, so a late first day there may be a restart. The steps for phones come from the Apple, WebKit and Chrome
  guides and were not tried on a real phone.
- [ ] Followed reads: run the second-device and replay cases above; keep when they prevent an old view or save 20 % of the reads, else remove (ask n31anv3z). 27.2 % fewer calls (run 32073048a7083782), so the use part passes. Whether they prevent an old view has no number: three set-ups without a browser failed (runs 0e10931158f79719, e6549db7ac224514, 3cb45060c6f32e95). Followed reads stay as they are. ^w5tfresh

## What the page still asks twice (2026-12-26, ask 3d8knvx3)

Counted with `verification/bench/web-traffic/compare.ts repeats` on a scratch server; the numbers and what was repaired are in
[its README](../../verification/bench/web-traffic/README.md#what-a-page-asks-or-hears-twice). Still open, largest first:

- [ ] A page opened again hears about 74 kB it already had (`threads.facts` 21 kB, `threads.list` 18 kB, `config.get` 10.7 kB, `onboarding.status` 9 kB, `threads.watch` 8 kB) and a dropped connection 16.5 kB: let more reads answer "not modified" from the copy the device keeps, as the page catalogs do. `config.get` stays out, its answer may hold a secret ^n7rwarm2
- [x] `agents.list` was asked as `{}` and as `{ includeModels: true }`, so the 30.6 kB list came down twice. The page now asks which agents run the thread's model: 83 B instead of 30,632 B in a streamed answer (measured, 2026-12-26) ^n7ragnt3
- [x] Status items that show the whole installation were built again for every thread opened. They now restart only when their input changes: `watchtower.diff`, `watchtower.watch`, `runs.statusLines` and `runs.watchLifecycle` went from one call per switch to none (six threads, runs e7b026292144e21d and 3f3495838f4cbc32). `processes.watch` still runs once per switch; the likely reason, read in the code, is the thread's own processes band ^n7rstat4
- [x] Switching threads cleared the timeline's author profiles. The same viewer now keeps the people followed by `participants.watch` until the next page identifies its authors. In the six-switch scratch case the page stopped asking for the same people and restarting their watch (m1, runs 31974dee8a42c63a and 07703ecd618ab778). Keep resolving agents on each new page because the watch does not report agent directory changes (ask n31anv3z) ^n7rpart5
- [ ] Near the end of a thread the floating Newest button covers the Show less of a long message: a press there goes to the newest message and folds nothing (seen on desktop and phone width, run 569615c9468be036). In the middle of a thread Show less keeps the message in view. Left: keep the two apart. Found while checking the opened long message, not part of that repair. Can start any time (ask n31anv3z) ^n7bnwbtn
- [ ] Opening a thread sends about 45 small reads, and more than half of what comes down is the envelopes around them. Joined updates (`net/line-2`) shorten the envelopes; measure again once they are on main, then decide whether one call for the thread's small reads is still worth it ^n7rjn5pd
- [x] While a thread is open the page reads its context cards and its bands again every 30 seconds, and all 20 answers in five minutes were the same. The timers stay, because many cards and bands announce no change; the server now answers "not modified": 1,520 B instead of 12,460 B in five minutes with one agent at work (measured, 2026-12-26) ^n7rtck9d
- [ ] During one turn the page reads the message queue again after every finished tool (`agent.queue.list`, 3 to 4 times a turn, the same answer), only because a tool may have armed an automation (read in the code). Read it again when the queue may really have changed, and count the calls of one turn before and after. Starts once the page traffic change (`net/fewer-calls`), which holds the same file, is on main; `config.get` goes with that change ^n7rtrn6d
- [x] The drafts' writes name in `invalidates` only what they change (opening a composer, keeping text, a cursor, a claim), so they no longer ask the turn's other reads again (`plugins/drafts/test/composer-reads.test.ts`). ^dr8wvx3k
- [x] Two other reads that repeat during a turn stay as they are (decided 2026-12-28 by the orchestrator, the owner may veto). `ui.contextCards`: read after a tool and after the turn, at most every 2 seconds; only at the end would leave old cards on screen in a long turn. `threads.facts`: read when a turn starts or ends, and then the thread's state did change. Read in the code, not measured ^n7rtrn7d
- [x] Some views send a read through `invokeById` without `readOnly: true`; the client takes it for a write and asks its other answers again. Seen in the code, cost not measured: the `src/ui` of agent-browser, bubblify, backlog, compositions, drafts (`cursor-overlay.ts`), drop, invites, launcher, inspect (`page-slots.ts`), config (`profiles.ts`, `history.ts`) and threads (`mention-*.ts`). Better than fixing each: the client knows from the operation list which ids only read. Landed as 05919e3d0522. ^n7rread7
- [x] `workspaces.status`, `.base` and `.changes` were refused for a thread without a workspace, 3 refusals and about 1.1 kB per switch. Landed as a1b28588569b: one refusal is left. The pull request chip asks `.changes` at once again (25ddeec2174f), so two are left: waiting for the status made it about half a second later (2,987 ms against 2,464 ms median, 150 ms round trip, runs 9fd59e6fbf6d05da and a90240499774a192) ^n7rwksp8
- [ ] A cold start asks `installation.updates`, `inbox.counts` and `projects.list` twice, about 1 kB together. The change landed as 70826014015a; its effect is not proven, because no count of the calls at a cold start was made after it. ^n7rcd9st
- [x] The offline page test failed at random, on main too: Playwright's `setOffline` returns before a service worker is cut off (3 of 16 switches let one more request through), so the reload got the live page instead of the kept copy. `goOffline` (`@notrecode/web-testing`) waits until the worker is refused; 16 of 16 reloads then showed the notice. The live page was empty only while it tried again (about 8 s), then said "This page could not start… Reload it once the server is back". ^n7bffnw3

## Open items from the byte work (2026-12-24)

- [x] Picking a turn in the thread statistics' jump list goes to it also when its row is not loaded yet: it now loads the turn first, as the turn rail does ^n7bjmp11
- [ ] Measure what a covered thread tab costs, with several thread tabs open behind the one on screen while agents answer: one build with the covered-tab change, one without. Tests prove the change, not its saving. Tried on 2026-12-28 with a covered-tabs option in `verification/bench/tab-memory/tab.ts`: three runs without a number, the last because the page never showed a thread within 60 s (b962878179e6c6c0). Next: repair that start first, with no tab covered (ask n31anv3z) ^cvrdtabs
- [x] The rail loads the next page of threads only when a person nears its end. Counted at a cold start with 200 threads, nobody scrolling: 2 pages by default, all 7 when only the largest section is folded, because folded rows take no height. Now the second page is read ahead as before and a further one only while the end of the list is in view, until the first scroll: 3 pages instead of 7 (runs db58a79bdb6e31a9 and 6aa8152b5b7907eb; ask n31anv3z) ^n7bra7n3
- [ ] Look at the thread list on a phone since further pages wait for a scroll (n7bra7n3): flick down right after the second page arrived. Pages after the second are no longer read ahead before the first scroll, so the end of the list may show for a moment on a slow line. Not checked on a phone, only in a desktop browser at 1280 by 800. Needs a real phone or a touch flick in a 390 px browser (ask n31anv3z) ^n7bphne4
- [ ] Run `plugins/drafts/test/kept-draft.system.test.ts` on a Mac: it was red on m1 on 2026-12-24, and the test's own caret fix was seen green on Linux only. In the same pass, hide a real browser tab with the Host panel open and see its feed stop (ask n31anv3z) ^kdmacchk
- [ ] A follow-up from the page sync work, with its details in the private notes under this id (ask n31anv3z) ^hwrghts2
- [x] Opening a long folded message keeps its first lines where you read them: the text grew upward from the thread's bottom edge and the page showed the end of it, 3,090 px further on a desktop and 4,488 px on a phone width for 150 lines. Now it moves at most 1 px, at the end and in the middle of a thread, also without scroll anchoring (run b40c7676bfb7319b, cachyos; ask n31anv3z) ^n7bfd2dd
- [x] Find in thread scrolls to the line it found: the bar centres the message or the tool row, so in a text taller than the page the marked words can stay out of view (`find-marks.ts` paints and never scrolls; the same before the folding). Fixed 2026-12-28: a folded message opens when a match in it is chosen and the page scrolls to the word itself (run `6b35dc35b44e4a04`) ^n7bfnd44
- [x] A jump to the first turn of a thread stays exactly where it lands: the 13 px move measured on 2026-12-24 is not seen on main of 2026-12-28, on desktop and phone width, over the landing and 30 more frames; which change ended it was not traced. `reading-place.system.test.ts` keeps guarding it (run b40c7676bfb7319b, cachyos; ask n31anv3z) ^n7bdrft5
- [x] The random-writer check covers a thread's messages and the real WebSocket (`plugins/members/test/sync-divergence.property.test.ts`) and a paired server that stops and starts (`plugins/paired-servers/test/sync-divergence-paired.property.test.ts`), next to the thread lists it began with (ask n31anv3z) ^r7wdsmsg
- [x] A person's thread list is not told about a thread they never saw: the id of somebody else's private thread arrived when it was archived or purged. Only the id, never its title (ask n31anv3z) ^r7wdhdn1
- [ ] Check the thread list and an open thread between two real paired machines: one sleeps, loses its network and comes back while both write. So far this is proved only by two servers inside one test process (ask n31anv3z) ^r7wdtwmc
- [x] A kept link to a purged thread opened an empty thread with a CLI hint and a composer; it says that the thread is not found and offers the thread list or a new thread (ask n31anv3z) ^r7wdgkbn
- [x] Compressed answers wait in line on a busy server (once measured at 537 ms). Compression stays as it is. With 60 answers on a simulated line (150 ms round trip, 10 Mbit/s) today's setting took 227 ms and 52 kB; smaller windows and size limits took 177 to 182 ms and 68 to 122 kB, no compression 377 ms and 321 kB (run 514edbede41a623b). Noise is about 40 ms, and the 537 ms did not come back. Not measured on a real network ^z4pdqf7k

## Open work from the December 7 list

- [ ] `plugins/threads/test/after-send.system.test.ts`, phone case "go-far": now and then a sent message ends below the edge after "Go to my message". Product fault: the newest page can be read before the message is stored, and nothing lands again when it is drawn. Red 3 of 3 with that order forced (`b142c3fed77894d6`), 1 of 10 unforced (`d6b5fe6ef16345b0`). Proposed: the landing stays owed until the newest page is in; scrolling away cancels it. Waits for the lead's yes (ask f4b4bb74) ^aftsd27k
  - The desktop case timed out once after 30 s in its first scene (run `d4e0e22e0fe0b9dc`): another fault, cause unknown. The same answer says whether it is looked into or quarantined
- [ ] **NOT STARTED** The thread list is stale until a reload ⚠ still not reproduced on `16360c30` (2026-12-13) — queue C; no plan row ^15rx9zzg
- [ ] **PARTIAL** dshfiles-density timeline, invisible infinite scroll, auto-resume after a rate or quota limit, presence chevron — queue D (owner 00:00); helper r52-timeline — infinite scroll `10b83bc822`, rate-limit countdown `4bb9c520c9`, density `0ddedc84b9`, groups `ca271b73d5`; the presence chevron is still open ^wspzt4gr
- [ ] **NOT STARTED** Image paths snapshotted into artifacts (owner yes) — queue C; no plan row (§4) ^4jtx1k7h
- [ ] **NOT STARTED** Opening the Tasks panel flashes the main view black (r35.14) — ⚠ no revision found ^1wv2c2gh
- [ ] **NOT STARTED** Opening a backlog item shifts the layout; its comment box is the rich composer (r28.13) — ⚠ no revision found ^199vqxa4
- [ ] **NOT STARTED** The queued message's row after the waiting card: say what the time under "Not waiting for" counts (it said Stopping before the command went on in the background); a refusal that shows "Still queued" first and its reason behind Details; a visible label on Send now; cancel or retry a late send — owner: thread 611cf21a; visual council 2026-12-24, median 7.5, [plan 17](../17-verification-debt.md) SN1 ^k5wq8n3z
- [ ] **NOT STARTED** A file still being read when the person switches thread may land in the other thread's draft: `AddedFiles` (`plugins/threads/src/ui/thread-view-part.ts`) names no thread. First a scene that pastes, switches thread and then lets the read end; if it shows the fault, keep the file with the thread it was pasted in — agent follow-up 2026-12-24, not an owner ask; ⚠ read in the code, not reproduced; owner: thread 611cf21a ^p4stesw7
- [ ] **NOT STARTED** An opened "N waiting" or "N finished" line under a parent thread stays open after a page reload, both the same way — left from the owner's ask of 2026-12-23 ("we went from not enough to too many"), [plans/31](../31-deferred.md); owner of the work: thread:12556da8-8b5a-4bc5-a9ba-f6092e1c816d ^fd7rem8d
- [ ] **NOT STARTED** Waiting mails lie there after a turn that failed by itself, because nothing starts the next one: start one turn for them, once per failure, never after a person's stop or a spent account. — owner: thread 611cf21a, after the slow paste; asked by the orchestrator, not an owner ask ^r3hq9wzd
  - Checked 2026-12-24: the retries that exist do not cover it (`model-retry.ts` waits inside the running turn, `sendAfter` in `plugins/agent-loop/src/queue.ts` goes on only after a completed turn or a lost process).
- [ ] **PARTIAL** A message the server may or may not have delivered can be seen and sent again by a person: on the web its row above the composer says "Maybe sent" with the reason and a Send again button that asks first (`plugins/agent-loop/src/ui/message-queue.ts`, `plugins/threads/src/ui/queue-change-run.ts`); ⚠ TUI and phone not looked at — owner: thread 611cf21a; asked by the orchestrator, not an owner ask ^t6mz4kxe
- [ ] **NOT STARTED** Every ordinary turn after the first one of a restarted server shows its speed (ask hn3zs4c5): on 2026-12-26 the second turns of b576ec0f (07:29:10) and 84a64744 (07:29:36) had no `output_ms`. Find out with a test that is red first: does a turn started by a finished background job, or a helper resumed on its session, lose the earlier total in `plugins/agent-runtimes/src/model-time.ts`? Unknown still shows nothing ^spd2ndt5
- [ ] **NOT STARTED** An open Workstreams item stays still while its Activity loads: Details no longer jumps about 90 px, so a click on it cannot fold Activity instead — found 2026-12-24 proving the owner's ask of 2026-12-23 (the panel opened on "this thread" with 0 results, WH41); `9f902a2f32e` keeps each button its section's own, not its place on screen; open: Refresh empties the Activity it already holds (`followHistory` in `plugins/workstream/src/ui/work.ts`), and a first open draws no room for it ^jmpdet7k
- [ ] The thread's one line under the banners says "1 automation" when one is on and another is still off; the Automations line above it says "1 on · 1 off". The line shows the first count that applies (`threadAutomationsBand`), so saying both changes that rule for every plugin's count. Raised by the visual councils of 2026-12-26. Starts when the thread line's counts are next touched, or a person misses an off one. Ask 7ckyd2b4. ^wkmxcnt4
- [ ] Archiving several threads at once says "Archived 3 threads." without the wakes it turned off; a single archive names them. Left out because the batch has its own notice. Starts when that notice is next touched, or a person misses it. Ask 7ckyd2b4. ^wkbatch3
- [ ] **DEFERRED** On a page left over from an older build, a view whose own first data read the server refuses before it ever drew still says it loads, without end. It should say that it needs the new version. Waits because the repair sta1epag covers the common case (orchestrator, mail 42615014: record, do not build). Starts again when someone meets it, or with the next work on `apps/web/src/web/build-skew.ts` ^vwfrdref
- [ ] **IN PROGRESS** (thread bc896ec6, in its first line) A message whose send failed, edited and sent again within ten minutes must post the edited words: the page keeps the failed send's key while the text can still be edited (`sendKey`, `plugins/threads/src/ui/thread-view-part.ts`), so when the first send did post, the server answers it and the edited text is dropped. An edit should clear the key — found 2026-12-24 while proving that a message sent again posts once ^x7gq2mwb

- **DECIDED** For dqmanbs5, watch a visible page from a worker. After five seconds without a response, record only build, command and view identifiers, counts and long-frame attribution. Keep the latest incident in browser storage, including if the page never recovers. No network reporting.
- **DECIDED** The page freeze recorder follows web.pageFreezeRecorder from the shared Settings read. Default on during the investigation. Off stops the worker and heartbeat. Recording starts after the first settings response.
- **DECIDED** After a freeze, reuse the page notice on the next load. View report expands the saved details in place. Keep the notice in the browser (2bd8b366). On recovery the enabled recorder also saves timings, identifiers and counts on this installation through health.pageStall. Keep the newest 50, readable through health.pageStalls with Health read access, without a notification (62e3b5c6, supersedes browser-only storage).
