---
readme: plugins/instructions/README.md
recordings: plugins/agent-loop/artifacts/context.txt
---

Finds which AGENTS.md, CLAUDE.md and rule files apply to work in a directory and to the files touched, in a fixed order, with the reason each one loaded.

## Use cases

1. **Use your existing AGENTS.md**: agents load it, plus nested ones closer to the files they edit.
2. **Debug "why did the agent ignore my rule?"**: `instructions.list` shows which files loaded and why.
3. **Keep rules per package**: a rule file nested in a directory applies to the files touched there, loaded in a fixed order.

## Key settings

1. `instructions.globalRules`: the shared rules file every agent reads. Default `~/.agents/AGENTS.md`; another path moves it; `false` turns it off.
2. `instructions.nativeRules`: native turns also read the global rules file of the harness whose model they run on. Default `true`.
