# @notrecode/host-open

Open a thread's workspace folder in an editor installed on the machine notrecode runs on: the top bar's split button
(Open · ⌄), the palette rows `Open in Zed`/`Open in VS Code`, the CLI (`notre machine editors`, `notre machine open <thread>
<editor>`), MCP tools and the web palette all reach the same two operations.

Ported from t3code's `OpenInPicker.tsx`, `editor.ts` and `externalLauncher.ts` (MIT): the editor table as data, the three
launch styles, detection by walking `PATH` (plus the macOS app bundles a Finder-launched server's `PATH` misses) and a
detached launch. Left for later: remote `vscode://`/`zed://` links, brand icons, WSL and the D-Bus graphical-session
probe ([plans/31-deferred.md](../../plans/31-deferred.md)).

## Operations

| Operation         | Kind     | What it answers                                                                                         |
| ----------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| `machine.editors` | query    | the editors this machine has, and the preferred one (the last open, or `editor` in config)              |
| `machine.open`    | mutation | opens the thread's workspace folder (or one file and line) in one of them, by default the preferred one |
| `machine.openUrl` | mutation | opens one http(s) address in this machine's default browser, for the person only                        |

`machine.open` resolves the folder server-side from the thread (`workspace.root`: its JJ workspace, else its project) and
confines a `path` to it, like `fs.reveal`. A window opens on the server's screen, so only the installation's own user may
run it; a page served to another machine draws no picker at all.

A file an answer links to (`[add](src/add.ts:42)`) and a changed file's ⋯ in Review open in the preferred editor too:
the plugin declares a `PathOpener` and a `file` menu entry, both running `page.hostopen.path { thread, path, line? }`,
a `machine.open` with no editor named.

## Links in the installed app

A page installed from Chrome or Edge is a window of that browser, so its links open there whatever the default browser is.
`ui/links.ts` (an island in `shell.overlays` that draws nothing) listens for presses on `target="_blank"` http(s)
links, notrecode's own address included, while the page is such a window (any `display-mode` but `browser`) on the server's own
machine, and sends them to `machine.openUrl`:
`BROWSER` when set, else the platform's opener. An ordinary tab, and a page read from another machine, keep the browser's
own behaviour, and so does a press this machine could not open. An agent is refused: an address can carry data out, and
this browser holds the person's sessions.

## Settings

`plugins.builtin.host-open.config`: `linksInDefaultBrowser` (default true; the section above), `editor` (the preferred editor, when the last open is not the answer),
`applicationsDirs` (macOS bundles), `cacheMillis` (detection cache, default 60 000) and `launchTimeoutMillis` (default
3 000: a command still running is an editor that opened, as JetBrains launchers block until their window closes).
