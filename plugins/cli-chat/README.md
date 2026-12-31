# @notrecode/cli-chat

`notre chat`: one agent turn from the shell. `notre chat "<prompt>"` starts a new thread, `notre chat <thread> "<text>"`
continues one, and `notre chat <thread> --follow [--after <cursor>]` attaches to the turn already running there without
starting or stopping anything. The answer streams to stdout, progress and permission requests to stderr; `--yes` approves every
waiting tool call, a terminal asks `y/n`, a pipe fails fast with the opt-ins that let it run.

It adds no operation: a turn is `messages.send` + `agent.run` followed through `agent.events` and `runs.watch`, the
same turn code the REPL and `notre -p` drive (`@notrecode/agent-loop/cli/turn`). `--remote` runs the turn on a server
through the CLI's own caller. `--workspace` and `--permission-mode` call `workspaces.*` and `approvals.setMode` by id,
so the command still runs with those plugins off.

Turning this plugin off removes `notre chat`; `notre -p` (cli-headless) and the REPL (cli-repl) stay.
