---
readme: plugins/host-open/README.md
---

Open a thread's workspace folder in the editor you use: the top bar's Open split button lists only the editors installed on the machine NOTREcode runs on (VS Code, Cursor, Zed, JetBrains IDEs, Sublime) and the file manager, and a press repeats the last one. The same two operations, `machine.editors` and `machine.open`, serve the CLI, MCP and the palette.

## Use cases

1. **Jump into the code**: press Open in a thread's top bar; its own workspace opens in the editor you used last.
2. **Pick another editor**: the chevron lists the editors this machine has; the one you pick becomes the button's default.
3. **From a terminal or an agent**: `notre machine editors` lists them, `notre machine open <thread> zed --path src/a.ts --line 42` opens one file on one line.
