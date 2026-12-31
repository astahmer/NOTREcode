---
readme: plugins/delegation/README.md
---

A coordinator agent splits work into tasks, each becomes a subagent thread with its own agent turn, and the coordinator wakes once with all the results, without polling.

## Use cases

1. **Parallel research**: ask for a comparison of five libraries: the coordinator delegates one per subagent and writes the summary when all five report.
2. **Fan out a migration**: one subagent per package, each in its own workspace, results gathered in one report.
3. **Keep a big review inside its limits**: `delegation.maxChildren` caps how many reviewers one coordinator starts on a large change, and `delegation.maxDepth` stops a subagent from delegating again.

## Key settings

1. `delegation.maxChildren`: how many subagents one coordinator may start at once.
2. `delegation.maxDepth`: how deep delegation may nest (a subagent delegating again).
