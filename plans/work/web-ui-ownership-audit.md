# Web UI ownership audit (2026-12-03, slice F4)

Read-only audit of who owns each piece of the web UI, against golden rules 1, 2, 3 and 12 and writing-plugins rule 1.
Scope: `apps/web/src/web/**`, `packages/docklayout/src/ui`, `packages/web-plugin/src`, `plugins/*/src/ui`. Method: the
`principles-audit` skill (mechanical `node --run audit`, then a judgment pass); every count below is a command run on
`@-` = `okvsppns` (`docs(plans): the owner's round-6 list…`). Continues the plugin UI rows in [plans/31](../31-deferred.md) (folded 2026-12-07), chunks F, G and I,
which its progress table still lists as open.

## 0. Re-audit 2026-12-04 (owner round 12 item 4, M8)

Re-read `apps/web/src/web` (`views/`, `views/islands/`, `effect-ui/islands.ts`, `shell/*`) against `main@origin`
`wuztytvr`. Landed in this run: B3 (the board), and B1 for three islands; M8b finished B1 (rows 3, 4, 20, 22). Status
per finding of §2, then new rows.

| # | status | evidence today / what is left |
| --- | --- | --- |
| 1 | done | `PanelKind.params/instanceKey/opensIn/paletteLabel/newTab` (`runtime-contracts/src/ui.ts:158-192`), W0. |
| 2 | done (seam) / left (moves) | `PageCommand` exists (`web-app` `copyUrlCommand`). N3 moved `budget.resume*` (row 6). Still in `shell-actions.ts`: `review.accept/requestchanges/reject`, webmcp ×4, `thread.queue`. |
| 3 | **done** (M8b) | Every plugin view left `apps/web`, under its old id. Settings sections (`SettingsSection`, `plugin:<id>`): members → members, skills, memory, instructions, models, mcp-servers → mcp, past-sessions → sessions, triggers, improve → self-improve, session and sessions → web-app (`ui/sign-out-timer`, `ui/browsers`; the credential store is web-app's `LoginStore`). Panel kinds: side-chat, invite → invites, checkpoints, approval-mode → tools-core, review → reviews, portals, team, activity. `effect-ui/islands.ts` holds only health, backup and discover, and `IslandEntry` lost `plugin`, `params`, `opensIn`, `paletteLabel` and `badge`. A plugin's Settings section has a palette row (`settings.section`, `action:settings.section:plugin:<id>`). |
| 4 | **done** (M8b) | Closed with #3: the Settings views are their plugins' `SettingsSection`s, listed only while the plugin is on. |
| 5 | **done** (N1) | Every core Settings branch is a plugin's: Budgets (`plugins/budgets/src/ui/budgets.ts`, `plugin:budgets`), Usage (`plugins/usage/src/ui/usage.ts`, `PanelKind` `usage` with `rail: true` + `plugin:usage`), Traces (`…/ui/traces.ts`, kind `traces` + `plugin:traces`, plugin `tracing`), Profile (`plugins/config/src/ui/profiles.ts`, `plugin:profile`). The shell keeps only `general` and `plugins`; `shellKinds.usage/traces`, the default rail's p3/p4, `PageUrl.trace*/usage*`, `ProfilesModel`, `settings.profiles` and `EmptyActions.startThreadPage` are deleted. Generic seams that replaced the branches: `IslandEvents.RunCommand` (Start a thread runs `page.thread.new`), `IslandEvents.Changed` (the budget chip rereads), `IslandEvents.LookAsked` (the shell's generic `PageLook` applies theme and preset); a slot's opt-in `loading` line keeps a section's first open from being blank. |
| 6 | **done** (N3) | The chip is `plugins/budgets/src/ui/chip.ts`, a `thread.header` item at rank 400 reading `budgets.status { thread }` (fullest first, server side); a press opens Settings › Budgets. `page.budgets.resume`, `.resumerun` (paused run, `runs.resume`) and `.retryrun` (refused call, `runs.retry`) are budgets `PageCommand`s, human-only. Settings › Budgets tells the chip through a page-local channel (`ui/spend-changes.ts`), so `IslandEvents.Changed`, `core:budget`, `BudgetsModel`, `heldBudgets` and the `ResumeBudget`/`ResumeRun` palette actions are deleted. Lost: the palette's one row per held budget (a `PageCommand`'s rows are static; deferred). |
| 7 | left | `shell-model.ts:66-69` webmcp fields, `core:webmcp` (`regions.ts:70`), `webmcp-strip.ts`. |
| 8 | **done** | Board is `plugins/backlog/src/ui/board.ts`, kind `backlog.board`; `core:backlog`, `BacklogModel`, `?board`/`?boardFilter` and `page.board.open` deleted; filter is `p.backlog.board.filter`. |
| 9 | done | `thread.row.badges` slot; `plugins/inbox/src/ui/row-badge.ts`. |
| 10 | **done** (N3) | `MentionSource` (`runtime-contracts/src/ui.ts`): a query, its `list` path and row templates (`{field}`, `ago`, `tail`, `words`), `layout: 'paths'` for files. tools-core (files), threads, agent-loop (agents), skills and backlog contribute theirs; `mention-rows.ts` imports no plugin contract, and the token grammar takes any lower-case kind. A fixture source is in `apps/web/test/mentions.test.ts`. Left: chip labels (`mention-labels.ts`) still read threads, agents, skills and backlog by kind; the TUI keeps its own three-kind list. |
| 11 | partial | The figures are one query, `usage.thread` (observability); the view only draws them. Left: the location half (`workspaces.status`, `threads.get` fallback) and the `core:meter` split into a workspace and an observability item. |
| 12 | left | `syncDraftKind` (`plugin-contributions.ts:40-53`), `views/draft-component.ts`. |
| 13 | **done** (N3) | A slot declares `overflowAfter { wide, phone, label }` (`docklayout/src/ui/view.ts`); the shell declares it for `thread.header.actions` (`shell-layout.ts` `slotOverflow`); docklayout names no shell slot. |
| 16 | **done** (N3) | `@notrecode/web-plugin/icons` (moved from `apps/web/src/web/icons.ts`, every importer migrated) and the four states in `PanelParts` (`unknown` added, `error` takes a `recovery` and an action); `packages/web-plugin/test/{icons,states.effect}.test.ts`. |
| 14 | **done** (N3) | `web.regions { <region>: { hidden, order } }` (`web-builtin.ts`) applies in `makeRegion` to core and plugin items of every shell and thread region; every page follows `config.changes`. Set with `notre config set web.regions`; Settings draws it from its Schema. |
| 15 | **done** (N1) | Board, Budgets and Traces lost their own turn-on paths: each exists only while its plugin is on, and Settings › Plugins (or `notre plugins enable`) is the way to turn it on. |
| 17, 18 | partial | `thread.remind` is triggers' `page.triggers.remind`; `core:review` and `views/review-card-*.ts` left. |
| 19 | partial | agent-loop ships `ui/context-row`; `core:context` and `core:plan` still core (`thread-regions.ts:81,86`). |
| E1 | done | The rail foot is one item per control; Board, Notifications, Pair, QR and Copy URL are plugin command items or islands. |
| E2 | partial | `core:goal` gone (goals `ui/goal-row`); `core:live`, `core:reminders`, `core:queue` left (`thread-regions.ts:88-90`). |
| E3 | left | `sidebarTop` is still fixed buttons (`chrome.ts:411`), no `shell.sidebar-top` region. |
| 20 | done | `PluginUrlState` (B3), and M8b moved every plugin view's keys to it: `p.memory.q`, `p.skills.q`/`.skill`, `p.triggers.trigger`, `p.past-sessions.q`/`.session`, `p.activity.since`/`.level`/`.kinds`/`.entry`; team writes `p.team.*` without `PageUrl`. N1 moved the last two: `p.usage.by`/`.range`, `p.tracing.trace`/`.status`/`.op`; `PageUrl` keeps only the page's own keys. |
| 21 | left (new) | `packages/runtime/test/exposure-groups.test.ts` scans `apps/web/src` and `plugins/*/ui/`, not `plugins/*/src/ui/`: the moved islands are listed (`movedIslands`, 22 files after M8b) so they keep their coverage. Widening the scan to every `src/ui/` island finds 48 invoked operations in no exposure group, a contract made by a factory (`inbox.archive` via `stateMutation`) the collector cannot resolve, and the launcher's badge call (`view.badge.operation`). Fix: resolve factory contracts, list the badge call in `runtimeDispatch`, then decide each of the 48 (`@ui`, `@admin` or owner-only). |
| 22 | done (M8b) | `islands-registry.test.ts` `viewPlugins` is gone with `IslandEntry.plugin`; `shell/view-descriptions.ts` keeps only the shell's own kinds and Discover. |

Next run (after N3, 2026-12-04): B4 (row 10), B5 (rows 13, 14, 16) and row 6 landed. Left: row 11's location half and
`core:meter` split, rows 7, 12, 18, 19, E2, E3, 21; the palette's per-held-budget rows need dynamic `PageCommand` rows.
Known after N1: `apps/web/test/traces{,-phone}.system.test.ts` list the newest 50 traces client-side; the fix is to pass
the view's operation filter to `traces.list` (server-side), not a longer list.

## 1. Summary

The seams exist and work. A plugin can add a panel kind, a slot item (header, status bar, Settings section, palette
row, timeline card, composer row), a tool view and a composer `/` command through `ui.contributions`. 30 plugins ship 41
islands this way (`plugin-islands.gen.ts`). The shell draws 10 shell regions and 8 thread regions through `resolveSlot`,
so every core item can be replaced or reordered (`shell/regions.ts:25`, `shell/thread/thread-regions.ts:15`).
docklayout is generic except for one hard-coded slot budget.

What is not healthy is that the app still owns many plugins' UI:

| Measure | Count | Evidence |
| --- | --- | --- |
| Plugins whose contracts `apps/web/src/web` imports directly | 38 | `rg "from '@notrecode/<p>/…'"` (excluding web-plugin, docklayout, transport, runtime-contracts, design, ui-control, relay) |
| Built-in islands in `effect-ui/islands.ts` that show one plugin's operations | 22 of 25 (≈9.8k lines in `views/islands/`) | `effect-ui/islands.ts:53-272`; the core ones are health, backup and discover |
| Other `views/*-component.ts` that show one plugin's operations | 12 (≈5.9k lines) | accounts, harnesses, backlog, budgets, goal-chip, usage, traces, draft, reminders, queue, review-card, profiles |
| Shell checks keyed on a plugin id | 5 | `chrome.ts:230,256,269`, `shell-subscriptions.ts:195`, `plugin-contributions.ts:82` |
| Page commands (`shell-actions.ts`) that belong to one plugin | 12 of ~59 | review ×3, budget ×2, webmcp ×4, `thread.remind`, `thread.queue`, `island.processes` |
| `ShellModel` fields owned by one plugin | 13 | `shell-model.ts:51-57` (webmcp ×5), `:116-129` (budgets, backlog, usage, traces, profiles, accounts, harnesses, pluginManager) |
| Core region items that hold a plugin's content | 7 | `regions.ts:67,69,76`; `thread-regions.ts:61,70,83-86` |
| Plugin-specific mention sources hard-wired into `@`/`/` | 5 | `views/mention-rows.ts:16-22` |
| `web.*` settings | 4 (theme, toolCalls, busyEnter, statusChips) | `packages/runtime/src/web-builtin.ts:14-46` |

The root cause is two missing contract fields, not lack of effort. Plugins cannot do three things a built-in island
can: declare a **per-thread panel** (params and instance key), say **where a panel opens**, and add a **typed page
command**. So each thread-scoped view and each plugin command stays in the app (findings 1–2). The rest is migration
work the existing seam already supports (findings 3–9).

Mechanical pass (`node --run audit -- apps/web packages/web-plugin packages/docklayout --report`): 3 errors, 21 warnings,
12 info. The only error that touches ownership is that `packages/web-plugin` has no tests, even though it is the
plugin author's whole UI API. The other two errors are a test fixture with no README and no tests.

## 2. Findings

Ranked: a plugin author or a person is blocked > duplication or drift > cosmetic. "Excluded" marks a finding in an area
another helper or the lead is editing now (rail foot, composer dock, sidebar head). Those findings are listed, not
batched.

| # | finding | evidence (path:line) | rule | proposed fix | size | conflicts with |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `PanelKind` cannot declare panel params or an instance key, a dock target or a palette label. A plugin cannot ship a per-thread panel, which keeps 6 thread views in the app (side-chat, invite, checkpoints, approval-mode, review, portals). The shell imports `processes` metadata to give it a curated opener. | `packages/runtime-contracts/src/ui.ts:59-72`; `apps/web/src/web/effect-ui/islands.ts:37-44`; `shell-actions.ts:4,206,263-275,287-291,1052-1065`; `packages/docklayout/src/ui/sources.ts:428-433` | GR1, P-Arch 11 | Add `params: Array<'threadId'>`, `opensIn: 'tab' \| 'right'` and `paletteLabel` to `PanelKind`. `sources.ts` derives `instanceKey` and `multiple` from `params`. `panel.open` fills `threadId` from the focused tab for any kind that declares it. Delete `islandParams`, the `islands.find` in `panel.open`, `supersededKinds`' processes branch and the `island.processes` action. `plugins/processes/src/ui-metadata.ts` sets `paletteLabel`. | M | batch W0 first |
| 2 | Plugins cannot add typed page commands. Only `ComposerCommand` exists, and the `palette.actions` slot is an island with no Schema. So 12 plugin commands live in the shell's table, and a plugin island's own actions are not page commands that WebMCP, replay or the TUI can drive. | `runtime-contracts/src/ui.ts:58-122`; `shell-actions.ts:388-412` (review), `618-648` (budget), `687-705` (remind), `708-722` (queue), `1019-1050` (webmcp) | GR12, GR3 | New `PageCommand` contribution `{ plugin, id, title, description, input: JSON Schema, run: Operation \| OpenPanel \| SlotEvent, palette rows }`. `shell-actions.ts` merges contributed commands into `page.*` (and `page-agent.ts` into WebMCP tools) by plugin and drops them when the plugin is off. Then move review, budget and remind into their plugins. | L | W0; then B2/B3 |
| 3 | 22 built-in islands are one plugin's view compiled into the app. Their plugin id is hand-mapped and pinned by a test (`workspaces` → `workspace`). | `effect-ui/islands.ts:53-272`; `effect-ui/island-loaders.ts:16-43`; `apps/web/test/islands-registry.test.ts:110-125` | GR1, plugin-ui F/G/I | Move each `views/islands/<x>-component.ts` to `plugins/<owner>/src/ui/<x>.ts`, with a `ui-metadata.ts` `PanelKind` or a `settings.sections` `SlotItem`, a package `./ui/<x>` export and a `contributeUi` line in `plugin.ts`. Owners: workspace (workspaces), side-chat, activity, invites (`views/invite-component.ts`), checkpoints, tools-core (approval-mode), reviews (review), portals, members, team, skills, memory, web-app (session, sessions, access-requests), instructions, models, mcp (mcp-servers), inbox (notification-inbox), sessions (past-sessions), triggers, self-improve (improve). Swap the shell-private imports one for one: `../../kernel-client.ts` → `@notrecode/web-plugin/client`, `../../ui/button-classes.ts` → `/button-classes`, `../../design/common.ts` → `/design`, `../../errors.ts` → `/errors`, `../../url-state.ts` → `PluginUrl`. Keep health, backup and discover in core. | L (mechanical, 22 views) | W0 for the 6 thread views; B1 |
| 4 | Settings lists every built-in Settings island even while its plugin is off. Only the palette row checks `pluginOff`. Memory, Skills, Triggers and the rest show a section whose reads fail. ⚠ Read from the code; not driven in a browser. | `shell/settings-sections-part.ts:96`; compare `shell-actions.ts:213-259` | GR11, P-Exec 3 | Goes away with #3: a plugin's `settings.sections` item is only in `ui.contributions` while the plugin is on. Until then, filter `sections()` by `pluginOff`. | S | B1 |
| 5 | Six Settings sections are hard-wired branches in the shell: Usage and Traces (usage and tracing), Budgets, Accounts and Harnesses (ai-accounts), Profile (config). Usage and Traces are also core panel kinds and the default rail. | `settings-sections-part.ts:87-95`; `shell-view.ts:315-339,378-397`; `shell-layout.ts:52-53,67-74`; `chrome-parts.ts:20-25,105-156`; `shell-model.ts:122-129,210-217` | GR1 | Move `views/{usage,traces}-component.ts` to `plugins/usage/src/ui/` and `plugins/tracing/src/ui/` as `PanelKind`s with `rail: true` plus `settings.sections` items. Move `views/budgets-component.ts` and `budget-notes.ts` to `plugins/budgets/src/ui/budgets.ts`, `views/{accounts,harnesses}-component.ts` to `plugins/ai-accounts/src/ui/`, and `views/profiles-component.ts` to `plugins/config/src/ui/profiles.ts`. Delete their `ShellModel` fields and messages and the `shellKinds.usage`/`traces` kinds. The default layout names the plugin kinds. | L | B2 |
| 6 | The budget header chip and the palette's held budgets are shell state. The shell subscribes to `budgets.status` and computes the fullest covering budget (a business rule) in `chrome.ts`. | `shell/chrome.ts:318-362`; `chrome-parts.ts:105-156`; `shell-view.ts:290,471`; `thread-regions.ts:61`; `views/palette.ts:36-41,78`; `shell-update.ts:722-723` | GR12, GR1 | Add a `budgets.covering { threadId }` query (fullest first). `plugins/budgets/src/ui/chip.ts` becomes a `thread.header.actions` item using `header-chip`. Drop `core:budget` and `BudgetsModel`. `budget.resume` / `budget.resumerun` become budgets `PageCommand`s (#2). | M | **chrome.ts is helper (a)'s file**: do the `chrome.ts` lines after (a) lands |
| 7 | WebMCP is spread across the shell: the strip, pairing state (5 `ShellModel` fields, 6 messages), 4 page commands, the `core:webmcp` notice item, a rail-foot button and a keep-alive subscription keyed on `enabledPlugins.includes('webmcp')`. Turning webmcp off still leaves its code paths in the entry. | `shell-model.ts:51-57,149-155`; `shell/webmcp-strip.ts`; `page-agent.ts`, `page-actions.ts`; `regions.ts:67`; `shell-view.ts:79-80,535-608`; `shell-subscriptions.ts:195,309`; `shell-actions.ts:1019-1050`; `chrome.ts:269` | GR1 | The strip becomes `plugins/webmcp/src/ui/strip.ts`, a `shell.notices` `SlotItem`. Its pairing state moves into the island's Model. Its 4 commands become webmcp `PageCommand`s (#2). `page-agent.ts` stays a shell host service, but the plugin's contribution enables it instead of an id check. The Pair button is the excluded rail-foot item. | L | W0 (#2); rail foot excluded |
| 8 | The backlog Board is a core overlay (`core:backlog`), with core `BacklogModel` and URL state, and the backlog plugin already ships `ui/ready`. Two owners for one feature. | `regions.ts:76`; `shell-view.ts:24,524,721`; `chrome-parts.ts:89-102`; `views/backlog-component.ts` (828 lines) | GR1 | Move `views/backlog-component.ts` to `plugins/backlog/src/ui/board.ts` as a `PanelKind` (or a `shell.overlays` item) with `PluginUrl` for `?board`. Delete `core:backlog` and `BacklogModel`. The launcher is the excluded rail-foot item. | M | B3 |
| 9 | The thread list hard-wires inbox unread badges: an `inbox.watch` stream and `inbox.markRead` inside the core list. Another plugin cannot badge a row. | `views/thread-list-component.ts:7,205-215,361-372,1396-1400` | GR1 | Add a `threads.row.badge` slot (input `{ threadId }`). `plugins/inbox/src/ui/row-badge.ts` fills it, and mark-read moves to an inbox observer of `threads.open` (or a badge click command). | M | B4 (lead's sidebar head is `sidebarTop`, not the list) |
| 10 | Composer `@` sources are hard-wired: files (tools-core), threads, agents, backlog items, skills. A plugin cannot add a source such as memory notes or issues. | `views/mention-rows.ts:16-22,368,400` | GR1 | New `MentionSource` contribution `{ plugin, kind, title, operation, input template }` read from `ui.contributions`. The 5 built-in sources become contributions of their plugins. Matches plugin-ui chunk L (blocked on question 7). | M | B4 |
| 11 | The meter line fetches and computes thread stats in the view: `runs.list limit 1000` filtered to turns, `usage.report`, cache-hit %, plus `threads.get` and `workspaces.status`. The CLI and TUI cannot get the same figure, and the region is one bundled item. | `views/meter-line-component.ts:58-96`; `thread-regions.ts:86` | GR12, GR3 | A `threads.stats { threadId }` query (turns, steps, tokens, cacheHit, costMicros) in usage or runs. Split `core:meter` into a `location` item (workspace) and a `cost` item (usage). | M | B4 **Landed (B4):** `usage.thread { threadId }` in the usage plugin (turns by id through `runs.list`, `null` without the runs plugin), `@ui`, `notre usage thread`; the view draws its answer (`plugins/usage/test/usage-thread.test.ts`). The `core:meter` split is left: it touches `thread-regions.ts`. |
| 12 | Drafts: the `draft` panel kind is registered by the shell on `enabled.includes('drafts')`, and its 4 views are app code. | `shell/plugin-contributions.ts:34-53,82`; `views/{draft-component,draft-sync,shared-composer,composer-cursors}.ts` | GR1 | `plugins/drafts/src/ui/draft.ts` with a `PanelKind` that has `params: ['draftId']` (needs #1 to accept any param name). Delete `syncDraftKind`. | M | W0 |
| 13 | docklayout hard-codes which slots get the 3-item overflow budget by the shell's slot names, and the 3 is not configurable. | `packages/docklayout/src/ui/view.ts:1445-1449` | GR2, layering | The registry takes a per-slot `overflowAfter` (default none). The shell declares it for `thread.header.actions` and `statusbar.items`. Add a `web.slots` setting `{ [slot]: { visible: number, hidden: string[] } }`. | S | B5 |
| 14 | A core region item cannot be hidden or reordered by a setting. Only `statusChips` covers the status bar. Hiding the turn rail, the meter or the goal chip requires writing a plugin. | `shell/regions.ts:125-131`; `web-builtin.ts:34-45` | GR2 | `web.regions: { hidden: string[], order: Record<slot, string[]> }` applied in `makeRegion` and the thread regions before `resolveSlot`, with a Settings control and `notre config set web.regions`. | M | B5 |
| 15 | The 4 views that enable a plugin from an empty state each write `<plugin>.enabled` through `config.set` themselves instead of the plugin-manager operation. | `views/budgets-component.ts:102`, `backlog-component.ts:225`, `traces-component.ts:214` | GR12, GR4 | Call `plugins.enable { id }` (one operation, recorded generation). Handle it in the moved views (#5, #8). | S | B2, B3 |
| 16 | `packages/web-plugin` has no tests, and plugin authors lack the four-state primitives (`Ui.emptyState`, `loadingRows`, `errorNotice`) and the icon set that DESIGN.md requires. So each plugin island redraws its own (0 of 41 plugin islands use `iconMasks`). | audit error #3; `apps/web/src/web/ui/parts.ts:180`; `icons.ts:19`; `packages/web-plugin/package.json:8-22` | GR9, DESIGN "Four states", drift | Export `@notrecode/web-plugin/states` (moved from `ui/parts.ts`) and `/icons`, with `packages/web-plugin/test/*.test.ts` covering the island API, `PluginUrl` and `askPerson`. | M | B5 |
| 17 | `thread.remind` offers 30m, 2h and 1d hard-coded in the shell and the thread panel's message Schema. | `shell-actions.ts:687-705`; `shell/thread/thread-panel-part.ts:93-94` | GR2 | A triggers (wake) `PageCommand` with the offsets in the triggers plugin's config. | S | after W0 |
| 18 | Review card: `core:review` in `thread.body` and 3 page commands for reviews in the shell, while reviews already ships `ui/pending` and `ui/diff-stat`. | `thread-regions.ts:70`; `shell/thread/review-card-part.ts` (268); `views/review-card-{component,facts}.ts`; `shell-actions.ts:388-412` | GR1 | `plugins/reviews/src/ui/card.ts` as a `thread.body` item plus reviews `PageCommand`s. | M | after W0; touches `thread-panel-part.ts` (dock helper) |
| 19 | Context meter and plan bar (agent-loop context and modes) are one app view drawn as 3 core items. | `views/thread-context-component.ts:4-6`; `thread-regions.ts:75,80`; `thread-panel-part.ts:758-772` | GR1 (low) | Move to `plugins/agent-loop/src/ui/context.ts` once `thread-panel-part.ts` is free. Low value: agent-loop is the default loop. | M | composer files |
| E1 | Excluded (rail foot): `core:app-controls` bundles 6 controls (Board, Install, Notifications, Pair WebMCP, theme, Settings, connection dot) and 3 plugin-id checks. | `regions.ts:69`; `chrome.ts:221-303` | GR1 | Helper (a): one item each. Board → backlog, Notifications → inbox, Pair → webmcp. | — | helper (a) |
| E2 | Excluded (composer dock): `core:goal` duplicates the goals plugin's `ui/goals`; `core:reminders` is triggers; `core:queue` is agent-loop's queue; `core:live` is processes and delegation. | `thread-regions.ts:82-85`; `views/{goal-chip,reminders,queue,live-work}-component.ts` | GR1 | Helper (b) for live work. Afterwards goal → `plugins/goals/src/ui/chip.ts` and reminders → `plugins/triggers/src/ui/reminders.ts` as `thread.composer.dock` items. | — | helper (b) |
| E3 | Excluded (sidebar head): `sidebarTop` is 5 fixed buttons, not a region. History, New thread and palette are page commands, which is fine. | `chrome.ts:388-426` | GR1 | Lead: make it a `shell.sidebar-top` region with core items. | — | lead |

Healthy, measured: every thread and shell region resolves through `resolveSlot` (`regions.ts:128-131`). Every island
palette row is a typed `page.island.*` command (`shell-actions.ts:225-261`). Page commands reach agents through
`page.tools` / `page.call` (`plugins/webmcp/src/contracts.ts:186,196`), so no person-only action was found outside
WebMCP's pairing requirement. Two panel instances keep their own state through panel-keyed subscriptions
(README decision 19).

## 3. Fix batches

Wave 0 changes contracts and lands first. Batches B1–B5 then run in parallel and touch disjoint files. None of them
touch `chrome.ts`, `thread-panel-part.ts`, `thread-regions.ts`' dock rows, `regions.ts`' rail-foot row or docklayout
`dockTop`.

**W0 — plugin UI contracts (findings 1, 2, 12 contract half).** `PanelKind.params/opensIn/paletteLabel` and a new
`PageCommand` contribution, so plugins can do what built-in islands do. Files: `packages/runtime-contracts/src/ui.ts`,
`packages/docklayout/src/ui/sources.ts`, `packages/docklayout/src/ui/body.ts`, `apps/web/src/web/shell-actions.ts`
(`panel.open`, `islandParams`, `supersededKinds`, `island.processes`, contributed-command merge),
`apps/web/src/web/page-agent.ts` (list contributed commands), `plugins/processes/src/ui-metadata.ts`, tests
`apps/web/test/shell-actions.test.ts`, `packages/docklayout/test/ui-sources.test.ts`. Proof: a fixture plugin's
per-thread panel opens two tabs for two threads, and its `PageCommand` runs from the palette and from `page.call`.

**B1 — built-in islands → their plugins (findings 3, 4).** This is the most valuable batch: 22 views and about 9.8k
lines leave the app. Run one executor per 4–5 plugins with one integrator, because `islands.ts` and the generated
table are shared. Files: `apps/web/src/web/effect-ui/islands.ts`, `effect-ui/island-loaders.ts`,
`apps/web/src/web/views/islands/*` (deleted except health, backup, sessions host), `views/invite-component.ts`,
`apps/web/src/web/plugin-islands.gen.ts` (regenerated by `node tooling/plugin-islands/main.ts`),
`shell/settings-sections-part.ts:96`, `apps/web/test/islands-registry.test.ts`, and per owner
`plugins/{workspace,side-chat,activity,invites,checkpoints,tools-core,reviews,portals,members,team,skills,memory,web-app,instructions,models,mcp,inbox,sessions,triggers,self-improve}/{src/ui/*,src/ui-metadata.ts,src/plugin.ts,package.json}`.
Tests that name `island:<id>` move to `plugin:<id>`. Per writing-plugins rule 7, each new panel kind ships a test with
two instances.

**B2 — Settings core sections and observability panels → plugins (findings 5, 15, and 6 without chrome.ts).** Files:
`views/{usage,traces,budgets,budget-notes,accounts,harnesses,profiles}-component.ts` →
`plugins/{observability,budgets,ai-accounts,config}/src/ui/*` with their `ui-metadata.ts`, `plugin.ts` and
`package.json`; `apps/web/src/web/shell/shell-view.ts` (`settingsSectionPanel`, `usage`, `traces`),
`shell/children.ts`, `shell/chrome-parts.ts`, `shell/shell-model.ts`, `shell/shell-update.ts`, `shell/shell-layout.ts`
(kinds, default layout), `views/palette.ts` (`heldBudgets`), new `budgets.covering` in `plugins/budgets/src/contracts.ts`.
The budget chip's `chrome.ts:318-362` deletion waits for helper (a).

**B3 — Board → backlog plugin (findings 8, 15).** Files: `views/backlog-component.ts` →
`plugins/backlog/src/ui/board.ts`, `plugins/backlog/{src/ui-metadata.ts,src/plugin.ts,package.json}`,
`apps/web/src/web/url-state.ts` (drop `board`), `shell/regions.ts` (the `core:backlog` row only), and a new
`apps/web/test/backlog-board.system.test.ts`. **Conflict:** `shell-view.ts`, `chrome-parts.ts` and `shell-model.ts`
are B2's, so B3 hands its deletions of `BacklogModel` and `BacklogChild` to the B2 integrator, or B3 runs after B2.

**B4 — thread list and composer data seams (findings 9, 10, 11).** Files: `views/thread-list-component.ts`,
`views/thread-list-helpers.ts`, `views/mention-rows.ts`, `views/meter-line-component.ts`,
`packages/runtime-contracts/src/mention-tokens.ts` (or a new `mention-sources.ts`, not `ui.ts`, so W0 stays the only
writer of `ui.ts`), `plugins/inbox/src/ui/row-badge.ts`, `plugins/usage/src/usage-contracts.ts`
(`threads.stats`), and the `MentionSource` contributions in `plugins/{tools-core,threads,agent-loop,backlog,skills}/src/plugin.ts`.
The thread-list sort, filter and head are not touched (lead).

**B5 — configurability and the author kit (findings 13, 14, 16).** Files: `packages/docklayout/src/ui/view.ts` (slot
budget only), `packages/docklayout/src/ui/body.ts` (an `overflowAfter` on slot registration; coordinate with W0, which
also touches `body.ts`, by landing B5 after W0), `packages/runtime/src/web-builtin.ts` (`web.slots`, `web.regions`),
`apps/web/src/web/shell/regions.ts` (`makeRegion` filter only), `packages/web-plugin/src/{states,icons}.ts` and
`package.json`, new `packages/web-plugin/test/*.test.ts`, `apps/web/src/web/ui/parts.ts` and `icons.ts` (re-export from
web-plugin).

Follow-ups after the helpers land: WebMCP (#7), reviews card (#18), remind (#17), the dock items (E2) and the
context and plan items (#19) all touch `thread-panel-part.ts`, `chrome.ts` or `shell-model.ts`. Run them as one batch
once helpers (a) and (b) and B2 have landed.

## 4. Not checked

1. **The TUI.** The owner's request names the UI and golden rule 1 also covers TUI regions, but this audit read no
   `apps/tui` code.
2. **Runtime behaviour.** No browser run, no scratch instance. Finding 4 (Settings sections shown while their plugin
   is off) is read from the code and needs a `verify-notrecode` run.
3. **Each island's own presentation state and URL use** (writing-plugins rules 7 and 8): only the registry and shell
   level were checked.
4. **`apps/web/src/web/{login,pair,replay,gallery}`:** these are separate page roots, not plugin UI.
5. **Performance:** the bundle effect of moving islands. The plugin-island loader table is already lazy
   (`plugin-contributions.ts:21`), so a move should not grow the entry chunk; `test/bundle-budget.test.ts` decides.
6. **Plan rows:** nothing was filed in `plans/14-gap-audit.md`, because this agent's only output is this file. The
   lead should file the findings (or extend the folded plugin UI rows) and decide on the two contract additions (W0),
   which are `L`-sized contract changes.
