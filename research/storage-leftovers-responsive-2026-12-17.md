# Storage, Leftovers and Settings panels — references (2026-12-17)

The need, asked neutrally: a disk-usage screen a person opens when the disk is filling, that must answer "how much is free, what takes it, what can I safely get back" in one glance, at any pane width; and a settings screen that stays about configuration.

## What the references do

| Reference                         | What it does                                                                                                                                  | Verdict                                                                                                  |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| macOS Settings › Storage          | One segmented bar of used space by category with a legend, "X GB available of Y GB" above it, then recommendations with one button each.      | Adopt: the summary line, the segmented bar and the legend lead the Storage panel.                         |
| DaisyDisk                         | Sizes sorted largest first; the "collector" gathers what you picked and shows the total you get back before deleting.                        | Adapt: rows sort by reclaimable bytes; reclaim and forget show a preview receipt before acting.          |
| Docker Desktop › Disk usage, prune | "Reclaimable" next to each kind; one "Clean up" action per kind instead of one per item.                                                     | Adopt: the "Clean up" list folds all stale records into one "forget N" row.                              |
| VS Code views / Settings editor   | Settings edit configuration; tools (Extensions, Source Control, Output) are views you dock, and a setting links to its view.                  | Adopt: Secrets, Usage and Traces are panels; Settings keeps an `opens` link row (Agent directory pattern). |
| Linear, GitHub settings           | API keys and tokens live on their own page, linked from settings.                                                                             | Adopt for Secrets.                                                                                       |
| GitHub, Linear tables on mobile   | A table that cannot fit its columns stacks each row as a card (title line, then a meta line).                                                 | Adopt: the `paneTable` container condition (52rem) folds Leftovers and Storage in any narrow pane.       |

## Rejected

1. Treemap or sunburst (DaisyDisk's ring): unreadable at 400 px and on a phone; the segmented bar carries the same split.
2. Hiding zero-byte rows silently: an empty workspace is still a fact; it folds behind a counted toggle instead.
3. A cache inside the Secrets view: a second cache next to the transport; deferred to the page-level read cache (plans/31).

## Panels that may break at 400 px (unknown)

Not measured: no 400 px sweep of the other panels ran. Candidates by their code alone (a fixed-column grid with no `paneTable` fold): Usage, Traces, Budgets, MCP servers. Each is `?` until a screenshot at 400 px says otherwise.
