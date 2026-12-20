# Owner asks audit, 2026-12-05 11:00 → 2026-12-07 11:00 (r69-audit, read-only)

Sources: the lead thread's raw log (DSH session d19f2b7f, 55 owner messages, decompressed into `lead-tools/.tmp/`), the lead's replies after each one, `lead-tools/queue.md`, `landed.log` and `land-queue.txt`, owner briefs r26–r38, `main@origin` e53b367aa265 (log since 12-05 10:00, 1 107 commits, `plans/work/open-work-2026-12-07.md`, docs/research), and the `agent-web-ux-r54-review` workspace. States: (a) answered, and landed or closed; (b) answered or decided, but not built, not landed, or never reported back; (c) never answered.

## §1 The sidebar / "open in sidebar OR main tab" answer

1. **The ask:** lead-thread #43179, 2026-12-07 01:00, just before the owner went to sleep. The VCS graph opens in the main view: should a small menu offer left sidebar, right sidebar, bottom, full main tab or split ("see with the council")? The thread header's right column should hold the icons for thread-specific panels.
2. **The council's verdict** (r54-review, 3 seats round 1, `agent-web-ux-r54-review/docs/research/review-context-header-2026-12-07.md` §Decisions). It follows VS Code "Open to the Side" and JetBrains "Move to", and every seat said one rule must cover every launcher:
   1. A click opens the panel where its view declares, or focuses the copy already open.
   2. A ▾ chevron offers Main area / Split right / Left / Right / Bottom, and `page.panel.open { to }` carries the same choice on every channel.
   3. **Header:** one quiet icon per view that declares `threadLauncher`. The icon stays pressed while its panel is open, and a phone folds the icons into ⋯.
   4. Sol's "reopen where you last put it" was deferred. Opus's Cmd-click opens a split, and tooltips name the shortcut.
3. **Reported?** Only at 01:49 (#43632), inside an overnight landing digest: "each panel button gets a ▾ menu … header icons". The owner was asleep, and the council's reasoning was never shown to him. At 11:02 (#46972) the lead said it didn't have the answer in front of it.
4. **Landed? NO.** `main@origin` has no `threadLauncher` and no place menu. `PlaceMenu` on main is only the menu-positioning helper from round 33. The l-r54-review line was refused 6 times (04:23 stamps, 06:00 files-text conflict, 07:47 and 08:19 stale captures, 09:17 rc=5, 10:30 review.ts conflict). It is queued again as `a47efffb592f`, together with the Review redesign, syntax colour and status meters off by default.
5. **Related work that did land:**
   1. Tab menu "Move to left/right sidebar" and "Add to left sidebar" (`ca63628de6`).
   2. Settings opens in a tab (`7e3b5b4f71`).
   3. A moved panel stays alive (`07b75a2392`).
   4. Right-click a sidebar to hide it, and show it again from the rail (`47175102be`).
   5. The rail round 31 work: folders, badges, foot, 40 px items.
   6. Named layouts with Ctrl+Alt+1…9, and shortcuts printed in menus (round 33).
6. **Missing:**
   1. Land r54.
   2. Show the owner the verdict with screenshots.
   3. Remember the last place per panel kind (deferred, with no row in plans/31).
   4. ⚠ Shortcut tooltips on the header icons are unverified.
   5. Round 33 #5 (minimise the bottom panel) and #8 (does a right split count as docked right?) were council questions, but "no answer came back". The helper decided them (dock-r33 research), and the owner never saw a council.

## §2 Items in state (b) or (c)

| # | Ask | Date | Source | State | Next step |
|---|-----|------|--------|-------|-----------|
| 1 | Open-where ▾ menu + header panel-icon column (§1) | 12-07 01:00 | #43179 | b: decided by the council, refused 6×, not reported clearly | land `a47efffb592f`; show the verdict and screenshots |
| 2 | Review panel "TRASH" → GitHub-style, syntax colour; status-bar meters off by default | 12-07 01:00 | #43179 | b: same r54 line, not on main | same as row 1 |
| 3 | Popover "i love the idea, layout weird" [Image 20] | 12-06 22:30 | #42033, last bullet | **c: never answered** (reply #42067 covers every other bullet) | ask the owner which popover, or read image 20 |
| 4 | Reveal in Finder / open in editor from Files | 12-07 00:19 | #42851, t28 | b: executor finished 00:30, commit never queued | collect it from thread 3f53b825 and land it |
| 5 | An image link with a brace path hangs on "Reading the image…" | 12-07 00:19 | #42851, t29 | b: executor finished 00:37, commit never queued | collect it from thread 39df6d09 and land it |
| 6 | Multiplayer: comment on diffs from a turn or thread and on project files, and annotate user and agent messages, by role | 12-07 01:00 | #43179 | b: plan row D53 only (multiplayer.md:288) | executor slice |
| 7 | Enable flicker (r36.3), too much space around About (r36.6), Tasks black flash (r35.14), backlog item layout shift (r28.13) | 12-05/06 | briefs | b: ledger OW9, no commit | 4 executor tasks |
| 8 | Discover: Core filter, URL filters rehydrate, whole card is the link | 12-06 02:00 | r34.3/6/7 | b: decided (discover-store research), partial | hand to r69-discover |
| 9 | Disabled plugin's settings collapsed with Enable; filter field over the section list | 12-06 02:53 | r36.7/8 | b: decided (settings-r35), ⚠ unbuilt | executor |
| 10 | Wider or narrower Settings content | 12-06 22:07 | #41828 | b: "added after t9"; t9 shipped resize and tab, width not built | executor |
| 11 | Compare dshfiles' always-visible tools (render HTML…) | 12-06 22:07 | #41828 | b: "queued as an executor task", not started | executor |
| 12 | Remember where each panel kind was last placed | 12-07 | r54 council | b: deferred, no plans/31 row | add the row |
| 13 | Round 33 #5/#8 council (bottom minimise, right-side semantics) | 12-06 00:46 | r33 brief | b: no council answer; the helper decided | tell the owner, or run the council |
| 14 | Status chip focuses the open panel (r33.4) | 12-06 00:46 | r33 | b ⚠: the ledger says not started, dock-r33 says built | verify on main and tell the owner |
| 15 | Platform line: toolchain as its own built-in, distribution decides defaults, namespace owners, collision guard | 12-06 14:05 / 16:46 | annotations | b: refused again 10:55, with integ39 | land |
| 16 | Landing ≤ 3 min checks / ≤ 6 min wall, smarter selector (weave, Bazel…) | 12-06 18:05; 12-07 01:20, 10:15 | annotations | b: p50 4m44, p90 9m25, 70% FULL | r67-tests; report numbers |
| 17 | Store every landing's time and which checks ran | 12-07 10:15 | #46451 | b: r65-stats `7b0f92f3fb00` queued, not landed | land |
| 18 | Learnings → deterministic fixes (lint rules, skills, rules) | 12-06 16:24; 12-07 10:15 | annotations | b: r65-learn `91969cc65dc4` queued | land |
| 19 | Config: autosave vs draft (council), undo, history with Revert | 12-06 21:47; 12-07 10:41 | #41679, #46765 | b: r61-port queued (S5 undo); history in r66-memory | land and report the council's decision |
| 20 | Ship less: runtime boots every built-in, web carries every screen, SDK and TUI tables for all ops | 12-06 14:54 | #39298 | b: C1/C2 landed; composability P0–P15 not started | plan slice order |
| 21 | Registry sources (shadcn/tachimanga-style URLs) | 12-06 14:54 | #39298 | b: not started (composability P13) | executor |
| 22 | Themes: export, base on another, diff, previews; every theme good in light and dark at 60 fps; custom animated themes | 12-06 14:05 / 14:13 | #39112, #39149 | b: themes-v2 T1–T12 not started | plan slice |
| 23 | Solo-first AND multiplayer-first by profile ("minimal" kept) | 12-06 14:13 | #39149 | b: solo-and-team M1–M15 not started | plan slice |
| 24 | Shell UI moves into slots ("how can we improve this") | 12-06 14:54 | #39298 | b: ownership-round-2, S2 queued; S1, S3–S9 open | r64-own |
| 25 | Chat bridge: add channels from a list, an agent profile per channel, #links braindump channel | 12-05 22:07 | #36081 | b: chat-bots slice 2 not started | plan slice |
| 26 | Chat bridge on CF live: owner ↔ Discord mapping, notre-live through the relay, control from any fleet host, multi-instance without a lock | 12-07 10:15 / 10:41 | annotations | b: in flight (r67-bridge, r66-councils) | report when live |
| 27 | Secret sharing slice 2 (persistent grants) | 12-05 19:52 | #35034 | b: not started | executor |
| 28 | WebMCP native registration ("i guess? i dont fully understand") | 12-06 12:05 | #38737 | b: never re-explained, not built | one-line explanation, then opt-in slice |
| 29 | Iroh as a share route | 12-06 21:47 | #41679 | b: "passed to r47-expose", no row, not built | plans/31 row |
| 30 | tsrs memory (newer tsrs, shared cache, project references) | 12-06 23:59 | #42728 | b: lock landed; reduction measured but not done | executor |
| 31 | `notre serve` slow after a reboot / slow one-shot commands | 12-06 23:47; 12-07 10:54 | annotations | b: `f079513b4f48` queued, BEGIN IMMEDIATE waits WIP | land; fast-command test (r67) |
| 32 | Harnesses view; "any account / ordered accounts" fallback UX; executor stops on spent quota (bug) | 12-07 10:41 | #46765 | b: in flight (r66-agents) | report |
| 33 | Progressive takeover, several workstream backends, mocking share (owner decides), changelog quality | 12-07 10:41 | #46765 | b: in flight (r66-councils); mocks needs the owner's call | bring the numbers to the owner |
| 34 | Memory actions as reviewed proposals plus archive; DSH sessions live through a plugin | 12-07 10:41 / 11:00 | annotations | b: in flight (r66-memory, r68-dsh) | report |
| 35 | flake.nix; remote branch cleanup plus delete on land | 12-07 10:41 | #46765 | b: t34 running; 45/197 deleted, r67 triages the rest | land |
| 36 | CLI harness threads vs t3code/dshfiles; Discover grid sizes and list images | 12-07 11:00 | #46935 | b: just assigned (r69-cliharness, r69-discover) | — |

The ledger had two of these wrong. "Display name for a panel" (OW1) landed as `9d8ac07dd0`, and `cli.queriesViaDaemon` as default landed as `2b424df6b3`; both are (a).

## §3 Counts

1. **Coverage:** 55 owner messages, ≈ 200 asks (questions, requests and OKs).
2. **(c) never answered:** 1, the Image 20 popover (#42033). Every other message got an item-by-item reply in the lead's next turn. Spot-checked: iroh, title generation, Funnel, scratch-server cleanup, join tokens, HMR and lost screenshots were all answered.
3. **(b), 36 rows.** Grouped by kind, so a row can count twice:
   1. 7 decided but never built: rows 6–11 and 12.
   2. 9 queued, refused or in the lander: 1, 2, 4, 5, 15, 17, 18, 19, 31.
   3. 9 plans not started: 20–25, 27, 29, 30.
   4. 9 in flight with a helper: 16, 26, 32–36.
   5. 3 reported badly or unclear: 1, 13, 28.
   6. 1 needs a check: 14.
4. **(a), ≈ 160:** answered, then landed (checked against main log titles) or closed by the answer.
5. **Biggest lesson:** answers given while the owner sleeps (01:00–09:00) live only inside landing digests. The sidebar verdict is the example.
