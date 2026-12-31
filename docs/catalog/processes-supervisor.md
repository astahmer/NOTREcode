---
readme: plugins/processes/README.md
---

The processes supervisor's own lifetime, kept apart from the processes plugin: the supervisor and what it runs outlive that plugin on purpose, so they stay visible and stoppable while it is disabled.

## Use cases

1. **Stop what keeps running after disabling processes**: `notre plugins disable processes` says how many processes keep running and names `notre processes shutdown --yes`, which still works.
2. **Find leftover processes**: `notre leftovers list` still lists the `process` kind with the processes plugin off.
3. **Fail fast on a stuck supervisor**: `processes-supervisor.requestTimeoutMs` and `spawnTimeoutMs` bound a control request (10 s) and a fresh start (15 s), so a hung supervisor errors instead of blocking.

## Key settings

1. `processes-supervisor.requestTimeoutMs` / `processes-supervisor.spawnTimeoutMs`: bounds on one control request (10 s) and on starting a fresh supervisor (15 s).
