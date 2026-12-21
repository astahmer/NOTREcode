---
readme: plugins/tools-core/README.md
screenshots: apps/web/artifacts/desktop-04-tool-expanded.png, apps/web/artifacts/phone-04-tool-expanded.png
recordings: plugins/agent-loop/artifacts/mode.txt
---

File and shell tools (read, write, edit, patch, glob, grep, shell) scoped to the project or the thread workspace, plus the default approval policy.

## Use cases

1. **Let an agent edit code safely**: edits go through `fs.edit` / `fs.applyPatch` with approvals; shell commands run under the approval mode you chose.
2. **Switch approval mode**: `notre mode auto-edit` lets edits through and still asks before shell commands.
3. **Search the code from a thread**: `glob` and `grep` find files and lines in the project or the thread workspace, with no shell command to approve.
