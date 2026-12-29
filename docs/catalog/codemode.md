---
readme: plugins/codemode/README.md
---

Code mode: the model writes one TypeScript program against a typed API of its tools, run in a sandbox; every call still goes through guards and approvals. On by default for Claude Opus 5.6 in Claude Code; every other model and CLI keeps its list.

## Use cases

1. **Cut tokens on multi-step tool use**: one program replaces ten tool calls and their round trips.
2. **Try it per agent**: `codemode.toolMode` picks tools, code mode or both.
3. **Keep the guards on generated code**: the program runs in a sandbox, and every tool call it makes still goes through guards and approvals.

## Key settings

1. `codemode.toolMode`: how agents call tools: plain tools, code mode, or both.
2. `codemode.cliTurns`: `measured` (default) gives a Claude Code turn of Claude Opus 5.6 one code tool; `off` gives every turn the list of tools.
