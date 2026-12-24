---
readme: plugins/fleet/README.md
---

Remote work: workers dial out and enroll with a short-lived token, receive a content-addressed workspace snapshot and run test files or commands under a lease. Off by default; the server profile hosts it.

## Use cases

1. **Split a slow test suite**: `notre fleet run` places files across workers only when the estimate says it is faster.
2. **Use a second machine**: enroll a laptop or a box on the tailnet, then run commands there from this installation.
3. **Survive a lost worker**: its leased work is rescheduled on another worker.
4. **Borrow a machine at night**: `notre fleet hours <host> --from 00:00 --to 08:00` lets it take work only then, and nothing runs there past the end.

## Key settings

1. `fleet.listen`: the address workers dial.
2. `fleet.leaseTtlMs` and `heartbeatMs`: how long a lease lasts and how often a worker reports.
3. `fleet.testCommand`: the command a test file runs with (`{file}` is the file).
4. `fleet.minFreeDiskMb`: a worker below this much free disk takes no work.
5. `fleet.awayNoticeMs`: how long a host may be away before you get a notice with the command that brings it back (five minutes; 0 sends none).
6. `fleet.keepFolders`: a worker keeps a workspace's folder ready between commands, so the next one sends only what changed and `node_modules` stays until a lockfile changes (on). `notre fleet run --fresh` runs one command in a new copy.
