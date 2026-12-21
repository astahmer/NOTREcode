---
readme: plugins/agent-plan/README.md
recordings: plugins/agent-plan/artifacts/todos-write.txt, plugins/agent-plan/artifacts/todos-get.txt
---

An agent's step-by-step plan per thread, pinned in the thread header: "Step 2 of 3 · Fix the rounding bug · 12s". On by default, like the todo tool of Claude Code and Codex; the plan is written by the agent as it works and kept as rows, so it survives a restart and shows on a reopened thread.

## Use cases

1. **See where a long turn is**: the header shows the current step, how many are done and how long each took, so a turn that reads five files does not look stuck.
2. **Check the plan from a script or a review**: `notre todos get --thread <id>` prints the plan with done / active / pending steps and their timings.
3. **Keep the plan after a crash**: the write is a row, not folded session state, so the plan of an interrupted turn is still there when the run resumes.

## Key settings

1. `agent-plan.stepTiming`: report how long each step took (default on); off keeps the plan but drops the times.
2. `agent-plan.pinnedStep`: contribute the pinned step to the thread header (default on); the plan itself stays readable with `todos.get`.
3. `agent-plan.progressChip`: the plan's "3/7 done" at the start of the thread's top bar, opening the steps (default off: the context column's Plan card shows it).
4. `agent-plan.historyLimit`: how many newest writes a plan's timing reads back through (default 200).
