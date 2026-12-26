# What should the list behind "N at work" show? (2026-12-26)

Owner, about the hover card with rows like "thread 494b32fb waiting on an event … notre chat …": "that popover is still horrible i need thread names or somth just make it look good".

**Answer.** A list of threads by name, grouped by state: Needs you, Working, In line, Waiting. Each row says what the thread does now or waits for, since when, and shows its account's icon; a press opens it. A subagent sits under its parent when both are in the same group. Processes of no thread are one folded line at the end. No ids and no command lines.

## References

| Product                                                                                        | Copied                                                                                       | Skipped                                                                 |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Claude Code agent view ([docs](https://code.claude.com/docs/en/agent-view))                    | Groups by state with the one that needs a person first; name, what it does, age at the right | One line per row: 400 px cannot hold a name and a sentence side by side |
| VS Code agent sessions ([docs](https://code.visualstudio.com/docs/copilot/chat/chat-sessions)) | Two lines per row: a state dot and the name, then the provider icon with the muted detail    | Lines changed: not known for a running turn without another read        |
| Buildkite build sidebar                                                                        | A count beside each group, and a group that folds                                            | Uppercase headings, a search field                                      |
| Linear agents ([docs](https://linear.app/docs/agents-in-linear))                               | Icon and name rows, a nested agent on a thin connector                                       | Assignment controls                                                     |

## How it is fed

`threads.atWork` answers the groups, the order and the words from the same `threads.placementFacts` the count reads, so the two agree. The words for a tool come from its declared `ToolView`. The page reads the list only while it is open: at once, on each event of the item's watch, and every 10 seconds. Closed, it costs what it cost before.

A list of nine rows or more also shows its totals beside "All runs" ("10 working · 6 in line · 20 waiting"), and every group folds from its heading. A shorter list has neither.

## Council

Three rounds, blind to which side is ours, against Claude Code's agent view, the Buildkite sidebar and VS Code's sessions. Round 1 does not count: only one seat could answer.

| Round 3, ours / the reference | Opus      | Gemini | Astra   |
| ----------------------------- | --------- | ------ | ------- |
| An ordinary moment, light     | 8 / 7     | 9 / 6  | 9 / 7.5 |
| Forty rows, light             | 7.5 / 6.5 | 8 / 6  | 8 / 7.5 |
| 390 px, dark                  | 8 / 5.5   | 9 / 5  | 9 / 7   |
| Median of ours                | 8         | 9      | 9       |

- **Adopted:** denser rows, "Needs you" in the text colour, totals in the footer, groups that fold, the start time in the tip.
- **Rejected:** the exact command in a row (the owner refused command lines) and grey account icons (the owner's list tells accounts apart by them). A row cut at the edge stays: it says that the list goes on.
- **Deferred:** the first five of a long group with "Show 5 more" (`plans/31-deferred.md`).
