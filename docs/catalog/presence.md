---
readme: plugins/presence/README.md
recordings: plugins/presence/artifacts/presence-session.txt
---

Who is watching a thread now: people in the web app or a terminal, paired devices, peers, and the agent runs holding the thread. The thread header shows "3 watching" with initials and `notre presence list <thread>` prints the same list. On by default; nothing is stored until someone opens a thread.

## Use cases

1. **See who else is here before you steer**: the thread header lists who has the thread open, how they watch (`web`, `cli`, `tui`, `mcp`), and which agent run holds it, so two people do not steer the same turn.
2. **Check from a script or a reviewer agent**: `notre presence list <thread>` prints every watcher with since, the age of its last heartbeat and whether it went quiet (stale), and `presence.changed` streams the same view on each join, leave or expiry.
3. **Keep private threads private**: presence asks `threads.get` as the caller first, so someone who cannot read a thread cannot see or join its presence (`PresenceDenied` with the command that fixes access).
4. **Leave now instead of waiting**: closing a thread stops the heartbeats and `notre presence leave <thread>` drops the lease at once, so a teammate does not see a ghost.

## Key settings

1. `presence.ttlMillis`: how long one heartbeat keeps someone listed (default 30 s); a lease past it disappears on the next read.
2. `presence.heartbeatMillis`: the interval clients are told to heartbeat at (default 10 s), carried as `heartbeatMillis` in every answer.
3. `presence.staleAfterMillis`: a watcher not seen for this long is still listed but marked stale (default 15 s).
4. `presence.includeRuns`: list the thread's active agent runs as `agent` watchers, read from `runs.list` without a write.
5. `presence.panel`: contribute who is watching to the thread header: an avatar per person in their colour (press to follow, again to stop) and a list of where each is.
