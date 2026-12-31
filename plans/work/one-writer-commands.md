---
work: plan
id: z5q54kdc
workstream: rcjhw814
short: Commands
audience: internal
---

# A command that changes something goes to the running server

Status: `DECIDED` 2026-12-25 by the orchestrator (thread:ae2be877-ed41-4a45-a3a9-e7aab9a6eb46), the owner may veto. From ask `y842dsy5`;
the work item is ^dbwrt5k2 in [database-speed](database-speed.md).

A changing `notre` command writes to the database in its own process while the server runs. It should go to the server by itself. Two
faults found on the way are repaired first.

## What an agent may do with `--remote`

Decided 2026-12-25 by the orchestrator, after both repairs went live at 04:37 and one read on the live server was recorded as the agent
that sent it:

- The notrecode MCP tools stay the first choice. `--remote` is allowed for reads and for actions on the agent's own thread.
- Before the first `--remote`, check that both `NOTRE_THREAD_ID` and `NOTRE_AGENT_ID` are set. If one is missing, use only MCP tools:
  agent programs started before 24 December 21:48 do not have them and arrive as the owner.
- An agent never approves, answers or sends in the owner's name, and never removes or changes `NOTRE_THREAD_ID` or `NOTRE_AGENT_ID`.
- A plain `notre` command without `--remote` stays off the live installation.

## Order

- [x] (a) Beside a running server a command never changes the database's layout; it stops before it does anything and gives one command to go on. A plugin's first steps are allowed when they touch only its own new tables. On main and live since 2026-12-25 04:37 (95f5c4751589) (from y842dsy5) ^cmdhd4x7 #internal
- [x] (b) A `--remote` command from an agent's shell arrives as that agent. The names it carries can only narrow what the owner's token allows; a token that is not the owner's may name nobody. A security fault, so it does not wait for (a). On main and live since 2026-12-25 04:37 (b656fedfb0ea) (from y842dsy5) ^cmdca6r3 #internal
- [x] (c) Thread metadata writes without paths (cmdrt9w5): rename, archive, unarchive, mark, markAllRead and see declare the running server as owner. Proof: apps/cli/test/thread-write-owner.test.ts and bundled scratch rename without a server. ^wr7thm35 #internal
- [ ] (c) Every changing operation goes to the server unless its own definition says "local". Only after (a) and (b) have been live for a day without a surprise, in groups, the ones agents use most first (from y842dsy5) ^cmdrt9w5 #internal
- [x] `notre doctor` asks the running server even across builds. Proof: apps/cli/test/doctor.test.ts, five tests passed (from y842dsy5) ^cmddc8k2 #internal
- [ ] `notre ops run` fills in the calling thread when a query leaves `thread` out, and the answer does not say so: on 2026-12-25 a `usage.report` meant for all threads held only the caller's own 93 calls. The answer names the thread it was narrowed to, and the command has a documented way to ask for all threads (from x4rw0qh4) ^nrwtd7k4 #internal

## Conditions

1. (b) is tested with an approval, a question's answer and a send in the owner's name, each through `--remote` from an agent's shell:
   allowed before the repair, refused after it.
2. The rule for agents above holds until an agent has to prove who it is (^agntkn8q).
3. An agent that removes the names from its shell counts as the person. That is ^agntkn8q in [disk-writes](disk-writes.md), not part of this.
4. What writes the live database goes to a server that answers. It runs locally only without a live server or with `--local`. Secret
   values never appear in traces, logs or errors on either way.
5. (a) lets reads work when no step waits. Its message is one sentence and one command. A newer build on a scratch home behaves as before.
6. A call that was sent and not answered is never sent again and never run locally. The command says that it is not known whether it
   was done, and names the real command to look with where one exists.
7. (c) goes in groups, not all 418 changing operations at once.

## What stays local

- Replace or repair the server: `serve.restart`, `installation.update`, `installation.restore`, `installation.fetchUpdates`,
  `installation.keepLocalChanges`, `installation.dropLocalChanges`, `toolchain.update`.
- Needed when the server hangs: `server.ownerToken`, `processes.shutdown`, `machine.kill`, and the ones marked local below.
- A folder whose project has its own settings or plugins, because the server would apply its own instead (`DrivingSettings`).
- `serve`, `setup`, and `update` are written by hand and are not in the registry.

Settings, plugins and secrets, read in the code on 2026-12-25 and not yet proven by a run:

| Operations | Writes | Goes |
| --- | --- | --- |
| `config.set`, `unset`, `undo`, `revert`, `write` | files; the database only on a host that keeps its settings there | local |
| `config.import` | files, and calls other operations that may write the database | server |
| `plugins.disable` | files | local |
| `plugins.enable`, `install`, `update`, `sync`, `applyRecommended` | files; loading the plugin can run its database steps | server |
| `plugins.configure`, `remove`, `create`, `publish`, `allowNetwork`, `followRevert`, `whatsNewAck`, `catalog.addSource`, `catalog.removeSource` | files, as far as read | open: settle by a run |
| `secrets.set`, `secrets.remove` | the value in a file or keychain, its times in the database | server |
| `secrets.grants.*`, leases of shared secrets | database | server |

## When the server does not answer

- No live server: the command runs locally, as today.
- Busy before the call: it waits up to `server.busyWaitMs`, says so after 5 seconds, then stops with "nothing was sent".
- Sent, no answer: condition 6. A long call to a healthy server is not cut off.
- An older server that does not know the operation or a field: the command says which side is older and names the restart. It never runs
  locally instead.

## Measured

`threads.create`, built program, scratch home, in turn, 7 runs each, Mac at load 7 to 7.5: middle 1.09 s (0.73 to 1.93) in the
command's own process, 0.32 s (0.24 to 0.82) on the server. The home was nearly empty and calm, so this does not show the wait on a busy
live server or the start with real plugins. Finding the server by itself is not in these numbers.

Not checked: how often live commands write beside the server, the time between an update and the restart, and which of the 58 input fields
that look like a path must become a full path before sending.
