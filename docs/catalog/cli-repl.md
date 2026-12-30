---
readme: plugins/cli-repl/README.md
---

The terminal REPL: `notre`, `notre repl`, `notre -c` and `notre --resume [<id>]` open a durable thread on the terminal, stream each turn as it runs and take slash commands, `@` mentions and `!` shell commands. On by default.

## Use cases

1. **Work with an agent from a terminal**: `notre` opens the REPL on this project; each message starts a turn, its text streams as it runs, and `/steer` or `/now` corrects a turn that is going the wrong way.
2. **Pick up where you left off**: `notre -c` continues the latest thread of this project, `notre --resume` opens a picker of its recent threads, `notre --resume <id>` one thread by a unique prefix.
3. **Answer approvals without leaving the prompt**: a parked tool call shows its reason; `y`, `n` or `a` (approve for the rest of the thread) answers it, `/approve` and `/reject` do the same by name.
4. **Point the agent at files**: `@path` mentions attach a file's contents to the message, with Tab completion, and `!<command>` runs a shell command through `shell.run`.
5. **Use the slash commands you know**: `/help` lists every command, `/clear`, `/resume`, `/effort`, `/permissions`, `/hooks`, `/agents`, `/export`, `/memory` and `/doctor` call the operations that already exist, and a mistyped command gets a did-you-mean. The same table and alias setting drive the TUI.

## Key settings

1. `cli-repl.aliases` adds slash names: a map from alias to an existing command or operation id (`{"cost":"usage"}` makes `/cost` run `/usage`), empty by default.
2. `cli.defaultInterface` (`repl` or `tui`) decides what a bare `notre` opens.
