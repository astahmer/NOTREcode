# Hot reload on every surface

A plugin file saved, a plugin installed or enabled, or a config edit makes a new kernel generation; every long-lived
surface follows it without a restart and keeps its own state. Architecture rule 6 (AGENTS.md) holds throughout: the next
generation is built and validated while the old one serves, then swapped, then the old one drains; a generation that
throws defects during probation is reverted, and `plugins.revert` restores any earlier version by content hash.

A generation that would lose a plugin that serves now, because the edited plugin or another one failed to set up, is
rejected before the swap: no caller ever sees the plugin missing. A plugin that was already failing blocks nothing; it
joins again on the first generation where its setup works. An isolated plugin keeps its process through a reload that
does not change it (its content, grant and settings).

## Three kinds of reload

1. **Data reload**: a plugin generation changes and a surface re-derives what it shows from it, keeping drafts, scroll,
   sessions and panels. A production feature on every surface.
2. **Code reload**: NOTREcode's own source of a surface changes and the running process swaps the module. A development
   feature (`notre tui --hot`), never in the bundle.
3. **Process swap**: a new build replaces a process (a shared-daemon slot, a `notre serve` rebind, `notre server reload`),
   blue/green with a drain.

## What each surface does

| Surface                   | On a new generation                                                                                                                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Kernel plugin generations | make-before-break swap, drain, probation, automatic revert, history by hash (`packages/kernel`, `packages/plugin-host`)                                                                                                                                      |
| Config                    | `config.json`, profiles and `trust.json` are watched and applied as one generation                                                                                                                                                                           |
| Web UI                    | contributions re-register, the palette re-reads tools, panels keep their state across a kind's re-registration                                                                                                                                               |
| TUI                       | follows `client.generations`: clears what was unavailable and re-issues the loads it had done (tools, agents, models, the open screen and thread), touching nothing else; screens a plugin declares in its manifest's `tui` entries appear without a restart |
| MCP server                | the catalog follows generations; an added, changed or removed tool sends `notifications/tools/list_changed`, a removed resource `notifications/resources/list_changed`; HTTP sessions survive (same `Mcp-Session-Id`, no re-initialize)                      |
| `notre tui`, `notre repl` | boot in process with `pluginLoad: 'config'`, so plugin files and config edits from another shell apply live                                                                                                                                                  |
| `notre serve`             | the `@tools` grant and the command manifest follow generations; a config change rebinds make-before-break                                                                                                                                                    |
| Shared daemon             | a new build gets a new slot and the old one drains; `notre server reload <project>` swaps a project runtime make-before-break                                                                                                                                |
| Generated CLI commands    | the manifest is rewritten per generation; every `notre …` is a new process                                                                                                                                                                                   |

A client that ignores `list_changed` still reaches a new tool through the progressive surface's `tools.search` and
`tools.call` meta tools.

## Code reload in the TUI (`notre tui --hot`)

`apps/tui/src/hot/` loads `apps/tui/src` through Vite's module runner, loaded on `--hot` alone (`vite` stays a runtime import of
the bundles, `tooling/build-externals.ts`). Each accepted update is a candidate the running loop handles itself, because Vite's
runner disposes the old module before importing the new one and must never own the swap:

1. **Model.** Same model version: keep it. Otherwise migrate it, or carry the durable slice (composer, pastes, open
   thread, focus, timeline scroll and expansion), decoded with a Schema from the old model, into a fresh one.
2. **Validate.** Draw one frame off-screen with the candidate. A throw keeps the running code and model and says which
   file to fix.
3. **Swap.** Replace the step and view functions and repaint fully.
4. **Probation.** A defect within the probation window reverts to the previous code and replays the messages since the
   swap through it.

The reloader itself, the input decoders and the terminal enter and exit are never swapped. Keep timers and listeners in
the runtime's scope, not at module scope: a module-level one leaks once per swap.

## Built-in plugins under `notre serve`

From a source checkout, `notre serve` reloads NOTREcode's own plugins by default: every built-in package's `src/` is
watched (`packages/runtime/src/hot-plugins.ts`), and the server answers only once the watchers are live. `--no-hot` turns
it off (a bundle or a compiled release has no sources to watch and starts with it off). Directories are watched
non-recursively (`watchTree`), so an editor's atomic save (write a temporary file, rename it over the source) keeps
firing events on Linux, where Node's recursive `fs.watch` goes blind after the first rename. A save imports that
package's entry afresh through Vite's module runner with every bare import left to Node, so the new module shares the
server's kernel and Effect; each plugin it makes is versioned `<version>+hot.<content hash>`, `loadPlugin` answers the new
module, and the configuration is applied again with `strict`. The pid, every connection and every run stay; a turn in
flight finishes on the generation it pinned. An edit that does not import, or whose setup fails, keeps the version that
serves and shows in `notre health list` (`hot:<package>`, with the file to fix). The next save that loads answers it, and so does putting the edit back or a
server started since. A save that changes no byte reloads nothing. Deleting a file the package imports is reported the same
way, and the version that serves stays until the file is back or nothing imports it.

A saved plugin, core package or web view is type-checked in the background. An error never holds the save back: it is a
`hot:` line and a `hot:types <package>` entry in `notre health list`, which the next clean check answers. A server that
hands over leaves its unfinished checks and open type errors to the next one. An update that moves the checkout waits for
a running reload first, at most 30 seconds.

The web UI follows under the same setting (`apps/cli/src/hot-web.ts`): a child runs the production web build in watch mode
into the directory the server serves (`NOTRECODE_WEB_DIST`, else `apps/web/dist`). The chunks of the last 20 builds stay
there, counted across server restarts (`apps/web/src/old-assets.ts`), so an open page still loads the build it was drawn
from; an older page swaps onto the served build or offers Reload to update. Each completed build refreshes the kernel
generation, the web-app re-reads its assets, and an open page that sees a generation after its first checks the served
build and swaps the views that changed in place (`build-swap.ts`), or offers Reload to update when the shell changed. A
reload keeps the open thread at the place it was read. A file under `src/` that a package's server code never imports (a view) reloads no server code:
the watcher follows each package's relative import graph from its entry.

Only a new process can serve a core edit: with hot reload on, a save in a package that is not a built-in plugin
(`packages/kernel`, `packages/runtime`, …), in `apps/cli/src`, or of `pnpm-lock.yaml` runs the takeover `notre serve
--restart` runs. A successor on the new code (with the same `--hot` or `--no-hot` choice) boots, takes the address over,
and the old server stops accepting: external CLI turns move to their keepers, every other run finishes the step it is in
(stopping at its next step boundary, or interrupted at the drain cap) and the successor resumes it from the journal; a
successor that dies hands the address back. Open pages reconnect without a reload, and the handed-off server stops its
web build watcher.

Most edits therefore need no restart: plugin and web edits reload in place, and core edits hand over without dropping a
connection. `notre serve --restart`, the web Update panel's restart and `serve.restart` remain for a wedged server, a new
build, or an installation running a bundle. A remote or fleet server started with `notre serve --profile <name>` follows
the same default and keeps its explicit `--hot`/`--no-hot` through its successor.

## A server that follows its checkout's updates (`notre serve --pinned`)

`--hot` serves whatever is saved; `--pinned`, off by default, is for an installation that runs a source checkout and moves
it by updates. The process fixes the revision it starts from: a file whose bytes on disk differ from that revision is read
from Git, so a checkout that is half moved, or already moved, never mixes into a running server
(`packages/host/src/source-revision.ts`). An update cut off halfway is finished before the server loads, or the start is
refused with what to fix. No file is watched.

After an update the server compares the two revisions:

1. Only plugin sources changed: those plugins are loaded in place from the new revision.
2. The kernel, the runtime, a shared package or a dependency changed: nothing is loaded in place until the restart, which
   later updates wait for too. Old dependency packages stay on disk until the next `pnpm install`.
3. Something the page is made of changed: the page is built once, into a folder of its own, and published when the checkout
   still holds the revision this server runs. A build that fails, or a machine short of memory, leaves the page as it was; the
   log, `serve.hot` and `notre health list` say why and since when it is behind. Once the new one is published, an open page
   offers Reload.

A checkout moved by something else (`notre-update` in a shell, `jj new main@origin`) is taken the same way: the server looks
when a ref moves and once a minute. It waits while an install the move needs has not ended, and says so in
`notre health list` after 15 minutes. It does not follow a revision of your own, one that is not on the tracked branch.

Once it runs, the server compresses the built page in the background, so its first visitor does not wait for that.

At any restart the new server answers its own page once before it asks the old one for the port, and the old one answers
until then. A restart from inside the server (the Update panel, `serve.restart`, an update) also hands it the open port, so
no request is refused. `notre serve --restart` in a terminal cannot: there the port is closed for a few milliseconds. A
second restart asked for while the next server starts answers with that server; after a new build of `notre` it replaces it.

Not covered: a child process started from a source file, and a file a plugin reads by path, see the checkout as it is now.

## Multi-file local plugins

`plugins.imports: 'closure'` (opt-in) reloads a local plugin together with the helper files it imports, wherever they
sit under its source (`src/**`, watched recursively, `node_modules` and hidden folders skipped), and with the built views
of its `ui/` folder (`.js`, `.mjs`, `.css`, `.html`): a rebuilt view is a new plugin version, so its open panels load the
new build. The default `file` reloads the plugin file alone. A plugin kept in its own repository is listed in
`plugins.directories` and developed this way ([plugin author guide](plugin-author.md#4b-user-interface-panels-and-slots)).

It loads plugin files through Vite, which no build of `notre` carries: a build started inside a checkout uses the
checkout's, looked up when there is a plugin file to load. Without one the plugins load as with `file`, so a changed helper
needs a restart, and `notre plugins list` and `notre doctor` say so with the one next step. A `vite.config` in a plugin's
folder is not read. A version taken back before you changed `plugins.imports` stays out after it.

A helper file several plugins import, also one outside every plugin source, belongs to the version of each of them:

1. **A save reloads all of them in one new generation.** If one of them does not load, none moves, and the outcome names
   the helper and the plugins that wait for it.
2. **The history keeps the helper files a version ran**, each content once. A plugin that imports none adds nothing.
3. **A version that breaks on probation goes back alone.** It runs a copy of the helper as it was before; the other
   plugins keep the new content and the saved file is not touched. The outcome names who runs what. A restart serves the
   same, until the plugin or the helper changes.
4. **`plugins.revert` restores what the version ran.** With `restoreFiles: true` the helper files are written back too, and
   the outcome names every plugin that imports them. A helper outside every plugin source, or one whose plugins ran
   different contents of it, stays as it is on disk, and the plugin runs the kept copy. With `restoreFiles: false` the
   disk is left alone, also after a restart. What the disk held and no version recorded becomes a version first, so it can
   be brought back.

Two plugins on different copies of a helper do not share its module state, and an `instanceof` or a `Symbol()` of one copy
does not match the other: keep shared state in `processState` (below). Built views are served from the disk, so a plugin
that went back on its own shows today's views.

## Process state in a reloaded built-in

A reload imports the package's files afresh, while every other package keeps the copy Node loaded at boot, and a run
pinned on the old generation keeps running it. A module-level `new Map()` therefore splits in two: the fresh copy starts
it empty, the boot copy keeps the old one. A registry a plugin keeps for the life of the process (a bus or lock per
database, the CLI turns a keeper follows, the nonces a peer already used) is made with `processState` instead:

```ts
import { processState } from '@notrecode/kernel/process-state'

const driverLocks = processState({ key: '@notrecode/runs/runs-plugin#driverLocks', make: () => new WeakMap<SqlClient.SqlClient, ProcessDrivers>() })
```

`make` runs once per key and process; every copy of the module gets that value, like Vite's `import.meta.hot.data`
without a dispose step. A change to the value's shape takes a new key. `notrecode/no-module-state` (Oxlint) flags a
`let`, an empty `Map`/`Set`/`WeakMap`/`WeakSet`, an empty mutable array or a `makeUnsafe` value at module level in a
plugin's server code; a cache a fresh copy may rebuild, or a file that runs in its own child process, says so in an
`oxlint-disable` comment.

## Not done, on purpose

1. Code reload of the REPL loop: line-oriented, and a restart loses nothing the terminal and the thread store keep.
2. Per-plugin state migration (Erlang's `code_change`): state lives in services outside `setup` or in `processState`;
   a new shape takes a new key and starts fresh. Reopen when a plugin loses user-visible state on reload.
3. Bun `--hot`: Bun only, re-runs the whole graph, no rollback.
4. `plugins.revert` does not cover a built-in's hot versions.
5. Packages from `node_modules` and files a plugin reads by path are not part of its version, so going back runs today's.

## Measuring

[verification/bench/hmr](../../verification/bench/hmr/README.md) has what `notre serve --hot` costs, why each default is what
it is, and every way it was broken with the test that holds the fix.

`verification/bench/perf-budgets-2026-11-25/hmr.ts` measures a plugin save until the kernel serves the new generation;
`hmr-surfaces.ts` measures from the file write until an MCP client's `tools/list` and a TUI frame show the new tool,
waiting on the notification or the next frame, never on a sleep. Results sit beside them in `results/`, and the budgets
in [plans/03](../../plans/03-harness.md#performance-budgets).
