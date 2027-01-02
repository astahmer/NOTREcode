# Zen mode (2026-12-26)

Status: `REMOVED` 2026-12-30 (owner: "on supprimera ce mode zen qui du coup ne sert plus à rien"). The phone default took what zen showed: the thread rows' state line, the receipt under the title, Projects in the bar and Search's grid in place of More. The preset, its Settings section and its tests are gone; every option it set stays a plugin setting. An installation that applied it can still `notre presets leave zen`, since leaving reads the installation record. Earlier status: `DECIDED` (owner, 2026-12-25/26, after the mockup rounds).

One phone-first way to use NOTREcode: a bottom bar with Threads, New, Projects and Search, a project page that gathers everything about a project, and reviews decided where the change is read. Zen is a **configuration**, never a fork: the built-in preset `zen` switches plugins on and sets their options, leaving it puts the earlier values back, and no plugin asks "is this zen?".

**Resume here** — PR #153, group 2 (`r9n29naw`). Review the phone and desktop pairs before landing. The keyboard comparison below uses an emulated phone. A real iPhone remains unchecked.

## Phone Search follow-up · 2026-12-29

| Part | State | Evidence |
| --- | --- | --- |
| Grid and ranking | `DECIDED` by the owner on 28 December | Phone Search defaults to five tiles per row. The best match and filters sit near the search field at the bottom. Desktop and the phone's explicit plain-list choice keep the list. More keeps its rows. |
| Keyboard | `DECIDED` | Keep focus in Search through a press. With the viewport shortened for the keyboard, the bar returned before release and Usage moved up 57 px without the guard (`7fe799c0444ddad4`, `3a110e19f341567b`). With the guard the result stayed at 319.5 px and opened (`54ff318bdfe289ca`, `mobile-native.system.test.ts`). |
| Physical phone | `OPEN` | On a real iPhone, tap a result with the keyboard up and confirm the intended view opens on the first tap. |

## Decisions

| #   | Topic | Status | Direction |
| --- | ----- | ------ | --------- |
| ZM1 | Bottom bar | `DECIDED` (owner) | Threads with its waiting count, New, Projects, Search. No History, Review or Quota in the bar. |
| ZM2 | Projects | `DECIDED` (owner) | A list, then one project with Overview, Threads, Pull requests and History. Overview shows no quota. |
| ZM3 | Search | `DECIDED` (owner) | One full screen: the field near the thumb, the categories of today's More to scroll, quick results. |
| ZM4 | New | `DECIDED` (owner) | A centred, slightly fancy page: message, project, machine, model. A thread stays a chat with a normal text box. |
| ZM5 | Looking at a change | `DECIDED` (owner) | The code viewer with definitions and references. A sent annotation stays underlined and reopens on a tap. |
| ZM6 | Zen is data | `DECIDED` (owner: "une configuration de chacun des plugins") | The built-in preset `zen`. Each difference is a setting with a schema whose default is today's behaviour. |
| ZM7 | Project drag | `DECIDED` (owner) | `@notrecode/web-plugin/project-drag` is the one contract for dragging projects. Bubblify is one consumer; it names no other plugin and none names it. The target decides what a drop means, and the same act always exists by keyboard and touch. |
| ZM8 | Phone bar | `PREFERRED` (_lead_) | `web.phoneBar` holds 2 to 5 places, each a built-in (`new`, `search`, `inbox`, `more`) or a panel kind. An unknown kind is left out; fewer than two left draws today's bar. |
| ZM9 | Waiting count | `PREFERRED` (council, 2026-12-26) | Threads counts the threads that need the person, the number the "Needs you" tile shows. The Inbox's unread count stays on the Inbox, a Search tile. |
| ZM10 | One word | `PREFERRED` (_lead_) | "Zen mode" is the preset. Today's one-panel mode is renamed **Focus panel**. |
| ZM11 | Leaving | `PREFERRED` (council, 2026-12-26) | `presets.leave` shows what goes back and changes nothing without `confirm`. A value zen set and the person edited meanwhile stays; the preview names it and a second question offers to put it back. A setting zen never touched stays as the person left it. Reviews already waiting keep waiting. |
| ZM12 | Zen is per installation | `PREFERRED` (council, 2026-12-26) | Every device on that server is in zen, and turning it on or off says so first. Zen on one device only is in [plans/31](../31-deferred.md). |
| ZM13 | No queue of reviews | `DECIDED` (owner, 2026-12-18) | Threads and the project Overview show what waits. |
| ZM14 | Who may read pull requests | `PREFERRED` (_lead_) | `projects.summary` and `vcs.pullRequest.*` are `@admin`, like the thread's own pull request reads. The owner's sessions reach them; a paired `@default` token does not. |
| ZM15 | Project picture | `PREFERRED` (_lead_) | One picture sheet in threads, used by Bubblify and the project page. |
| ZM16 | Project bubbles | `DECIDED` (owner, 2026-12-27) | Zen turns Bubblify off on every device: the Projects page chooses projects, so the bubbles were a second chooser. Leaving zen puts it back as it was. Bubblify's `phoneChip` option, made for zen alone, is gone. |
| ZM17 | Machines | `PREFERRED` (_lead_) | "Runs on" shows free slots and memory for everyone, "?" when a machine does not say. The council would keep the numbers behind a tap; the approved mockup shows them, so they stay. |
| ZM18 | Project picture on a row | `DECIDED` (owner, 2026-12-26: "oui") | The project's picture leads each thread's row by default, outside zen too; two letters when it has none. Rows under a project's own header do not repeat it. Display turns it off. |
| ZM19 | Definitions and references | `PREFERRED` (_lead_, from ZM5) | Zen turns `code-intel` on with `fileMutations: false`: the viewer answers definitions and references, a language server starts only when one is asked for, and what an agent writes is neither formatted nor checked by it. |
| ZM20 | The bar while reading | `DECIDED` (owner, 2026-12-27) | It may fold, but only after a real scroll up (160 px), with a smooth move, and a handle stays that brings it back in one tap. Scrolling down brings it back at once (owner, 2026-12-27). A bar brought back folds again on the next real scroll up. The bar itself stays compact (56 px) and close to the screen's edge: of the phone's bottom inset it keeps only what clears the home indicator. A swipe from left to right (owner, 2026-12-27), the thread's end and another view bring it back too. |
| ZM21 | Zen's bar and the shell's bar | `PREFERRED` (_lead_, 2026-12-27) | The shell's own phone bar (`shell.phone-bar`, places plugins declare) is the default. `web.phoneBar` replaces it while at least two of its places can open here; with fewer, the default bar draws. Both share the item, More and the rule for a place whose plugin is not here yet. |
| ZM22 | Two reads of pull requests | `PREFERRED` (_lead_, 2026-12-27) | `vcs.pullRequest.list` stays what the owner's page reads through the signed-in `gh`. `vcs.pullRequest.overview` reads with the configured token, answers for GitHub and GitLab and adds the checks, the review decision and the lines a project's tab draws; agents may call it. |
| ZM23 | A thread's phone head | `DECIDED` (owner, 2026-12-27) | The way back is first, at the far left. The row under the head keeps Sent at its right end and draws no blue dot. |
| ZM24 | Where zen is switched | `DECIDED` (owner, 2026-12-27: "on cache le bouton zen mode dans les settings uniquement") | Settings › General › Zen mode is the only place on the page that turns zen on or off. The thread list and Search no longer offer it. `presets.apply` and `presets.leave` stay on the CLI and for agents. |
| ZM25 | Running subagents in zen | `REJECTED` (owner, 2026-12-31: "Same line in Zen mode.") | Reversed: one line for everyone. Zen no longer sets `threads.edgeBands` or `delegation.inMessages`, so while subagents run a thread shows the same live row under the composer, the same counts on its one line, and the turn footer's list and results notice it shows outside zen (preset `zen` 1.1.0). Earlier (owner, 2026-12-27): one static “3 subagents” button in the jump row, left out of the thread's line. The setting and the button stay for a person who sets `threads.edgeBands` by hand. An installation that applied an earlier zen gets the change at its next start: a built-in preset's record keeps its version, and a newer one updates each key and switch that still holds what the earlier version set, leaving one the person changed since as they set it. |
| ZM26 | Older messages under a moving scroll | `DECIDED` (owner, 2026-12-27: reading a thread must scroll smoothly) | On every page, zen or not. The room kept above the loaded messages is up to eight panes tall while the reader glides, and each page of older messages lands inside it without moving what is on screen, so a flick no longer stops at a wall. At rest it is cut back to half a pane. |
| ZM27 | The floating phone look | `DECIDED` (owner, 2026-12-27: "Today's look stays the default, and the new one can be switched on, like the zen look") | `web.floatingPhoneLook`, off by default, in Settings › General › Appearance: a phone's bottom bar floats as a dock, its pickers open as sheets from the bottom, and lists, headers and the message field are drawn calmer, and Quota's bars take their provider's color. It changes phone widths only: a computer's page is the same with it on and off (_orchestrator_, 2026-12-28). Open pages follow at once. Its styles and gestures load only while it is on. With zen, zen's own bar (`web.phoneBar`) stays and the rest of the look applies. |

The council (Opus and Flash; no Astra account here) read ZM8 to ZM12 and ZM14 to ZM17 on 2026-12-26 and kept the rows it is not named in.

## Progress

| Chunk | What | State |
| ----- | ---- | ----- |
| A1, A2 | `web.phoneBar`, `web.searchOpensIn`; the bar follows it | built |
| S0 | slots `project.tabs`, `pull-request.sections`, `review.card.actions`; slot titles | built |
| B1, B2 | the project drag contract; Bubblify on it | built |
| B3 | `projects.detectedImage` | built |
| C2 | pull request list, detail, search and last fetch for a repository | built |
| D1 | reviews know their project | built |
| E1, E4 | "Needs you first", New page settings, slot `threads.list-toolbar` | built |
| E2 | `accounts.next` | built |
| A3 | Focus panel rename | built |
| A4 | presets on every channel, `presets.leave`, the zen mode switch | built |
| B4, B5, B6 | picture sheet; thread list and picker on the drag contract | built |
| C3, C4, C5, C6, C7 | the projects plugin, its page and its tabs | built |
| D3, D4, D5, D6, D9 | See diff, Open in preview, phone viewer bar, decide from the viewer | built |
| D7, D8 | sent annotations | built |
| E3, E5, E6, E7, E8 | handoff to an account, quota ring, limit card, machines, New page heading | built |
| A5, A6 | Search screen, tiles | built |
| B7 | large recent-project tiles in the New page's project picker | built |
| Z1 to Z8 | defects the running instance showed: review waits in Needs you, the limit card, live settings, narrow viewer, phone heads | built |
| Z9, Z10 | leaving keeps what was edited since; turning on says it changes every device | built |
| Z11, Z12 | calm thread list, a thread's phone head with a way back and its project | built |
| Z13 | picture on a row by default (ZM18); a missing remote is said quietly | built |
| Z14 to Z22 | the visual council's remarks: list rhythm, the text box at rest, wrapped changed lines, one edge per screen; settings kept when a thread opens | built |
| Z | the `zen` preset, end-to-end proof, screenshots, visual council | built; see below |

## Phone list order · 29 December 2026

| Part | State | Decision or proof |
| --- | --- | --- |
| Appearance | `DECIDED` (lead, PR 153 group 3) | Newest at the bottom (`web.newestAtBottom`) defaults to on for Threads, Inbox and Pull requests on phones. Off restores newest first. Desktop keeps its original order. |
| Reading place | `DECIDED` | Draw rows in the order people see and navigate them. Share the timeline’s scroll writer. Remember visible rows across a refresh or a page of older results. The first probe measured a 20 px jump as 30 threads became 51. |
| Verification | `DONE` except a real iPhone | Both orders at 390x844 and 1280x800 before and after, approved by the owner (review 8e5f82cd, 2026-12-29). The system tests for incoming rows, older rows and the chips beside a floating New pass. A real iPhone remains unchecked. |

## Visual council

Three rounds on 2026-12-26, our screens beside the approved mockups without saying which was whose. Our medians: 6.5, then 7, then 8 (Threads, a project, New and Overview 8; Search 7.5; a change and a thread 7). The threshold is 8. One seat, one provider (Opus) answered, so `council:check` does not count it as a council: the score is a careful outside look, not the full jury.
