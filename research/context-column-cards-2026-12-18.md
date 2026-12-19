# Context column cards: arrange, Branch map rows, title-row actions (2026-12-18)

Owner task C2: the thread view's right context column. 1. cards reordered by drag and shown or hidden, kept per person
across devices in the existing settings storage; 2. the Branch map card, "terrible" at the column's real widths; 3. the Changes card's Land / Review / VCS graph in its title row when the column is wide enough. Run as megacook:
ask-rephrased (round 1 neutral to Claude Opus 5.5 and DeepSeek 4.1 Flash; GPT Astra hit its usage limit and gave
no answer; round 2 our default to Opus and Flash), replicate-best (this note), then a visual council. Prompts and answers verbatim: `.tmp/megacook-c2/2026-12-18/`
(`ask-r1/`, `ask-r2/`); reference images and their URLs: `.tmp/megacook-c2/2026-12-18/refs/SOURCES.md`.

## Neutral need

A developer supervises several coding agents, each on its own branch. Beside one agent's conversation a narrow side
panel (240 px minimum, 320 default, up to ~600; a bottom sheet on a phone) stacks small cards from plugins. They want to
choose which cards show and in what order, following them across devices; to read the all-branches counts at 240 px
without labels wrapping and numbers adrift; and to reach the changes card's verbs from its title row when there is room.

## References (who proposed each)

1. VS Code views (Opus, Flash): a view hides from its title menu, the views list is a checklist, views drag by
   their header; title-row actions are icons with tips, overflowing to `⋯`.
   <https://code.visualstudio.com/docs/configure/custom-layout>
2. iOS widget / Control Center edit list (Opus): an edit mode of rows, each with a toggle and a drag handle.
3. Linear sidebar customize (Opus, Flash): the arrangement syncs server-side and applies at once.
4. VS Code Source Control (this note): one row per group, its count at the line's end.
   <https://code.visualstudio.com/docs/sourcecontrol/overview>
5. GitHub pull request merge box (Opus): one filled primary verb, the rest quiet.
   <https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/merging-a-pull-request>

## Element → best product → today → copy, adapt or skip

| Element           | Best                                                                       | Today (main 4cc5f552)                                                 | Decision                                                                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Arrange entry     | VS Code views menu                                                         | none                                                                  | **Adapt**: one icon button in the column head (`context-arrange`), the rail's Organize pattern, not a context menu per card (touch has none).                                                    |
| Arrange list      | iOS edit list                                                              | none                                                                  | **Copy**: a list of rows, grip + icon + name + ↑/↓ + kit switch; drag by the grip, arrows for keyboard and touch (44 px on a phone).                                                             |
| When it saves     | Linear (instant) vs iOS (Done)                                             | —                                                                     | **iOS**: a draft written once on Done, with Reset; round-2 Opus: per-toggle writes fan out a config write per press across devices.                                                              |
| Storage           | Linear (server, per person)                                                | `web.regions` (RegionLayout, config.set, followed live by every page) | **Reuse** region `context.cards` with `{order, hidden}`; no new store.                                                                                                                           |
| New card          | VS Code (appends)                                                          | —                                                                     | **Adapt**: a card the person never placed goes after its old neighbour, not to the end (round-2 Opus).                                                                                           |
| Attention         | VS Code badges, never hides                                                | cards that need you lead                                              | **Keep**: a hidden card that needs the person still shows; user order otherwise.                                                                                                                 |
| Branch counts     | VS Code SCM rows; Opus proposed count-first chips, Flash one row per state | label/value grid, wraps at 240 px                                     | **Flash's rows**: state mark, name, count at the end (tabular), urgency order, zero states left out; chips skipped (two lines of chips at 240 px read worse than five 28 px rows).               |
| Filter by state   | Opus/Flash: `graph?state=`                                                 | Branch map has no state param                                         | **Skip** for now: each row opens the map; a state filter is a Branch map change (proposal).                                                                                                      |
| Title-row actions | VS Code view toolbar, GitHub PR header                                     | footer row of boxed buttons                                           | **Copy** from a 21rem card container: Land keeps its word (filled), Review and VCS graph become icons with tips; narrower: the footer as today. Overflow `⋯` skipped: three verbs fit at 336 px. |
| Folded card       | VS Code keeps title actions on a collapsed view                            | folded card hides its actions                                         | **Copy** at wide widths; narrow folded cards hide them.                                                                                                                                          |

## Ideas declined

1. A header attention count (Opus round 2): the cards that need you already lead and mark themselves.
2. `Land 3` with the revision count in the button (Opus round 1): the To land fact already says it; kept for a later pass.
3. Flash's 420 px threshold: 336 px (21rem) already fits Land + two icons + the places chevron beside "Changes".

## Visual council (Opus + DeepSeek Flash; Astra hit its usage limit every round)

Four pairs, each against a reference: 560 px title row vs VS Code Source Control, 240 px footer vs GitHub's merge split button, arrange mode vs VS Code's secondary side bar, 390 px sheet vs VS Code's search view. `node --run council:check` passed each round.

| Round | Opus | Flash | Median | Changed after it                                                                                                                                                                                                                                    |
| ----- | ---- | ----- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | 6    | 6     | 6      | Title-row verbs lost their boxes; the Branch map icon stays in the title row at every width; its chevron lost a half border.                                                                                                                        |
| 2     | 6.5  | 6.25  | 6.4    | Split verbs keep one box again, 22 px tall beside the title; a head verb with an icon is that icon at every width, so the 240 px footer is one row with no rule above it; an open card whose rows count its summary drops that summary under 21rem. |
| 3     | 6.5  | 7.5   | 7      | Three rounds under 8: the call goes to the owner.                                                                                                                                                                                                   |

Round 3's arrange mode scored 8 (Opus) and 8.1 (Flash); the 560 px title row 7 and 8. What holds the score down is older than this change: the facts grid keeps an 80 px label column at 240 px, so values cut ("2 revisions i…"); the phone sheet's spacing and its pinned action bar, apart from the Changes card; Changes and Branch map share one glyph.
