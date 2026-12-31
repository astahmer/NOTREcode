---
readme: plugins/fleet/README.md
---

Remote work: workers dial out and enroll with a short-lived token, receive a content-addressed workspace snapshot and run test files or commands under a lease. Off by default; the server profile hosts it.

## Use cases

1. **Split a slow test suite**: `notre fleet run` places files across workers only when the estimate says it is faster.
2. **Use a second machine**: enroll a laptop or a box on the tailnet, then run commands there from this installation.
3. **Survive a lost worker**: its leased work is rescheduled on another worker.
4. **Borrow a machine at night**: `notre fleet hours <host> --from 00:00 --to 08:00` lets it take work only then, and nothing runs there past the end.
5. **See what a machine lacks**: `notre fleet tools <host>` lists git, jj, Node, pnpm and the rest with their versions, what is missing or too old, and the next step for each.
6. **Update the tools of your machines**: `notre fleet tools-update --host <host>` or `notre fleet tools-update-all` shows the plan and changes nothing; `--approve <plan id>` starts exactly that plan. On the Fleet page these are `Update all…` in an opened machine and `Update every machine…` above the list.

## Key settings

1. `fleet.listen`: the address workers dial.
2. `fleet.leaseTtlMs` and `heartbeatMs`: how long a lease lasts and how often a worker reports.
3. `fleet.testCommand`: the command a test file runs with (`{file}` is the file).
4. `fleet.minFreeDiskMb`: a worker below this much free disk takes no work.
5. `fleet.awayNoticeMs`: how long a machine may be away before you get a notification with the command that brings it back (five minutes; 0 sends none).
6. `fleet.toolCheckMinutes`: how often each connected machine is asked which tools it has (6 hours; 0 asks only when it joins or you look).
7. `fleet.keepFolders`: a worker keeps a workspace's folder ready between commands, so the next one sends only what changed and `node_modules` stays until a lockfile changes (on). A worker keeps at most three, drops one after 12 idle hours and makes no new one with less than 10 GB free. `notre fleet run --fresh` runs one command in a new copy.
8. `fleet.processListWaitMs`: how long a list of processes waits for the machines that run some; after it you see the last known ones with their age (250 ms).
