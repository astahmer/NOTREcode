---
readme: plugins/host-monitor/README.md
---

See what the machine NOTREcode runs on is doing and how much of it is NOTREcode: the Machine panel shows CPU, memory, load, disk and network with their recent history, what the server, supervised processes, agent CLIs (claude, codex, opencode), test runs and workers use, and every process with the NOTREcode owner that started it. The same operations, `machine.metrics`, `machine.processes` and `machine.kill`, serve the CLI, MCP and the palette, and read a paired machine too.

## Use cases

1. **Why is my laptop hot?**: open the Machine panel from the palette; the tiles show the machine, "NOTREcode on this machine" shows which agent CLI, test run or dev server is the heavy one.
2. **Stop a runaway**: filter the table, press Stop on a process NOTREcode started and confirm on the row; the server, the supervisor and your own processes are never offered.
3. **From a terminal or an agent**: `notre machine metrics`, `notre machine processes --scope notrecode --sort memory`; an agent can read both, only a person can run `notre machine kill <pid> --yes`.

## Key settings

1. `host-monitor.intervalMs`: how long one reading of the machine is shared (default 1000).
2. `host-monitor.historySize`: how many readings the charts keep (default 120).
