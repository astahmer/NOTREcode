---
readme: plugins/agent-runtimes/README.md
recordings: plugins/threads/artifacts/threads-tree-handoff.txt
---

Claude Code and OpenAI Codex as NOTREcode agents: turns run through the official CLIs, on the accounts ai-accounts selects, in the same thread, workspace and durable run as the native agent.

## Use cases

1. **Use your Claude or ChatGPT subscription**: pick the `claude-code` or `codex` agent for a thread; the turn runs the official CLI under your logged-in profile, never with extracted tokens.
2. **Mix runtimes in one project**: one thread on Codex, another on the native agent, a third on Claude Code, all with the same approvals, budgets and review gates.
3. **Hand a thread across runtimes**: with handoff, a thread started on Claude Code continues on Codex with its history.
