---
readme: plugins/terminal/README.md
---

A terminal for the thread: a login shell in its workspace, in the layout's bottom panel, that survives page reloads and server restarts because the processes supervisor owns it. Owner only. On with `processes`; nothing runs until a person opens one.

## Use cases

1. **Run a command beside the thread**: Open a terminal (palette) opens `$SHELL -l` in the focused thread's workspace, in the bottom panel; Ctrl+Alt+J shows or hides the panel.
2. **Keep a shell across a reload or a restart**: each panel names its shell by its own id, so the page finds the same shell again and replays its screen; `notre processes list` shows it as `terminal:<thread>:<panel>`.
3. **Quote output into the next message**: select lines and press Add Terminal N to chat (⌘⇧E / Ctrl+Shift+E): the selection becomes an annotation draft the composer sends as a quote.
4. **Close a leftover shell**: `notre terminal close <name>` or `notre processes stop <name>` hangs it up and ends what it started; its output stays readable with `notre processes logs`.

## Key settings

1. None of its own: it needs the processes plugin on (`notre plugins list`), and its operations are in the `@admin` exposure group; the plugin also refuses any caller that is not the installation owner.
