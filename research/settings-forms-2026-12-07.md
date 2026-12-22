# How should the five settings screens the owner called HORRIBLE work instead? (r85, 2026-12-07)

The owner flagged five settings screens (brief r85-forms). Phase 1, no code: each need was written as a neutral product
description (no notrecode names, labels or screenshots) and asked of a fresh DeepSeek 4.1 Flash seat, then each screen was
replicated against the products that already solve it. Sources marked _(recall)_ were not reopened for this note (golden
rule 19). Nothing here is decided; the owner picks, a chosen design becomes the plan row and VISION lines below.

## What is wrong (reproduced, private to this note)

| Screen                | What it is today                                                                                                           | Where it lives                                          |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Budgets               | The list is good (card, bar, %). "New budget" is one form, four fields per comment but 15 fields in the schema             | `plugins/budgets/src/ui/budgets.ts`                     |
| WebMCP › Surface      | "Core" and "Flat clients" are bare Add-token inputs, defaults hidden behind defaults                                       | `plugins/mcp/src/surface.ts`, mcp settings              |
| Layout › Page regions | A record keyed by region id (`statusbar.items`) with Hidden / Order / Shown raw-id lists                                   | `web.regions`, `apps/web/src/web/shell/status-items.ts` |
| Improve               | Proposals as TEST / PLUGIN-FIX cards, hits, raw repeated error text, BEFORE/AFTER, Apply opens a "carries no patch" dialog | `plugins/self-improve/src/ui/improve.ts`                |
| All sections          | The question: should each section list its "panel contributions" with a button to open them                                | `plugins/config/src/ui/settings-sections-part.ts`      |

The owner's words: HORRIBLE / bad UX; "no idea what to do with these results"; "no weird dialog".

## Round 1, neutral need (Flash, our version not shown)

The five descriptions are in `.tmp/asks2/*.md` (scratch, not committed); each answer is kept verbatim below. The first
run (`.tmp/answers/`) truncated every seat at the 8000-token output cap (2700–7700 reasoning tokens before any text);
the second run told the seat to answer directly and show its work nowhere. What it dropped by rushing is noted per seat.

### Budgets, Flash

```
1) Best products/patterns to adapt
- Vercel Spend Management — closest simple model: budget amount, project/team scope, usage vs budget, projected spend, notification thresholds.
- OpenAI Usage limits — good at “monthly budget + project scope + notification threshold,” familiar to agent users.
- AWS Budgets — stronger threshold/projection model, but too complex. Copy its projection and alert semantics, not its wizard.

2) Screen patterns to copy/skip
Vercel
- Regions: usage summary first; budget/limit list second; “Add budget” action. Detail shows current spend, budget, progress bar, percent, projected end-of-period.
- Add flow: scope (team/project), amount, period, notification threshold(s). Defaults: current scope, monthly, sensible amount, 75%/100% warnings.
- Phone: stacked cards; progress bar full width; projection as text.
- Copy: scope-first, major currency units, threshold presets, projection beside usage. Skip: anything showing raw cents/micros or too many alert channels.
OpenAI
- Regions: org/project usage summary, monthly budget, notification threshold, project picker. Current usage as dollar amount/bar; “projected” is less prominent than Vercel.
- Add: project, monthly budget, email/notification threshold. Defaults: current project/org, monthly, one threshold.
- Copy: one obvious amount + one obvious threshold; project scope as a picker, not an ID. Skip: ambiguous hard-stop wording.
AWS Budgets
- Regions: budget list; create wizard; alert thresholds; chart with actual and forecast.
- Add wizard: budget type (cost/usage), period, amount, scope/filters, alert thresholds.
- Copy: forecast/projection and “warn/stop at %” framing. Skip: multi-step wizard, service filters, raw account fields, fraction thresholds.

3) Usual good way, step by step
1. Start with the list, not a form. Empty state: “No limits yet — agents can spend without a cap.” One primary button: “Add limit.” Offer a recommended default: monthly money limit for whole installation.
2. Add in one short sheet, 3 choices: What to limit — money / tokens / model calls / run time / subscription quota share or used quota. Scope — whole installation or project. Limit — amount + period. Then thresholds.
3. Defaults: monthly; whole installation; warn 75%, stop 100%; recent project if opened from a project; placeholder/example amount based on last period, not an empty red field.
4. Fields, not internals: “Monthly spend limit” with $ prefix; tokens as “tokens”; calls as “model calls”; time as “hours”; quota as “% of quota” or “used quota.” Show units and period next to the value.
5. Thresholds: two simple inputs/sliders: “Warn me at 75%” and “Stop jobs at 100%.” Preview: “At $100, warn at $75, stop at $100.”
6. Validation inline, under the field, after blur/submit. No red borders before typing. Cross-field errors summarized near Save.
7. Usage display: spent/used vs limit, progress bar, percent, remaining, and “Projected ≈ $84 by Jul 31.” For quota: “Used 32 of 100 calls” and share. Keep projection as text on phone.
8. Edit vs recreate: edit amount/thresholds inline. Changing measurement or scope should create a new limit or clearly reset history.
9. Phone: one column, bottom sheet, sticky Save, large controls, no side-by-side charts.

4) One idea we would not think of
Before saving, simulate the limit against the last 30 days: “This would have warned 3 times and stopped 1 job.” Then offer a one-time “run one job past the stop limit” grace action when a job is stopped. That makes the abstract limit tangible and reduces fear of choosing the wrong number.
```

Dropped by rushing: the per-product measurements (row heights, type sizes) and the phone anatomy beyond "stacked cards".

### Token lists (Core, Flat clients), Flash

```
1. Best products to study: GitHub issue assignees/labels, Linear labels/assignees, and VS Code’s settings array editor (for e.g. file associations/excluded folders). GitHub/Linear are best for “pick from known set + type to filter + chips.” VS Code is useful for free-typed list values and validation, but its bare “Add Item” list is the thing to improve, not copy.

2. What each looks like:
GitHub issue labels/assignees
- Control: a single combobox input that turns selections into chips.
- Hint: “Add labels” / “Assign people”; suggestions open on focus.
- Known values: grouped/filtered list with names, colors/avatars, and usually descriptions or metadata. Selected values are checked/disabled.
- Invalid values: usually cannot be created here; typing that matches nothing shows “No results.” Copy that: don’t silently accept junk.
- Remove: chip ×, or Backspace in empty input to remove the last chip.
- Keyboard: arrows move, Enter selects, Esc closes, Tab reaches chip remove buttons.
- Phone: full-width suggestion sheet/list, large rows, chips wrap.
- Copy: searchable known values, clear chips, keyboard-first combobox. Skip: hiding explanations behind visual metadata only.
Linear labels/assignees
- Control: compact combobox + chips, often opened by a shortcut.
- Hint: “Add label…” with suggestions immediately visible.
- Known values: fast fuzzy search, grouped, “Create new” only when appropriate.
- Invalid values: no match is explicit; creating is a deliberate separate action.
- Remove: × on chip, Backspace on empty input.
- Keyboard: excellent arrow/Enter/Esc/Backspace behavior.
- Phone: bottom-sheet-like picker with large tap targets.
- Copy: speed and clarity; separate “choose existing” from “create custom.” Skip: too much density for a settings screen.
VS Code settings array editor
- Control: “Add Item” button plus text field per item.
- Hint: setting description above; often no per-item help.
- Known values: often none, or a dropdown if enum. For free-typed patterns it accepts text and validates later.
- Invalid values: inline error/warning or ignored value, depending on setting.
- Remove: small trash/remove icon per row.
- Keyboard: usable but clunky; many Tab stops.
- Phone: not a model.
- Copy: per-item validation and descriptions. Skip: bare rows with no token model or suggestions.

For your screen, use a combobox-token control for both lists, with plain-language hints: “Core entries appear first. Choose a known client or type a capability pattern like tools.*.” Suggestions should show known clients/namespaces, plus “Use tools.* as a pattern” when typed text isn’t known. Invalid syntax gets a red chip + inline message and is not saved. Remove via × and Backspace. Undo toast after instant save.

3. Usual good step-by-step:
- Put a one-sentence explanation above each list: what it changes.
- Use a labeled combobox with placeholder “Add client or pattern…”
- On focus, show grouped known values with descriptions/examples.
- Allow free typing only with an explicit “Use as pattern” affordance.
- Validate syntax inline before saving; distinguish “known client,” “custom pattern,” and “invalid.”
- Render saved values as chips with visible × and type indicator.
- Support arrows/Enter/Esc, Backspace removal, and Tab to chip remove buttons.
- On phone, use a large suggestion list/sheet and wrapping chips.
- Save instantly, show undo/revert, and never persist invalid entries.
- Add a small live preview sentence: “For claude-code, tools.* will appear first.”

4. Idea you might not think of: show a live consequence preview beside the lists—e.g. “Core tools for everyone: …” and “Flat clients see all tools: …”—updating as tokens change. It turns abstract identifiers into the visible outcome, which is usually the missing explanation.
```

Dropped by rushing: Linear's own settings-screen chips (as opposed to its issue label picker) and the empty state.

### Layout › Page regions, Flash

```
1. Best products: Android Quick Settings edit, iOS Control Center customization, Windows 11 Quick Settings/taskbar tray settings, and VS Code Activity Bar/Status Bar context menus. They match because they place named, icon-bearing items into fixed surfaces, support show/hide and ordering, and mostly show a live preview. Android/iOS are the strongest touch patterns; Windows is good for toggles; VS Code is the closest desktop/plugin analogue.

2. What each looks like / copy / skip

| Product | Screen & hierarchy | Row anatomy | Hidden vs shown | Drag / keyboard / phone | Copy / skip |
| Android Quick Settings | Active tile grid at top; “drag to add” available list below. Fixed region = Quick Settings. | Icon, label, drag handle. Large touch targets. | Active vs available. Drag out to hide; drag in to show. | Drag to reorder; long-press drag. No good keyboard story. Phone-native scrolling. | Copy active/available split, live preview, large targets. Skip drag-only; add Move up/down and Remove buttons. |
| iOS Control Center | “Included” list and “More Controls” list; edit mode also allows direct drag. | Icon, name, plus/minus. | Explicit Included/More Controls, not just a hidden list. | Plus/minus buttons are the non-drag path; drag reorders. Phone-native. | Copy explicit Included/More Controls and plus/minus. Skip tiny red-minus-only removal and settings far from preview. |
| Windows 11 Quick Settings / taskbar tray | Edit mode on the surface itself; toggles in taskbar/tray settings for visibility. | Icon, name, pin/unpin or toggle, drag handle. | Pin/unpin or toggle; hidden items remain available. | Drag reorder in edit mode; toggles are keyboard/touch friendly. Settings can get buried. | Copy direct “Edit” mode, toggles, pin/unpin. Skip deep settings pages and OS jargon. |
| VS Code Activity Bar / Status Bar | Context menus on items; Activity Bar drag reorder; status bar item menus. | Icon, human label, checkmark/hide action, drag handle in customize mode. | Hide/show via context menu; order via drag or commands. | Keyboard via command palette/context menu; drag for mouse. Phone irrelevant. | Copy compact icon+name context actions and command-palette equivalents. Skip raw IDs, per-plugin sprawl, hidden-only menus. |

Recommended synthesis: use region tabs/accordions, not a technical-ID form. Each region shows two zones: Shown in this region and Available items. Rows: icon, human name, plugin name as secondary text, visibility toggle/move buttons, optional drag handle. Never show host-monitor.cpu as primary text.

3. Usual good way, step by step:
- Build an item registry: stable internal id, human name, icon, plugin/source, default region.
- Model each region as an ordered list of visible item ids plus a hidden/available set—not three raw token lists.
- Show a live mini-preview or at least region names in human language (“Status bar”, “Top bar”).
- Use two zones per region: Shown and Available. Add/remove with buttons; reorder with drag and Move up/down.
- Keyboard: focus row, Space toggles visibility, Alt+↑/↓ moves, “Move to region…” opens a picker.
- Touch: row buttons plus optional drag; no drag-only actions.
- Save instantly with optimistic updates and an Undo toast; coalesce rapid moves into one undo step.
- Phone at 390 px: one column, region selector, sticky Undo, no horizontal token lists.
- Add search when items exceed ~12; show empty states and “reset region”.

4. One idea we would not think of: add a command-palette placement flow: “Move CPU gauge to status bar before sync indicator” with fuzzy search, so keyboard users never enter the settings screen at all.
```

Dropped by rushing: nothing structural; the table lost its measurements.

### Improve, Flash

```
1. Best products: Sentry Issues, GitHub Dependabot alerts, and GitHub code scanning/CodeQL alerts (Renovate is a close dep-bot variant). They work because each auto-detects problems, aggregates repeats, shows evidence, and has a recognizable primary action plus a reason-based dismissal.

2. Row patterns to copy
- Sentry: Title = error type + culprit. Severity/priority. Count/users. Evidence = representative stack/error, 3–5 lines, expandable. Primary = assign/create issue/resolve. Secondary = ignore/archive with reason and optional “until.” After acting, row changes state and links to issue/owner. Duplicates merged by fingerprint/group. Copy: fingerprinting, count, representative evidence, ignore reasons. Skip: giant stacks, too many equal buttons.
- Dependabot alert: Title = package + advisory. Severity. Count usually 1. Evidence = manifest path, vulnerable range, fixed version, advisory link. Primary = “Create security update/Open PR.” Secondary = “Dismiss alert” with reason select. After acting, PR opens and alert links to it. Duplicates merged by package + advisory across manifests. Copy: severity, fixed version, one obvious action, dismissal taxonomy. Skip: vague “review” actions.
- Code scanning: Title = rule + file/path. Severity. Count = occurrences. Evidence = code snippet/line, rule description, fix preview. Primary = “Generate fix” / start agent. Secondary = dismiss with reasons like false positive, used in tests, won’t fix. After acting, fix PR/thread opens. Duplicates merged by rule + fingerprint/location. Copy: file/line context, rule name, Autofix action, dismissal reasons. Skip: annotation overload.

Your row: Title = proposed change, not raw error. Severity from impact/hit count. Count = hits. Evidence = repeated error text (3–5 lines), before/after command line, plugin/thread tags; expandable full log. Primary = Start agent thread with the finding JSON, evidence, proposed fix, and acceptance criteria attached. Secondary = Dismiss inline: reason chips (“not real,” “fixed elsewhere,” “won’t fix,” “duplicate”) + optional note. After acting: row becomes “Agent thread started” and links to it. Nothing is applied directly. Merge near-duplicates by fingerprint = error signature + command + plugin; show one representative + count + “show all occurrences.” Avoid modals: expand inline or use a popover.

3. Usual way to make this good
Define stable finding fingerprints. Write a fixed agent-task template with evidence + proposed change + acceptance test. Merge duplicates before rendering. Make the primary action the only emphasized action. Put dismissal behind inline reason chips. Support keyboard: arrow/row focus, Enter = start thread, D = dismiss. Make rows responsive; evidence truncates. Show empty/acted/dismissed states clearly. Instrument which findings become threads vs dismissals, and use dismissal reasons to suppress future repeats.

4. Idea we would not think of: Make the agent’s first task “prove it”: require it to convert the finding’s evidence into a failing regression test or reproducible command before editing. If it cannot reproduce, the thread closes as “not reproducible” and the finding is suppressed. That turns evidence into verification, not just context.
```

Dropped by rushing: "act on all" (bulk) and how a settled row reads after a few weeks.

### Settings sections and their panels, Flash

```
1. VS Code, JetBrains IDEs, Grafana, Obsidian.
VS Code is best for plugin-contributed settings/views and command discoverability. JetBrains is best for docked tool windows and context-aware actions. Grafana shows the clean “configure X → Explore X” deep link with context preselected. Obsidian is a good plugin-disable resilience model. They separate configuration from live data, pass context explicitly, and avoid dead ends.

2. What they show: mostly nothing, or a small link/button; rarely a preview; almost never an embedded live view. Grafana’s data-source settings has an “Explore” button that opens Explore with that source selected. VS Code uses settings links/commands; JetBrains links to tool windows/actions; Obsidian relies more on commands.
Copy: sparse “Related views” actions, context-aware availability, command-palette discoverability, focus return.
Skip: embedded live panels inside settings, auto-opening views, disabled dead buttons, per-plugin clutter.
Desktop: button opens or focuses the panel in the workbench, passes context/filter, avoids duplicate panels. Keep settings dialog/window open or docked unless user closes it.
Phone: button navigates to a full-screen panel/sheet; Back returns to the same settings section and focus.
Sections with no panel show nothing. Sections with two show two buttons or one button + overflow. If plugin disabled or context missing, hide the action—no dead end.

3. Usual good pattern, step by step:
1. Inventory settings sections and panels; give each stable IDs.
2. Define contributions: section ID → panel ID, label, required context, optional params.
3. Resolve availability: plugin enabled + context exists. Hide if impossible; don’t show a broken button.
4. Add a compact “Related views” row: 0–2 buttons, overflow for more; no live embed by default.
5. Define open behavior: desktop open/focus dock/tab/float; phone full-screen route; preserve return focus/context.
6. Handle plugin disabled, empty/loading/error, no-context, and duplicate-open cases.
7. Test keyboard-only and phone-first; instrument opens and dead-end attempts.

4. Idea not obvious: add reverse links and impact preview. Panels show “affected by these settings”; settings controls show “used by N views.” Changing a setting can preview its effect in the linked panel with a diff and undo, or “pin” that panel to the setting as a context-bound saved view.
```

Dropped by rushing: no measurements; the phone "Back returns to the same section" is the part worth keeping.

## Round 2, with our default

To run after the owner picks a direction: send our default per screen and ask each seat what it would change, and what in
its own answer it now drops (ask-rephrased §4). Not run in this round: the owner must see the default first.

## References studied

| Product                                              | What it does, with a source                                                                                                                                                                                                                                                                                                                      | Used for                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| Vercel Spend Management                              | Budgets per project/product/org; notifications at 50/75/100 %; pause at the budget ([changelog](https://vercel.com/changelog/set-budgets-for-projects-and-products-in-spend-management), [docs](https://vercel.com/docs/spend-management), [blog](https://vercel.com/blog/introducing-spend-management-realtime-usage-alerts-sms-notifications)) | Budgets                                       |
| OpenAI API platform                                  | Project › Limits: monthly spend limit + alert when spend reaches a value ([help](https://help.openai.com/en/articles/9186755-managing-projects-in-the-api-platform))                                                                                                                                                                             | Budgets                                       |
| AWS Budgets                                          | One create-budget page: period, amount, optional filters, alert threshold as absolute or % of budget, actual or forecasted, then an optional action ([docs](https://docs.aws.amazon.com/cost-management/latest/userguide/create-cost-budget.html))                                                                                               | Budgets                                       |
| GitHub Labels/Members, Linear labels                 | Combobox of chips: type to filter, Enter adds, × or Backspace removes _(recall)_                                                                                                                                                                                                                                                                 | Token lists                                   |
| VS Code settings arrays                              | `Add Item` row per value, inline validation on the row, per-setting description _(recall)_                                                                                                                                                                                                                                                       | Token lists                                   |
| iOS Control Center edit, Android Quick settings edit | Included / More Controls with +/−, drag to reorder, drag out to hide _(recall)_                                                                                                                                                                                                                                                                  | Regions                                       |
| macOS menu bar                                       | ⌘-drag reorders; the system settings list of menu bar items; third-party control bars list every menu extra with a checkbox _(recall)_                                                                                                                                                                                                           | Regions                                       |
| VS Code status bar menu                              | One checked row per item; drag reorders the items _(recall)_                                                                                                                                                                                                                                                                                     | Regions (already copied in `status-items.ts`) |
| Sentry Issues                                        | Grouped by fingerprint, a count, one representative event, Resolve / Archive until… with a reason _(recall)_                                                                                                                                                                                                                                     | Improve                                       |
| Dependabot alerts                                    | One alert per package + advisory, severity, "Create security update", "Dismiss alert" with a reason list ([docs](https://docs.github.com/en/code-security/how-tos/manage-security-alerts/manage-dependabot-alerts/view-dependabot-alerts))                                                                                                       | Improve                                       |
| Linear Triage                                        | A decision queue: accept (1), decline (2), duplicate (3), snooze (H) ([docs](https://linear.app/docs/triage))                                                                                                                                                                                                                                    | Improve                                       |
| Grafana data source                                  | "Explore" next to the source's settings, opening it with the source preselected _(recall)_                                                                                                                                                                                                                                                       | Section ↔ panel                               |
| VS Code                                              | Settings rows open their own view or command; extensions contribute both _(recall)_                                                                                                                                                                                                                                                              | Section ↔ panel                               |

## Element → best product → today → verdict

| Element                         | Best at it                                | notrecode today                                       | Verdict                                                                                                                                                                           |
| ------------------------------- | ----------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Budget add/edit                 | OpenAI (two fields), Vercel (scope first) | four visible fields, 15 in the schema                 | copy: three questions (what, scope, how much + how often), every other field derived or hidden                                                                                    |
| Money and tokens as typed       | Vercel, OpenAI                            | "$5.20 of $5.00", tokens formatted, cost never micros | copy: units chosen by the metric, never a raw unit, a `$` prefix, tabular                                                                                                         |
| Thresholds                      | Vercel 50/75/100, AWS absolute or %       | alert 80 % / pause 100 % defaults                     | copy: "Warn me at 80 %" + "Stop jobs at 100 %", one sentence showing both amounts                                                                                                 |
| Validation                      | Linear (inline, on blur)                  | a sentence above the form, red borders at open        | copy: never red before anyone typed; one line under the field that failed, the rest disabled                                                                                      |
| Project / account pickers       | AWS filters, Vercel project picker        | free text `subject`, `account`                        | copy: a picker of the projects and accounts the app knows; typing only for an unknown id                                                                                          |
| Current usage and projection    | Vercel, AWS forecasted                    | "42,000 of 100,000 tokens today - forecast 99,932"    | copy: the sentence kept, the projection shown as "on track" / "over" against the forecast                                                                                         |
| Simulation before saving        | none of them (idea from the seat)         | none                                                  | try later: "would have warned 3 times last month"                                                                                                                                 |
| Token list (Core, Flat clients) | GitHub labels, Linear labels              | bare Add… input                                       | copy: combobox of chips over the known set, "Use as pattern" as its own row, inline invalid state                                                                                 |
| What the list does              | none, the weak spot everywhere            | the section name only                                 | build: one live sentence per list ("For Claude Code and 2 others, every tool is listed" / "…listed first")                                                                        |
| Region editors                  | iOS/Android quick-settings edit           | record keyed by region id, three id lists             | copy: one card per region, two zones (Shown / Available) with icon + name + plugin                                                                                                |
| Drag and keyboard               | iOS +/−, Android long-press               | drag on the status bar only                           | copy: drag with a handle, plus ⌥↑/⌥↓ and Space, so the form is keyboard-usable                                                                                                    |
| Unknown items                   | none                                      | raw `plugin.item` id shows                            | build: a plugin that contributed an item but is not loaded stays listed under "From a plugin that is not loaded", with its id, never dropped silently (explicit opt-in to remove) |
| Improve rows                    | Sentry, Dependabot, Linear triage         | TEST / PLUGIN-FIX card + Apply/Dismiss                | copy: title = the proposed change, severity from hits, one example + "3 hits", everything else behind a disclosure                                                                |
| Act on a finding                | Dependabot "Create security update"       | Apply opens a "carries no patch" dialog               | copy: "Fix with an agent" starts a thread with the finding as its task, no dialog                                                                                                 |
| Dismiss with a reason           | Dependabot, Sentry                        | a reason text field in a dialog                       | copy: 4 reason chips + optional note, inline, undo toast                                                                                                                          |
| Sections and their panels       | Grafana "Explore"                         | nothing                                               | copy, small: up to 2 "Open …" buttons from declared panel kinds, hidden when unavailable                                                                                          |

## One design per screen

### 1. Budgets

Regions, top to bottom: the heading and the section description; a `New budget` button; the list of budget cards (as
today: name, scope, percentage chip, bar, the usage sentence, Remove); then the plugin's on/off switch (today's
"Budgets enabled" block, kept below the list).

Adding opens one card at the end of the list, in place, with three rows and nothing else:

1. **What to limit**: a segmented control Money · Tokens · Model calls · Run time · Subscription quota. Each choice owns
   the next field's unit: `$` prefix with a dollar amount for Money (a typed `$5` becomes 5 000 000 micro-dollars, shown
   back as `$5.00`), a plain integer for Tokens and Calls, `minutes` for Run time, and `%` for quota plus an account
   picker (the accounts `ai-accounts` knows) and a quota window picker (Session / Weekly / All).
2. **Scope**: a two-item segmented control `All projects` · `One project`; choosing the second shows a project picker
   (a searchable menu of the projects in recent threads), never a free-text id. A quota budget is always installation-wide.
3. **How much, how often**: amount, then the window (`per day` · `per week` · `per month` · `per run` · `rolling 24 h` ·
   `total`), each written as a sentence: `Spend at most $25 per day`.

Below them, one sentence built from the draft: `At $25 a day, warn me at $20 and stop jobs at $25.` The two
percentages are editable by clicking their numbers (80 % and 100 % by default); everything else is derived. The Save
button reads `Pin` until the draft is valid; a field that fails the contract gets one line under it
(`A run budget counts per run: choose Run time with a per-run window`), never a red border before anyone typed, never a
summary above the form. Escape cancels and the card disappears.

On a phone: the same card, one field per row, the browser's number keypad for amounts, Save in the card footer.

Edit reopens the same card with the budget's values; changing What or Scope changes the budget's id, so the form says
`Save as a new budget` instead of overwriting its history.

### 2. WebMCP › Surface (Core, Flat clients)

Each list becomes a labelled combobox of chips over the clients and capability namespaces the installation exposes:

1. `Core`, with the row hint `Every tool listed first` (one short line, not helper prose), the chips in their order, and
   an input `Add a tool or pattern…`. Focus lists known operations and namespaces grouped (`Threads`, `MCP`, …) with
   their one-line description; typing filters. Unknown text shows one row `Use "tools.*" as a pattern`; invalid patterns
   (no match) show their refusal inline in the input, never as a chip.
2. `Flat clients`, hint `These clients get every tool`. Known clients come with their name and a one-line reason
   (`Claude Code — reads tools itself`); free typing is allowed because a new client may not be known yet.

Under the two lists, one live sentence each, computed by the already-exposed `tools.surface` query with the draft as
`surface`: `For Claude Code and 2 others, every tool is listed` and, when the surface would defer, `Everyone else: 12
core tools first, the rest by search`. That sentence is the explanation the box never had. Dismissing a chip removes it
immediately (undo toast, as other settings); Backspace in an empty input removes the last chip; every chip's × is a 44 px
target on a phone.

### 3. Layout › Page regions

One card per region, titled by what a person sees, with its technical id on the card's second line only (`Status bar ·
statusbar.items`): Status bar, Top bar, Title bar, Side rail, Thread footer. Each card has two zones:

1. `Shown`, in order: an icon, the item's title, its plugin's name muted on the same line, a drag handle, a `Hide` button,
   and an overflow (`Move up`, `Move down`, `Move to Status bar…`, `Reset this region`).
2. `Available`, not in this region: the same row with an `Add` button; items contributed by a plugin that is not loaded
   sit last under `From a plugin that is not loaded`, with the plugin's name instead of a glyph, so a preference is
   never silently lost and nothing writes a dead id.

The item registry exists already: slots declare `title`, `icon` and `rank` (`plugins/host-monitor/src/ui-metadata.ts`),
so the card reads them from the slot registry rather than from the region value. The region value stays exactly what it
is (`order`, `shown`, `hidden` per region id); the card is a derived view of it, and the status bar's existing drag and
menu (borrowed from VS Code, `status-items.ts`) keep working: a drop is `page.status.move`, a hide is `page.status.hide`,
and the card's buttons issue the same commands. Keyboard: Space hides or adds, ⌥↑/⌥↓ move, Enter on a handle starts a
keyboard move mode. Save is instant; one Undo toast per gesture (rapid moves coalesce).

### 4. Improve

The section keeps one button, `Run review`, and the page becomes a list of findings, one row each:

1. **Title**: the proposed change (`Add a regression test for shell.run failing with ToolFailed`). The target becomes a
   quiet glyph + word (test, plugin fix, docs), never TEST.
2. **Meta line**: `3 hits · 1 thread · rules`, tabular numbers, muted.
3. **One example**: the worst-quoted error in quotes, cut to two lines, followed by `2 more` behind a disclosure that
   shows the rest, the event ids and the BEFORE/AFTER commands. Evidence is data; it is shown on request only.
4. **One primary action**: `Fix with an agent`, on every finding. It creates a thread (`threads.create`) whose first
   message quotes the finding verbatim (proposal id, target, the example and the count, the evidence ids, the BEFORE/AFTER
   commands) and asks for the change plus the proof. No dialog: the row turns into `Thread started · Open` and stays.
5. **One secondary action**: `Dismiss`. It opens a small menu on the row — `Not a real problem`, `Fixed elsewhere`,
   `Won't fix`, `Duplicate`, each with an optional note — writing `improve.dismiss` with that reason. Rows removed this way
   stop reappearing (the plugin already refuses a second open proposal per key) and an Undo toast restores.

`Apply` (the write path) stays, but only on a finding that carries a patch: its button reads `Apply this patch` and asks
nothing, writing through `improve.apply` with `confirm: true` from the person's own click; the row then reads `Patch
written` with the changed files. A finding without a patch simply has no Apply button, which is what the dialog was saying
the hard way. Duplicates merge by key (already one open proposal per signal key) with the hit count and one example; the
other samples live behind the disclosure. On a phone the primary is a full-width button under the meta line; dismissal
reasons become a sheet.

### 5. Panel contributions in a settings section

Skip the general case, take the small version, because the references (Grafana, VS Code, JetBrains) show one link at
most and never an embedded live view:

1. A plugin declares the panels that belong to a settings section as data, next to its operations
   (`settingsPanels: [{ section: 'budgets', kind: 'usage', title: 'Usage' }]`), the same shape slots already use.
2. A section that has one drawn shows one quiet link row at its end: `Open Usage`; two show both; none shows nothing.
   A panel that cannot open where it is (thread-scoped, no thread) is hidden, never disabled.
3. Desktop opens or focuses the panel in the workbench next to the settings dialog; phone opens it full screen and Back
   returns to the same section, focus on the link that opened it. The settings dialog stays open.
4. Not a button per contribution by default: a section listing five panels is per-plugin clutter, which all four
   references avoid.

## Plan row (owner to confirm)

| #    | Change                                                                                                                                                                                                                                                                                                                                                                                                         | Screens                                                                 | Refs                                                                                                                  | Status       |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------ |
| P-43 | Settings forms round: rewrite Budgets' add form (three questions, derived fields, inline validation), Core/Flat clients as labelled chip sets with a live effect sentence, Page regions as one card per named region with Shown/Available, Improve as a finding list whose primary is "Fix with an agent" and whose secondary dismisses with a reason, and one "Open …" link per section that declares a panel | Budgets, WebMCP › Surface, Layout › Page regions, Improve, all sections | Vercel, OpenAI, AWS, GitHub and Linear labels, iOS/Android quick settings, Sentry, Dependabot, Linear triage, Grafana | OPEN (owner) |

## VISION lines (for the lead to commit, `settings` section)

```
31. ◐ Budgets read as three questions — what to limit, where, and how much per how often — with warn and stop shown as one sentence and a validation line under the field that failed, never red before I type or a block of text above the form. missing: the pickers (project, account, quota window) and the "would have warned N times" simulation.
32. ◐ The tool-surface lists (which tools are always listed, which clients get every tool) are chip pickers over what the installation knows, with "use as pattern" for free typing, and one sentence under each saying what it does for a client. missing: the live effect sentence computed by tools.surface.
33. ◐ Layout › Page regions shows one card per named region with the items' own icons and names in two zones, Shown and Available, that I drag, move with keys or toggle, instead of lists of raw ids; an item whose plugin is not loaded stays visible and says so. missing: the registry-driven card, the keyboard move mode, and the command-palette "Move … to …".
34. ◐ Improve results are findings, not verdicts: each opens with what to change, one example and its hit count, a single "Fix with an agent" that starts a thread carrying the evidence, and "Dismiss" with a reason — no dialog that says nothing changes. A patch-carrying finding also offers "Apply this patch". missing: starting the thread from the row, the inline reason menu, and the patch-only Apply.
35. ◐ A settings section that declares panels ends with one "Open …" link (none when a panel cannot open here), opening or focusing the panel beside the settings on desktop and full screen on a phone, with Back returning to the same section. missing: the declaration, the availability rule and the phone route.
```

## What none of them do that notrecode needs

1. Nothing in the references can tell which client actually connected with what surface; ours can (`tools.surface` with
   `client`), which is why the flat-clients list gets a live sentence.
2. Nothing in the references has plugin-contributed items whose plugin can be unloaded; that state is ours alone.
3. A finding that becomes work in the same app (a thread) has no reference; Dependabot is the closest (a PR appears and
   the row links to it), and we copy that shape.

## Item 5, the section's `Open …` link (built 2026-12-08, `settings-panels.ts`)

DECIDED (this note's design, amended for what the shell can read): a settings section ends with one `Open <view> →` row
for a view its plugin declares, read from the panel kinds the layout registered (`ui.contributions`), never a list in the
shell. A view the section could not open (one opened on a param a settings page cannot name) is left out, so the row is
never a refusal; the shell's own pages and a launcher declare none. Desktop opens it in the settings' group (beside the
settings, staying in view); a phone has no room beside the settings, so it draws the row disabled and says it opens on a
wider screen. A search keeps the row of the section it was opened from, since the results are no section of their own.
One thing differs from the description above: a function prop on the section list blanked the Settings panel (a child's
Model is hashed from its props and events, and an unknown field was dropped), so the row's plugin travels in
`SettingsSectionsFacts.asked` (the "message + tag" pair a Scene runs) and the list's own model keeps it. Captures: `apps/web/artifacts/improve-r85/settings-open-{desktop,phone}.png`.

## Open for the owner

1. Budgets: keep the three-question form, or keep the four visible fields and only fix labels and validation?
2. Improve: does `Apply this patch` stay for patch-carrying findings, or does every finding go through a thread?
3. Sections: the one "Open …" link per declaring section (recommended), or no links at all.
