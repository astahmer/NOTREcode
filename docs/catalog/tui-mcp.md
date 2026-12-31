---
readme: plugins/tui-mcp/README.md
---

The terminal channel: a running `notre tui` pairs itself on its own authenticated connection, shows a short-lived id in its status line, and an agent — `notre tui tools`, `notre tui call`, the `tui.tools` / `tui.call` operations — lists and runs the actions the terminal already has: open a page, select a thread, read the visible frame as text, type into the composer, run a palette row. Every call re-checks the live session, the exposure and the grant, and answering a permission request, sending, stopping a turn or quitting is refused: those stay with the person at the keyboard. On by default; a terminal that never pairs pays one operation call it never gets.

## Use cases

1. **Let an agent look at your terminal**: read the id in the status line, then `notre tui tools --pairing <id>` lists the actions and `notre tui call --pairing <id> tui.frame.read` answers with the screen as text, so an agent can say what you are looking at without screenshots.
2. **Read and arrange, not decide**: an agent opens the page or thread you mean, types a draft into the composer and runs a palette row; sending the draft, answering a permission request and quitting stay with you, and a call that would decide is refused by name.
3. **No setup for a terminal this installation runs**: `notre tui` pairs itself, one terminal per connection, and a new plugin generation or the connection ending ends the lease. `tui-mcp.pairing: false` keeps every terminal unpaired.

## Key settings

1. `tui-mcp.pairing`: whether a running `notre tui` may pair itself. Default `true`; disable it to keep every terminal unpaired.
