# @notrecode/tui

The full-screen terminal UI: sidebar threads with search, a timeline with Markdown and code blocks, compact tool rows that expand, inline permission request and review cards, a composer that sends or steers, an agent/model picker, a palette listing every exposed operation, a `/review` screen listing a thread's changed files with its changes in the diff pager, and a status line with the run state, the budget and the plugins' status items. It is one more channel: every read and write is a kernel operation through an SDK `Connection`, so the same TUI drives the local runtime or a remote server.

```sh
node apps/tui/src/main.ts                                    # local runtime (this project, ~/.notrecode)
NOTRECODE_TOKEN=… node apps/tui/src/main.ts --url http://host:7340   # a server started with `notre serve`
node apps/tui/src/main.ts --help
```

`notre tui` is the intended entry (the CLI wires it; see "Hook for `notre tui`" below). Flags: `--url`, `--token-env NAME` (default `NOTRECODE_TOKEN`; a token is never taken from argv, so `ps` never shows it), `--home`, `--project`, `--color auto|truecolor|256|16|none`, `--mouse` / `--no-mouse` (default: the `tui.mouse` setting, on), `--measure`.

`notre tui --url` drives one of two servers and refuses every other address before it calls it: this machine's own (a loopback address on the port this installation serves, or the address a `notre serve --port 0` recorded), or a server `notre servers add` paired, whose stored token it uses. The refusal names the address, says it is not paired and prints the `notre servers add <name> <url> --code <code>` that pairs it; no token is printed for an address that is not one of those, and an address that is no URL gets its own message with an example. Proof: [../cli/test/tui-url-paired.test.ts](../cli/test/tui-url-paired.test.ts).

Recorded output: [artifacts/](artifacts/) (`*.txt` plain frames, `*.ansi` the truecolor bytes, `cat` them in a terminal), refreshed with `NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/tui/test/flows.test.ts`. Screens at fixed sizes: [test/\_\_screens\_\_/](test/__screens__/).

```
┌─ threads 4 ──────────┐┌─ Fix the flaky watcher test ─────────────────────────┐
│/ search              ││  ▸ fs.edit path=packages/runtime/test/wa… ⏸ permission │
│● Fix the flaky watch…││                                                      │
│  Port the inbox to t…││ ⏸ Permission needed                                    │
│  Budget alerts for n…││ fs.edit changes the workspace and the permission      │
│                      ││ mode is ask.                                         │
│                      ││ [a] approve  [r] reject  [esc] later                 │
│                      │└──────────────────────────────────────────────────────┘
│                      │┌─ message · enter sends · ctrl+j newline ─────────────┐
└──────────────────────┘└──────────────────────────────────────────────────────┘
 local  ⏸ permission  default  budget 42%  ✉ 3 !1  ctrl+p palette · ctrl+o model …
```

## Keys

Keyboard first, mouse on by default ([Mouse](#mouse)). The status line right-aligns the keys of what you are doing now (`enter send` in the composer, `a approve` on a permission request card, `esc close` in an overlay, `s Start twice` on a screen row), whole groups only and cut from the end at narrow widths. `F1` (or `?` outside the composer) opens the keys: `c` what is happening now, `a` the keys by context, the rest every key (`←→` pages, `↑↓`/`pgup`/`pgdn` scroll). It never runs an action behind it; any other key closes it. The hints come from [src/app/key-help.ts](src/app/key-help.ts), which reads the model alone.

| Keys                                      | What                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctrl+p`                                  | Palette: actions that apply now, every exposed operation (`tools.list`), threads matching the query                                                                                                                                                                                                      |
| `ctrl+o`                                  | Agent and model picker (`agents.list`, `models.list`); the choice goes to the next `agent.run`                                                                                                                                                                                                           |
| `ctrl+n`                                  | New thread (the first message creates it and names it)                                                                                                                                                                                                                                                   |
| `ctrl+f`, `/` in the sidebar              | Search threads: fuzzy titles at once, `threads.search` full-text hits appended                                                                                                                                                                                                                           |
| `/` in the timeline                       | Find in this thread: one literal case-insensitive query over the rows the frame draws, `enter` and `↑↓` walk the matches (wrapping, with a `3/7` count), `esc` gives the reading place back (the palette's `Find in this thread` row does the same)                                                      |
| `ctrl+b`                                  | Toggle the sidebar                                                                                                                                                                                                                                                                                       |
| `tab` / `shift+tab`                       | Move focus: sidebar, timeline, card, composer                                                                                                                                                                                                                                                            |
| `enter`                                   | Send; while a turn runs, steer it at the next step (`agent.steer mode: next-step`)                                                                                                                                                                                                                       |
| `meta+enter`, `ctrl+s`                    | Steer now (`mode: now`: the model call in flight is cut and the next step starts with the message)                                                                                                                                                                                                       |
| `ctrl+j`                                  | Newline in the composer (a bracketed paste keeps its newlines and never submits)                                                                                                                                                                                                                         |
| paste 4+ lines                            | Collapses to `[pasted 42 lines]`; a click or Enter expands it inline, a click on the header collapses it, Enter then sends the full text                                                                                                                                                                 |
| `ctrl/alt+←→`, `cmd+←→`                   | Move by word (`alt+b/f` too); `cmd` moves to the line start/end (the super modifier kitty and Ghostty send)                                                                                                                                                                                              |
| `shift+←→`, `shift+ctrl/alt+←→`           | Extend a selection by grapheme or word; `shift+↑↓` extends across lines; typing replaces it                                                                                                                                                                                                              |
| `home/end`, `ctrl+e`                      | Line start/end; `shift+home/end` selects to the draft start/end; `ctrl+a` or `cmd+a` selects all                                                                                                                                                                                                         |
| `ctrl+u/k/w`, `ctrl/alt+backspace`        | Delete to line start/end, the previous word, or a word forward (`alt+d` or `ctrl/alt+delete`)                                                                                                                                                                                                            |
| `/` in the composer                       | Slash commands: a filtered list of the REPL's commands and every exposed operation ([Slash commands](#slash-commands))                                                                                                                                                                                   |
| `esc`                                     | Closes what is on top: an overlay (palette, picker, keys, operation form, result or screen), the slash list, the sidebar search; with nothing open it does nothing (the draft stays)                                                                                                                     |
| `a` / `r` on the permission request card  | `runs.approve` / `runs.reject`; `esc` leaves it waiting for later (another shell, the web, the inbox)                                                                                                                                                                                                    |
| `i` `e` `x` `c` / `r` on a `/plugins` row | `plugins.info`, `plugins.enable`, `plugins.disable`, `plugins.configure` (the form opens on that plugin's id, `config: null` being the defaults) and, on a version row of the history the screen lists, `plugins.revert` twice: the version you chose is served again and its files written back to disk |
| `a` / `c` / `x` on the review card        | `reviews.accept` / `reviews.requestChanges` / `reviews.reject`                                                                                                                                                                                                                                           |
| `r` / `a` / `u` on a sidebar row          | `threads.rename` (the form opens on that row, the caret in its title), `threads.archive`, `threads.unarchive`; `v` lists the archived rows instead (`threads.list { includeArchived: true }`), where `u` restores the one under the cursor                                                               |
| `↑↓` `j k` `g G`, `enter`/`space`         | In the timeline: select a row, expand or fold a tool row (input and output)                                                                                                                                                                                                                              |
| `pgup` / `pgdn`, wheel                    | Scroll the timeline from any focus                                                                                                                                                                                                                                                                       |
| `ctrl+c`                                  | Stop the running turn (`agent.interrupt`), else clear the composer, else quit                                                                                                                                                                                                                            |
| `ctrl+q`, `ctrl+d` on an empty composer   | Quit                                                                                                                                                                                                                                                                                                     |

### Drafts

Unsent text belongs to the thread it was typed in. Switching threads — the sidebar, the palette, `ctrl+n` — leaves the
draft where it was, with its caret and its collapsed paste blocks, and picks up whatever that thread still holds; the
new-thread draft is a slot of its own. Twenty threads keep a draft, most recently left first; a draft that was sent never
comes back, and nothing is written to disk ([src/app/draft-history.ts](src/app/draft-history.ts)).

## Slash commands

Typing `/` at the start of the composer opens a list above it, filtered as you type (the exact name first, then names starting with what you typed, then fuzzy matches). `↑↓` / `tab` / `shift+tab` move, `enter` runs the selected row, `esc` hides the list and keeps the text, a click runs a row. A complete line (`/model scripted/default`, `/steer also run the tests`) runs on `enter` without the list; `//text` sends a message starting with `/`; an unknown `/word` says so in the status line (with a did-you-mean when a name is close) and keeps the draft.

| Rows                                                                                                        | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/new` `/threads` `/search [q]` `/model [id]` `/agent [id]` `/palette` `/help` `/exit` `/quit`              | The REPL's names (`plugins/cli-repl/src/repl-commands.ts` `replCommands`), done the TUI way (`/model` without an id opens the picker on the models)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `/approve` `/reject`, `/interrupt` `/steer <message>` `/now <message>`                                      | Only while a permission request waits / a turn runs; a command that needs its argument completes `/steer ` on enter instead of running                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/clear` `/resume [id]` `/switch <id>` `/effort [level]` `/permissions` `/hooks [status]` `/export` `/stop` | The shared terminal commands (`@notrecode/cli-plugin/slash-commands`): `/clear` and `/resume` move between threads, `/effort` reads or sets `models.route.get/set`, `/permissions` shows `approvals.getMode` and `policies.list`, `/hooks` runs `hooks.list`, `/export` runs `threads.export` and `/stop` stops the running turn                                                                                                                                                                                                                                                                                                           |
| `/tree` `/diff` `/context` `/status`                                                                        | The REPL commands that are one exposed operation (`threads.tree`, …, `runtime.info`), shown when the connection exposes it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/compact` `/plan` `/fork` `/rewind` `/clean` `/archive`…                                                   | The plugins' `ComposerCommand`s (`ui.contributions`, read with the tools; `terminal` where `run` drives the page): offered while the connection exposes the operation and the thread it needs is open. Enter runs it, or opens its form while a field is still to fill or words follow; `opens` moves to the thread the answer names. A screen or the TUI's own view of the same name (`/handoff`, `/usage`, `/inbox`) is listed first. `/clean` (tools-core) stops every background command this thread's agent started through `shell.endThreadJobs`, as Codex's `/clean` (its `/stop` alias) does; `/stop` still stops the running turn |
| `/<operation id>`                                                                                           | Every exposed operation (`tools.list`, loaded on the first `/`). `threadId` is filled from the open thread; it runs at once when nothing else is required and it is not destructive, else its form opens                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/copy`                                                                                                     | Copies the last assistant message of the open thread to the terminal clipboard through OSC 52 (the path a transcript selection copy uses); says when there is no assistant message. `ctrl+o` stays the agent and model picker                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/raw [on\|off]`                                                                                            | Toggles raw transcript mode (Codex's raw output mode): message text and Markdown source are drawn verbatim as plain text for clean terminal selection, and the rich rendering comes back when off. Bare `/raw` toggles; its state lives on the model as `raw` and in `islands['tui.transcript']`, and the paired action is `tui.transcript.raw`                                                                                                                                                                                                                                                                                                 |
| `/tui`                                                                                                      | Opens Codex's next-launch mode picker: Scrollback maps to the line REPL and Fullscreen to this full-screen TUI, saved as `cli.defaultInterface` through `config.set` without changing the running session; the preference is `interfaceMode` on the model and in `islands['tui.interface']`, and the paired action is `tui.interface.set`                                                                                                                                                                                                                                                                                                       |
| `/vim`                                                                                                      | Toggles Vim mode in the composer through `config.set tui.composer.vim` (off by default); see [Vim mode](#vim-mode)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

The names and one-line summaries come from the shared table in `@notrecode/cli-plugin/slash-commands`; [src/app/slash.ts](src/app/slash.ts) adds the TUI's own handlers (`/search`, `/palette`, `/interrupt`, `/copy`, `/raw`, `/tui`) and the screens and plugin commands on top. The `cli-repl.aliases` setting adds alias rows: `{"cost":"usage"}` makes `/cost` run `/usage`. The TUI reads that setting through `config.resolve` on connect and after every plugin generation.

## Vim mode

`tui.composer.vim` (default `false`, `notre config set tui.composer.vim true` or `/vim`) turns on modal Vim editing in the composer, ported from Codex's composer (`bottom_pane/textarea/vim*.rs`, Apache-2.0). Normal, insert and replace modes show in the composer title (`NORMAL`, `INSERT`, `REPLACE`); `esc` leaves insert or replace for normal, and `enter` sends in every mode (a slash command still runs from the list). Normal mode has `h j k l` and arrows, `w b e`, `0 $`, `G` and `gg`, `f F t T`, `/ ? n N` search with wrapping, counts (`3w`, `2dd`), `i a A I o O R`, `r<char>`, `x X s S D C ~`, `d c y` with motions, find and text objects (`iw aw iW aW`, `i(` `a(`, `i[` `a[`, `i{` `a{`, `i"` `a"`, `i'` `a'`, `` i` `` `` a` ``), `dd yy cc`, `p P`, `Y`, `u` and `ctrl+r`, and `.` repeating the last change. Replace mode overwrites graphemes and Backspace restores what it overwrote. The state lives as data on the model (`vim` in [src/app/model.ts](src/app/model.ts), `islands['tui.vim']` in a controller snapshot), so the TUI MCP sets the mode with `tui.composer.vim` and types through Vim with `tui.composer.type`. Recorded frames: [artifacts/vim-mode/](artifacts/vim-mode/). Proof: [test/vim.test.ts](test/vim.test.ts).

## Mouse

SGR mouse reporting (DEC modes 1000 + 1002 + 1006; 1002 is what reports a drag) is on unless `tui.mouse` is `false` (`notre config set tui.mouse false`), `--no-mouse` is given, or `TERM` names a terminal that cannot report it (`dumb`, `linux`, `vt*`). Every frame records what each drawn region, row and button stands for (`Frame.hits`); a report is resolved against the frame the user saw ([src/app/loop.ts](src/app/loop.ts)), so a click lands on what was drawn there.

The TUI also reads stdin bytes itself ([src/input/raw.ts](src/input/raw.ts)) and requests the kitty keyboard protocol (`CSI > 1 u`, flag 1: disambiguate escape codes) plus xterm's modifyOtherKeys level 2 (`CSI > 4 ; 2 m`) on entry, popping both on exit. Terminals that support neither ignore the requests and their legacy sequences still decode. Ghostty and kitty support both; Ghostty's docs list the kitty keyboard protocol as a supported terminal feature ([ghostty.org/docs/features](https://ghostty.org/docs/features)), and its `mouse-shift-capture` option can force shift+drag to reach the terminal even when an application asks for mouse reports ([ghostty.org/docs/config/reference](https://ghostty.org/docs/config/reference)). This is why the parser handles the kitty `CSI code;mods u` form, modifyOtherKeys `CSI 27;mods;code ~`, and the legacy CSI/SS3 forms together.

1. Press: a sidebar thread opens it; a timeline row selects it (again: folds or unfolds a tool row); a palette, picker or slash row runs it; `[a] approve` `[r] reject` `[esc] later` (and the review card's buttons) press that key; a click on the unfocused card focuses it; a press outside an open overlay closes it.
2. Wheel: scrolls the timeline (3 rows) or the operation result, moves the selection in the sidebar, the palette, the picker and the slash list.
3. Text selection: a click in the composer places the caret. Drag to highlight draft or transcript text; release or press `ctrl+c` (`cmd+c`) to copy via OSC 52 when the terminal allows clipboard writes. Typing replaces the draft selection; `esc` clears a transcript selection. The terminal's own selection still works with **shift**+drag (kitty, Ghostty, WezTerm, Alacritty, GNOME Terminal, Windows Terminal, xterm), **option** in iTerm2, **fn** in Terminal.app; or turn reporting off with `tui.mouse: false`. Ported from opencode's TUI, which copies a selection on release and on `ctrl+c` (`~/.references/opencode/packages/tui/src/app/selection.ts`).
4. Restore: the modes are switched off by the scope's finalizer, so quitting, an interrupt (`runMain` turns SIGINT/SIGTERM into one) and a defect inside the TUI all give the shell a clean terminal (`test/input.test.ts` kills the TUI with a defect and checks the bytes). `kill -TERM` restores the same modes as Ctrl+Q ([test/tmux.system.test.ts](test/tmux.system.test.ts) sends the signal to the pane's own pid and reads the pty back); `kill -9` cannot, by design: run `reset` after one, or `printf '\e[?1000l\e[?1002l\e[?1006l'`.

## Operations it calls

| Where           | Operations                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sidebar         | `threads.watch` (snapshot + upserts), `threads.search`, `threads.list { includeArchived }` while `v` filters for the archived rows; `r`/`a`/`u` run `threads.rename`/`archive`/`unarchive` on the cursor row |
| Timeline        | `messages.watch`, `agent.events` (live text, tool calls and statuses, steer delivery), `runs.list` (attach to a live run)                                                                                    |
| Composer        | `threads.create`, `messages.send`, `agent.run { wait: false }`, `agent.steer`, `agent.interrupt`                                                                                                             |
| Cards           | `runs.watch`, `runs.get` (the waiting permission request), `runs.approve`, `runs.reject`, `reviews.list/accept/requestChanges/reject`                                                                        |
| Picker, palette | `agents.list`, `models.list`, `tools.list`, then whichever operation a palette row names (`invokeEncoded`, JSON input)                                                                                       |
| Palette         | "Branches of this thread": `threads.tree` for the open thread, drawn with its exposure render (`test/branches.test.ts`, `artifacts/branches.txt`)                                                            |
| Status line     | `ui.statusItems` (the plugins' items: the inbox's `✉`), `budgets.status { thread }` (the fullest budget)                                                                                                     |

A plugin that is not loaded (locally a `ResolutionError`, remotely an operation outside `server.expose`) hides its feature (no badge, no palette row, no review card) instead of failing. Any other failure is a banner with the error's recovery hint (`errorHint`).

Remote servers: `@default` in `server.expose` does not include the agent loop or the pickers (the same choice as the web's dev config, apps/web/README.md decision 7). A server meant for the TUI lists `["@default", "agent.run", "agent.steer", "agent.interrupt", "agent.events", "agents.list", "models.list", "tools.list", "threads.search"]`.

## Design

### Renderer choice (`DECIDED` 2026-11-24, plans/09-decisions.md)

A small renderer of our own on `effect/Terminal`, with frames diffed cell by cell. Compared:

| Option                                     | What it is                                                                                                             | Verdict                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@opentui/core` (opencode's TUI stack)     | Zig core through `bun-ffi-structs`, per-platform native packages, SolidJS reconciler on top (`@opentui/solid`)         | Rejected: Bun FFI and a native binary per platform (we run on Node 24 and bundle with rolldown), a second component model next to Foldkit, and a 300 KB+ dependency on the startup path.                                                                                                                |
| ink                                        | React for the terminal                                                                                                 | Rejected: React (the brief and AGENTS keep the UI out of React), whole-tree reconciliation per frame, yoga-layout WASM at startup.                                                                                                                                                                      |
| terminal-kit                               | Large callback-style terminal library                                                                                  | Rejected: big, not Effect-friendly (events and callbacks, own input loop), no diffed frame model we control.                                                                                                                                                                                            |
| pi-tui (`~/.references/pi/packages/tui`)   | Minimal TS TUI: component `render(width) → lines`, line-level differential rendering, CSI 2026 synchronized output     | Adapted (ideas, no code): synchronized output, bracketed paste, an alt-screen app-owned viewport. We diff cells, not lines, so a status change rewrites one run, not a row.                                                                                                                             |
| Codex (`~/.references/codex/codex-rs/tui`) | ratatui + crossterm: a cell `Buffer` per frame, diffed against the previous one; `insta` snapshots of rendered buffers | Adopted as the model: an immediate-mode view into a cell grid, a buffer diff, and tests that snapshot the renderer's own string output at fixed sizes.                                                                                                                                                  |
| cmux (`~/.references/cmux/cmux-tui`)       | Rust multiplexer over libghostty-vt                                                                                    | Out of scope (a terminal emulator, not a UI toolkit); its stable-id resource protocol is the remote model we already have in the transport.                                                                                                                                                             |
| Own renderer on `effect/Terminal`          | ~600 lines: `render/` (text width, cell grid, SGR at four depths, paint diff), `input/keys.ts` (mouse + paste decoder) | **Chosen**: Effect services end to end (`Terminal` for input, size and output; the same `Connection` the SDK uses), no native code, no React, nothing at startup but our own modules (first frame 46 ms from the bundle), works over SSH (plain ANSI, no terminal queries), testable as pure functions. |

### Framework (`DECIDED` 2026-11-26)

We keep this renderer instead of Effect UI's terminal target (`@effect/ui-opentui`, which draws through OpenTUI). One sidebar pane, measured on the same Apple M-series machine under load:

| Check                | This renderer (Node 24 bundle) | Effect UI + OpenTUI (Bun 1.4.2 / Node 26.5.1)                                           |
| -------------------- | ------------------------------ | --------------------------------------------------------------------------------------- |
| First frame (median) | 51 ms                          | 265 ms / 199 ms                                                                         |
| Peak memory          | 15 MB (6 MB on Bun)            | 31 MB / 50 MB                                                                           |
| Installed code       | 7.3 kB of JS                   | ~25 MB: 175 kB JS + 18 MB `@opentui/core` + 7 MB native dylib                           |
| Runtime              | the pinned Node 24             | Node ≥ 26.4 with `--experimental-ffi`, or Bun                                           |
| Platforms            | any Node                       | prebuilts for darwin / linux (glibc, musl) / win32 × x64, arm64: no Android, no FreeBSD |

OpenTUI wraps a one-line row by default and truncates with `...` where we end with `…`; both are fixable, but it also needs a layout pass we do not have. Revisit when OpenTUI ships prebuilts for our targets and runs on the pinned Node without FFI, or when we want its layout engine: the route would be an Effect UI `Host` over our own `Canvas` (`CANDIDATE`), not this target. Two golden rules decide it today: runs anywhere (6) and a warm start under 50 ms (10).

### How it works

1. **Elm-style loop** ([src/runtime.ts](src/runtime.ts)). Input, resizes, kernel answers and subscription events are `Msg`s in one bounded queue. `Update.apply` (pure) returns the next model and `Command`s; each command is a kernel call forked in the TUI's scope and answers with messages. Subscriptions are declared from the model (`TuiModel.subscriptions`: the thread list, the open thread's messages and agent events, the active run) and diffed by key after every batch, like Foldkit's. A batch of messages draws one frame, so a burst of deltas costs one paint.
2. **View and paint** ([src/app/view.ts](src/app/view.ts), [src/render/paint.ts](src/render/paint.ts)). The view draws the model into a fresh cell grid (grapheme, style); `Paint.frame` compares it with the previous grid and writes only changed runs (short unchanged gaps are rewritten instead of paying a cursor move), re-emitting SGR only where the style changes, inside one DEC 2026 synchronized update. A resize repaints in full.
3. **Colors and tokens** ([src/render/style.ts](src/render/style.ts), [src/render/design-style.ts](src/render/design-style.ts)). Each frame is encoded for the terminal's depth: truecolor, the nearest xterm-256 index (cube or gray ramp), the nearest of 16, or none. `--color none` / `NO_COLOR` / `TERM=dumb` switch to the monochrome theme (bold and inverse only), so selection never depends on color. Every selected row also carries a `›` marker. The colors themselves are the NOTREcode design tokens, shared with the web ([Design tokens](#design-tokens-decided-2026-11-26)).
4. **Paste blocks** ([src/app/pastes.ts](src/app/pastes.ts)). A bracketed paste of four or more lines (or over 400 characters) inserts a `[pasted 42 lines]` marker in the composer and keeps the full text beside it. The view draws a `▸` header (or `▾` plus the text when expanded) and records the header row as a hit target; a click toggles it, Enter on a collapsed marker expands it, and submit always expands every surviving marker, so the message holds the full paste. Adapted from opencode's prompt paste summary (`[Pasted ~N lines]`, expanded on submit), with inline expansion instead of submit-only.
5. **Input** ([src/input/raw.ts](src/input/raw.ts), [src/input/stdin.ts](src/input/stdin.ts)). `notre tui` reads raw stdin chunks and decodes them itself: the kitty keyboard protocol (modifier bitmask, functional keys, super for `cmd+←→`), xterm modifyOtherKeys, the legacy CSI/SS3 arrows/home/end/F-keys, C0 control bytes and meta-prefixed keys. Node's readline keypress parser drops the sequence of keys it cannot name (a kitty `ctrl+a` arrives as one unnamed key with no text), so it cannot carry these; the terminal service still provides size and display. Bracketed pastes are one event and SGR mouse reports are one event, and the composer's field model keeps an `anchor` so shift+arrows extend a selection that typing replaces. The palette moved from `ctrl+k` to `ctrl+p` (and `ctrl+k` now deletes to the line end, as in readline). Ported ideas, no code: opencode's TUI enables the kitty protocol through OpenTUI (`useKittyKeyboard: {}`) and copies selections on release (`src/app/selection.ts`).
6. **Timeline rows** ([src/app/timeline.ts](src/app/timeline.ts), ported from the web's `timeline.ts`): user messages, prose, one row per tool call with its result folded in, and the running step's streamed text until its durable message (stamped `{ runId, step }`) arrives. Markdown blocks (`parseBlocks`, ported from the web) are drawn as rows: code blocks on a shaded background with their language, never wrapped.
7. **Fast first frame.** `main.ts` imports neither the runtime nor the contracts: the first frame is drawn, then `app/commands.ts` (kernel contracts, transport client) and, locally, `@notrecode/sdk`'s runtime are imported. A lazy `Connection` loads its target on the first call.
8. **Resize-safe, 80×24.** Layout is computed from the size on every frame (`Layout.of`), shared with mouse hit-testing. The sidebar shows from 80 columns (24 wide, 32 from 120), hides below (ctrl+b shows it); the composer grows to 8 rows; below 40×10 the screen says what it needs.
9. **Every action is a command** ([src/app/ui-control.ts](src/app/ui-control.ts)). The terminal publishes the same five pieces the web page does — commands, a frame, `run`, `settled()` and a log — so `tui.call`, a replay, a test and a key all end in the update's own Messages. A screen's own keys (claim, verify, revoke…) are `tui.screen.act { screen, key, row, confirm? }`, checked against the screen's declaration and refused with the keys and rows it does take; the frame lists the keys as its `screen.keys` rows beside the `screen:<screen>` rows an act names, and the second press a deciding key asks for is `tui.screen.confirm` (authority `human`) — an agent is refused it, `confirm: true` or not.

### Design tokens (`DECIDED` 2026-11-26)

The TUI draws the same design system as the web instead of a palette of its own. The values live in
[packages/design/src/tokens.ts](../../packages/design/src/tokens.ts): the raw ramps, the spacing scale and every semantic
color as a `[light, dark]` pair per built-in theme. The web preset and the TUI both read that file, and
`@notrecode/design/tokens` has no imports, so the TUI's startup path does not load YumCSS.

[src/render/design-style.ts](src/render/design-style.ts) resolves a style written in that vocabulary into the renderer's
`Style`:

1. **Colors** are semantic (`fg`, `fg-muted`, `fg-subtle`, `accent-ink`, `danger`, `warning`, `success`, the `bg-*`
   surfaces, `border*`, `focus`), for a `light` or `dark` scheme and a built-in `theme` (`default`, `warm`, `contrast`). The
   TUI paints `dark`: a terminal has no reliable color-scheme query, so it does not follow the OS the way the web does. A raw
   ramp (`$tone-dark-9`) and a translucent token (`bg-hover`) do not type: a cell needs an opaque semantic color.
2. **Emphasis** maps to cell attributes: `fontWeight` (`medium` and `semibold` are bold; a terminal has one step above
   regular), `fontStyle: 'italic'`, `textDecoration: 'underline'`, `dim`, `inverse`.
3. **Spacing** accepts the preset's spacing steps and resolves them to cells on the 4 px grid `yumcss/opentui` uses
   (`spacing.1` = 8 px = 2 cells, `spacing.0.5` = 4 px = 1 cell). The composer's 2-cell inner padding is
   `theme.contentPadding`, so that number comes from the scale; the rest of the layout stays the TUI's own (`Layout.of` keeps
   its region math).
4. **Borders**: `border: false` (or absent) draws none; `border: 'focus'` turns it on with that token as the line color.
   The theme's `border` and `focusBorder` roles are exactly that resolution, and the views hand them to `Canvas.box`.
5. **Fallback** happens here, not in the painter: every color is snapped to the depth `detectColorDepth` picked.
   Truecolor keeps the token; 256 resolves the nearest xterm index (`Colors.from256(Colors.to256(hex))`); 16 resolves the
   nearest ANSI color; `none` drops the color and keeps the emphasis. Snapping up front is lossless: the SGR bytes at 256
   and 16 are identical to an unsnapped style's (`test/design-style.test.ts`).
6. **Unsupported properties are a type error, not a runtime throw.** `DesignStyle` has no `borderRadius`, `fontSize`,
   `boxShadow`, `display`, `flexDirection` or grid property, so a web-only declaration fails `typecheck` before it reaches a
   terminal; `yumcss/opentui`, by contrast, throws on the same input at runtime.

#### Recorded color diff

Moving the old hard-coded palette onto the tokens changed values. The renderer's plain-text snapshots are the proof of no
layout change: all 21 are byte-identical (15 screens including the monochrome one, 4 flows, 2 slash-list frames). The one
256-color frame snapshot changed; the re-recordable frames in `artifacts/` were left as they are, because their status line
already carries a runtime-dependent context percentage and a refresh would mix unrelated drift into this change. The table
below says where each old value went.

| Old roles                          | Before    | Token             | After (dark)         | 256 index     |
| ---------------------------------- | --------- | ----------------- | -------------------- | ------------- |
| text, heading                      | `#d4d4d8` | `fg`              | `#ededed`            | 188 → 255     |
| muted, code label, status bar text | `#a1a1aa` | `fg-muted`        | `#a1a1a6`            | 248 → 248     |
| faint                              | `#71717a` | `fg-subtle`       | `#95959c`            | 243 → 246     |
| border                             | `#71717a` | `border-strong`   | `#3a3a3e`            | 243 → 237     |
| accent, user, agent label, focus   | `#60a5fa` | `accent-ink`      | `#7c9cff`            | 75 → 111      |
| agent label (was violet)           | `#c4b5fd` | `accent-ink`      | `#7c9cff`            | 183 → 111     |
| ok                                 | `#4ade80` | `success`         | `#4cc38a`            | 78 → 72       |
| warn, badge background             | `#fbbf24` | `warning`         | `#f5a524`            | 214 → 214     |
| error                              | `#f87171` | `danger`          | `#ff6b6b`            | 203 → 203     |
| card, overlay background           | `#27272a` | `bg-raised`       | `#1c1c1e`            | 235 → 234     |
| selected row background            | `#3f3f46` | `bg-muted`        | `#232325`            | 238 → 235     |
| code block background              | `#1f2937` | `bg-code`         | `#0f0f10`            | 235 → 233     |
| status bar, status key background  | `#18181b` | `bg-sidebar`      | `#0f0f10`            | 234 → 233     |
| badge text                         | `#18181b` | `fg-inverse`      | `#0f0f10`            | 234 → 233     |
| inline code (was amber text)       | `#fbbf24` | `fg` + `bg-muted` | `#ededed`, `#232325` | 214 → 255/235 |

Three of these keep their 256 index (`fg-muted`, `warning`, `danger`), so a 256-color terminal shows exactly the old
bytes for those roles. The others move: `fg` and `accent-ink` brighten to the design system's dark ramp, the violet agent
label joins the one accent (the design system has no second accent), inline code takes the web's treatment
(`bg-muted`), and surfaces step down the graphite ramp instead of the old neutral grays.

### Startup (Apple M4, Node 24.11.1, load average ~17; [artifacts/startup.txt](artifacts/startup.txt))

| Command                                      | First frame | Local runtime connected | Cold connected |
| -------------------------------------------- | ----------- | ----------------------- | -------------- |
| `node apps/tui/bench/startup.ts 7 --bundle`  | 46 ms       | 176 ms                  | 193 ms         |
| `node apps/tui/bench/startup.ts 7` (sources) | 264 ms      | 1231 ms                 | 1005 ms        |

The bundle is how `notre` ships (rolldown + compile cache); running the sources pays for the `effect` barrel and TypeScript stripping. Medians of 7 runs; the machine was loaded, so treat them as upper bounds.

After moving the theme onto the shared tokens (2026-11-26), the TUI still draws its first frame in the same time: sources 433 ms (was 488 ms) and bundle 100–118 ms (was 82–134 ms), medians of 7 interleaved runs against a baseline worktree at `main@origin`; the spread is the machine's load, and `@notrecode/design/tokens` imports nothing. The re-measurement is in [artifacts/startup.txt](artifacts/startup.txt).

## Palette operations

An exposed operation chosen in the palette opens with its JSON input prefilled from its schema (`@notrecode/runtime-contracts/schema-fields`, the fields the CLI's flags and the web form come from: each required field with an empty value of its type, the destructive opt-in set), the caret in the first empty string. Its result shows with the exposure's `render` spec (the text `notre <group> <verb>` prints; a formatter spec is one more call), else pretty JSON. Rows rank by what was typed: an exact label first, then labels starting with it, then labels containing it, then fuzzy matches on label and detail (`rankByLabel` in [src/app/fuzzy.ts](src/app/fuzzy.ts)), so `runs.kinds` picks `runs.kinds` and not a longer fuzzy hit such as `runs.diffRecords`. Proof: [test/operations.test.ts](test/operations.test.ts).

## `notre tui` is this package's command

This app owns `notre tui`: its manifest (`package.json` `notrecode.cli`) declares the row, [src/cli/tui.ts](src/cli/tui.ts)
is the module it loads — the row and the frame, which paints what the last session left and only then loads
[src/cli/thin-tui.ts](src/cli/thin-tui.ts) (the thin client) and [src/cli/in-process.ts](src/cli/in-process.ts) (the
in-process boot, `--url` and the hot source) — and the CLI carries only
the generated row, and provides what only it can do (boot the installation, whose server one `--url` address is, the token
of one server, the shared-server slot) through `CliHost` (`packages/cli-plugin/src/cli-host.ts`). `cli.defaultInterface: tui` makes bare `notre` open the
same command with no flags. The command runs:

```ts
import { kernelConnection, parseArguments, runTui, usage } from '@notrecode/tui'
import * as NodeTerminal from '@effect/platform-node/NodeTerminal'

// argv: the words after `notre tui`; env: the process environment.
const parsed = parseArguments(argv, env) // { _tag: 'Run' | 'Help' | 'Invalid' }
// Local: reuse the CLI's booted kernel (no second runtime) …
const connection = kernelConnection({ kernel, participant, invocation: () => localInvocation({ participant, project }) })
// … or remote: (await connect(parsed.options.url, { token: parsed.options.token })).effect
yield *
  runTui({ connection, color: parsed.options.color, mouse: parsed.options.mouse }).pipe(
    Effect.provide(
      Layer.effect(
        Terminal.Terminal,
        NodeTerminal.make(() => false),
      ),
    ), // Esc and ctrl+c are keys, not quit
  )
```

`src/main.ts` is the same wiring as a standalone binary (`notrecode-tui`), booting `@notrecode/sdk`'s `localConnection` instead of the CLI's kernel.

## Tests

`pnpm exec vitest run apps/tui --project unit --project system`:

1. [test/render.test.ts](test/render.test.ts): grapheme widths (combining, CJK, emoji), wrapping and truncation; `Paint.frame` writes a full repaint the first time, one cursor move and the changed cell for a one-cell change, nothing when nothing changed, a wide grapheme whose second cell changed; every case is replayed through a small VT interpreter (`test/harness.ts` `replay`) and compared with the frame. Colors at each depth, depth detection, the key/mouse/paste decoder.
2. [test/design-style.test.ts](test/design-style.test.ts): the token adapter: every terminal-safe semantic color in both schemes and all three themes, emphasis, the spacing scale in cells, borders, the truecolor → 256 → 16 → none fallback (including that pre-snapping writes the same SGR bytes), and the 256/16 palette round-trips. `@ts-expect-error` cases pin the properties the cell grid cannot draw as type errors.
3. [test/screens.test.ts](test/screens.test.ts): 13 screens rendered by the renderer at fixed sizes (80×24, 100×30, 120×40, 60×20, 30×8) and compared with `__screens__/*.txt` (written by `vitest -u` from the renderer's output, never by hand), plus the 256-color bytes of one frame.
4. [test/flows.test.ts](test/flows.test.ts): a real local runtime (SQLite, runs, the agent loop) with a scripted model, driven only by keys: send (a new thread from the first message), approve from the inline card (an `approvalMode: ask` agent calls a mutation), reopen the thread from the sidebar, steer a running turn while a tool blocks (`queued` → `applied`), resize to 60×20. Frames are snapshotted, and the bytes written after the resize, replayed through the VT interpreter, equal the frame.
5. [test/overlays.test.ts](test/overlays.test.ts): the inbox screen listing a waiting permission request, reject from the card, the model picker, SGR mouse (on by default) wheel and clicks (focus, open a thread), `ctrl+c` quitting, mouse modes turned off on exit.
6. [test/input.test.ts](test/input.test.ts): keys and SGR reports as Node delivers them, through the decoder, `step` and the view (no runtime): Esc on each overlay (palette, picker, keys, operation form and result, slash list, sidebar search) brings back the screen as it was, Esc in the composer keeps the draft; the slash list (`__screens__/slash-*.txt`), filtering, arrows/tab, enter, argument completion, `/tree` on the open thread, `//`, unknown commands; clicks and the wheel on the timeline, sidebar, palette, slash rows and card buttons; `tui.mouse` / `--no-mouse` / `TERM` precedence; mouse on by default and off after a defect kills the TUI. Each group fails without its fix (checked by reverting the Esc decoding, the slash list and the pointer resolution one at a time: 10, 4 and 4 failures).
7. [test/remote.system.test.ts](test/remote.system.test.ts): a server-profile runtime on loopback, the TUI over `connect(url, { token })`: calls run as the token's participant, a turn, the palette running `threads.list` over the socket.

Tests wait on frames (`makeFrames().until(predicate)`: a `SubscriptionRef` of drawn frames), never on time.

## Open

1. Real terminals are not in CI: iTerm2, Ghostty, kitty, tmux, Windows Terminal and an SSH session were not driven (plans/17-verification-debt.md T-TUI1); Esc, clicks, the wheel, shift+drag selection and restoring the modes after quit / SIGTERM are checked by hand there (T-TUI4). The renderer only emits CUP, SGR, ED 2 and DEC private modes 1049/25/2004/2026/1000/1002/1006, which all of them support. It also sends the kitty keyboard and modifyOtherKeys requests, which a terminal without them ignores, and an OSC 52 clipboard write when a selection is copied.
2. Grapheme width is a table (CJK, Hangul, emoji ranges, VS16), not the full East Asian Width data; rare symbols may be measured one column off (T-TUI2).
3. No scrollback search, no copy mode beyond the drag selection above, no image rendering; the review card shows counts, not the diff, and the `/review` screen reads the thread's changes, not one file or one turn.
4. Quitting while this process drives a run (after `runs.approve` locally) leaves the run to boot recovery (`runs.recover`) instead of stopping it first as the CLI's Ctrl-C does.
5. The palette runs an operation with a JSON input line; flags generated from the input Schema (as `notre` does) would be friendlier.
