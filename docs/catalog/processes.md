---
readme: plugins/processes/README.md
---

Long-running processes (dev servers, watchers) under a detached supervisor that survives harness restarts and hot reloads.

## Use cases

1. **Keep the dev server running**: an agent starts `pnpm dev` once; it keeps running across restarts and the agent reads its logs.
2. **Follow a watcher's output**: `notre processes logs <name> -f` streams the log until the process stops; a crash can wake the agent through a trigger.
3. **Restart on failure without a babysitter**: `restart.policy` (`never`, `on-failure`, `always`) with `maxRestarts` (3) brings a crashed watcher back on its own.

## Key settings

1. `processes.followPollMs`: how often `processes logs -f` reads new output (default 100 ms).
2. `processes.requestTimeoutMs` / `processes.spawnTimeoutMs`: bounds on one control request (10 s) and on starting a fresh supervisor (15 s).
3. `processes.supervisorIdleExitMs`: a supervisor with nothing running that nobody called for this long stops (default 10 min); the next call starts a fresh one.
4. `processes.terminalNotifications`: record the notifications programs send with terminal escapes, so they reach the inbox; `processes.notifyPollMs` sets how often the scan reads appended output.
