---
readme: plugins/notification-os/README.md
recommended: yes
---

An OS notification for each access request, with Approve and Deny buttons, for the person at the machine that runs
`notre serve`, and for the inbox rows a category routes to the desktop. Off by default: a popup interrupts and spawns a
process. For an access request it shows the title and the two-word match code only, never a command, a path or the browser's
request id; a click runs `web.approveAccess` or `web.denyAccess` as that person, so the request is re-checked (already
decided or expired refuses) before anything is granted. It is the one desktop delivery system: an event a producer
publishes pops once, and the inbox row it records never pops a second time.

## Use cases

1. **Approve from the desktop**: `notre plugins enable notification-os`; a browser that asks to be let in pops up a
   notification. Compare the match code with the browser, then click Approve (notify-send with `--action` on Linux,
   terminal-notifier 3+ on macOS) or Deny.
2. **Headless server**: over ssh, as a system service or without a desktop session there is no notification bus; the
   first request logs one warning with the recovery path and every request still waits in the web bell, the TUI inbox
   (`a` / `d`) and `notre web requests`.
3. **Notice an access request you did not ask for**: an unexpected Approve/Deny popup with a match code you do not recognise means someone else asked for access; Deny refuses it on the spot.
4. **See what needs you without watching the app**: a run that parks on a permission request, a failure or a mention pops up with its title and body when its category routes it to the desktop.

## Key settings

1. `notification-os.kinds` (default `web.access-request`): the notification kinds that pop up.
2. `notification-os.commands`: `notifySend`, `terminalNotifier` or `osascript`, a path to use instead of the program on
   PATH.
