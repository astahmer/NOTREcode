import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { Console, Effect } from 'effect'
import { type BuiltChunk, type BuiltFile, buildWeb } from './build.ts'

/**
 * Gzip budgets for what a phone downloads before the page runs (README, "Bundle budgets"). Measured 2026-11-24: entry
 * 54 471 B, initial 236 528 B. The headroom is for ordinary growth; a view that needs more is a lazy child
 * (`Component.lazy`, like the settings panels), not a raised number.
 *
 * Raised 65 000 → 70 000 on 2026-11-25 (AGENTS.md "Performance: measure first"): the layout shell's eager part
 * (Model, Message, registry, store, `while` view; 4 374 B gz measured by packages/docklayout/test/bundle-budget.test.ts)
 * has to be in the page to draw the first panel. Tried first: the review card body went lazy (66 859 → 64 442 B gz) and
 * the default layout is spelled out so the layout operations stay in the layout's lazy body (71 627 → 68 590 B gz).
 *
 * Initial raised 260 000 → 330 000 on 2026-11-25 (h-design-2), measured with `node apps/web/src/bundle-size.ts` on an
 * M-series Mac: entry 63 772, initial 326 582 B gz (vendor 241 509: Effect 859 kB and Foldkit with its mixins 590 kB
 * rendered; the app's own code 224 kB; plugin contract modules ~150 kB, which the eager settings declarations and the
 * thread panel's Models need). The 2026-11-24 figure predates the layout shell, live thread panels, backlog, traces,
 * budgets, goals, branches, context, review and wake views, which all draw or subscribe at boot. Tried first, measured:
 * no `vendor` group (Rolldown splits on its own) 337 495 B gz, worse compression; the Foldkit theme computed at build
 * time 324 328 B gz (−2 kB for +100 kB of CSS, reverted); the transport's contract fingerprint lazy plus Effect's JSON
 * Schema out of `vendor` 326 291 B gz (`Schema.js` itself carries the generator).
 *
 * Lowered 330 000 → 320 000 initial and 70 000 → 66 000 entry on 2026-11-25 (h-design-3, plans/17 WB7), measured with
 * `node apps/web/src/bundle-size.ts` on the same M-series Mac. The cuts, each loaded on first open instead of at boot:
 * the palette's form, call and render code with `tools.list`'s contract (`views/palette-tools-body.ts`: `@maocode/mcp`
 * render and schema-fields), and the plugin-manager, config and backlog contracts (Settings and the board read their
 * data when they open; their Models hold the decoded values through `views/contract-value.ts`; onboarding loads the
 * plugin-manager contract with its first status read). Before 327 507 initial / 64 593 entry; after the cuts
 * 311 142 / 59 381. Then, the same day, other work landed in the page: the dock layout with the Threads sidebar, the
 * theme switch, the WebMCP hub (+259 B gz) and the draft panel's registration (Yjs itself is lazy, `draft-sync.ts`
 * 24 kB gz, kept out of `vendor` in `vite-config.ts`): 316 928 initial / 64 575 entry. The budgets are that plus about
 * 1 %; the next view that needs more is a lazy Bundle or a body loaded on first open, not a raised number.
 */
/*
 * Lowered 66 000 → 65 000 entry on 2026-11-25 (h-webmcp-3, plans/14 X-9), `node apps/web/src/bundle-size.ts`, same Mac:
 * the palette's rows and WebMCP's page actions became one list (`shell-actions.ts`, a chunk fetched after boot, 4.7 kB
 * gz shared), the review and composer page actions joined it, and the onboarding checklist's update and view went lazy
 * (`views/onboarding-body.ts`, 2.7 kB gz, fetched with the first status read). Before 65 978 entry / 318 422 initial;
 * after 64 101 / 316 545.
 *
 * Entry 65 235 → 63 528 on 2026-11-26 (`node apps/web/src/bundle-size.ts`, same Mac): wave 5 landed feature by feature (presence,
 * agent presets, the feature map, share links, purge, `tools.ids`) and the entry crossed 65 000 without one regressing commit
 * to bisect (64 209 at the shell-actions commit, 64 604 at `mao acp`, 64 907 at the inbox categories, 65 193 when batch 8
 * landed, 65 235 on main). The cut is not a revert: the wake menu's contract (`views/wake-menu.ts`:
 * `@maocode/triggers/contracts`, 11 309 B rendered) now loads with the menu's first call, the WB7 pattern; the header still
 * draws its button before any wake exists. Initial 317 791 → 316 084. The budgets stay: the next view that needs more goes
 * lazy, like this one.
 *
 * Entry 65 299 → 64 774 and initial 321 269 → 319 741 on 2026-11-26 (x-web-budget-2, `node apps/web/src/bundle-size.ts`,
 * same Mac): the registry islands (Workspaces, Processes, Checkpoints, Accounts, Health, Backup, Activity) landed between
 * W2 (64 324 entry) and this, and their components are lazy (`load: () => import(...)`, pinned by
 * `apps/web/test/bundle-budget.test.ts`), but the plain-HTTP boot fix (`fix(transport): hash contract fingerprints
 * without a secure context`) put the whole error path in the page: the 4.2 kB pure SHA-256 fallback in the client chunk
 * and the boot failure screen in the entry. Both now load where they are used — the fallback only where there is no
 * `crypto.subtle`, the screen only once boot threw — and neither is in an initial chunk. The budgets stay: an island
 * component in the page is a bug, not a reason to raise the number.
 *
 * Not raised on 2026-11-28 (x-mentions-budget, `node apps/web/src/bundle-size.ts`, same Mac) when the composer's `@`
 * completion landed: entry 66 323 / initial 321 450 over budgets 65 000 / 320 000 → 64 844 / 319 971. The feature was
 * eager because the view's Model carried the rows (`Schema.Array` of five-string rows) and its view drew the list from
 * them. It is now an island (`views/mention-composer.ts`, 4 664 B gz): the page keeps an empty host and the mount that
 * loads it with the composer, and the rows, the grammar (`packages/runtime-contracts/src/mention-tokens.ts`) and the keys of the
 * list live in that chunk. Tried first, measured: the rows and menu lazy while the Model kept them (66 056); the grammar
 * still imported by the page (65 594). The seam costs the page 164 B gz.
 *
 * Not raised on 2026-11-28 (x-thread-diff2, `node apps/web/src/bundle-size.ts`, same Mac) when the Review panel landed:
 * its body is a lazy island (now `plugins/reviews/src/ui/review.ts`, 5 419 B gz), so the registry entry was the whole eager
 * cost and put the page 35 B over (entry 64 908 / initial 320 035). The seam paid itself back in the same commit: every
 * panel's glyph goes through one `sm` helper (15 entries, −60 B gz) and the panel's module exports its island shape
 * directly (−11 B gz), so the page is 64 837 / 319 964 — under both numbers, neither moved.
 *
 * Raised 65 000 → 65 300 entry on 2026-11-29 (usage charts, owner ask O2) with `node apps/web/src/bundle-size.ts` on the
 * same M-series Mac: the page is 65 247 B gz. The chart's own bodies are a lazy island, but the four breakdowns and the
 * window are URL state (`apps/web/src/web/url-state.ts`), and that module is in the entry because the page decodes the
 * address bar before the first render. Tried first, measured: the two new literals without their own Schema (the
 * minifier had already inlined them: no change), and the island reads its parameters from props instead of the typed
 * state (65 255, worse). The honest seam — decode the Settings-only parameters in a module only the lazy Settings chunks
 * import — is the next chunk; this raise covers only the 247 B the landed feature added, and the initial budget stays.
 *
 * Raised 65 300 → 66 000 entry on 2026-11-29 (A4, the URL state of every remaining surface) with
 * `node apps/web/src/bundle-size.ts` on the same M-series Mac: 65 952 B gz, +705 B over the 65 247 the usage charts left.
 * Nine surfaces now write their search, filter, open sheet or open entry to the address bar (Discover, the plugins sheet,
 * config, traces, the team filters, memory search, activity, the Settings list), and the codec that reads them all is in
 * the entry because the page decodes the address bar before the first render. Tried first, measured: the two flag
 * parameters read without their own Schema and the unused Schema dropped (65 916, 36 B, kept), and the per-surface
 * decoders moved behind the lazy views (their parameter names still have to be written before the first render, so the
 * saving was under 10 B). The real seam is the Settings-only codec split recorded below, not a second rewrite.
 *
 * Not raised on 2026-11-29 (c8-wake-manager, `node apps/web/src/bundle-size.ts`, same M-series Mac) when Settings ›
 * Triggers landed: the page was 66 003 B gz before the change, 3 B over the budget and with no headroom to lend a new
 * island's registry entry (+86 B) and its URL parameter (+9 B). The seam is the registry's load half: every entry's
 * `import()` and its `.then` shape moved to `effect-ui/island-loaders.ts`, a chunk fetched with the first island a page
 * opens, so the entry keeps each id, label, icon and place and the component still loads on open (the budget test pins
 * that no island component rides along with the page). 66 098 with the new view, 65 135 after: 963 B gz back, under both
 * numbers, and the initial 318 166 stays. Tried first, measured: the new module exporting its island shape for the
 * registry (`.then(module => module.TriggersIsland)`, 66 095) — the shape the loader table now uses — and the
 * component's own chunk untouched (it was already lazy).
 *
 * Entry lowered 66 000 → 48 700 and initial raised 320 000 → 333 400 on 2026-11-29 (the phase 4 cutover,
 * `plans/30-effect-ui.md`: the page boots the Effect UI shell root and Foldkit leaves it), measured with
 * `node apps/web/src/bundle-size.ts` on the same M-series Mac. Before, on main@origin `a3cadcb4`: entry 59 886, initial
 * 314 126 (vendor 242 433 with Foldkit and its mixins, 629 kB rendered). After: entry 47 952, initial 327 104; the
 * budgets are those plus ~2 %. The initial load grows because the dock layout now draws on the first frame instead of
 * from its lazy Foldkit body (17 106 B gz then; 20 352 B gz with its view now, packages/docklayout/test/bundle-size.ts)
 * and Effect UI, which compresses less well than Foldkit, is the page's renderer. Tried first, measured (initial):
 * the shell as built 371 318; Effect UI kept out of `vendor` so its lazy-only modules (`Query`, most of the Markdown
 * renderer) stay out of the first load 346 635; the timeline, composer and every thread header control drawn as
 * `Component.lazy` children, as their islands were 330 899; the plugin UI sources loaded with the first
 * `ui.contributions` read 326 899 (327 104 once the Settings dialog's popup carries its role). The next cut is the
 * layout's group menu and drop overlays behind a lazy child.
 *
 * Initial lowered 333 400 → 331 900 on 2026-11-30 (the Foldkit plugin UI host removed, AGENTS.md "Pre-release"),
 * same command and Mac. Before, on main@origin `0b383c28`: entry 48 527, initial 328 439, all 1 196 560 B gz. After:
 * entry 48 325, initial 325 378, all 1 103 747; initial is that plus ~2 %, entry keeps 48 700 (measured plus 2 % is
 * above it).
 *
 * Entry raised 48 700 → 49 100 on 2026-11-30 (the palette's rows and keys run through the page's UiController),
 * measured with `node apps/web/src/bundle-size.ts` on emi-wsl. Before, on main@origin: entry 48 589. After: entry
 * 48 951. The controller, the command catalogue, the snapshot and the row binding load with the shell actions' chunk
 * (`ui-control/run-command.ts`, 2 933 B gz shared); what stays is the update's run path, the keys' command lookup
 * and that chunk's preload list. Dropping the keys' answer before the chunk arrives would save 53 B; it stays, so
 * ⌘K works from the first frame.
 *
 * Entry 49 155 → 41 193 and initial 330 268 → 322 383 on 2026-12-01 (`node apps/web/src/bundle-size.ts`, same M-series
 * Mac), with no budget moved: main was already 55 B over the entry before any branch. Settings' dialog frame was in the
 * page: `@effect/ui-kit`'s Dialog and its modal/transition/top-layer machinery (8 145 B gz, measured by stubbing the
 * frame out) drew on the first frame, though Settings opens only on a click. It is now a child of the shell root
 * (`shell/settings-dialog.ts`, `Component.lazy`, 8 436 B gz of its own chunk) drawn on the first open and kept mounted
 * after it closes, so its focus trap still hands the focus back. The sections stay the shell's content, passed as the
 * frame's `sections` slot: moving them into the chunk would have taken the Settings panels and the plugin sections with
 * it. `apps/web/test/bundle-budget.test.ts` pins the frame and the ui-kit Dialog out of every initial chunk, and
 * `apps/web/test/shell-root.effect.test.ts` opens Settings and finds the sections inside the dialog.
 *
 * Initial raised 331 900 → 332 400 on 2026-12-02 for DSH's message chrome (plans/work/web-thread-ux.md, slice 3),
 * measured with `node apps/web/src/bundle-size.ts` on this M-series Mac: main 331 352 → 332 337 B gz. The growth is the
 * timeline chunk's message actions, time dividers and date-aware clock (+726 B gz; that chunk counts as initial because
 * the replay page imports the timeline statically) and the thread panel's back-to-bottom button with its follow mount and
 * scroll commands (+791). Tried first: the turn rail moved to its own lazy component (`views/turn-rail-component.ts`,
 * −85 B gz) and the back-to-bottom glyph reuses the chevron (no new icon); the rest is the feature.
 *
 * Initial 332 400 → 332 500 the same day for the meter line under the composer (slice 4): 332 252 → 332 456 B gz. The
 * line itself is a lazy component (`views/meter-line-component.ts`, its reads and formatting in its own chunk); what
 * the page pays is its lazy host and the `thread.composer.meter` region in the thread panel.
 *
 * Initial 332 500 → 333 100 the same day for the dock above the composer (slice 5): 332 454 → 333 052 B gz, all of it
 * the thread panel's chunk (+537): the `thread.composer.dock` region, the goal moved into it, the lazy hosts of live work
 * and reminders (both their own chunks), the reminder command and the panel's open-a-panel request.
 *
 * Initial 333 100 → 333 300 for the specific setup state (slice 6): 333 052 → 333 240 B gz. The notice is a lazy child
 * (`views/setup-notice-component.ts`, tried inline first: 333 357); the page keeps the first required step the
 * checklist names (`BlockingStep`) and the child's host.
 *
 * Initial 333 300 → 335 100 for the page dialog (slice 7, fleet order U6): 333 240 → 335 090 B gz. The page holds one
 * dialog host and its contract (`@maocode/ui-control/dialog`, 1 262 B gz: the question's Schema the shell Model decodes
 * and the host the subscription listens to) and the shell's wiring (+534 in the entry: the answer Command, the listener,
 * the overlay's lazy host and its snapshot rows). Tried first: the frame and `@effect/ui-kit`'s AlertDialog are lazy (a
 * chunk shared with Settings' frame, 7 477 B gz, never initial); the host cannot load later, because a question asked
 * before it would have nowhere to show. U7 moves ~10 island confirm rows onto it, which shrinks their lazy chunks.
 *
 * Initial 335 100 → 335 200 for the island confirms on the page dialog (slice 8, U7): 335 090 → 335 116 B gz, all of it
 * the entry's preload map (+39 B gz), which now names the `ask-person` chunk the islands share. No initial module
 * changed: `askPerson` left `page-dialog.ts` (initial) for its own module so only the islands load it.
 *
 * Initial 335 200 → 335 300 for the turn fold (slice 10): 335 200 → 335 256 B gz, the timeline chunk's fold over a
 * turn's thoughts, interim text and failed calls and its failed count (the replay page imports the timeline statically,
 * so that chunk counts as initial).
 *
 * Initial 335 300 → 335 800 for the column width handle (slice 11): 335 256 → 335 736 B gz, all in the thread panel's
 * chunk: the panel's width (Model field, message, clamp, the stored default and the Command that keeps it) and the lazy
 * handle's host. Tried first: the handle itself (its drag, keys and separator) is a lazy component
 * (`views/column-handle-component.ts`, 361 B gz saved), and arrow keys send absolute widths (one message fewer).
 *
 * Initial 335 800 → 335 900 for tool rows drawn by their plugin (slice 12): 335 736 → 335 810 B gz, the timeline
 * chunk's `ToolView` reader (the row's label, summary and result templates) and its registry listener, so rows redraw
 * when plugin UI registers after the first frame. The opened row's body is a slot item, loaded only when drawn.
 *
 * Initial 335 900 → 336 300 for the thread message queue (slice 14): 335 860 → 336 205 B gz: the thread view's queue
 * command and messages, the composer's queue button and Alt+Enter, the dock's lazy queue host and `page.composer.queue`.
 * Tried first: the queue's contract loads with the first queued message (−621 B gz), and the dock part is a lazy
 * component (`views/queue-component.ts`).
 *
 * Initial 336 300 → 336 500 for `web.toolCalls` (slice 21): 336 211 → 336 473 B gz, the thread view's follower of the
 * setting (its read, its config.changes stream, the message) and the timeline's `foldsOpen`; the config contract it
 * reads loads lazily, as the theme's does.
 *
 * Initial 336 500 → 337 100 for "Since you left" (slice 22): 336 473 → 337 032 B gz, the thread view's reader place
 * (its three messages, `SeeThread`, the page-visibility follower), the timeline's `Since` row and its accent style.
 * Tried first: `threads.seen` and `threads.see` live in their own contract module (`@maocode/threads/seen`), loaded
 * with the first opened thread (−134 B gz).
 *
 * Initial 337 100 → 337 400 for the image gallery (slice 24): 336 985 → 337 370 B gz, the thumbnail's button, the thread
 * view's open image and its three messages, `page.thread.image.{open,step,close}` and their snapshot row. The gallery's
 * dialog itself is a lazy component (`views/image-gallery-component.ts`), loaded with the first opened image.
 *
 * Initial 337 400 → 337 500 rebased on the phone picker sheet (landed alongside): 337 370 → 337 410 B gz, the sheet's
 * phone styles and its head in the eager picker.
 *
 * Initial 337 500 → 337 600 for DSH's thread list and status bar: measured 337 437 (row menu) → 337 448 (project
 * picker) → 337 469 (account chips, an island) → 337 524 B gz (the shell's status bar region across the window's
 * bottom). The list's facts contract and the chips load lazily; what remains is the list's own view and the region.
 *
 * Initial 337 600 → 337 700 for DSH's row menu on ui-kit's Menu (L1): 337 518 → 337 659 B gz, the menu plan, its two
 * submenus and nine icon masks; ui-kit's Menu itself was already in the initial chunks.
 *
 * Initial 337 700 → 337 800 for the thread list's L2–L3: 337 682 → 337 690 B gz (the filters popover, after removing
 * the three selects) → 337 716 (subagents under their parent, the orphan and draft groups, the host on a row).
 *
 * Initial 337 800 → 338 400 for the model chip's maker marks (owner round 3, C3): 337 758 → 338 336 B gz. The chip draws
 * on the first frame beside Send, so its five mask icons and their colour tokens cannot wait for the picker's chunk.
 *
 * Initial 337 800 → 338 000 for the pane menu's icons (owner round 3, DSH's Columns/Rows/Maximize… left of each entry):
 * 337 715 → 338 009 B gz with a nine-atom class per icon, 337 955 B gz (+240) with the mask shape shared and the icons
 * keyed by action, measured with `node apps/web/src/bundle-size.ts` on this Mac (Node 24.11). The layout's menus draw
 * with the group header on the first frame; the project picker's ui-kit Combobox stays in the lazy thread list chunk.
 *
 * Both together (the model chip's marks and the pane menu's icons share the entry chunk): entry 49 100 → 49 300 for
 * 49 295 B gz, initial 338 600 for 338 586 B gz, measured after the two landed on one line.
 *
 * Initial 338 600 → 339 200 for round 3's C4: 338 586 → 339 135 B gz. The seat's queue icon and its touch-only
 * alternatives, `web.busyEnter`, and a thread's kept draft read as the thread opens (`draft-store.ts`), all on the first
 * frame of a thread.
 *
 * Initial 339 200 → 339 400 for round 3's C7: 339 135 → 339 395 B gz, the panel reading each turn's kind, title and
 * preview for the rail (the rail itself stays lazy: passing it every message as props would cost each draw more).
 *
 * Entry 49 300 → 49 400 and initial 339 400 → 339 500 for round 3's C8 (no native select): 49 291 → 49 392 and
 * 339 395 → 339 495 B gz. No code moved into the initial chunks: the entry's preload map names the lazy `select-field`
 * chunk (and ui-kit's `Toolbar` and `range`) that fifteen lazy views now share.
 *
 * Entry 49 400 → 49 500 and initial 339 500 → 339 600 for round 4's D1: 49 392 → 49 486 and 339 495 → 339 581 B gz,
 * the rail's tip attributes and the lazy tip host's import; the tip itself (`shell/tips.ts`) loads after the first frame.
 *
 * Entry 49 500 → 49 900 and initial 339 600 → 340 100 for round 4's D3 (a thread row dragged into the dock): 49 460 →
 * 49 889 and 339 552 → 340 055 B gz. The drag source lives in the layout's gesture machine and the thread list's press,
 * both on the first frame (docklayout's own eager budget names the same growth).
 *
 * Entry 49 900 → 50 500 and initial 340 100 → 340 750 for round 4's D2 (DSH's sidebar head): 49 889 → 50 473 and
 * 340 055 → 340 694 B gz. Five icons (sidebar, back, forward, compose, command), the head's buttons, Back and Forward as
 * page commands, and the dock's top bar: all on the first frame.
 *
 * Entry 50 500 → 53 150 and initial 340 750 → 343 550 for round 4's D2 tabs and top bar: 50 469 → 53 102 and 340 696 →
 * 343 485 B gz. The tab strip's + and menu keys (docklayout's eager budget above names its part), eleven page commands
 * (`tab.*`, `thread.rename|mark|copy|mention`) whose schemas and descriptions the shell's action table carries, the tab
 * menu's facts and the title field, the thread's ⋯ and the right-panel toggle. Already lazy: the ui-kit Menu and its
 * modal code, the menu's plan, the thread calls and their Schemas, the workspace chip.
 *
 * Initial 343 550 → 343 950 for round 5's E4 (the composer's ⋯ and running tool): 343 485 → 343 891 B gz. The
 * `composer.reuse` page command, two lazy-component stubs, the running call's reader and the `spin` keyframe; the menu
 * and the chip themselves load with their first draw. The entry stayed under its budget (53 104).
 *
 * Initial 343 950 → 344 550 for round 5's E2 (DSH's stack above the composer): 343 891 → 344 509 B gz. The thread panel's
 * queue messages, its `ChangeQueue` command and the `QueueChange` schema the shell's messages carry; the rows, their icons
 * and the queue calls load lazily. Moving the schema into the panel pulled the panel into the entry (+8 kB), so it stays.
 *
 * Entry 53 150 → 53 300 and initial 344 550 → 345 500 for round 5's E1 and E3 together: 53 092 → 53 236 and 344 509 →
 * 345 461 B gz. E1 (revision chips, image previews, the gallery's strip): the thread view keeps the images a message
 * names for the gallery to walk (+52 / +725 alone; their parsing, the preview and the chip are lazy, which cut it from
 * +1 477). E3 (the top bar's start group): the header's lead slot and its auto margin; each chip is a lazy island.
 *
 * Entry 53 300 → 53 500 and initial 345 500 → 345 750 for round 6's F1 (DSH's folded sidebar head): 53 236 → 53 458 and
 * 345 461 → 345 678 B gz, docklayout's folded top bar (its eager budget names the same growth).
 *
 * Entry 53 500 → 53 550 and initial 345 750 → 346 100 for round 6's F2 (the rail foot's slot items and their command
 * source) and B4 (the thread row's badge slot, the meter reading `usage.thread`): 53 543 and 346 066 B gz measured.
 * The next change is the trimming slice the lead asked for (lazy page-command tables, built-in islands out of the app).
 *
 * Entry 53 550 → 53 600 and initial 346 100 → 346 150 for round 6's F3 (process and subagent rows; "Open beside" in the
 * island event and the layout): 53 586 and 346 112 B gz measured.
 *
 * Entry 53 600 → 53 650: a slot item's empty placeholder while its code loads (53 609 B gz measured).
 *
 * Entry 53 650 → 53 700 for W0 (plugin panel params, instance keys and placement, contributed page commands, a panel's
 * own title): 53 685 B gz measured. Effect's JSON Schema conversion stays out of the page (`vite-config.ts` lazyOnly).
 *
 * Initial 346 150 → 346 300 for round 8's route chip (the island table's entry) and the header's five-item budget:
 * 346 275 B gz measured.
 *
 * Entry 53 700 → 53 800 and initial 346 300 → 346 900 for round 8's launcher (`page.tab.new`, `PanelKind.newTab` and
 * `description`, the page's lazy list of views): 53 778 and 346 833 B gz measured, after moving the built-in views'
 * descriptions to a table the list loads (347 054 before).
 *
 * Entry 53 800 → 53 850 for round 9's New thread in its own tab and archived tabs closing as a list: 53 832 B gz measured.
 *
 * Entry 53 850 → 54 600 and initial 346 900 → 348 150 for round 9's count pills (`PanelKind.badge`: the pill on the
 * rail, tabs, rail foot and phone menu, and the counts in the shell's model): 54 531 and 348 082 B gz measured (main at
 * 53 838 and 346 900). The pills draw on the first frame; the count reading and its contracts load with the first count
 * (`panel-badge-counts.ts`), which took the entry from 54 704 to 54 531.
 *
 * DSH's AI accounts panel fits under those: 54 490 and 348 050 B gz measured with it (it alone added 29 and 21 B gz). The island table's row for the panel and Settings › Accounts' lazy import from its plugin; the
 * panel's operations and `models.providers` moved out of the contracts the page loads at boot (346 900 → 347 051 before).
 *
 * Initial 348 150 → 348 300 for the Agents directory (g4): 348 050 → 348 216 B gz measured with
 * `node apps/web/src/bundle-size.ts` on main with DSH's AI accounts panel (entry 54 490 → 54 522). The panel itself is
 * a lazy island (35 kB, 11.3 kB gz); what the first frame gains is the agent identity fields on `AgentInfo` (the thread
 * view decodes `agents.list`), the six agent colour tokens and their tints in the theme sheet, and a new-thread tab
 * reading its `agent` param.
 *
 * Initial 348 300 → 348 700 for round 10's annotations (a1): 348 216 → 348 634 B gz measured with
 * `node apps/web/src/bundle-size.ts` (entry 54 522 → 54 552). The plugin's three islands, the composer's files tray and
 * the quote-marking code are lazy chunks; what the first frame gains is the composer's attachment row as a slot
 * (`thread.composer.attachments`) with its files part, the quote parts a sent message carries in the timeline's rows
 * (`Quote` from the threads contracts) and the timeline's quote blocks. Tried first, measured: loading the marking code
 * with the first quote pressed (`RevealQuote`) took 29 B gz back.
 *
 * Initial 348 700 → 348 750 for round 11's mention chips (c3): 348 620 → 348 719 B gz measured with
 * `node apps/web/src/bundle-size.ts` (entry 54 555 → 54 582). Every module of the initial chunks renders to the same
 * bytes as on main; the growth is the preload lists of the lazy imports (the timeline, the `@` list) naming the three
 * shared lazy chunks the chips add (`mention-labels`, `mention-tokens`, `agent-glyphs`). Tried first, measured: moving
 * the mirror's class and `aria-hidden` from the composer into the lazy overlay changed nothing in the initial chunks.
 *
 * Entry 54 600 → 54 650 for the @ chips' lazy-load list entries rebased onto the annotations and timestamps slots:
 * 54 602 B gz measured.
 *
 * Initial 348 750 → 348 800 for a rail offer that keeps the shown panel (a phone jumped to it): 348 780 B gz measured.
 *
 * Initial 348 800 → 349 350 for round 11's groups of tool calls and the `timeline.part` slot (K6): 348 780 → 349 321 B
 * gz measured. The rows are computed where the thread view keeps the messages, so grouping (`timeline.ts` in the
 * `timeline-facts` chunk, +270 B) and the group's two messages (`thread-view-part`, +260 B) are initial. Tried first,
 * measured: the group's two glyphs moved out of the page's icons into the lazy timeline, and the reveal's DOM work into
 * a lazy `call-reveal.ts` loaded on the first reveal (824 → 541 B), one tool item schema shared (→ 521 B).
 *
 * Entry 54 650 → 54 700 and initial 348 800 → 349 050 for sending annotations alone (j1b): entry 54 636 → 54 673 and
 * initial 348 780 → 349 009 B gz measured with `node apps/web/src/bundle-size.ts`. The first frame's Send must know
 * whether the attachment row holds something to send without words: the `SendableChanged` island event, the region's
 * item-event hook and the thread view's per-thread count. Tried first, measured: moving the event's decode from the
 * shell view (entry) into the thread panel took entry from 54 808 to 54 696.
 * With K6 below it, the two together: entry 54 671 and initial 349 539 B gz measured (budget 349 600).
 *
 * Entry 54 700 → 54 800 and initial 349 600 → 349 700 for round 11's chrome (C1): the WebMCP bar's countdown and
 * copy, the rail-foot bell as the inbox plugin's island with its rail / menu placement, the narrower sidebar's splitter
 * class: 54 767 and 349 636 B gz measured (the bar's icon and the popovers load lazily).
 *
 * Entry 54 800 → 55 100 and initial 349 700 → 354 200 for round 11's rail folders (K5): 54 767 → 55 059 and
 * 349 636 → 354 120 B gz measured with `node apps/web/src/bundle-size.ts` on this Mac (Node 24.11). Nearly all of it is
 * the layout's own first frame (see `packages/docklayout/test/bundle-size.ts`, +3 898 B): a folder tile draws with the
 * rail, a drop folds on release, and the layout document's folders decode with it. Tried first, measured: the folder and
 * `+` popovers' contents as a lazy chunk (1 832 B gz, fetched on first open), Organize rail as a lazy child, and the
 * popovers taking the layout's Message constructors from the view, so the lazy chunk shares no module with the first
 * load (the shared `model` chunk had folded 22 kB of the thread view's chunks into the entry).
 *
 * Entry 55 100 → 56 000 and initial 354 200 → 355 450 for two groups stacked in a sidebar (owner round 7, G1): 55 075 →
 * 55 895 and 354 146 → 355 361 B gz measured with `node apps/web/src/bundle-size.ts` on this Mac (Node 24.11). All of it
 * is the layout's first frame (see `packages/docklayout/test/bundle-size.ts`, +1 356 B): a stored stacked sidebar draws
 * its two panes, their handle and the second rail list at boot, and the document's `stack` decodes with it; the drop
 * zones' DOM reads stay in the lazy `dom.ts`.
 *
 * Initial 355 450 → 355 750 for the composer picker on ui-kit's Popover and the add-account dialog (owner round 12, L2):
 * entry 55 900 → 55 967 and initial 355 367 → 355 681 B gz measured with `node apps/web/src/bundle-size.ts` on this Mac
 * (Node 24.11). The picker and the dialog stay lazy; what grows at boot is the shell passing the picker its panel's id
 * scope and the composer card's id (entry +67), the shared vendor chunk (+92) and the thread panel (+38), the rest being
 * the renamed chunks' import strings. Tried first, measured: passing one id scope instead of two ids (entry 55 143 → 55 111
 * on the old base).
 *
 * Entry 56 000 → 57 050 and initial 355 450 → 358 700 for Settings as DSH's settings page (owner rounds 7 and 12, G6):
 * 55 900 → 56 968 and 355 367 → 358 614 B gz measured with `node apps/web/src/bundle-size.ts` on this Mac (Node 24.11).
 * Settings now opens as a tab, which the layout restores and draws on the first frame: its section model, the search
 * and Modified head, the All / maocode / Plugins filter and its URL state (`shell/settings-sections-part.ts`, the shared
 * `settings-groups` chunk). Tried first, measured: moving the section listing into the shared chunk left the entry at
 * 56 949; the list itself and every form stay lazy children.
 * With L2 below it, the two together: entry 57 256 and initial 359 162 B gz measured (budgets 57 300 / 359 200).
 *
 * Entry 57 300 → 58 100 and initial 359 200 → 361 400 for the round-12 message chrome (owner round 12, M3): 57 042 →
 * 57 945 and 358 944 → 360 635 B gz measured with `node apps/web/src/bundle-size.ts` on this Mac (Node 24.11). What has to
 * be at boot: the reconnect bar with its countdown and Retry now (a chunk fetched lazily cannot load while the server
 * that serves it is down), the shell's reconnect state and the failed-view retry, the thread tab's busy spinner (the
 * layout, +158 B, see `packages/docklayout/test/bundle-size.ts`) and the thread view's image-menu state. The menu, its
 * actions (clipboard, download, `artifacts.reveal`'s contract) and the bubble's chip rendering stay lazy chunks. Tried
 * first, measured: one command service for the three image actions instead of three commands (entry 57 955, +10, reverted).
 */
/*
 * Entry 58 100 → 58 700 and initial 361 400 → 361 500 for the round-12 rail polish (owner round 12, M5): 57 951 → 58 628
 * and 360 631 → 361 455 B gz measured with `node apps/web/src/bundle-size.ts` on this Mac (Node 24.11). What has to be at
 * boot: the rail icon's × (drawn on the first frame), the ⌘-drag copy in the layout's drop and its copy cursor, the rail
 * popovers' outside-press subscription, the sidebar new tab's route to the rail list (the layout, +872 B, see
 * `packages/docklayout/test/bundle-size.ts`). Tried first, measured: the copy-key reading moved into the lazy `dom.ts`, the
 * outside-press test and the phone sheet's rail sections into the lazy `rail-popovers.ts` (entry 58 709 → 58 628).
 *
 * Entry 58 700 → 58 800: the lander's machine measured 58 720 B gz for the same tree (this Mac 58 628).
 *
 * Initial 361 500 → 362 000 for the project picker's group headers and folder chip (M7) on top of M5's rail polish:
 * 361 918 B gz measured (the picker itself loads lazily).
 * Entry 58 800 → 58 900: the lander's machine measured 58 856 B gz for this tree (this Mac 58 726).
 *
 * Hiding a plugin slot item whose read this page is not exposed to (a guest's dock drew a wall of refusal rows over the
 * thread) fits under the budgets above, so nothing moves for it: 58 832 and 361 520 B gz measured with
 * `node apps/web/src/bundle-size.ts` on this Mac (Node 24.11). What has to be at boot is the registry's hidden flag and
 * `hideSlotItem` (slot items draw on the first frame). Everything else waits for the first island opened, which is the
 * first moment it can run: the specifier lookup and its not-bundled error, `isNotExposed` and the connection wrapper that
 * hides the item (`shell/plugin-island.ts`). Tried first, measured: the wrapper alone in a `hidden-when-not-exposed.ts`,
 * with the lookup and the slot name left in the entry, measured 58 965 against 58 900 here and over budget on the
 * lander's machine, which reads about 40 B more; taking the whole island load out got the entry back to 58 832.
 */
/*
 * Entry 58 900 → 58 700 and initial 362 000 → 361 000 as the plugin views leave the page (audit finding 3, M8b: twenty
 * built-in islands moved into their plugins, the island registry lost its plugin, params and badge fields, PageUrl its
 * plugin-owned keys): 58 514 and 360 103 B gz measured with `node apps/web/src/bundle-size.ts` on this Mac (Node 24.11),
 * leaving the lander's machine its usual margin.
 */
/*
 * Entry 58 700 → 58 950 for the dogfood fixes of 2026-12-04 up to the transport heartbeat: 58 583 → 58 813 B gz (initial
 * 360 151 → 360 766, under its budget) measured with the bundle-budget test on this Mac (Node 24). The heartbeat is
 * +191 B of it and lives in the transport client the page connects with before anything draws, so it cannot load
 * lazily; the failed turn's Retry and the approval state ride the thread panel's own parts. The lander's machine reads
 * up to ~130 B more.
 */
/*
 * Entry 58 950 → 59 400 and initial 361 000 → 361 500 for the phone switcher's compact tabs (the layout, +71 B) and the
 * rail's Undo toast: 59 234 and 361 182 B gz measured with the bundle-budget test on this Mac (Node 24). The toast's view
 * loads with the first hide (`Component.lazy`, which took the entry from 59 322); the hidden view, its Undo message and
 * the timer that ends it stay in the shell's Model and update, because the × that hides draws on the first frame.
 *
 * Lowered after round 12's ownership moves (N3: @ sources, budget chip and slot overflow left the app): entry 59 400 →
 * 57 550 and initial 361 500 → 358 500, against 57 352 and 358 298 B gz measured on this Mac (the lander reads ~100 more).
 */
/*
 * Initial 358 500 → 359 200 for Settings as DSH draws it (owner round 13: the sticky section head, the nav's tones, the
 * rows' ⋯ menu and ↗, the settings-section panel kind): 358 298 → 358 973 B gz, entry 57 352 → 57 454, measured with the
 * bundle-budget test on this Mac (Node 24). Tried first: the rail's facts moved out of the entry chunk into
 * `settings-groups.ts` (entry 57 571 → 57 453) and the per-row rail matching into the lazy list component (initial
 * 359 022 → 358 973); the rest is the shell's Settings part, which draws on the first frame Settings opens in.
 *
 * Initial 359 200 → 359 300 for R13-A on top of R13-B's width containers: 359 153 B gz measured on this Mac; the lander
 * reads about 100 more.
 *
 * Initial 359 300 → 359 400 for the composer editor and reference cards (R13-D): 359 221 B gz measured on this Mac;
 * the lander reads about 100 more.
 *
 * Entry 57 550 → 57 650 for the palette's query rows declaration (R13-G): 57 506 B gz on this Mac, 57 552 on the lander.
 *
 * Entry 57 650 → 57 700 and initial 359 400 → 359 500 for R13-H (the VCS graph follows the focused thread): +93 B gz
 * entry (57 480 → 57 573 before R13-G, 57 602 on top of it) and initial 359 419 B gz, measured with `node
 * apps/web/src/bundle-size.ts` on this Mac (Node 24). What has to be at boot: the shell writing the thread its chrome
 * acts on to `<html data-focused-thread>` on each update, and the layout handing each body its panel id
 * (`IslandInstance`). Tried first, measured: a publisher module with listeners (+127), the same on an `EventTarget`
 * (+124), a write only on change (+108); the reader (`FocusedThread`) loads with the views that follow it.
 *
 * Entry 57 700 → 57 850 and initial 359 500 → 359 850 for R13-K: the model chip's short name in a tight pane (the
 * helper and its span sit in the shell's entry), the conversation's `web.fontSize` follower and the composer's folded
 * folder seat (the thread view and panel, first frame). Measured with `node apps/web/src/bundle-size.ts` on this Mac
 * (Node 24): main 57 602 / 359 419, with R13-K 57 735 / 359 766 B gz. Tried first: the short name as one regex (−4 B);
 * the chip, the fold and the follower draw on the first frame, so none of them can load lazily.
 *
 * Initial 359 850 → 360 700 for R13-I's new-thread start bar (where the thread works, the machine it runs on): 360 644 B
 * gz, entry 57 746, measured with `node apps/web/src/bundle-size.ts` on this Mac (Node 24). Tried first: the start bar
 * itself is a lazy component, and the workspace and paired-server starts moved into `thread-start.ts`, loaded on first
 * use (initial 359 997 → 359 979 before R13-D); what stays is the thread view's start state, its messages and the start
 * region in the thread panel, which draw on the first frame of the new-thread page.
 *
 * Initial 360 700 → 361 500 for R13-I's plain chat (no folder unless picked, remembered per device, its folder set
 * later, the refused row's Pick a folder): 361 394 B gz, entry 57 720, measured with `node apps/web/src/bundle-size.ts` on
 * this Mac (Node 24). Tried first: the set-folder call loads with `thread-start.ts` and the row's button is a lazy
 * tools-core island; moving the device memory's write into the lazy chunk split it into a shared initial chunk
 * (360 863 against 360 617), so it stays with the read the first draw needs, beside the thread view's folder messages.
 * Initial 359 850 → 360 000 for R13-L (a refresh paints once and holds still): main 359 766, with R13-L 359 921 B gz on
 * this Mac (Node 24, `node apps/web/src/bundle-size.ts`); entry 57 818, under its budget. The growth is mostly the atomic
 * stylesheet's: the boxes the composer's field, its control row, the meter line and the rail's theme switch keep while
 * their lazy islands load, and the input dock's rules that space only what draws; a stylesheet cannot load lazily.
 * Shorter selectors were tried first (−7 B).
 *
 * Initial 360 000 → 360 150 for R13-L's Show in Finder on a file reference: 360 083 B gz on this Mac with it (359 921
 * before), entry 57 769. A reference's card is drawn by the composer's and the timeline's own modules, which the first
 * frame carries; the button row, its decode and the platform's words are what grew.
 *
 * With R13-I below R13-L, the two together: initial 361 703 B gz measured on this Mac (budget 361 900).
 *
 * Entry 57 850 → 58 000 and initial 361 900 → 362 100 for R13-N (owner polish, 2026-12-04): main (R13-I and R13-L)
 * 57 735 / 361 703 B gz, with R13-N 57 922 / 361 902, measured with `node apps/web/src/bundle-size.ts` on this Mac (Node
 * 24). Per revision on an earlier main: the last thread tab remembered per device +91, the toolkit's narrow rows +21, the
 * phone switcher +10, the composer before the timeline and the folded first-run card +29, the rest ±3. The lander reads
 * about 50 (entry) and 100 (initial) more. Tried first: one device-storage command shared with the rail offers (no
 * change in gz), a `toSorted` switcher order (+11); each is the shell's or the thread panel's first frame, so none loads
 * lazily.
 */
/*
 * Raised 58 000 → 58 200 on 2026-12-04 (PP1, drag from anywhere), measured with `node apps/web/src/bundle-size.ts` on
 * this Mac: entry 58 066. The drop-target reading stays lazy (`packages/docklayout/src/dom.ts`); what the page keeps is the
 * press that starts the gesture (a header grip, a launcher tile), because the first pointerdown opens it and a lazy
 * listener would miss that press. Initial 362 100 → 362 200 measured 362 119 after rebasing onto main (the same 153 B
 * of press handling lands in initial chunks too).
 */
/*
 * Web polish batch (PP12, PP5, PP3, PP7, PP8a, PP10b) on 2026-12-04, measured on this Mac with
 * `node apps/web/src/bundle-size.ts` per slice on main 58 067 / 362 109 B gz (entry / initial): PP12 composer recall and
 * composer order +9 / +883, PP5 Activity +7 / −56, PP3 settings controls +33 / +32, PP7 web-auth plugin +24 / +16, PP8a
 * thread list as the threads plugin's panel −1 075 / +142, PP10b empty drafts from the page +7 / +48. Together
 * 57 072 / 363 174: entry lowered 58 200 → 57 200, initial raised 362 200 → 363 280.
 */
/*
 * Initial 363 280 → 363 300 on 2026-12-04 for the same press fix (docklayout's budget names it): 363 174 → 363 205 B gz.
 */
/*
 * Initial lowered 362 200 → 314 000 on 2026-12-04 (plans/work/web-load-and-fetch.md, L1), measured with
 * `node apps/web/src/bundle-size.ts` on this Mac: 362 109 → 312 180 B gz (entry 58 067 → 58 051, all 1 579 800 →
 * 1 525 701). Effect UI's barrels kept their router, query cache, hydration, server and Markdown renderers in the page;
 * the build now resolves the app's `@effect/ui` and `@effect/ui/html` imports to the namespaces it uses
 * (`narrowEffectUiBarrels`, vite-config.ts), and `BrowserSocket` is imported by its own path.
 */
/*
 * Raised 58 200 → 58 400 (entry) and 362 200 → 362 450 (initial) on 2026-12-04 (visual-editing V1, WebMCP pairing on
 * load), measured with `node apps/web/src/bundle-size.ts` on this Mac: entry 58 072 → 58 341, initial 362 108 → 362 377
 * (+269 B gz). What stays in the entry is the shell's pairing state (the `webmcpAuto` field, one Message and its update)
 * and the subscription that asks `webmcp.page` once per load; the contracts it reads are a lazy chunk. Tried first: the
 * read as its own lazy module (entry 55 510 but initial 364 827: Rolldown split the shell model into a shared initial
 * chunk, +2.4 kB) and the read by operation id without the contracts (entry 58 356, no gain). The lander reads ~50 more.
 */
/*
 * Integrated on main with the lazy-load trim (round 15) on 2026-12-04, measured with `node apps/web/src/bundle-size.ts`
 * on this Mac over the whole stack: entry 57 408, initial 313 744 B gz. Entry 57 200 → 57 500 for the pairing state
 * above; initial 314 000 → 313 850 (kept lowered).
 */
/*
 * Entry 57 500 → 57 750 and initial 313 850 → 314 080 on 2026-12-04 for WebMCP auto-pair on by default (the status bar
 * icon, Turn off auto-pair and its `config.set`): measured 57 408 → 57 651 / 313 744 → 313 982 B gz on this Mac. The
 * strip and the config contracts stay lazy chunks; what grew is the shell's Messages, update and page command.
 */
/*
 * Entry 57 750 → 58 050 and initial 314 080 → 314 300 on 2026-12-04 for the transport client sharing identical queries
 * in flight and identical subscriptions (plans/work/web-load-and-fetch.md L3): measured 57 628 → 58 005 / 313 955 →
 * 314 256 B gz on this Mac. The client opens the page's first call, so it cannot be lazy; the plan held the entry at
 * 58 200 for this slice.
 */
/*
 * Initial 314 300 → 314 500 on 2026-12-04 for one follower of the page's `web.*` settings (L2): measured 314 256 →
 * 314 484 B gz on this Mac. The theme reads it before the first paint, so it cannot be lazy; `Stream.share` measured
 * 316 925 and was replaced by a refcount over the `SubscriptionRef` the client already ships.
 */
/*
 * Entry 58 050 → 58 150 on 2026-12-04: the same sources build to 58 009 B gz on this Mac and 58 113 on the Linux test host
 * (cachyos, as CI), so the Mac number alone left the Linux build over. Initial measured 314 497 here, 314 371 there.
 */
/*
 * Entry 57 750 → 58 400 and initial 314 080 → 314 900 on 2026-12-04 for the keyboard slices S3 and S4
 * (plans/work/web-keyboard-and-navigation.md), measured with `node apps/web/src/bundle-size.ts` on this Mac: entry
 * 57 651 (main) → 58 342, initial 313 982 → 314 834 B gz. The entry keeps the always-on key table and its formatter
 * (`ui-control/key-bindings.ts`, which the boot chrome's tips print: Linear's "New thread (G then N)"), the `/` and
 * Alt+↑/↓ listener, and the shell's `threadOrder`. Tried first: the table in `commands.ts` (the chrome's import made that
 * 4 kB catalog an initial chunk: 57 975 / 318 572), the table with its frame-dependent keys (pulled `snapshot.ts` into the
 * entry: 59 419), the thread order as its own module (folded into `shell-channel.ts`, −87) and a focus command that waits
 * for the list to draw (dropped for `MoveFocus`, −115). The palette's key caps stay in its lazy chunk.
 */
/*
 * Combined stack on 2026-12-04 (sign-in off on loopback, plugin-off harness, request dedup L2/L3/L4, thread-list keys
 * S1b-S4), measured on this Mac at the stack tip: entry 58 780, initial 315 426 B gz. Each budget sits ~100 B above
 * because the Linux lander reads ~100 B more than this Mac.
 */
/*
 * Entry 58 880 → 58 960 and initial 315 530 → 315 610 on 2026-12-04 for the shared-stream replay opt-in in the transport
 * client (no replay to a late subscriber unless `StreamOptions.replay`): measured 58 780 → 58 862 / 315 426 → 315 503 B gz
 * on this Mac at the stack tip. The client opens the page's first call, so it cannot be lazy.
 */
/*
 * Initial 315 610 → 315 850 on 2026-12-04 for the one provider brand set (owner round 18,
 * `@maocode/web-plugin/provider-icon`): measured on this Mac on the combined stack 58 476 / 315 354 → 58 847 / 315 753
 * B gz (the stack tip with the r18 slices on top reads 58 841 / 315 739); the entry stays under its budget. The
 * composer's model chip draws it at boot, so its eleven brand classes and the name → brand table sit in the entry; the
 * marks themselves are stylesheet masks. Tried first: rounding the long mask paths (no entry change: the masks are not
 * in the entry's JS). Not tried: a lazy mark for the chip, which would draw it a frame late.
 */
/*
 * Initial +40 B (314 080 → 314 120 on main) on 2026-12-04 for one Mermaid frame shared by the chat and plugin panels (golden rule 15):
 * measured 314 058 → 314 090 B gz on this Mac. The renderer and the frame stay lazy (`@maocode/web-plugin/diagram-frame`,
 * a 965 B gz shared chunk); what grew is the preload list of the views that import it (entry +7, thread view +23). Tried
 * first: a page-named renderer hook in the entry (314 190), the hook named from the first plugin island (314 119), and
 * the frame grouped with the markdown parser (315 274: the group joined the initial chunks).
 */
/*
 * Entry 58 960 → 59 130 and initial 315 890 → 316 380 on 2026-12-05 for the combined web-UX stack (r18-a, the popover
 * kit's Menu and data-tip tooltips, palette tabs, the secret picker and SettingControl seam, agent presets, the Plugins
 * page): measured at the stack tip on this Mac, entry 59 029 and initial 316 282 B gz; each budget sits ~100 B above for
 * the Linux lander. The new views load lazily (plugin panel, anatomy, secret picker); what grew the entry is the slot and
 * tooltip wiring the shell draws at boot.
 */
/*
 * Initial 314 080 → 314 700 on 2026-12-05 for effect 4.1.5 → 4.1.7, measured with `node apps/web/src/bundle-size.ts`
 * on this Mac: 313 745 → 314 600 B gz (entry 57 182 → 57 175). The vendor chunk holds the same modules and renders
 * 4.1 kB smaller (427 818 → 423 699 B) but gzips 808 B larger: the growth is the library's own code, not a module that
 * moved into the page, so there is nothing to make lazy.
 */
/*
 * own title): 53 685 B gz measured. Effect's JSON Schema conversion stays out of the page (`vite-config.ts` lazyEffect).
 * Initial 314 080 → 314 150 on 2026-12-05 for the whiteboard panel (owner round 19 item 11), measured with
 * `node apps/web/src/bundle-size.ts` on this Mac: 313 745 → 314 107 B gz (entry 57 182 → 57 206). The panel, the
 * Excalidraw editor, React and Excalidraw's stylesheet are lazy chunks; +473 B gz is Rolldown's shared runtime chunk
 * gaining the CommonJS interop helpers React's CommonJS build needs, which every chunk shares, less 111 B elsewhere.
 * Tried first, measured: the editor's CSS as a linked file instead of an import into the one atomic stylesheet, and
 * `vendor` naming its two Effect packages instead of taking all of `node_modules` (`vite-config.ts`: the old test pulled
 * the editor's 110 packages, 2.5 MB gz, into the page; the new one builds main byte-identical, 313 745).
 */
/*
 * Initial raised 314 080 → 314 600 on 2026-12-05 for the terminal (bottom dock + terminal plugin), measured with
 * `node apps/web/src/bundle-size.ts` on this Mac: main@origin 3985880f entry 57 182 / initial 313 745, after 57 703 /
 * 314 557. xterm.js (83 kB gz) stays a lazy chunk (`/@xterm/` in vite-config's lazyOnly); the growth is the layout's
 * bottom-dock ops and view a restored layout draws at boot, and the terminal icon.
 */
/*
 * Initial 314 080 → 314 300 on 2026-12-05 (owner round 21: Clone a repository… and Add a machine…), measured with
 * `pnpm exec vitest run apps/web/test/bundle-budget.test.ts` on this Mac: 314 224 B gz (main passes under 314 080; entry
 * 57 183, under its budget). Both forms are lazy chunks (`clone-dialog.ts`, `add-machine-dialog.ts`); what the page keeps
 * is the two typed page commands (`page.composer.clone`, `page.composer.machine.add`), the new-thread view's add-flow state
 * and its snapshot row. Tried first: shorter command descriptions and refusals (−12 B gz).
 */
/*
 * Initial 316 380 → 317 060 on 2026-12-05 for plugin modules drawing with the kit's Popover (`api.kit`, owner round 22:
 * one popover system for every bar chip): measured with `node apps/web/src/bundle-size.ts` on this Mac, main@origin
 * 316 266 → 316 963 B gz (entry 59 008 → 58 898). The Popover itself stays lazy; what grows the initial load is the
 * bundler splitting Effect UI's shared `UiSchema` and `HtmlSubscription` out of the page's chunks for the module loader's
 * lazy kit import. Tried first, measured: the kit barrel as a namespace (317 890), the deep `@effect/ui-kit/Popover`
 * import (317 356, and the dev server then loads Effect UI twice), and no kit at all (316 372).
 */
/*
 * Entry 59 130 → 59 700 and initial 317 060 → 320 340 on 2026-12-05 for the combined r20 line (DSH account import,
 * effect 4.1.7 and the Vite 8.4 / Rolldown 1.3 bumps, secret times, palette prefixes, attachments, whiteboard, page.pick,
 * the bottom dock and terminal, review viewed marks, the chrome, add-flows, Linear board and popover-forms stacks):
 * measured at the line's tip on this Mac, entry 59 604 and initial 320 240 B gz; each budget sits ~100 B above for the
 * Linux lander. Each stack's own measurement and what it tried first is in the comments above; the new panels
 * (whiteboard, terminal, board views) load lazily.
 */
/*
 * Initial 316 380 → 316 850 on 2026-12-05 for contributed themes (owner round 20 item 9): measured on this Mac on the
 * original base 313 758 → 314 220 B gz (+462; entry 57 193 → 57 210), and 316 747 at this stack's tip on main. Tried
 * lazy first: the theme catalog comes from
 * `ui.contributions`, and the CSS generator, the contracts, the decorations and the cache writes load in
 * `theme-painter.ts` and per-theme chunks; what stays is the cached rules painted before the page connects (`theme.ts`,
 * +224) and the theme command's paint step and motion choice (`theme-part.ts`, +225).
 */
/*
 * Entry 59 700 → 60 370 and initial 320 340 → 322 150 on 2026-12-05 for the combined r20–r21 PoC line (catch-up and the
 * thread view landing on its "Since you left" line, the row action panel with curated row actions, inspect, the price
 * tag, the preview panel and contributed themes): measured at the line's tip with `node apps/web/src/bundle-size.ts` on
 * this Mac, entry 60 265 and initial 322 051 B gz; each budget sits ~100 B above for the Linux lander. The row action
 * panel measured apart: main 59 025 / ~316 380 → 59 531 / 316 862, its row lookup and long press a lazy chunk
 * (`shell/row-press.ts`, 809 B gz); the lookup in the entry cost 290 B more, and a lazy chunk importing the shell model
 * split the model into a shared initial chunk (+2.4 kB). Each other stack's own measurement and what it tried first is
 * in the comments above; the plugins' islands (recap row, inspect card, price chip, preview panel, theme painter) load
 * lazily.
 */
/*
 * Initial 322 150 → 322 250 on 2026-12-05 for `SlotItem.when` (plugin-ui-kit S7): measured on this Mac,
 * main@origin 322 054 → 322 162 B gz (entry 60 257 → 60 300). The clauses must be read before an item's code loads, so
 * the evaluator (`runtime-contracts/src/slot-when.ts`) and its three call sites (the page registry's slot source, the
 * layout's slotView, the shell regions) cannot be lazy. Tried first, measured: a function instead of a static class
 * (322 188), one inlined `every` without a text helper (322 168), params always passed (322 162). The budget sits
 * ~100 B above for the Linux lander. Entry 60 370 → 60 490 the same day: the macOS lander measured 60 390 for this
 * line (this Mac 60 300); the evaluator sits in the entry for the same reason. Lowered 2026-12-05 when the price tag was
 deleted (its Send caution and draft parameter left the shell): this Mac entry 60 343 → 60 291, initial 322 238 → 321 963
 B gz, so entry 60 490 → 60 440 and initial 322 250 → 321 975.
 */
/*
 * Initial 321 975 → 322 380 on 2026-12-05 for the "Since you left" line's real-world cases (catch-up hardening): the
 * place follows a reply read as it arrives, and an open reads back to a place older than its loaded tail. Measured on
 * this Mac with `node apps/web/src/bundle-size.ts`: main@origin 321 966 → 322 110 (the place following) → 322 282 B gz
 * (the read-back), entry unchanged at 60 290. Both live in the thread view's update, an initial chunk the open runs.
 * Tried first, measured: drawing every row read once the line is loaded instead of counting the rows after it (−48).
 * The budget sits ~100 B above for the Linux lander. Initial 322 380 → 322 430 the same day for tab hovercards (owner
 * round 26, item 2): this Mac main@origin 322 361 → 322 393 B gz, 322 396 with the fork-sync islands. A tab says where
 * its tip hangs and that it shows only while its title is cut (`data-tip-when`, `-side`, `-align`: 26 B gz measured); the
 * strip draws with the first frame, so none of it can be lazy. Tried first: one `bottom-start` value instead of two
 * attributes (9 B gz more).
 */
/*
 * Entry 60 440 → 60 560 on 2026-12-05 for tab tips that show only when cut and fork-sync's chip registration: the
 * macOS lander measured 60 451 at this line. The tab's anchor attributes draw with the first frame, so they cannot be
 * lazy. ~100 B above the lander's number.
 */
/*
 * Initial 322 430 → 322 560 on 2026-12-05 for the backlog rebuild (owner round 26): the timeline's Markdown renderer
 * moved from apps/web to `@maocode/web-plugin/markdown` so the board's feed, peek and comments draw Markdown with the
 * same renderer (golden rule 15). Measured on this Mac with `node apps/web/src/bundle-size.ts`: main@origin 322 404 B gz
 * (entry 60 415), the line's tip 322 464 (entry 60 453). The renderer draws a thread's first page, so it cannot be lazy.
 * Tried first, measured on an earlier base: the helpers grouped under a namespace class (+14 B over the kept shape), an
 * inline flag on `markdownNodes` (−28 B, a muddier API); the separate `InlineMarkdown` view helper is kept. The budget
 * sits ~100 B above for the Linux lander.
 */
/*
 * Initial 322 560 → 322 760 on 2026-12-05: main@origin e73ae3a2 measured 322 641 B gz on this Mac (the theme frame-rate
 * control and the multiplayer-free shell), the header line 322 643. The frame-rate row is drawn by Settings' first
 * paint of Appearance and the header split button by the thread view, so neither loads lazily. ~100 B above.
 */
/*
 * Entry 60 560 → 61 130 and initial 322 560 → 323 430 on 2026-12-05 for multiplayer M2/M3 (plans/work/multiplayer.md
 * D2, D6). Measured on this Mac with `node apps/web/src/bundle-size.ts`: main@origin entry 60 453, initial 322 464 B gz;
 * the approval card naming the answer that won (run-control part, initial) 322 802; follow mode's model, update, seat
 * and subscription key in the shell entry: entry 61 021, initial 323 325. Tried first, measured: the follow stream,
 * the scroll-to-anchor and the follow bar load lazily with the first follow; the lazy follow module first imported the
 * shell model, which split five shared chunks out of the entry (initial 325 895) — it now hands the shell plain data.
 * The shell's own state and the run card draw with the first frame, so they cannot be lazy. ~100 B above for the lander.
 */
/*
 * Entry 61 130 → 61 150 and initial 323 430 → 323 630 on 2026-12-05 for the combined line (per-role memory, quota
 * rules, tailscale slice 1, multiplayer M1–M3, the frame-rate Auto choice) on main@origin 78fa1b61, which measured
 * entry 60 479, initial 322 635 B gz on this Mac. The line's tip: this Mac entry 61 020, initial 323 526; Linux
 * (cachyos, as the lander builds) entry 61 051, initial 323 247. The run card's shared schemas were trimmed first
 * (one `Decided`, −23 B initial); a `Schema.decodeUnknownEffect` name lookup measured larger and was dropped. ~100 B
 * above the larger of the two.
 */
/*
 * Initial 323 630 → 323 820 on 2026-12-05 for the Settings fix beside a failed send (dogfood d-web #3): measured on this
 * Mac with `node apps/web/src/bundle-size.ts`, main@origin uvtwymqk 323 526 → 323 712 B gz (+186; entry 61 020 →
 * 61 051). The button, its registry lookup and its subscription load lazily (`settings-fix-component.ts` and
 * `settings-fix.ts`, shared with the lazy picker); what stays is the thread view keeping the failure's tag in its model,
 * the lazy component's declaration and the update that drops a tag once other words replace its error. Tried first,
 * measured on an earlier base: without that update (−33 B), which left a stale fix beside a later notice. ~100 B above.
 */
/*
 * Entry 61 150 → 61 300 and initial 323 820 → 324 010 on 2026-12-05 for the dogfood d-phone fixes that draw with the
 * first frame, measured on this Mac one revision at a time over the Settings fix (entry 61 051, initial 323 712): the
 * phone header, the paste line count and the + sheet's touch focus (61 054, 323 768), and New folder opening the folder
 * it made (61 099, 323 802): the layout's update opens it with its name field focused, which cannot wait for the rail
 * popovers' chunk, since the edit is the layout's own. The rest of the line measures 61 172, 323 906 at its tip (the
 * rail offer recorded with the saved layout, the one-line phone header, the row menu's focus, Tab in the ⋯), and the macOS lander
 * measured ~30 B more entry than this Mac on the previous base, so the budgets sit ~100 B above the tip.
 */
/*
 * Entry 61 150 → 61 950 and initial 323 630 → 325 110 on 2026-12-05 for owner round 28's chrome (the URL-state
 * layer's view scope and stash, the palette's on-screen thread, panel names: the registry rename, `web.panelNames`
 * followed live and the Rename field, seventeen Lucide glyphs). Measured with `node apps/web/src/bundle-size.ts` and
 * this test on this Mac at the line's tip: entry 61 846, initial 325 007 B gz. Tried first, measured: the plugin-only
 * glyphs as a chunk fetched with the plugins' UI gave entry 61 865, initial 325 202 (YumCSS folds every `css.class`
 * into the entry's one stylesheet, so a lazy module moves no bytes), and was dropped. ~100 B above. Rebased onto main's
 * d-web/d-phone raise (+150 entry, +380 initial), both raises add up until the integrated line is measured.
 */
/*
 * Initial 324 010 → 324 290 on 2026-12-05 for the usage request log (owner round 28 item 11): `ModelRequest` names its
 * `purpose`, and the models contract is read by the first paint (the composer's model chip). Measured on this Mac with
 * `node apps/web/src/bundle-size.ts`: main@origin 6afce024 initial 323 940 B gz, with the change 324 163 (+223). Tried
 * first, measured on an earlier base: the purpose literals in their own module (`@maocode/runtime-contracts/usage-purpose`)
 * instead of the whole usage contract (+915 → +274), the outcome literals kept out of it (+235). The Usage page itself
 * is lazy. ~100 B above the line's tip. Stacked on round 28's chrome raise: both raises add up until measured.
 */
/*
 * Entry 62 100 → 62 310 and initial 325 770 → 320 540 on 2026-12-05 for owner round 28's five lines stacked (chrome,
 * panels, marketplace, host monitor, usage) and their follow-ups, measured on this Mac with
 * `node apps/web/src/bundle-size.ts` at the line's tip: entry 62 180, initial 320 414 B gz, against main@origin lzlxypnm's
 * 61 261 and 323 983 (+919 entry: the chrome line's URL scope, panel names and glyphs, the usage purpose literals;
 * −3 569 initial: the vendor and contract chunks the first paint loads shrank once operation forms left Everything). The
 * macOS lander reads ~30 B more than this Mac, so both sit ~100 B above its estimate.
 */
/*
 * Entry 62 310 → 62 900 and initial 320 540 → 321 140 on 2026-12-05 for the build-skew recovery (`build-skew.ts`): a page
 * left open across a `mao serve` restart on a new build reloads onto it instead of "This view could not load". Measured on
 * this Mac with `node apps/web/src/bundle-size.ts`: without it entry 62 275, initial 320 513; with it 62 804, 321 040
 * (+529). It cannot be a lazy chunk: it runs exactly when the old build's chunks are gone. Tried first, measured: the
 * Effect.callback/fork version (62 908) rewritten as plain DOM code behind one Effect.promise (62 804). ~100 B above.
 */
/*
 * Entry 62 900 → 63 530 and initial 321 140 → 321 800 on 2026-12-05 for panel header actions (owner round 29 #1, a demo
 * awaiting approval): `PanelKind.actions` in the contract, the layout drawing them in the strip, the sidebar bar and the
 * phone row, and the shell mapping a kind's actions to page commands, all on the first paint. Measured on this Mac with
 * `node apps/web/src/bundle-size.ts`: entry 62 220 → 62 872 (+652) on its first base; on main@origin vxqnrqxl, with the
 * build-skew raise below it, entry 63 429 and initial 321 704 B gz. Tried first: keeping the
 * shell's `ShellMessage` out of the shared module, which had split `shell-model` into its own initial chunk (+2 456).
 * ~100 B above the measurement.
 */
/*
 * Entry 63 530 → 63 660 and initial 321 800 → 321 940 on 2026-12-05 for the title-row layout of panel header actions
 * (owner round 29, the mix): the layout draws the cluster on the view's title row and the shared panel header keeps room
 * for it, both on the first paint. Measured on this Mac with `node apps/web/src/bundle-size.ts`: entry 63 430 → 63 593
 * (+163), initial 321 715 → 321 873 (+158) B gz. ~65 B above the measurement.
 */
/*
 * Entry 63 660 → 63 770 and initial 321 940 → 322 060 on 2026-12-05 for panel actions as palette rows: the frame dims an
 * action whose view no enabled plugin registers (`PanelActions.blockedBy`, the check the palette shares), on the first
 * paint; the palette row itself lives in the lazy actions chunk. Measured on this Mac with `node apps/web/src/bundle-size.ts`:
 * entry 63 566 → 63 669 (+103), initial 321 852 → 321 954 (+102) B gz. ~100 B above the measurement.
 */
/*
 * Entry 63 770 → 65 230 and initial 322 060 → 324 130 on 2026-12-05 for owner round 31's rail line: a folder's mixed
 * badge and picked icon, the rail leaving out a view whose plugin is gone, the reorder inside an open folder, and the
 * rail's top and foot sections (foot views, lifted launchers), all drawn or handled on the first paint by the layout's
 * view and its synchronous update. Measured on this Mac with `node apps/web/src/bundle-size.ts`: entry 63 705 → 65 143
 * (+1 438), initial 321 989 → 324 042 (+2 053) B gz on main@origin rzurpvxy. Tried first: the rail edits behind a lazy
 * import, which turns every rail edit and its tests asynchronous; a shared style instead of the top section's own.
 * ~90 B above the measurement.
 */
/*
 * Initial 320 540 → 321 040 on 2026-12-05 for the stop notice (watchtower gap 6): the timeline draws "Stopped by you"
 * from the `agent.interrupt` part (its Schema and wording in the threads contract the first paint reads) and a stopped
 * turn clears its waiting calls. Measured on this Mac with `node apps/web/src/bundle-size.ts`: main@origin ykluumzp
 * initial 320 465 B gz, with the change 320 932 (+467); entry 62 220 → 62 223. Not lazy: the notice is a timeline row
 * drawn with the messages around it, like the model-change notice. ~100 B above.
 */
/*
 * Entry 62 310 → 62 480 and initial 320 540 → 320 750 on 2026-12-05 for the palette's operation form drawable by a
 * plugin's view (the Policies tester) and the phone switcher's long-press tab menu, measured on this Mac with
 * `node apps/web/src/bundle-size.ts`: main@origin ykluumzp entry 62 220 B gz; on the previous base the form seam cost
 * +86 (`pageOperationForm` in `page-sources.ts`; the form itself is a lazy chunk) and the tab menu +88 (the switcher
 * item's menu attributes and keys in the layout view); the tip measures entry 62 381, initial 320 646. Tried first: the
 * tab long press rides the row long press's lazy chunk and subscription instead of its own (−3 B); the operation form,
 * its pickers and the policies picker all load lazily. ~100 B above the tip.
 */
/*
 * Entry 62 900 → 63 090 and initial 321 140 → 321 940 on 2026-12-05 for the three changes above landing together with
 * the MCP and marketplace line (Discover's catalog line, the one-question first-run card): measured on this Mac with
 * `node apps/web/src/bundle-size.ts` on the combined tip, entry 62 945 B gz and initial 321 787 B gz, against main's
 * 62 804 and 321 040 for build-skew alone. The macOS lander reads ~30 B more than this Mac, so both sit ~100 B above its
 * estimate (62 975, 321 817). Each piece already loads what it can lazily (see its own note).
 */
/*
 * Entry 63 090 → 63 110 and initial 321 940 → 321 990 on 2026-12-05 for round 29's chrome and panels lines on top of the
 * hooks/MCP/marketplace line: measured on this Mac with `node apps/web/src/bundle-size.ts` on the combined tip, entry
 * 62 978 B gz and initial 321 863 B gz, against main@origin xpokwstu's 62 801 and 321 088. The chrome line's tips, palette
 * width and inline rename run on the first render; the lander reads ~30 B more, so both sit ~100 B above its estimate.
 */
/*
 * Entry 65 230 → 65 390 and initial 324 130 → 324 850 on 2026-12-05 for the integrated web, operations, secret-sharing
 * and codemode lines on top of round 31's rail line. `node apps/web/src/bundle-size.ts` on this Mac measured 65 263 entry
 * / 324 716 initial B gz on the combined tip (main@origin qnyykusv alone: entry ≤ 65 230, initial ≤ 324 130). The new
 * panel bodies still load lazily; the shell's panel actions, thread-menu bindings and timeline draw at boot. The budgets
 * leave ~100 B over the macOS lander's estimate (this Mac + ~30 B).
 */
/*
 * Entry 65 390 → 65 680 and initial 324 850 → 325 140 on 2026-12-05 for panel views kept alive across moves (the layout
 * writes each hosted panel body in the shell root's `h.keepAlive` block, with an 8-view LRU). `node
 * apps/web/src/bundle-size.ts` on this Mac: entry 65 551 / initial 325 007 B gz, against 65 328 / 324 786 on its parent.
 * The bookkeeping runs on the first draw of any panel body, so it cannot load later; trimmed from +358 to +250 B gz in
 * the layout's own budget first. ~100 B over the macOS lander's estimate (this Mac + ~30 B).
 */
/*
 * Entry 65 680 → 65 790 and initial 325 140 → 325 290 on 2026-12-05 for Open another in a tab (owner round 32): the
 * layout's `openCopy` group action and its ⋯ entries (the layout draws its menus itself, so they cannot load later), the
 * tab menu's facts and the palette row. `node apps/web/src/bundle-size.ts` on this Mac: entry 65 682 / initial 325 186 B
 * gz, against 65 574 / 325 030 on its parent (the tab menu's own entry stays in its lazy chunk). ~100 B over this Mac.
 */
/*
 * Entry 65 790 → 66 000 and initial 325 290 → 325 500 on 2026-12-06: main@origin 27337369e measured 65 812 / 325 324 B gz
 * on this Mac (open-another-in-a-tab and the evening dogfood fixes stacked past the budget); the waiting fleet, panels and
 * turn-land lines measure within ±40 B of that. ~100 B above the lander's reading.
 */
/*
 * Entry 66 000 → 66 090 and initial 325 500 → 325 600 on 2026-12-06 for owner round 33 items 9 and 16/17: a right click
 * on a sidebar's header, tab strip and rail opens the layout's own menus (the layout draws them, so they cannot load
 * later) and `page.ui.locate` is a shell Message. `node apps/web/src/bundle-size.ts` on this Mac: entry 65 985 / initial
 * 325 494 B gz, against main@origin tpynrvpx's ~65 828 / ~325 335. Trimmed from +430 to +157 B gz first: the locate
 * effect, its outline and its toast load with its first use (`shell/locate-ui.ts`), and the sidebar menu reuses the
 * layout's labels. ~100 B over this Mac.
 */
/*
 * Initial 325 600 → 325 710 on 2026-12-06 for the lead's review of round 33 item 15: the shared settings renderer folds
 * an object's overrides under a count with Modified dots, a layer and a Reset per kind, searches nested keys and offers
 * Undo. `node apps/web/src/bundle-size.ts` on this Mac: initial 325 605 B gz against main@origin uoutknmz's 325 494
 * (entry unchanged, 65 991); the renderer is already a shared chunk the Settings code loads, nothing of it moves later.
 */
/*
 * Entry 66 090 → 66 420 and initial 325 710 → 326 030 on 2026-12-06 for the lead's review of round 33 item 9: the last view
 * removed from a side's strip folds that side (the shell's update, at the click), the palette's Show <view> rows read the
 * hidden views from the shell, `page.sidebar.collapse`, and the strip's + opens its checklist on Shift+F10. `node
 * apps/web/src/bundle-size.ts` on this Mac: entry 66 312 / initial 325 923 B gz against 65 991 / 325 605 before it. The
 * rail item's menu, the checklist, the toast and its key glyphs already load with their first use; dropping the shell
 * update's `Layouts` import and the sidebar menu's second Remove from strip trimmed it from +342 B gz.
 */
/*
 * Entry 65 790 → 66 360 and initial 325 290 → 325 990 on 2026-12-06 for owner round 33's dock line (closing a sidebar
 * view shows nothing, menus placed in the window with their keys, status chips going to the open panel, the bottom
 * panel's minimise, named layouts' shown name and Ctrl+Alt+1…9, the right sidebar's toggle). main@origin mlxoxsqn already
 * measured entry 65 812 / initial 325 324 B gz on this Mac (over its 65 790 budget before this line); the line's tip
 * measures 66 257 / 325 893 (+445 / +569). Each piece is in the layout's synchronous update or first frame (its own
 * budget notes in packages/docklayout/test/bundle-size.ts); the key table, menu placement and palette rows load lazily.
 * ~100 B over this Mac.
 */
/*
 * Entry 66 420 → 66 910 and initial 326 030 → 326 650 on 2026-12-06 rebasing the dock line (above) onto main@origin
 * 2356a2cb5, which landed the lead's review of round 33 items 9 and 15 (66 420 / 326 030). `node
 * apps/web/src/bundle-size.ts` on this Mac measures entry 66 810 / initial 326 542 B gz on the rebased line's tip; ~100 B
 * over this Mac.
 */
/*
 * Entry 66 910 → 68 790 and initial 326 650 → 328 730 on 2026-12-06 for the lead's review of round 33: the status bar's
 * layout chip and bottom panel item (the bar now always draws), named layouts that save what you leave, the bottom
 * panel's Hide and Maximize, the close question's guard, the new page commands and the terminal's alert and prompt
 * events. `node apps/web/src/bundle-size.ts` on this Mac: entry 68 688 / initial 328 625 B gz against 66 810 / 326 542
 * on its parent. The close question's dialog loads with its first use (`docklayout/src/ui/close-prompt.ts`, initial
 * −174 B); the rest draws in the first frame or runs in the layout's update. ~100 B over this Mac.
 */
// 2026-12-06 multiplayer M4–M5 + Discover store + panel sweep/Team/Inspect + setup flow: see Budget-Raise trailer.
// Initial 330 210 → 330 400 for multiplayer D22 + M6 (redacted arguments, agent · cwd line, request digest on Approve):
// measured 330 297 B gz (entry 69 127); the run control is an initial part already.
// Initial 330 400 → 330 760 for multiplayer D24–D26 (the shared tool-content redaction in threads contracts, the bound
// palette Approve, the card's target line from the tool's view): measured 330 650 B gz (entry 69 118).
// Owner rounds 35/36 line (themes, chrome, MCP popover, settings, status bar items) on top: 70 612 / 332 545 on this Mac (+1 494 / +1 895).
// First-visit hand-over to `?setup` (lazy check) on top: +~150 B gz initial.
// Additions A1–A4 (plugin menu entries, file openers, plugin keys, project scripts) on top: 71 198 / 334 169 on this Mac;
// the menu entry reader is its own 556 B gz initial chunk (the tab menu, the thread list and the timeline share it).
// Initial 334 300 → 334 600 for the one first-message title rule in threads contracts (`ThreadTitles`, escape stripping
// and a grapheme cut the composer's create needs synchronously): 71 221 / 334 493 on this Mac against 71 198 / 334 169.
// Entry 71 300 → 71 450 and initial 334 600 → 334 900 for multiplayer M7–M8 (the timeline's comment excerpt, the
// composer's reader line and `reader` region param, a guest page's hidden New thread and `+`): 71 357 / 334 780 on this Mac.
// Entry 71 450 → 71 500 and initial 334 900 → 335 700 for the Files follow-ups, one highlighter and the thread-wide drop mask: 71 400 / 335 619 on this Mac.
// Initial 335 700 → 335 900 for additions A6 (the Markdown renderer's `markdown.code:<language>` slot, the timeline's code
// block buttons, Run in terminal): 71 360 / 335 812 on this Mac with the three A6 changes stacked.
// Initial 335 900 → 337 200 for multiplayer M9 (the thread view's shared-draft revision, claim, followed turns and held
// steer; the steer line itself is a lazy chunk): 71 386 / 336 815 on this Mac against 71 400 / 335 619, and
// 71 416 / 337 079 once stacked on A6.
// Initial 337 200 → 337 500 for multiplayer M10 (the thread view's `agents.ofThread` read and the inbox's tab counts in
// the contracts it loads): 71 410 / 337 447 on this Mac.
// Entry 71 500 → 71 600 and initial 337 500 → 338 500 for the phone header's fit (`shell/thread/header-fit.ts`, measured
// on the header it draws) and `api.stream` for plugin modules: 71 543 / 338 400 on this Mac against main's 71 417 /
// 337 556 (already over). `api.Stream` is a curated set: the whole namespace measured 352 056 initial.
// Owner round 37 (Add a machine background connect, animated themes, setup rebuild) on top: see the Budget-Raise trailer.
// Entry 71 200 → 71 400 and initial 340 200 → 344 400 for a thread's Replay mode: its state and pure step
// (`replay/thread-replay.ts`, `replay/scrub.ts`), its two reads and its URL, palette and key commands ride the thread view
// because the transcript at the playhead is drawn synchronously; the scrubber and the presenter's stream are lazy
// chunks. 71 307 / 344 298 on this Mac (thread-view-part +1 776, scrub +1 031, thread-tab-act +644 B gz against main).
// Initial 344 400 → 345 000 for owner round 37's second pass (the picker's account groups, the timeline's first-answer
// receipt, `ModelChange.via` in the threads contracts; the theme previews are lazy): +~470 B gz measured on 340 669.
// Owner round 40: the shell writes who it follows on <html> for the watching chip (`followingAttribute`) and draws the
// follow frame lazily (+79 B gz measured), so initial 346 100 → 346 300.
// Settings field kinds (r93-kinds): the settings form now reads its controls through the page registry, so the shell
// registers its IdPicker for `model`, `account` and `secret` at boot (`shell/setting-pickers.ts`, `settingControls`)
// and `pageSlotSource` answers a slot's declared items from one registry. Measured on this tree: initial 353 742 B gz
// against main's 352 621 (entry 75 013, under its 75 100). The new boot code is ~2.4 kB rendered across the registry,
// page sources and the picker registration; the lazy chunk split was measured and cannot shed it, so initial
// 352 800 → 353 900 (the next hundred above the measurement).
// Initial 354 000 → 354 400 for prebuilt plugin islands: the Island contract's `path`/`style`, the page's `lend` hook and
// the contract helpers a view's own contracts read (`defineOperation`, `PageCommands`, `RedactedString`, lent by name);
// the lend table itself loads with the first such island. 75 167 / 354 382 B gz on a Linux x64 machine. Tried first:
// lending the `effect` barrel (+154 kB), then whole namespaces (`Stream` +13.6 kB): `effect` is lent member by member.
// Entry 75 200 → 75 500 and initial 354 400 → 354 700 for the places a layout plugin fills: the rail's
// `shell.rail-projects`, the thread list's head and foot items and the context column's stacking, drawn by the shell
// view: 75 407 / 354 658 B gz on a Linux x64 machine.
export const webBudgets = { entryGzipBytes: 75_500, initialGzipBytes: 354_700 } as const

/** The gzip size a server sends, with the platform's `CompressionStream` (browsers and Node alike). */
const gzipBytes = (text: string) =>
  Effect.promise(() => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()).pipe(
    Effect.map(buffer => buffer.byteLength),
  )

export interface ChunkSize {
  readonly fileName: string
  readonly bytes: number
  readonly gzipBytes: number
  readonly isEntry: boolean
  readonly isDynamicEntry: boolean
  /** Loaded with the page: the entry or a chunk it imports statically. */
  readonly initial: boolean
  readonly modules: BuiltChunk['modules']
}

/** The entry chunks and everything they import statically: what the browser fetches before the first render. */
const initialChunks = (chunks: ReadonlyArray<BuiltChunk>): ReadonlySet<string> => {
  const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
  const seen = new Set<string>()
  const visit = (name: string): void => {
    if (seen.has(name)) return
    seen.add(name)
    for (const imported of byName.get(name)?.imports ?? []) visit(imported)
  }
  for (const chunk of chunks) if (chunk.isEntry) visit(chunk.fileName)
  return seen
}

/** Sizes every chunk of an in-memory web build, raw and gzipped. */
export const measureBuild = Effect.fn('web bundle measure')(function* (files: ReadonlyArray<BuiltFile>) {
  const built = files.filter((file): file is BuiltChunk => file.kind === 'chunk')
  const initial = initialChunks(built)
  const chunks = yield* Effect.forEach(built, chunk =>
    gzipBytes(chunk.text).pipe(
      Effect.map((gzip): ChunkSize => ({
        fileName: chunk.fileName,
        bytes: chunk.text.length,
        gzipBytes: gzip,
        isEntry: chunk.isEntry,
        isDynamicEntry: chunk.isDynamicEntry,
        initial: initial.has(chunk.fileName),
        modules: chunk.modules,
      })),
    ),
  )
  const sum = (selected: ReadonlyArray<ChunkSize>) => selected.reduce((total, chunk) => total + chunk.gzipBytes, 0)
  return {
    chunks,
    entryGzipBytes: sum(chunks.filter(chunk => chunk.isEntry)),
    initialGzipBytes: sum(chunks.filter(chunk => chunk.initial)),
    totalGzipBytes: sum(chunks),
  }
})

const packageOf = (id: string) =>
  /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/u.exec(id)?.[1] ?? /(?:apps|packages|plugins)\/[^/]+/u.exec(id)?.[0] ?? id

const report = (measured: Effect.Success<ReturnType<typeof measureBuild>>) => {
  const kind = (chunk: ChunkSize) => {
    if (chunk.isEntry) return 'entry'
    if (chunk.initial) return 'initial'
    if (chunk.isDynamicEntry) return 'lazy'
    return 'shared'
  }
  const rows = measured.chunks
    .toSorted((left, right) => right.gzipBytes - left.gzipBytes)
    .map(chunk => `${kind(chunk).padEnd(8)}${String(chunk.bytes).padStart(9)} B ${String(chunk.gzipBytes).padStart(8)} B gz  ${chunk.fileName}`)
  const byPackage = new Map<string, number>()
  const modules = measured.chunks.flatMap(chunk => chunk.modules.map(module => ({ ...module, initial: chunk.initial })))
  for (const module of modules.filter(entry => entry.initial))
    byPackage.set(packageOf(module.id), (byPackage.get(packageOf(module.id)) ?? 0) + module.renderedBytes)
  const largest = modules.toSorted((left, right) => right.renderedBytes - left.renderedBytes).slice(0, 25)
  return [
    ...rows,
    `entry ${measured.entryGzipBytes} B gz (budget ${webBudgets.entryGzipBytes}) · initial ${measured.initialGzipBytes} B gz (budget ${webBudgets.initialGzipBytes}) · all ${measured.totalGzipBytes} B gz`,
    '',
    'Initial chunks by package (rendered bytes, before minification):',
    ...[...byPackage]
      .toSorted((left, right) => right[1] - left[1])
      .slice(0, 20)
      .map(([name, bytes]) => `${String(bytes).padStart(9)}  ${name}`),
    '',
    'Largest modules (rendered bytes, before minification):',
    ...largest.map(
      module =>
        `${String(module.renderedBytes).padStart(9)}  ${module.initial ? 'initial' : 'lazy   '}  ${module.id.replace(/^.*node_modules\//u, '').replace(/^.*?\/(apps|packages|plugins)\//u, '$1/')}`,
    ),
  ].join('\n')
}

if (import.meta.main)
  buildWeb({ write: false }).pipe(
    Effect.flatMap(measureBuild),
    Effect.flatMap(measured => Console.log(report(measured))),
    NodeRuntime.runMain,
  )
