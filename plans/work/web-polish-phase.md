# Web polish phase (owner round 14, 2026-12-04)

Owner: "the web experience is much better than 2 days ago but still lacking on lots of basics; we need a real polish
phase". Written so any model can pick a slice and execute it without this conversation. Screenshots and the owner's words:
`thread-410c9f/.tmp/owner-ux-2026-12-02/r14-brief.md` and `r14-img1..9` (outside the repo, on the lead's Mac).

## How to run a slice (every executor)

1. One slice per jj workspace: `jj workspace add ../agent-web-ux-<slice> -r main@origin -m wip`, then
   `$DSH_HOME/plugins/memory/projects/<project>/setup.sh <workspace>`.
2. Read `AGENTS.md` (golden rules; Writing plugins 1-9), `apps/web/DESIGN.md`, and the helper rules
   `thread-410c9f/.tmp/owner-ux-2026-12-02/briefs/00-rules.md` (rule 15: broad test runs go to cachyos through
   `briefs/remote-test.sh`; only single files run on the owner's Mac).
3. Borrow first: DSH (`~/dev/dshfiles/plugins/@dshfiles/*`), then Linear, Notion, Raycast, VS Code, Vercel. Name what you
   took in the change description. Radii 4-6 px controls, 8 px popovers; quiet borders.
4. Each change: a test that fails before (scene `*.effect.test.ts` or browser `*.system.test.ts`), desktop 1280 + phone
   390 screenshots under `apps/web/artifacts/polish/<slice>/`, looked at. Gates from rule 6. Never raise lint/knip caps;
   bundle budgets only with measurements.
5. Finish with described revisions and an empty @; the lead lands (never push).

## Slices

| Id  | Slice | State | Depends |
| --- | ----- | ----- | ------- |
| PP1 | Drag from anywhere: panel header grip, launcher tiles, Settings nav rows | ✓ `r14-f` (one gesture: a grip, tiles and rows start the tab drag; budgets entry 58 200, initial 362 200, docklayout 30 500 measured) | — |
| PP2 | Settings nav ⋯ does not move the row | ✓ `r14-a` (the menu drew inside the scrolling list; now a fixed layer; Escape closes the menu first) | — |
| PP3 | Settings controls from the schema, with plugin-provided controls | ◐ integ14 (choices never empty, groups name fields, descriptions draw code, word lists are token lists); r18 `SettingControl` contribution + the secrets plugin's `secret-ref` picker; open: folder/duration pickers | — |
| PP4 | Harnesses and Accounts sections as real panels; every section audited (r17 #12, r18 #4-5) | ✓ r17-settings (audit below; Secrets, Skills, Past sessions) + r18 (Harnesses and Accounts as compact rows, Accounts links to AI accounts, shared secret-ref control, Secrets mapping as rows, 44 px Secrets targets) | PP3 |
| PP5 | Activity panel, wide and narrow | ✓ integ14 (compact filter menus, one Filter menu when narrow, day groups, kind dot, quiet notice; proven wide, phone and narrow dock) | — |
| PP6 | Copy pass: no config keys, op ids or backticks in UI text | ✓ `r14-a` (42 strings; the `copy` tree rule) | — |
| PP7 | Auth as plugins: notrecode works with no sign-in (`web-auth`) | ✓ integ14 (sign-in moved into `plugins/web-auth`; with it off, loopback needs no sign-in and the served page opens straight into the app; sign-in stays on by default; op ids stay `web.*`) | — |
| PP8 | Threads UI owned by the threads plugin, staged (a) list + new-thread page, (b) `thread-ui` | ◐ stage (a) done in integ14; (b) planned below | (b) after (a) |
| PP9 | Narrow-dock quality pass for every panel | ✓ `agent-web-ux-h-review` (dock-fit checks 28 px controls, two-row bars, 20 ch columns; 7 panels fixed); open: the left-dock composer row overlaps its model chip and send button, which no check measures yet | PP5 |
| PP10 | Browser tests red on main | ✓ `r14-e` (3 outdated tests, 1 phone header bug); integ14 adds PP10b: thread-regions reads the new-thread page, an empty thread is a draft from `threads.list`'s `empty` on the first draw, tab-strip types by `#message-draft` | — |
| PP11 | Inline HTML cards in the transcript and HTML previews in agent questions, plus the nudge that makes agents use them | ◐ `r14-d` (cards existed; added theme + full screen, the nudge, question previews; open: live theme repaint, open in tab, copy HTML) | — |
| PP13 | A strip's tabs at one width, a thread tab naming its project, and the All tabs switcher previewing the row it rests on (`ask00058`, `ask00091`) | ✓ `web.tabWidth` (fit by default, fixed = one width and a floor before the strip scrolls) and `web.tabProject` (only while a strip spans more than one project), both followed live; the switcher previews a rested row (project, state, the thread's last lines) after 140 ms and never a phone's; tests `docklayout/test/tab-width-prefix.test.ts`, `docklayout/test/tab-switcher-preview.test.ts` | — |
| PP12 | Composer ↑ recalls earlier messages (per-thread history) | ✓ integ14 (↑ in an empty box recalls; the composer follows its timeline behind a skip link) | — |
| PP14 | The Status box the composer's own button opened stays open saying “Nothing is running, waiting or queued.” once its last row goes (seen 2026-12-26 in `desktop-10-thread`, right after a visual review is answered) | ◐ open, and main's rule rather than the review's: only a box opened from the thread's line folds when empty (`EmptiedStatus`, `plugins/threads/src/ui/thread-panel-part.ts:879`); starts again from that picture in `plugins/agent-loop/test/visual-review.system.test.ts` | — |
| PP15 | Foldable groups in a thread's Workstream line and in its Subagents list, and a Waiting tab on the Subagents card (asks 7easn7bx, zzeh6t35, h02ra3a9, c49gc8dn) | ✓ `l-foldable-groups` (the line counts in words, each stage its own group in the board's order and 12 rows then "Show N more", folded per thread through `StripFold`; one shared pressable heading in `@notrecode/web-plugin` — the Subagents list gains only that, all its groups open as before; the card's `Running 41` becomes Running and Waiting apart, `subagent-state.ts` being the one rule the header counts with too) | — |


- [x] The tab strip's pictures for PP13 (reviewer mcp:claude-code, 2026-12-26): the dock review's own pass draws
  three and twelve tabs at one width, a project before a long folder name, and the All tabs preview with a phone's sheet,
  before (main, where the settings do not exist) and after, runs `33f15122f8f95bcc` and `f3c3b6dc3b67f0c7`; the strip's
  screens sit on a page of their own, since that file boots one session (`system-boots`, G14), and the pass's first
  picture had been dying in `picture.ts`'s guard on the test shell's own prompt, which now starts bare. The reviewer's
  second pass (message bcb8ff97): a tab under 150 px names no project (a `@container` on the tab, not a measure), its
  close button lies over the title's end instead of standing in the line, the 180 and 104 px the code names are the tab's
  own box on screen, and the pictures carry names a person writes and a run that holds on its question, so the switcher's
  preview shows a state and the last lines it said. ^txp6m2ka

- [ ] A cut project name is shown whole somewhere (reviewer mcp:claude-code, 2026-12-27, question fa6d434f): the tab's
  hover card now carries `project · title` — always for `web.tabProject: icon` and `short`, whose mark is never cut, and
  while the title is cut for `full`, where the folder name is cut where it meets the title. Waiting on the owner's second
  look and its handover run for the sha. ^tjcard26

- [ ] The settings search names a row as its own pane does (this line's own finding, 2026-12-27): the General pane draws
  `Widest a tab grows` and `Project before a tab` from its topic's rows, while the search results pane derives
  `Tab width cap` and `Tab project` from the keys (`settingLabel`), so a person finds a setting by one name and reads it
  by another. The fix is one fallback — a row's schema title before `settingLabel(info.key)` — and it moves every
  setting's searched label, so it wants its own pictures. Waiting on the owner's second look on the tabs. ^tabsnam2

### PP1 — drag from anywhere (r14-img1, img2, img3)

Today a panel moves only by its tab (`packages/docklayout/src/dom.ts` gestures, `page.layout.move`).
1. A panel header (`PanelParts.header` in `packages/web-plugin/src/panel.ts`, and docked panels' header row in
   `packages/docklayout/src/ui/view.ts`) gets a grip at its left, shown on hover/focus (6-dot glyph, 16 px, 44 px hit on
   touch). Dragging it starts the same gesture a tab drag starts (same drop zones, same copy-on-⌘ rule from R13 M5).
2. Launcher tiles (`plugins/launcher`, the "Choose a view" grid) are draggable: dropping one on a layout zone opens that
   view there (`page.layout.open` with `to`); click still opens it in place.
3. Settings nav rows (`plugins/config/src/ui/settings-sections-component.ts`) are draggable onto the rail / a dock: the
   drop opens a `settings-section` panel there (same as the row's "Keep in sidebar").
4. Keyboard path for each: the existing typed commands; no drag-only action.
Tests: one browser test per source (real mouse events), dropping into a sidebar and the centre.

### PP2 — Settings ⋯ jump (r14-img3)

Opening a nav row's ⋯ moves the row a few px. Find the cause (the ⋯ button mounting with a different line-height/margin,
or the row gaining a border when the menu opens). Fix: the button's box is always laid out (`visibility`), the open
state changes colour only. Test: the row's bounding box is identical before, while and after the menu opens.

### PP3 — settings controls from the schema (r14-img5)

Renderer: `apps/web/src/web/views/config-component.ts` (+ `settings-groups`), schemas from `config.schema`.
1. Map every schema shape to a control: boolean → switch; literal union → segmented (≤4) or select (>4) with each
   literal's annotation title/description (never an empty select: today `mode` renders an empty `▾`); number with
   min/max/unit → stepper with unit; duration → value + unit select; string array → token list (add on Enter, remove ×);
   record/struct → a titled group whose fields follow the same rules; secret reference → the secrets picker; path → the
   folder picker (project-picker-component).
2. Labels: a field's annotation `title`, else its key humanised (`maxTools` → "Max tools"); keys never shown raw except
   in the tooltip; the description from the annotation, Markdown rendered (no backticks shown as backticks).
3. A plugin can contribute a control for one setting key: a `SettingControl` UI contribution in
   `packages/runtime-contracts/src/ui.ts` (plugin, key, source island), used instead of the default.
4. Audit every settings section with the new renderer (screenshot each, list any still poor).
Tests: scene tests per shape; a browser test editing one of each.

### PP4 — Harnesses and Accounts sections (r14-img6, img7)

Both draw big cards with prose paragraphs and nix paths. Redesign as rows like DSH's AI accounts / settings rows:
1. Harnesses: one row per CLI: name, installed → latest version, owner (nix / npm…), a status dot; Update per row and
   Update all in the header; the long "Runs Nix's own profile upgrade…" text becomes a hover/details disclosure.
2. Accounts: the "N CLI logins found" adopt list becomes a compact list with one primary action; per-account problems
   (the Vibe `setup/status` failure) become a single status row with "How to fix" disclosure holding the command.
   Consider linking to the AI accounts panel instead of duplicating it (decide with the lead; record).
Tests: scene tests; screenshots side by side with DSH's AI accounts page.

**Section audit (r17 #12, 2026-12-04, scratch instance, 1280 px; shots under `apps/web/artifacts/polish/pp4-settings/`).**
Verdicts: ✓ real panel, ◐ generic form that reads fine, ✗ raw or misleading. Done in this round:
1. ✓ Secrets (was ✗ r17-img12, r18-img6): Vercel/GitHub env-var list, filter + Add secret, one row per alias with
   Set/Missing, store, variable and the setting that uses it; Set value / Replace / Remove (confirmed) inline; the
   value is a password field sent once to `secrets.set`.
2. ✓ Skills (was ✗ r17-img13): Raycast/VS Code one-line rows (name, source badge, summary), Linear-style drawer with
   folder, files, SKILL.md and Remove; search and import share one toolbar.
3. ✓ Past sessions (was ✗ r17-img11): search on top, Sources as one toggle row per source (`sessions.enable`) with
   Index (`sessions.index`); the form leaves `sessions.sources` out through the new `SettingsSection.draws`.
4. ◐→✓ every section with an unshaped Config (Agent toolkit, Annotations, Backup, Compositions, Docklayout, Doctor,
   Launcher, Starters, Memory, Usage, Secrets): one closed "Edit as JSON · Not set" line instead of an empty textarea.
5. ✓ Runtime › Tokens (r18-img4): `secret:` prefix only on the token; the walker reads `format: 'secret-ref'` per field
   (`@notrecode/runtime-contracts/secret-reference`).

Still open, worst first:
1. ✓ Harnesses (r14-img6, r18): one compact row per CLI (version move, owner chip, state dot, Update); path and prose behind Details / How to update.
2. ◐ Accounts (r18): one list of kinds with a login or an account, sign-in prose behind Details, Open AI accounts
   links to the panel (DECIDED: link, not duplicate); the generic form under it stays, r18 #8 owns the cards.
3. ✓ Runtime › Secrets mapping (r18-img5): the key's `isPattern` carries `/u`, so Effect exports `patternProperties`
   and the form draws ALIAS → variable rows.
4. ✓ A shared `secret:ALIAS` control (r18 #4a): `SettingControl { format: 'secret-ref' }` from the secrets plugin
   (`ui/secret-control.js`): Set/Missing, pick, No secret, New secret through `secrets.set`; plain prefix field with
   the plugin off. web-tools and compute-hetzner keep their own reference schema without the format.
5. ◐ Leftovers: "workspace · unavailable · 0: Enable the plugin…" lines are dev phrasing.
6. ◐ Models: the scripted/offline fallback card reads as a warning (r18 #6 removes it from the live app).
7. ◐ Members, Memory, MCP servers, Improve, Triggers, Usage, Health, Backup, Profile, Signed-in browsers, Sign-out
   timer, WebMCP, Plugins: real panels with the generic form under them; fine.
8. ◐ The 40 generic plugin sections (Activity … Workspace): schema-drawn rows with readable labels; long descriptions
   keep op ids in code spans (Decide's `decide.ask`, Agent loop's `agent.steer`), a PP6 copy pass item.

### PP5 — Activity panel (r14-img8, img9)

1. Wide: one filter row (Since, Level, Kinds as compact dropdown/menus with counts, like Vercel's log filters / Linear's
   filter bar), a list of rows (time, kind badge, text, count) with grouping by day, row expands inline; empty state
   per filter; the "trace: unavailable — enable the plugin…" line becomes a quiet notice with an action button.
2. Narrow (sidebar): the filters collapse into one "Filter" button with a popover; rows show time + text, kind as a dot.
Tests: scene tests for both widths; dock-fit stays green.

### PP6 — copy pass

grep the UI text sources (`ui-metadata.ts` panel descriptions, empty states, Settings descriptions, notices) for
backticks, `.`-separated op ids, config keys and dev phrasing (r14-img1: "a view that opens this panel from a thread names
it with its `threadId` parameter"). Rewrite in the user's words; keep keys only in tooltips. A unit test scans panel
descriptions and empty-state strings for backticks / op-id patterns.

### PP7 — auth as plugins (r14-img4)

DECIDED (notrecode lead, 2026-12-04): every auth surface (sign-in page, Settings sections for signed-in browsers, login
links, session TTLs, the sign-out timer, the session store) belongs to one `web-auth` plugin, on by default. Guards:
(a) web-auth may be off only while the server binds loopback: `notre serve` refuses a non-loopback bind (LAN, tailnet,
0.0.0.0) with web-auth off, naming one next step ("enable web-auth or bind 127.0.0.1"); (b) loopback without sign-in
still checks Host and Origin (DNS-rebinding guard). Steps: first a test pinning today's loopback no-token behaviour, then
inventory web-app's auth code (login links, sessions, `sessionMaxDays`, sign-out timer, signed-in browsers), then move it
into `plugins/web-auth` with both guards tested.

Landed (2026-12-04, integrated with the plugin-off, request dedup and keyboard stacks):

1. No sign-in for the page at this machine on a loopback bind, also with web-auth on (`LocalSignIn.mode` `local-page`):
   `GET /web/local` hands the page a per-process owner credential for a loopback `Host` with no proxy header;
   `web-auth.localSignIn` or `web-auth.publicUrl` keep sign-in here too. The served page opens straight in.
2. `/web/local` hands the credential only to this server's own origin: an `Origin` must equal the Host the request
   reached over plain HTTP, so a page on another loopback port (a dev server) is refused with 403
   (`packages/runtime/test/web-sign-in.test.ts`).
3. `DECIDED` (notrecode lead, 2026-12-04): a reverse proxy that rewrites `Host` to loopback and adds no forwarding header
   would get the local credential. Documented limit; `publicUrl` or `web-auth.localSignIn` closes it, and `notre doctor`
   warns, naming both, when it sees that setup. Next slice: the doctor warning.
4. `DECIDED` (notrecode lead, 2026-12-04): only `/web/local` guards `Host` while web-auth is on; the `Origin` check stays on
   every state-changing request.

### PP8 — threads UI in the threads plugin

DECIDED (notrecode lead): staged. (a) now: the thread list and the new-thread page become panel kinds of the threads
plugin (like the B1 moves in `web-ui-ownership-audit.md`). (b) after (a): a `thread-ui` plugin contributes the `thread`
panel kind (timeline + composer); the shell keeps only layout, dock, palette frame, dialog host and typed page commands;
the kind loads lazily and the entry chunk must shrink (measure before and after). (c) inside (b): a conformance test where
a scratch plugin overrides `thread` by id and the page draws it. Write (b)'s file-by-file plan before code.

DECIDED (lead, 2026-12-04, scoping (a)): the new-thread page is not its own kind. It is the `thread` kind with
`threadId: ''` and shares the thread panel's composer; the first send retargets the same tab. So (a) moved the thread
list and the new-thread page's own list (the phone landing); the `thread` kind, `''` included, moves whole in (b).

DECIDED (lead, 2026-12-04, integ14): New thread from the list goes through `page.thread.new`, the one path the palette
and the keys use; the list keeps no second way to start a thread.

DECIDED (lead, 2026-12-04, integ14): stage (b) first pins what a duplicate `thread` kind registration does in
`packages/docklayout/src/ui/sources.ts`, then adds `overrides` to PanelKind only if that check shows load-order wins.

**(a) done** (integrated in integ14 with PP12, PP5, PP3 and PP7): `refactor(web-plugin): give plugin views the page seams
the thread list reads` and `feat(threads): the thread list is the threads plugin's panel kind`.
1. `plugins/threads/src/ui/thread-list.ts` is the `threads` PanelKind (`ui-metadata.ts`), `thread-list-landing.ts` the
   `shell.phone-landing` item; the shell's own `threads` kind, `ThreadListChild`, `ThreadListMessage`, the
   `shell.threads` region and its two core items are gone. The default layout only names the kind.
2. Row picked → `page.thread.open`; New thread / a project's `+` → `page.thread.new`; a press →
   `IslandEvents.PressedSource` (the layout's drag); archive → the shell's own `threads.watch` `Removed`
   (`ShellMessage.ThreadLeftList`), so a CLI archive closes tabs too. URL keys are `p.threads.{q,sort,filter,group,project}`.
3. New seams in `@notrecode/web-plugin`: `shell-channel`, `toast`, `viewer`, `host-call`, `slot-items` + `page-sources`
   (slot source and turn steps, provided in `apps/web/src/web/shell/page-registry.ts`), `folder-picker`, `iconMasks.folder`.
   `page-sources` turn steps exist because agent-loop depends on threads (the list cannot import `agent.events`).
4. Bundle (`node apps/web/src/bundle-size.ts`, this Mac): entry 57925 → 56827 B gz, initial 361903 → 362021 B gz (budget
   362100; two tiny seam modules are initial).
5. Behaviour change to review: New thread from the list is now `page.thread.new` (a new tab when the focused tab holds a
   thread), and picking a row moves focus to the composer (the palette's path).

**(b) plan — `thread-ui` owns the `thread` kind.** Order b1 → b5; each a revision with a failing-first test.
1. b1, facts out of the shell model. New `packages/web-plugin/src/thread-facts.ts`: each thread panel instance publishes
   `{ panel, threadId, title, busy, empty, agent, model }`; the shell reads it instead of `model.threads[...]` in
   `shell/shell-read.ts` (`currentThread`, `panelTitle`), `shell/tab-menu.ts`, `ui-control/snapshot.ts` (page.state),
   `page-agent.ts`, `shell/shell-view.ts` (busy dot, `paletteContext`). Test: a scene publishes facts, page.state reads them.
2. b2, thread commands as plugin page commands. `PageCommandRun` (`packages/runtime-contracts/src/ui.ts:196`) gains
   `PanelEvent { kind, event }`, delivered to the focused instance of `kind` (`packages/docklayout/src/ui/body.ts`
   routes it like `BodyEmitted`, reversed). Move from `apps/web/src/web/shell-actions.ts` (≈25 of its 43 thread reads):
   `composer.{type,reuse,folder,where,host,starter,send,sendnow,queue,pickfiles,attach,removeattachment}`,
   `thread.{folder,folder.pick,image.open,image.step,image.close,width,queue,rename,mark,copy,mention,holds}`. The shell
   keeps `thread.new`, `thread.open`, `tab.*`, `layout.*`. Test: `page.thread-ui.composer.send` reaches a mounted panel.
3. b3, the move. New `plugins/thread-ui` (`package.json` with `./ui/thread`, `plugin.ts`, `ui-metadata.ts`: PanelKind
   `thread`, `params: ['threadId']`, `instanceKey: 'threadId'`, `opensIn: 'main'`). Move `apps/web/src/web/shell/thread/*`
   (11 files, 3.7k lines) to `plugins/thread-ui/src/ui/`, turning `ThreadPanelPart` (a part of the root's Model, keyed
   by panel in `model.threads`) into one component per panel whose init reads `IslandParams` (`threadId`, `agent`,
   `project`). Move the views only it draws (`ast-outline grep` each before moving): timeline-*, composer-*, start-bar,
   starter-tasks, starters-mount, start-memory, recent-threads, thread-context, run-control*, review-card*, queue*,
   reminders, live-work, meter-line, turn-rail, mention-*, attachments, draft-store, image-gallery, image-menu,
   column-handle, cursor-overlay, echoes, call-reveal, running-tool, thread-holds*, thread-header-facts, timeline-facts.
   Shell edits: `shell-layout.ts` (drop the `thread` kind; default layout names it), `shell-model.ts` (drop `threads`,
   `threadSync`, `threadPanelRequest`, `agentChoices`, `closedThreads`), `shell-update.ts` (`syncThreads`,
   `droppedThread`, `openThreadFrom` become layout messages), `shell-view.ts` (`threadInputs`, the `thread` branch of
   `panelView`, `landingThreads`), `shell-subscriptions.ts` (`closed-threads`, `threads-leaving` move to thread-ui).
   Builtin preregistration in `packages/docklayout/src/ui/sources.ts` `builtins` so a cold boot does not wait on
   `ui.contributions` for the first composer. Move tests: `thread-panel*.effect`, `timeline*`, `composer*` →
   `plugins/thread-ui/test/`; system tests keep their selectors.
4. b4, the conformance test (c): `apps/web/test/fixtures/plugin-island` gains a scratch plugin whose PanelKind is
   `thread`; `apps/web/test/thread-override.system.test.ts` boots it and sees its body in the default tab, desktop and
   phone. PanelKind has no `overrides` field today (`ui.ts:236`): b4 first pins what two registrations of one id do in
   `packages/docklayout/src/ui/sources.ts`, then adds an explicit `overrides` if that is last-wins by load order
   (architecture rule 3).
5. b5, budgets: measure before/after (today entry 56827, initial 362021 B gz; `thread-view-part` 12169 and
   `thread-tab-act` 17673 B gz are initial chunks); `apps/web/test/bundle-budget.test.ts` asserts both are lazy, and the
   budgets in `apps/web/src/bundle-size.ts` go down with the measured numbers.
Risks: (1) a plugin island remounts when its plugin's version moves, a thread panel would lose its draft: keep drafts in
`draft-store` (already outside the Model); (2) first paint of the new-thread page waits on the lazy kind: the builtin
preregistration in b3 covers it; (3) WebMCP `page.composer.*` names change to `page.thread-ui.*`: regen and update
`packages/runtime/test/exposure-groups.test.ts`.

### PP9 — narrow-dock quality pass

Extend `apps/web/test/dock-fit.system.test.ts` with visual checks beyond overflow (filters wrapping into more than two
rows, controls below 28 px, text columns under 20 ch), and fix each panel it flags, borrowing each panel's narrow layout
from a reference app.

Done 2026-12-05: the check runs in `dock-fit.system.test.ts`; fixed side-chat's and the inbox's replaced button classes,
28 px Settings ⋯ / copy action / Packs field, the launcher and Settings' plugin list in a tight pane (one-line
descriptions, VS Code's quick pick and extension list), the user bubble's width in a tight pane, and the VCS graph
toolbar order. Landing r22-int added two the plugin panels kept in a tight pane: What's new's note card at a 1-step inset, and
the update card's pair list stacked one pair under the other instead of leaving the value 18 ch. Not yet measured: controls overlapping each other (the left-dock composer).

### PP10 — browser tests red on main (found 2026-12-04 by R13-N)

Each fails on main@origin; reproduce on cachyos (`briefs/remote-test.sh`), find whether the test or the product is wrong,
fix the cause, keep the test's intent: `shell-docks.system` and `touch-dock.system` expect 3 rail items (main draws 4:
find the fourth and decide); `thread-header.system` on phone (title 194 px, wants ≥ 200); `dock-tab-reveal.system`'s
phone close step (focus after closing a tab).

### PP11 — inline HTML cards and HTML previews in questions (owner 2026-12-04: "both HUGE")

From the DSH-gap ranking (plans/22, still to cherry-pick, row 4) (DSH's `html_render` / `html_preview` tools and question previews).
1. An agent tool (owner plugin: artifacts or a new `html-cards` plugin) that publishes a self-contained HTML page as a
   card in the timeline: sandboxed iframe (no network, no same-origin; reuse the sandboxed frame mermaid uses), theme CSS
   variables injected, resizable, expand to full screen, open in a new tab, copy HTML; size cap; stored through
   `artifacts.put` so it survives reloads and appears in Deliverables.
2. Agent questions (the questions card) accept an HTML preview per option rendered the same way.
3. The nudge: the tool's description says when to use it (charts, mockups, tables, diagrams: show, don't tell), and the
   agent-loop default instructions / a skill mention it, as DSH does; check what notrecode's default prompt already says.
4. Tests: op tests (size cap, sandbox attributes), scene test of the card, browser test (scripted turn calls the tool;
   the card draws; the frame has no network), desktop + phone screenshots.

### PP12 — ↑ recalls earlier messages

In the composer (`plugins/threads/src/ui/composer-editor.ts`), ↑ on an empty draft (or with the caret on the first line
and no change since recall) fills the previous message you sent in this thread; repeated ↑ walks back, ↓ walks forward to
the draft you had. Like a shell / Slack's "edit last" but as recall, not edit. Per thread, from the thread's own user
messages (no new storage). Mentions recalled as references. Scene test + one browser test.

Owner answers 2026-12-04: DROPPED the DSH gap row "edit an earlier prompt and re-run" (rewind; not wanted). Tool search
already exists (agent-loop `deferredTools` + `tools.search`: a small always-on set, plugins' exposed tools found on demand).

### PP13 — flat VCS graph

DECIDED (owner 2026-12-12, VISION 10.145): Adapt the DSH JJ panel's two bars, continuous colored lanes, compact ref
chips and right-aligned ages to `vcs.log` and the existing VCS operations. Keep the same data and mutation safeguards;
use 44 px controls on phones and Up/Down plus Enter on revision rows. See
[reference study](../../plugins/workspace/README.md).

Verified on cachyos with Atlas, a scratch JJ repository: 1280 and 390 px, roving keyboard focus, Enter-to-open,
right-aligned ages, and the phone overflow's guarded Push. Visual council: three-seat median 8.25; the equal-scale
Flash follow-up after the Opus changes scored 8.25/8.0. Physical-device and dark-mode captures remain unverified.


### Routed turns and model history

- [x] Show the running model separately from the next turn, match the account provider and display recorded efforts (wggwxs8d, ydthz9x0). emi b73c387bcc88e6c2 passed 36 picker and header tests.
- [x] Compare the picker and model history at 1280 and 390 with synthetic Codex data, high and unknown effort. Picker opened at both widths with its arrow and Send inset intact. emi 135e8e08fc663574, .tmp/route-proof/2026-12-27/ready/.
- [x] Verify wggwxs8d and ydthz9x0. On a scratch home the Codex fixture ran gpt-5-codex at high, then low for a queued message. CLI arguments, run inputs, picker and header data, in-memory changes and SQL route history agreed. Proof in agent-effort.system.test.ts on cachyos 21dd3b6969cd8f2e (29 passed). Product handover e6570bbd5d255d27 on ae92e4451420.
- [x] Keep the running effort on the picker when only the next turn's effort differs, and keep the recorded model when a CLI names none and only the effort changes. Red on emi 9494f1c020717bd3 (3 tests), green 2e7dc94fb0606ce6 (30) and the scratch CLI turns 80c9d2f1cbba5f02 (38).
