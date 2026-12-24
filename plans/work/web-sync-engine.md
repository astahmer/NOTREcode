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

- [ ] Finish the comparison: outside rounds, server time per read, and a repeat of the scroll-up case (backlog `fj1z`, ask n31anv3z) ^h4kq7wzt
- [ ] Draw the composer that keeps unsent text as a web scene (`apps/web/sandbox/islands.ts` has no island for `drafts`), then name it as the web evidence of `kept-draft` in `plugins/drafts/features.json` (ask n31anv3z) ^kdraftwb
- [ ] A plugin stream that fails unexpectedly tells the page instead of leaving it waiting: reproduce it in a test, then fix `packages/transport/src/server.ts` (backlog `r3a8`, ask n31anv3z) ^c9vm3xdp
- [ ] Make one reading of the open Host panel's feed (`host.watch`) smaller: it already leaves out the history points and
  process rows it sent before, but a row that changed goes whole and the machine's own numbers go every time, about 3 kB a
  reading (51,659 bytes in the 30 s cold recording of 2026-12-24). Send only the fields that changed, then lower the
  budget row (ask n31anv3z) ^h6wtchsz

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

- [ ] Page catalogs: run the speed and permission cases above; keep at 50 ms faster with none outdated, else remove (ask n31anv3z) ^w5tcatgs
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
- [ ] Followed reads: run the second-device and replay cases above; keep when they prevent an old view or save 20 % of the reads, else remove (ask n31anv3z) ^w5tfresh

## Open items from the byte work (2026-12-24)

- [ ] Picking a turn in the thread statistics' jump list goes to it also when its row is not loaded yet: `ScrollToTurn` does nothing for a row that is not on the page, while the turn rail loads it first ^n7bjmp11
- [ ] Measure what a covered thread tab costs, with several thread tabs open behind the one on screen while agents
  answer: add a covered-tabs option to `verification/bench/tab-memory/tab.ts` (it comes with the tab-memory line) and
  compare one build with the covered-tab change and one without. That change is proved by tests, its saving in bytes and
  CPU is not measured (ask n31anv3z) ^cvrdtabs
- [ ] Picking a turn in the thread statistics' jump list goes to it also when its row is not loaded yet: `ScrollToTurn` does nothing for a row that is not on the page, while the turn rail loads it first ^n7bjump1
- [ ] Opening the app asks for the same reads once: the setup check and the first-run card share one `onboarding.status`, the check takes `web.setupOpens` from the settings the page holds, and asks `threads.list` only while setup may still open (`apps/web/test/start-reads.test.ts` counts the requests). Most of the rest were not repeats: the other `config.get` name other settings, and two `threads.list` are pages 2 and 3 ^n7bstart
- [ ] The rail loads the next page of threads only when a person nears its end: a cold start read pages 1 to 3 (9.5 kB each before compression) because rows folded into sections leave the end of the list in view (seen in the scratch recordings; the cause is read from the code, not measured) ^n7brany3
- [ ] Opening a long folded message at the end of a thread keeps the line you pressed in place: the thread is anchored at its bottom edge, so the text grows upward and the page shows the end of it (seen 2026-12-24 in the folded-thread screenshots) ^n7bfd2dd
- [ ] Find in thread scrolls to the line it found: the bar centres the message or the tool row, so in a text taller than the page the marked words can stay out of view (`find-marks.ts` paints and never scrolls; the same before the folding) ^n7bfnd44
- [ ] A jump to the first turn of a thread stays exactly where it lands: 13 px of loading mark and gap above the first row go away about 20 frames later and the turn moves up by them, on desktop and phone, also before the folding (measured on main 93e44996, 2026-12-24); `turn-rail.system.test.ts` fails on it only when the page is slow ^n7bdrft5
