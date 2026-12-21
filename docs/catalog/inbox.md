---
readme: plugins/inbox/README.md
screenshots: plugins/inbox/artifacts/notifications-desktop-01-badge.png, plugins/inbox/artifacts/notifications-desktop-02-read.png, plugins/inbox/artifacts/notifications-phone-01-badge.png
recordings: plugins/inbox/artifacts/health-inbox.txt
---

One attention inbox per person: approvals waiting on you, failed and finished runs, mentions and notifications, derived from real events so it never polls.

## Use cases

1. **Know what needs you after a coffee break**: `notre inbox` (or the web badge) lists the approvals and failures that happened while you were away, newest first.
2. **Get a desktop popup when a row arrives**: `notre plugins enable notification-os`; each new inbox row its category routes to the desktop also shows as an OS notification.
3. **Catch notifications a CLI tool prints**: terminal escape notifications (OSC 9/99/777) from processes the agent runs land in the inbox instead of being lost.

## Key settings

1. `inbox.terminalNotifications`: record the notifications programs send through terminal escapes; on by default.
