# @notrecode/terminal

A terminal panel: a login shell (`$SHELL -l`) in the thread's workspace, drawn with xterm.js, that survives page
reloads, kernel restarts and server restarts because the processes supervisor owns it. Owner only.

References: DSH's terminal drawer and dshfiles' `sidebar-terminal` (selection → composer excerpt, MIT, excerpt rules
ported in `src/ui/excerpt.ts`), VS Code's integrated terminal in its Panel (bottom area, ⌘J), Linear/Raycast for the
quiet single-action overlay.

## Operations (`@notrecode/terminal/contracts`)

| Operation          | Kind         | What it does                                                                                                                                                                                                                                                                  |
| ------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `terminal.open`    | mutation     | Opens (or finds again, by `key`) `terminal:<thread or here>:<key>`: `processes.start` with `terminal: { cols, rows }`.                                                                                                                                                        |
| `terminal.list`    | query        | The terminal processes, newest first; `thread` keeps one thread's.                                                                                                                                                                                                            |
| `terminal.input`   | mutation     | Types into it (`processes.input`).                                                                                                                                                                                                                                            |
| `terminal.run`     | mutation     | Runs code in the first of `open` (keys) whose shell is at its prompt, else in a new terminal, and answers which; `folder` runs it in that folder of the workspace.                                                                                                            |
| `terminal.resize`  | mutation     | Sizes it (`processes.resize`).                                                                                                                                                                                                                                                |
| `terminal.follow`  | subscription | Its output byte for byte: the recent screen (2 000 lines), then each chunk (16 ms reads of the log, 250 ms once it is quiet), `Running` when what the shell runs in the foreground changes (read about once a second, every 5 s once quiet), then `Ended`.                    |
| `terminal.close`   | mutation     | Hangs it up and ends its group (`processes.stop`); its log stays readable.                                                                                                                                                                                                    |
| `terminal.openApp` | mutation     | Opens the thread's workspace folder in this machine's desktop terminal (Ghostty, iTerm2 or Terminal; the `app` setting names one): a window on the machine notrecode runs on, and nothing of any block runs in it. A person only, from a page on that machine, on macOS only. |
| `terminal.apps`    | query        | Whether this page is on the machine notrecode runs on (`here`), the app **Open in <app>** would start there, and the setting that names another. It starts nothing.                                                                                                           |

Every call first checks the caller is the installation owner (its session says so, or an in-process caller rooted at
the owner, as `webmcp` checks) and otherwise fails `TerminalRefused` before anything starts. A non-loopback bind always
has sessions: without `web-auth`, `notre serve` binds loopback only. The terminal ops are in the `@admin` exposure group.

## Panel

`terminal` panel kind, `opensIn: 'bottom'` (the layout's bottom dock, `Ctrl+Alt+J` toggles it), several instances
allowed. A panel names its shell by its own panel id, so a reload opens the same key and replays the screen. xterm.js
and its stylesheet load in their own chunk only when a terminal panel mounts (`src/ui/xterm-view.ts`). Selecting output
shows **Add Terminal 3-4 to chat** (also ⌘⇧E / Ctrl+Shift+E): the selection (4 000 characters at most) becomes an
annotation draft of the thread (`annotations.add`), the chip the composer sends as a quote.

Closing a terminal panel whose shell runs something asks first, as VS Code's and iTerm's terminals do; a shell at its
prompt closes silently. To find the foreground process group, `src/shell-reader.ts` reads the shell's own `ps -p`
row. Only when another group holds the foreground does it use `ps -A` to name that group's commands. Background
jobs and prompt helpers such as a git-status daemon do not count. The panel sends the question as `IslandEvents.ClosePrompt`. The
layout asks it on every close of that panel. A shell exiting non-zero sends `IslandEvents.Alerted`: in the hidden bottom
panel, its status item flashes a dot. The per-second read leaves no span (one a second per terminal would flood the
trace store); a failed read counts as nothing running.

A follow slows down once nothing was printed or typed for 3 s (`src/follow-pace.ts`): 4 log reads a second instead of 62,
and a `ps` and a record read every 5 s instead of every second. `terminal.input` and `terminal.close` wake it at once, so
an echo is as fast as before; output nobody typed for can show up to 250 ms late (`followIdlePollMs`).

**Show or hide the terminal** (`page.terminal.show`, human authority): with a terminal panel of the open thread it
shows the bottom panel and focuses that terminal; while the bottom panel shows a focused terminal it hides the panel
(the toggle); with no terminal open it opens one in the bottom panel. The shell action `terminal.show` runs the decision
(`src/show.ts`), with the existing `panel.open` layout path and `ToggledBottom` / `ActivatedTab` messages. ``Ctrl+` `` is
not bound by default here: the page's current key grammar cannot spell it and this base has no keymap preset; a keymap
preset or the person binds it to `page.terminal.show`.

**Run in terminal** (a shell block of an answer, a package.json script) runs the code in the first of the open terminals
it may go to that is at its prompt and not taken, else in a
new one; a terminal that runs something (`npm start`) is passed over. The page sends `open` keys and shows the terminal
the answer names (`from` in `runInTerminalCommand`); code stays out of panel params, so a reload runs nothing. The server
decides, one press at a time: a taken terminal is waited for before the ones after it, at most two open ones are tried,
and when none is free it waits briefly only for one starting or still settling; busy and not starting is not asked
again.

**How the server recognizes a prompt.** One `sh` invocation reads the shell's own `ps` row and the terminal modes
from `stty -a`. The shell must still hold the foreground and its process must still be a recognized shell. If either
read fails, the check fails. The server can reuse `sh`, `bash`, `ash`, `rbash`, `zsh`, `fish`, `ksh`, `mksh`, `tcsh`,
`csh`, `yash` and `pwsh`. It cannot reuse `dash` or a shell replaced by `exec tmux`.

- Every prompt requires `-icanon` and `-echo`. For reusable shells, `-echoe` rules out a prompt. The check also
  requires `isig` except for `ksh` and `mksh`. Only `fish` may keep `lnext = ^V`, and only with `-iexten`.
- `nu` and `elvish` qualify only in a new terminal. They allow `-echoe` and `-isig`, and accept `lnext = ^V` only with
  `-iexten`. Their raw terminal modes can also match a program started in the shell's own process group.
- Some shell questions use the line editor itself. The check cannot distinguish zsh `vared` or bash `read -e`
  from a command prompt.

**Reusing a terminal.** Ctrl+C goes first, so a half-typed
line or open quote never joins the code; after the keys are typed the terminal stays taken until its echo is quiet, or
after 1 s until the shell no longer reads a line or its output is quiet, at most `startupMs` longer, so a long block
survives the next press and a printing job cannot hold it for ever. A reused terminal that does not come back is left
alone and the next idle open one takes the code (a new one only when none is), while a fish that prints nothing for Ctrl+C
counts as back after 300 ms at its prompt. A script runs in its own folder by full path, wherever the terminal is: `folder`
resolves against the workspace (absolute stays), and a missing path or one that is not a folder is refused before a pick. A code
block's button sends `folder: ''`, so the block runs at the thread's workspace root wherever its shell moved to: the `cd`
stands on its own line before the code, never joined to its first line with `&&`, which a background job would take into
the background whole (`cd '<w>' && pnpm dev &` leaves bash where it was) and `||` would read as its own. Code over one
`terminal.input` is sent in pieces of at most 65,536 characters, never split inside a surrogate pair. A new terminal gets
the code only at a prompt too (`nu` and `elvish` count here): when none shows within `newShellMs` (30 s; a slow or asking rc
file, or `dash`, whose prompt cannot be read), nothing is typed, and the terminal says so and what to do next.

**A press shows at once and runs once.** The page makes the key of the terminal it may need (`{new.key}`), so its tab is on
screen before the server answers, and the panel and `terminal.run` find the same shell under that key. While a press is
unanswered the block's button says "Starting…", and pressing again only shows the tab. The server holds the same rule for
every caller: the same code, thread and folder, pressed again while its run is on its way or still runs, answers the
terminal it went to and types nothing. "Run in a new terminal" in the block's menu leaves `open` out, which always opens
another. `terminal.follow` says what a run waits for (`Waiting`: the first prompt, or the prompt after Ctrl+C) and the tab
shows it under the screen. A shell starts 80 columns wide, and a command typed before the tab sets its own width echoes cut in
two, so a new terminal the page named waits for that first resize, at most `sizedWaitMs` (2 s).

**Starting the supervisor.** Opening a thread alone starts nothing. The supervisor starts when the pointer, focus or
a touch reaches a block's Run button, or when a terminal panel opens. Concurrent starts share one process. Once a new
server build is ready, it replaces an idle supervisor from an older build in the background. A busy one keeps running.

**Waiting for a new shell.** The server waits for the prompt and the panel width together. After the shell prints
something, the server can check the prompt after 20 ms of quiet and type after 50 ms. New output or a resize
invalidates an earlier result, even during a check. At the `newShellMs` deadline a final prompt check decides
whether to send the code.

**Open in <app> on <machine>** names the server because a forwarded port can look local. The menu hides this row
when the server has no machine name or the connection is remote or unknown.
The action opens the thread's workspace folder in the desktop terminal this machine
has, as data in `src/apps.ts`: Ghostty, iTerm2 and Terminal, in that order, the first found unless `app` names another.
All three are started the same way, `/usr/bin/open -a <the bundle found> <folder>`: each declares the folder document type
(`public.directory`), so `open` hands the folder over; Ghostty's own CLI has no `+new-window` on macOS, and its
`open -na … --args --working-directory=…` shape does not hold beside a running instance. The bundle's path is passed, never
a name, so the app found is the app started. The folder is
one argument of its own, resolved from the thread (`workspace.root`), never taken from the page, and no code of a block is
passed on; a thread with no folder is refused, never opened at the home folder. Only a person: the operation carries `personOnly`, so an agent's call is refused with the step a person takes;
only from a page on the machine the server runs on, since the window opens on that machine's screen (the transport's live
session says so, and an unknown session is refused; a page that reaches the server through `ssh -L` looks like one on this
machine, so its window opens on the server's screen); only on macOS; and with no app found, the refusal names
`plugins.builtin.terminal.config.app`. The block's button is contributed at load, named after the app found, and marked
`local`, so a page served from another machine draws none. A window is started through `@notrecode/host/launch`, shared
with `host-open`, so no shell is involved.

## Tests

`pnpm exec vitest run plugins/terminal/test`

- `test/open-app.test.ts`: the app started at the thread's folder with no code, the configured app over the first
  found, and the refusals (not a person, not the owner, not this machine's page, not macOS, no app, no folder) before any
  program starts; every app is a stub bundle that records its argv.
- `test/follow-pace.test.ts`: how often a terminal in use and a quiet one are read, and that a key ends a quiet one's wait.
- `test/terminal.test.ts`: a caller from another installation is refused on every call before a supervisor starts;
  the excerpt's line labels, last-row rule and bound.
- `test/foreground.test.ts`: the foreground commands from macOS and Linux `ps` rows (prompt, running, helpers ignored).
- `test/shell-reader.test.ts` covers the prompt check, unreadable state and when to list all processes.
- `test/fresh-prompt.test.ts` covers resizing before and after a prompt and output arriving during a check.
- `test/terminal-ui.effect.test.ts`: the panel's close question while its shell runs something, its alert on a failing exit.
- `test/terminal-show.test.ts`: `page.terminal.show` decodes as UI data, and its pure decision opens a terminal in the
  bottom panel when the open thread has none, shows the open thread's hidden terminal, and hides the panel when a
  focused terminal sits in the bottom panel.
- `test/terminal.system.test.ts` (real supervisor): open by key, type, follow the echo, reopen the same key returns the
  same pid, it lists as a terminal process, close ends the follow with `Ended`; `terminal.run` takes a free
  terminal, drops a half-typed line, and opens a new one while `cat` or `read` runs.
