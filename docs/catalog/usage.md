---
readme: plugins/usage/README.md
---

Usage attribution: every model call records its tokens and cost against the thread, agent, participant and account that made it.

## Use cases

1. **See what a week of agents cost**: `notre usage report` sums tokens and micro-dollars per model, account, thread or agent.
2. **Feed budgets**: the budgets plugin reads these records to refuse a call before it overspends.
3. **Find the thread that burned the budget**: `notre usage report` grouped by thread names the conversation behind a spike, so you can stop or hand off that one instead of guessing.
