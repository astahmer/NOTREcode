# Hot reload on every surface

A plugin file saved, a plugin installed or enabled, or a config edit makes a new kernel generation; every long-lived
surface follows it without a restart and keeps its own state. Architecture rule 6 (AGENTS.md) holds throughout: the next
generation is built and validated while the old one serves, then swapped, then the old one drains; a generation that
throws defects during probation is reverted, and `plugins.revert` restores any earlier version by content hash.

## Three kinds of reload

1. **Data reload**: a plugin generation changes and a surface re-derives what it shows from it, keeping drafts, scroll,
   sessions and panels. A production feature on every surface.
2. **Code reload**: maocode's own source of a surface changes and the running process swaps the module. A development
   feature (`mao tui --hot`), never in the bundle.
3. **Process swap**: a new build replaces a process (a shared-daemon slot, a `mao serve` rebind, `mao server reload`),
   blue/green with a drain.

## What each surface does

| Surface                   | On a new generation                                                                                                                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Kernel plugin generations | make-before-break swap, drain, probation, automatic revert, history by hash (`packages/kernel`, `packages/plugin-host`)                                                                                                                                      |
| Config                    | `config.json`, profiles and `trust.json` are watched and applied as one generation                                                                                                                                                                           |
| Web UI                    | contributions re-register, the palette re-reads tools, panels keep their state across a kind's re-registration                                                                                                                                               |
| TUI                       | follows `client.generations`: clears what was unavailable and re-issues the loads it had done (tools, agents, models, the open screen and thread), touching nothing else; screens a plugin declares in its manifest's `tui` entries appear without a restart |
| MCP server                | the catalog follows generations; an added, changed or removed tool sends `notifications/tools/list_changed`, a removed resource `notifications/resources/list_changed`; HTTP sessions survive (same `Mcp-Session-Id`, no re-initialize)                      |
| `mao tui`, `mao repl`     | boot in process with `pluginLoad: 'config'`, so plugin files and config edits from another shell apply live                                                                                                                                                  |
| `mao serve`               | the `@tools` grant and the command manifest follow generations; a config change rebinds make-before-break                                                                                                                                                    |
| Shared daemon             | a new build gets a new slot and the old one drains; `mao server reload <project>` swaps a project runtime make-before-break                                                                                                                                  |
| Generated CLI commands    | the manifest is rewritten per generation; every `mao …` is a new process                                                                                                                                                                                     |

A client that ignores `list_changed` still reaches a new tool through the progressive surface's `tools.search` and
`tools.call` meta tools.

## Code reload in the TUI (`mao tui --hot`)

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

## Multi-file local plugins

`plugins.imports: 'closure'` (opt-in) reloads a local plugin together with the helper files it imports, wherever they
sit under its source (`src/**`, watched recursively, `node_modules` and hidden folders skipped), and with the built views
of its `ui/` folder (`.js`, `.mjs`, `.css`, `.html`): a rebuilt view is a new plugin version, so its open panels load the
new build. The default `file` reloads the plugin file alone. A plugin kept in its own repository is listed in
`plugins.directories` and developed this way ([plugin author guide](plugin-author.md#4b-user-interface-panels-and-slots)).

## Not done, on purpose

1. Code reload of the REPL loop: line-oriented, and a restart loses nothing the terminal and the thread store keep.
2. Per-plugin state handoff (Erlang's `code_change`): state lives in services outside `setup`; reopen when a plugin
   loses user-visible state on reload.
3. Bun `--hot`: Bun only, re-runs the whole graph, no rollback.
4. Code reload of built-in plugins in development, a helper shared by two plugins refreshing in both, and `plugins.revert`
   restoring helpers under `closure`: deferred in [plans/31](../../plans/31-deferred.md#plugins).

## Measuring

`bench/perf-budgets-2026-11-25/hmr.ts` measures a plugin save until the kernel serves the new generation;
`hmr-surfaces.ts` measures from the file write until an MCP client's `tools/list` and a TUI frame show the new tool,
waiting on the notification or the next frame, never on a sleep. Results sit beside them in `results/`, and the budgets
in [plans/03](../../plans/03-harness.md#performance-budgets).
