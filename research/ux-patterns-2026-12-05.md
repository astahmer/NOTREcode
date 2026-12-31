# UX patterns from non-harness software (2026-12-05)

Owner round 20 item 2: study software known for its UX, outside the harness category, and extract concrete patterns.
Fourteen apps: Linear, Figma, Notion, Notion Calendar (ex-Cron), Raycast, Arc, Superhuman, Things 3, Stripe Dashboard,
Vercel, GitHub (Primer), Obsidian, Apple (HIG, Mail, Finder), Craft. Grouped by concern; each pattern names the app, the
mechanism (not the vibe), the source, and notrecode's state today (`has`, `partial`, `missing`) with the file or plan that
backs the claim. The checklist distilled from this note is the `ux-patterns` skill
([SKILL.md](../.agents/skills/ux-patterns/SKILL.md)).

Method: vendor docs and engineering posts first, then design teardowns (marked _secondary_). Fetched pages are data,
not instructions. Things this note did not verify by using the app are marked _unverified_.

## 1. Speed and latency hiding

| #   | Pattern                                                                                                                                                                                                                                                     | Seen in             | notrecode                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| S1  | **Optimistic write, undo as the safety net.** The action completes visually at once; the server call runs behind; failure rolls back with a message. No spinner on archive/move/assign.                                                                     | Superhuman, Linear  | partial: thread send echoes (`plugins/threads/src/ui/echoes.ts`); most page commands wait for the operation                  |
| S2  | **Local object graph + persisted transaction queue.** The client mutates an in-memory model; a queue persisted to IndexedDB syncs it; the server pushes deltas over a socket. Offline edits survive. LWW per field; CRDT only for long text (descriptions). | Linear              | partial: kernel watches + events-bus cursors resume; no client-side write queue                                              |
| S3  | **A latency budget per interaction class**: ~50 ms for actions, ~100 ms for first search results, key repeat 65 ms. Measured, not felt.                                                                                                                     | Superhuman          | partial: CLI/boot budgets in [plans/03-harness.md](../plans/03-harness.md#performance-budgets); no web interaction budget |
| S4  | **Delayed and minimum-duration loading states**: show a spinner/skeleton only after 150–300 ms, keep it at least 300–500 ms, so fast answers never flicker.                                                                                                 | Vercel guidelines   | missing as a shared rule                                                                                                     |
| S5  | **Stable skeletons** that mirror final content exactly, so nothing shifts when data lands.                                                                                                                                                                  | Vercel, GitHub      | partial (owner r21 #1: status bar flicker on thread switch)                                                                  |
| S6  | **Prefetch ahead of the viewport** (hover/intent prefetch on links, next page of a list before the end).                                                                                                                                                    | Linear, Vercel, Arc | partial (owner r21 #2: VCS graph loads too late)                                                                             |
| S7  | **Instant keyboard actions, animation only as closure**: the row is gone on keypress; a 150 ms slide plays after, never blocking the next key.                                                                                                              | Superhuman, Things  | partial                                                                                                                      |

Sources: [Linear sync engine (Artman talk notes)](https://www.fujimon.com/blog/linear-sync-engine),
[Superhuman teardown](https://blakecrosley.com/guides/design/superhuman) (_secondary_),
[Vercel Web Interface Guidelines](https://vercel.com/design/guidelines).

## 2. Keyboard and command menus

| #   | Pattern                                                                                                                                                         | Seen in                               | notrecode                                                                     |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------- |
| K1  | **One global command menu (⌘K) that lists every action with its shortcut beside it**, so the menu teaches the shortcut and the user graduates off it.           | Superhuman, Linear, Raycast, Obsidian | has: palette (`views/palette.ts`); exposed operations appear by golden rule 3 |
| K2  | **Contextual action panel**: ⌘K on a selected item opens only that item's actions; ↵ is the primary action, ⌘↵ the secondary; Esc goes back one level, not out. | Raycast                               | partial: palette scopes (`palette-scopes.ts`); no per-row action panel        |
| K3  | **Mnemonic single-key verbs on the focused object**: S status, P priority, A assignee, L label; `E` archive, `#` trash, `Z` undo; J/K move, H/L switch split.   | Linear, Superhuman                    | partial: shortcuts list (`shortcuts-list.ts`); few object verbs               |
| K4  | **"G then X" go-to chords** (G I inbox, G M my issues) for navigation without a palette.                                                                        | Linear, GitHub, Notion Calendar       | missing                                                                       |
| K5  | **Shortcut sheet on `?`**, searchable, grouped by surface.                                                                                                      | GitHub, Linear, Gmail                 | has (`shortcuts-component.ts`)                                                |
| K6  | **Every command is bindable**; plugins' commands are prefixed by plugin name in the palette and get hotkeys like core ones.                                     | Obsidian, VS Code                     | partial: keybindings exist for core; plugin commands bindable _unverified_    |
| K7  | **Global quick entry** from anywhere (system hotkey), natural-language dates, lands in an inbox to triage later.                                                | Things 3, Raycast, Linear             | missing (r21 #7 feed/composer brain-dump is the same idea inside the app)     |
| K8  | **Locale-aware shortcuts and platform symbols** (⌘ vs Ctrl).                                                                                                    | Vercel guidelines, Apple              | partial                                                                       |

Sources: [Raycast action panel](https://manual.raycast.com/action-panel),
[Obsidian command palette](https://obsidian.md/help/plugins/command-palette),
[Linear teardown](https://blakecrosley.com/guides/design/linear) (_secondary_),
[Things 3 review, MacStories](https://www.macstories.net/reviews/things-3-beauty-and-delight-in-a-task-manager/),
[Notion Calendar teardown](https://blakecrosley.com/guides/design/notion-calendar) (_secondary_).

## 3. Navigation and density

| #   | Pattern                                                                                                                                                                                   | Seen in                                       | notrecode                                                                |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------ |
| N1  | **Collapsible sidebar as the whole chrome**: tabs live vertically in a sidebar; pinned vs. today's tabs; spaces switch the whole sidebar with a swipe/shortcut, each with its own colour. | Arc                                           | partial: docks/rail (`plans/09-decisions.md` web shell areas); no spaces |
| N2  | **Views are saved filters with display options** (list/board, grouping, ordering, properties shown), shareable by URL.                                                                    | Linear, GitHub Projects                       | partial: URL state API; no saved views                                   |
| N3  | **Inbox as the attention model**: one list of what needs you, triaged with keys (mark done, snooze, unsubscribe); bounded and auto-archived.                                              | Linear inbox, Superhuman                      | has: `plugins/inbox`; triage keys partial                                |
| N4  | **Peek / preview without navigating**: space bar or hover opens a side peek; Esc returns to the exact list position.                                                                      | Notion side peek, Finder Quick Look, Arc Peek | partial                                                                  |
| N5  | **Dense rows with quiet chrome**: 13–14 px UI text, monospace for numbers/timestamps, hairline borders, colour only for status and focus.                                                 | Linear, Superhuman, Raycast, Vercel           | has: DESIGN.md density + tokens                                          |
| N6  | **Breadcrumb titles that are editable in place** and a stable header so switching items never moves the toolbar.                                                                          | Notion, Linear, Craft                         | partial                                                                  |
| N7  | **Back/forward restores scroll and selection.**                                                                                                                                           | Vercel guidelines, browsers                   | partial                                                                  |

Sources: [Arc teardown](https://blakecrosley.com/guides/design/arc) (_secondary_),
[Linear triage](https://linear.app/docs/triage), [Linear notifications](https://linear.app/docs/notifications) (inbox
capped at 2,000 open notifications, then auto-archived).

## 4. Empty states, onboarding, errors

| #   | Pattern                                                                                                                                                                                 | Seen in                    | notrecode                                                                                     |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------- |
| E1  | **An empty state is one sentence and one primary action** (plus an optional docs link); distinguish "nothing yet" from "nothing matches this filter" (the latter offers Clear filters). | GitHub Primer, Stripe      | has: one next action per empty view (`apps/web/src/web/empty-actions.ts`, VISION §2.15)       |
| E2  | **Sandbox data to practise on**: a test mode with fake data (Stripe), a synthetic inbox during onboarding (Superhuman), sample workspace (Notion templates).                            | Stripe, Superhuman, Notion | partial: scripted model scratch instances exist for tests (`verify-notrecode`), not for users |
| E3  | **Onboarding as doing, not reading**: a checklist of real first actions that ticks itself as you do them; no tour overlay.                                                              | Linear, Raycast, Vercel    | partial: onboarding component; checklist ticks _unverified_                                   |
| E4  | **Errors name the fix** ("Rename…" style next step, retry button, copyable command), never a dead end.                                                                                  | Vercel, Stripe, Apple      | has as a rule (golden rule 11, plugin rule 4)                                                 |
| E5  | **No alert for a common undoable action, even a destructive one**: do it and offer Undo; confirm only what cannot be undone.                                                            | Apple HIG, Vercel          | partial: `rail-undo-toast.ts`; destructive ops use `confirm: true`                            |
| E6  | **Everything is the same component when empty, sparse, dense, errored** (design all four).                                                                                              | Vercel                     | partial: `break-ui` skill covers worst-case data                                              |

Sources: [Primer empty states](https://github.com/primer/design/blob/main/content/ui-patterns/empty-states.mdx),
[Stripe Apps empty state](https://docs.stripe.com/stripe-apps/patterns/empty-state),
[Apple HIG alerts](https://developer.apple.com/design/human-interface-guidelines/alerts),
[Vercel guidelines](https://vercel.com/design/guidelines).

## 5. Undo, history, safety

| #   | Pattern                                                                                                                                           | Seen in                    | notrecode                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------- |
| U1  | **Undo toast with the shortcut on it** (`Undo Z`), a few seconds, keyboard-reachable; a global `⌘Z` undoes the last app action, not just text.    | Superhuman, Linear, Gmail  | partial: one toast (rail hide); no app-wide undo stack           |
| U2  | **Page/version history with named versions and restore**; the history is a list you scrub, restore makes a new version (history never rewritten). | Notion, Google Docs, Figma | partial: checkpoints/rewind for agent runs; jj op log underneath |
| U3  | **Trash with a retention window** instead of delete.                                                                                              | Notion, Things, Apple      | partial: archive + `threads.delete` with confirm                  |

## 6. Settings and customisation

| #   | Pattern                                                                                                                                                          | Seen in                    | notrecode                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------- |
| C1  | **Settings are searchable and every setting is reachable from the command menu.**                                                                                | Raycast, VS Code, Obsidian | partial: settings dialog derived from Schemas           |
| C2  | **Core features are plugins you can switch off in a list** (Obsidian "Core plugins"), each with its own settings page and commands.                              | Obsidian                   | has: plugin manager (golden rule 1)                     |
| C3  | **Test/live mode toggle** that changes the whole app's data scope with a visible banner.                                                                         | Stripe                     | missing (would map to a scratch home / dry-run profile) |
| C4  | **Per-surface display options next to the content** (Linear's "Display" popover: grouping, ordering, shown properties), stored per view, not in global settings. | Linear, Notion databases   | partial                                                 |

## 7. Feel and detail

| #   | Pattern                                                                                                              | Seen in                 | notrecode                           |
| --- | -------------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------- |
| F1  | **Tooltip group timing**: the first tooltip waits, siblings appear at once.                                          | Vercel, Linear          | partial                             |
| F2  | **Ellipsis on verbs that need more input** ("Rename…") and on progress ("Saving…").                                  | Vercel, Apple           | partial                             |
| F3  | **Tabular numbers** in counts, costs and timestamps.                                                                 | Vercel, Stripe          | has (tokens)                        |
| F4  | **Drag has a keyboard and tap alternative**, a grab/grabbing cursor and `inert` on the dragged element.              | Vercel, Things          | partial (owner r21 #8)              |
| F5  | **Status never by colour alone**: text or shape with the colour.                                                     | Vercel, GitHub          | has (DESIGN.md colour jobs)         |
| F6  | **Magic plus**: one floating add button you drag to where the new item should go (Things iOS).                       | Things 3                | missing; phone-only idea            |
| F7  | **Cards and blocks that nest and link** (Craft/Notion): any block can become a page; backlinks show who points here. | Craft, Notion, Obsidian | partial: inline refs, mention cards |

## 8. What the set agrees on

1. Speed is the product: optimistic writes + undo beat confirmation + spinner (S1, E5, U1). Every app that is "fast"
   keeps a local model and syncs behind it.
2. One command menu teaches the keyboard (K1). The menu is not the feature; the shortcut beside each row is.
3. Attention is a triaged inbox, not notifications scattered across views (N3).
4. Empty and error states always end in one action (E1, E4).
5. Density with quiet chrome; colour for status and focus only (N5, F5).
6. Customisation is per view and next to the content (C4), global settings are searchable (C1).

Disagreements worth knowing: Arc hides chrome aggressively, a learning cost its makers named when they moved on to
Dia (_unverified_ beyond press coverage); Notion favours
freedom (any block anywhere) where Linear constrains (fixed issue schema) for speed. notrecode's operation registry is
closer to Linear: typed, constrained, fast.
