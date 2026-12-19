---
readme: plugins/guards/README.md
---

Write a "done when" a program can decide: a guard names the query operations to read and the clauses their output must satisfy, and `guards.eval` answers met, unmet or unknown without calling a model. A goal whose `doneWhen` names a guard stops as soon as the guard is met; an incomplete page, a failed read or a missing field answers unknown, never met.

## Use cases

1. **Stop a goal on a fact**: a guard that reads the pull requests and requires every one merged ends the goal the round it becomes true, with zero judge calls.
2. **Tell the agent what is left**: an unmet guard's residual names each failing item, and the next round's prompt carries it.
3. **Revise without rewriting history**: `guards.revise` adds a revision; a goal reads the latest, and `guards.get` still answers any earlier one.

## Key settings

None: a guard is the whole configuration.
