# @notrecode/cli-repl

The terminal REPL: `notre`, `notre repl`, `notre -c`, `notre --resume [<id>]` and `notre "<prompt>"` on a terminal. One
plugin per CLI surface ([decided](../../tooling/composition/README.md#decisions)): the REPL here, chat and headless in their own plugins, the turn
code they share in agent-loop (`@notrecode/agent-loop/cli/turn`).

## What it owns

1. `src/repl-loop.ts` — the loop: a durable thread, turns streamed as they run, steering while a turn runs, permission requests
   answered with `/approve` or a bare `y` / `n` / `a`, `!` shell commands (`shell.run`), `@` mentions, the slash commands
   below, a plugin's composer `/` command run as its operation's `notre` command, and the trigger supervisor that runs
   while the prompt is up.
2. `src/repl-commands.ts` — re-exports the shared slash table in `@notrecode/cli-plugin/slash-commands` (`/new`,
   `/clear`, `/threads`, `/switch`, `/resume`, `/model`, `/effort`, `/agent`, `/agents`, `/permissions`, `/hooks`,
   `/approve`, `/reject`, `/stop`, `/steer`, `/now`, `/tree`, `/diff`, `/plan`, `/context`, `/status`, `/doctor`,
   `/export`, `/memory`, `/project`, `/detach`, `/help`, `/exit`, `/quit`). `/clear`, `/resume`, `/effort`,
   `/permissions`, `/hooks`, `/agents`, `/export`, `/memory` and `/doctor` call their existing operations through the
   kernel. `/init` is left out because no operation exists for it. Any other `/<command …>` runs the CLI command with
   that path, and an unknown command gets a did-you-mean.
3. `src/contracts.ts` — the `cli-repl` setting `aliases`: a map from an extra slash name to an existing command name or
   operation id (`{"cost":"usage"}` makes `/cost` run `/usage`), empty by default so only the built-in names work. The
   line REPL and the TUI read the same table through `config.resolve`; a pack turns Claude Code names on here.
4. `src/line-editor.ts` — the raw-mode line editor, a pure reducer (cursor, Ctrl-A/E/U/K/W, history, Tab completion of
   slash names and `@` mentions).
5. `src/thread-picker.ts` — the `--resume` picker, a pure reducer over the same keys; imported only where it opens.
6. `src/mentions.ts` — `@path` mentions and `--attach` files into message parts and attachments, and the `@` completion
   rows. `@notrecode/cli-repl/mentions` is what chat and headless read too.

## How the CLI hosts it

The loop never imports the CLI. What only the CLI knows arrives as a `ReplShell` in `ReplLoopOptions.shell`: its table
commands and generated commands (for `/help` and Tab), the generated command an operation is exposed as, and how a table
command or a generated command runs on the current backend (this process, or the shared server's connection).
`apps/cli/src/commands/repl.ts` (in-process) and `apps/cli/src/shared-server/thin-repl*.ts` (thin client) build it;
`apps/cli/src/repl-shell.ts` holds the part both share.

## Proof

1. `test/line-editor.test.ts`, `test/thread-picker.test.ts` — the reducers; `artifacts/resume-picker.txt` is what the
   picker draws (refresh with `NOTRECODE_SCREENSHOTS=1`).
2. `test/repl-input.test.ts` — steering and slash-argument parsing; every slash command names contract operations.
3. `test/prompt-before-boot.test.ts` — the prompt is drawn before the boot, and an initial prompt starts the boot first.
4. `test/model-routes.test.ts` — `/model` sets the agent CLI from its own id; a choice belongs to its thread.
5. `test/picker-lazy.test.ts` — the picker is reached only through a dynamic import.
6. `test/status-lines.test.ts` — `/status` reads `runtime.info` by id, pinned to its contract at typecheck.
7. `test/slash-commands.test.ts` — the shared alias table decodes, every new command calls its operation on a real
   kernel over a scratch home, `/cost` reaches `/usage`, and unknown commands get did-you-mean;
   `artifacts/slash-commands.txt` is the recorded session (refresh with `NOTRECODE_SCREENSHOTS=1`).

The CLI keeps the end-to-end proofs that need its process: `apps/cli/test/repl.test.ts`, `repl-contributed.test.ts`,
`repl-complete-pty.system.test.ts`, `resume-picker-lazy.system.test.ts`, `repl-prompt-lazy.test.ts`, `bundle-ascii.test.ts`.
