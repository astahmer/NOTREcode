# @notrecode/host-monitor

The Machine panel and its operations: this machine's CPU, memory, load, disk and network with a short history, what
notrecode causes on it, and every process with the NOTREcode owner that started it (golden rule 13). Built from Activity
Monitor, btop, htop, Stats and Grafana's node dashboards: summary tiles with a history graph (Stats, btop), load
against cores (Grafana), a sortable process table with one text filter (htop) and a notrecode / All scope (Activity
Monitor's View). What none of them do: attribute each process to the notrecode owner that started it, read a paired
machine through the same operation, and end only processes notrecode owns, person-only, confirmed inline. Per-core meters,
temperatures, disk I/O and per-process network need per-platform tools the sampler does not run.

## Operations

| Operation              | Kind     | What it does                                                                                                                                                                                   |
| ---------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `machine.metrics`      | query    | CPU, load against the cores, memory used (macOS: app + wired + compressed, as Activity Monitor), the home volume, network rates, the history, and notrecode's usage per owner, heaviest first. |
| `machine.status`       | stream   | CPU, load, memory and disk only, without listing a process: one reading at once, then one each time a shown value changes. `worker` follows a fleet worker (the Fleet panel's rows).           |
| `machine.processes`    | query    | Every process with CPU (htop's delta of CPU time over the interval), memory, CPU time and its owner; `scope: notrecode`, `sort`, `query`, `limit`.                                             |
| `machine.watch`        | stream   | Internal: the open Machine panel’s feed, the two readings and the limits as one, sending only what changed since the last.                                                                     |
| `machine.targets`      | query    | The machines the two readings can read: this one, each paired machine it holds a grant for, and each fleet worker with what it last reported.                                                  |
| `machine.kill`         | mutation | SIGTERM to one process notrecode owns, checked again against a fresh reading; never the server or the supervisor. Person-only, `confirm: true`. Not offered for a paired machine.              |
| `machine.limits`       | query    | The processes plugin's per-command limits against this machine's attributed processes: running count, the newer `surplus` past `max` and the agents past it (`leftAlone`). Read-only.          |
| `machine.endSurplus`   | mutation | SIGTERM to the killable surplus past one limit (or every limit), never an agent, re-reading ownership first; person-only, `confirm: true`.                                                     |
| `machine.programs`     | query    | Internal: the five programs that used most of the processors between the last two background readings, names and shares only, for `traces.stops`.                                              |
| `peers.host.metrics`   | query    | Internal: answers `machine.metrics` for this machine to another installation holding a `host` grant.                                                                                           |
| `peers.host.processes` | query    | Internal: the same for `machine.processes`.                                                                                                                                                    |

`host` on the two readings names a paired installation (`notre://<its key>/host/<name>`): the call goes through
federation's `peers.call` and the other installation's own sampler answers, so the fleet view reads every machine through the same
operations. This plugin adds both operations of other installations to `peers.operations` when federation is loaded.

The panel's header picks the machine (Grafana's instance picker, Netdata's node filter) from `machine.targets`, and the pick
is in the URL alongside the process sort, scope and filter (`host`, `sort`, `scope`, `query` under `p.host-monitor`).
A link without a scope uses the configured scope. A paired machine that does not answer shows "not reachable" with its error and
Retry, and is not followed until Retry. `worker` on the two readings names a connected fleet worker: the call goes
through fleet's `fleet.readHost`, and the worker samples its own machine over the channel it already holds, without
pairing. A worker that does not answer shows its error, how to check it and Retry. End is offered only on this machine.

The open panel follows `machine.watch` instead of asking: a reading every 2 s while it is on screen and in use, every 10 s
once nobody touched the page for 30 s (the next input brings the 2 s back), and nothing at all while the page is hidden,
paused or behind another tab. Opening the panel, a new sort, scope or filter, and End read once at once. The feed reads
through `machine.metrics`, `machine.processes` and (while a limit is configured) `machine.limits`, on this machine, a paired machine or
a worker alike, and sends only the history points and the process rows that changed; `watch-feed.ts` holds both ends.
The feed is served to the owner, and to a client granted `@admin` that is also served those three reads (`@tools`): it
hands out nothing they would refuse. A page refused the feed asks for its readings at the same pace instead, and gets what
they answer it.

## Owners

`attributeOwners` walks the process tree from what notrecode is known to start: this server (`server`), the processes
supervisor (`supervisor`) and each process it records with its thread (`supervised`), this installation's session helpers
(`helper`), fleet workers (`worker`), other `notre` titles (`notre`), and, anywhere under the first four, harness CLIs (`harness`: claude, codex, opencode) and test runners
(`test`: vitest, playwright, jest). A plain child of the server is `child`. Everything else is the person's own and has no
owner. A harness CLI's thread is unknown (null) until the runtime that starts it records one, and between two turns.

A session helper keeps an agent CLI alive across server restarts, so after one its parent is no longer the server: its title
names its home, and that says whose it is. Another installation's helper, a terminal UI or a REPL share the row
"Other notrecode processes". A helper cannot be ended from here; ending its CLI ends it.

## Surplus over a spawn limit

`machine.limits` reads the `limits` configured on the processes plugin and counts the processes attributed to notrecode:
anything a person started themselves has no owner and is not counted. Processes are ordered by pid, the oldest stay up
to `max`, the newer ones are `surplus`. The Machine panel shows a notification per limit with one-click End surplus, and
`machine.endSurplus` re-reads the machine before ending only the killable ones (never the server, the supervisor or a
process notrecode did not start); it is person-only and requires `confirm: true`.

An agent past the limit counts, but End surplus leaves it alone and its row says why: it may be in a turn or have background
work, and after a server restart nobody here can tell at once. This holds for the agent's CLI, however it was started, and for
every process it runs under; a surplus tool an agent started (a second `tsrs`) is still ended. End on the row asks first and
ends one agent.

## Sampling

One background read: a `ps` every 30 seconds, which logs the parents of a `tsc` past 4 GiB and keeps the largest programs since the one before (`machine.programs`). Any other reading is taken when somebody asks and shared for `intervalMs` (default 1 s); the history (default
120 points) grows only while somebody reads. macOS reads `ps`, `sysctl`, `vm_stat`, `netstat -ibn`, `df`; Linux reads
`ps`, `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, `/proc/net/dev`, `df`. On macOS a process's memory is its own (`top -l 1 -stats pid,mem`, read at most every 10 s, as
Activity Monitor shows it); on Linux it is `rss`, which counts shared pages in every process. A probe that does not answer is listed in
`unavailable` with the step that would make it answer.

## Not yet

Per-core meters, temperatures, disk I/O rates and per-process network (btop, Stats) need per-platform tools.
`machine.kill` on a paired machine and a `host` grant issued by pairing are not built.
