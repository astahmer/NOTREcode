# Composition from profiles: one plugin anatomy, thin apps

Status: working plan, written 2026-12-13 from the 2026-12-13 composition audit (a read-only pass over `main`: one
anatomy note and 28 findings files, kept outside the repository). Counts marked ✓ were re-checked on main (ls/grep/wc
only); the rest come from the audit and carry their file:line. Nothing in it was built or run. Status tags as in
[plans/README.md](../README.md); every §8 decision is `OPEN` until the owner answers, with the recommended pick named.

This plan absorbs three earlier ones (§10): the composition plan (distribution manifest, loader tables,
the per-command closure manifest, now the plugin index, the libSQL pilot), the CLI core split (bootstrap and offline lists, profile plugin sources, packs
rejected) and the package half of [repo-layout](repo-layout.md) (`docklayout` → `plugins/`, builtin entries into their
plugins). Their bodies are in the version control log (`jj file show -r 5b3f4da4 plans/work/composition.md`,
the same for the CLI core split file); their open items are rows here.

## Progress

| Wave | What | Status |
| --- | --- | --- |
| 0 | Guards (G1–G14), loader seams, service tags and exposure SDK out of the runtime and mcp | `OPEN`: guards G1–G15 and the service tags landed (2026-12-13); S2 (exposure SDK → `runtime-contracts/src/exposure.ts`) and S3 (ui.* base → `runtime-contracts/src/ui-host.ts`, docklayout → `plugins/docklayout`) `DONE`, on main; S4 (`packages/cli-testing`) open: S4a in the land gate 2026-12-22 (#3033) |
| 1 | The runtime gives every plugin entry back (`src/builtin.ts` per plugin) | `OPEN`: 1a–1g landed (2026-12-13, 1e dissolved `capability-builtins`); A16 (boot reads the plugin index) `REQUIRED` next; wave 1b `DONE` 2026-12-21 (c296b063: dsh-compat, external-hooks, leftovers, members, notification-os, plans and references carry their own `src/builtin.ts`); w1-c `DONE` 2026-12-21 (849aabed: eight runtime built-ins move into `plugins/<id>/src/builtin.ts`, secrets-catalog and secret-activity into secret-stores, exposure groups into `runtime-contracts`; G7 runtime-builtins 12, plugins-without-builtin 20); d9 `DONE` 2026-12-21 (c0bfb3bb: paired servers split out of web-app; e50fa576: the web-app and web-auth entries go back to their plugins; a286fa96 pins paired-servers in the local boot list); w1-d `DONE` 2026-12-21 (f832d365 + 48f1fb05: artifacts, backlog, backup, cache, drafts, doctor, chat-bridge and compositions entries move into their plugins; doctor reports 16 checks, the 16th appended by `skills`; G7 runtime-builtins 10→2, plugins-without-builtin 18→10); w1-web `DONE` 2026-12-21 (cf86b989: the web built-in goes back to web-preferences); D11 `DONE` 2026-12-22 (#3020, d82f15a2 … fef04177: health, tracing, decisions and usage plugins carry their own entries; `@notrecode/observability` deleted; each module imported by its own package subpath; `BuiltinPlugin.provides` lets an entry hand the runtime its storage layer; G7 runtime-builtins 0, plugins-without-builtin 9) |
| 2 | Raw HTML/JS UI → Effect UI islands; no docklayout dependency; web test kit adoption | `OPEN`: first islands (compositions, task-collab) and the web-testing move landed (2026-12-13); the rest open |
| 3 | Web leaf moves into their plugins | `OPEN`: first leaf moves landed (2026-12-13: plugin-manager Discover, threads holds, triggers dock item, drafts composer); 3j `DONE` 2026-12-22 (#2912, a82e4650: the Settings list island and its facts move into `plugins/config/src/ui/`; the shell part is A24, `DONE` 2026-12-22, #3057); the rest open |
| 4 | The thread panel and the chat stack | `OPEN`: 4a–4g first halves landed (2026-12-13); 4a dock views `DONE` 2026-12-20 (ea7eeccb: queue and thread-context views in `plugins/agent-loop/src/ui/`, approval `PageCommand`s left for 4a-approvals); 4a-approvals-1 landed 2026-12-21 (1a528114: a list tool names the fields it completes; `apps-no-plugin-literals` drops `palette-tool-catalog.ts`: 2); 4a-approvals-2 landed 2026-12-21 (0af814a8: approve, reject and interrupt are agent-loop page commands; G15 `page-commands.ts` 1145→1033, `apps-no-plugin` drops `palette-tools-body.ts`) with the d5 aliases (2680fad6: profiles, project files and presets read the former discovery id); 4e-host `DONE` 2026-12-21 (e77b2640: the web player moves into `plugins/replay` as a page route; G1 68→64, G2 29→28, G14 301→298); 4c-seams `DONE` 2026-12-22 (`l-comp-4c-seams-rest`: the shell names no picker command, the pick is the panel's, the agent role check moved into `plugins/threads`); 4f-run-control on the integ-f1 line; 4f-panel briefed to executors; 4g-setup `DONE`; 4d check 2026-12-21: `web/page-agent-host.ts` and `web/page-agent-controller.ts` stay in `apps/web`: they are the shell's side of webmcp's `PageAgentHost` port and read `ShellModel`, `ShellMessages` and `ShellRegistry`, which a plugin may not import (G12) |
| 5 | TUI and CLI features to their plugins | `OPEN`: the TUI chunks and 5a, 5c, 5d, 5e landed (2026-12-13); guard debt A10–A14 |
| 6 | The profile drives every surface; exposure audiences per operation | `OPEN`: 6a `DONE` 2026-12-14 (the island tables are scoped by the distribution; the app-dep floor is A21, not reachable from tables work); 6b `DONE` 2026-12-14 (exposure audiences on `defineOperation` + the snapshot pin); 6c `DONE` 2026-12-14 (item 3: `harness-exposures.ts` dissolved into the plugins and deleted); 6d: 6d-c `DONE` 2026-12-20 (0c6d31e6: proofs for nine plugins moved next to the plugin, G11 down); 6d-a `DONE` 2026-12-21 (101ae989: agent-loop, agent-plan, agent-toolkit and ai-accounts evidence beside the plugin); 6d-b `DONE` 2026-12-21 (97720b0e: delegation, diagrams, inbox, inspect, memory and presence proofs); 6d-b2 `DONE` 2026-12-21 (e2120c29: the remaining captures move beside their plugins); 6d-b3 `DONE` 2026-12-21 (22bf254a: web tests that prove one plugin move beside it, shell rows say so); 6d-b4 `DONE` 2026-12-21 (d7827a54: unit proofs move onto the plugin that owns them); 6d-b5 `DONE` 2026-12-21 (5ab0d2ec: sharing and handoff rows live with the plugins that define them); backlog-path `DONE` 2026-12-21 (0998c75f: the backlog CLI recordings live under `plugins/backlog/artifacts`); chat-bridge `DONE` 2026-12-21 (6de62345: 7 features cover all 18 `chatBridge.*` operations, proven inside the plugin); 6d-a2 `DONE` 2026-12-21 (f6ed2b94: browser helpers through `@notrecode/web-plugin/testing`, the first screen's proof and captures in `plugins/ai-accounts`; G11 ai-accounts 3→2); 6d-b6 and 6d-b7 `DONE` 2026-12-21 (4ac0ba1c, 60b1a2df: an operation counts for the plugin whose contract defines it; instructions proves its load order with its own scene); recordings `DONE` 2026-12-21 (f7056a23); a19s `DONE` 2026-12-21 (b77d3dd8: the first-run card and first-visit hand-over draw through slots); guard-write `DONE` 2026-12-21 (a35fdcca: `guards --write` only rewrites the keys a tree changed); S4 (`@notrecode/cli-testing`) split into S4a–S4f + top after one line ran over the gate budget, queued one per landing |

Resume here (2026-12-22, read on main fef04177): 6a, 6b, 6c, D11 and A11, A14, A15, A16, A20, A21 are `DONE`;
no `packages/runtime/src/*-builtin.ts` entry is left (G7 runtime-builtins 0; 9 plugins still lack `src/builtin.ts`).
`packages/cli-testing` (wave 0 S4): S4a in the land gate (#3033), S4b held behind it. A24 `DONE` 2026-12-22 (#3057). Open next: S4a then S4b,
6d, and the no `OPEN` decisions (§8): A10, A12, A13, A18 `ACCEPTED` 2026-12-21 as frozen guard debt; A9, A19, A23 `DONE` 2026-12-21; A17 `DONE` 2026-12-20 (f35b60af). Update this table when a wave lands.

Left to land (`DECIDED` 2026-12-22, read from main 05c9d953 and the land queue, not from the table above):

1. Briefed to executors, as the land queue shows them at 10:10: the toolchain and pairing entries (#3037 queued),
   launcher evidence (#3036 in the gate), the TUI `Feature` union and its G1 rows (#3047–#3051 queued), the
   `CliHost` seam (#3041 queued), the 5d moves (A28: #3052 logs, #3053 setup, queued), the backlog and auto-start
   change (#3045, landed in 2d7f3c89), 5b and the other small evidence rows (annotations, ai-accounts, agent-loop,
   inbox, workstream), not queued yet.
2. On the S4 line: S4a (#3033, in the gate), S4b–S4f and the top, then 6d-cli and the recording lines (6d-rec, -b, -c), then the
   evidence rows left for web-auth, config, plugin-manager, threads, invites, checkpoints, delegation and disk.
3. Unblocked now that A24 landed (#3057): the rest of 4c-seams (`picker.applied`, `picker.newthreads`, `picker.agent` and `seatReport`
   out of `shell-actions.ts`, `shell-model.ts` and `shell-update.ts`). After S4 lands: 2k, split by file range.
4. Last, as one mechanical change when no other composition line is open: events-bus and storage-sqlite move to
   `packages/` (A27).
5. Not slices: `shell/lend-modules.ts` and `instant/file-system.ts` stay (A26); A21 is a recorded floor; acp,
   assist, cli-chat and cli-headless stay CLI-only manifests (A12); storage-libsql stays a plugin (A27).


## 1. Diagnosis

The kernel/contribution model is sound and three pieces are already right: `plugin-host` (names no plugin),
`notrecode.cli`/`notrecode.tui` manifest rows, and `ui.contributions` → `PluginUi.syncContributions`. What is wrong is
**where composition happens**: it is compiled into `packages/runtime` and `apps/*` as lists of every plugin.

| Symptom | Count | Worst examples |
| --- | --- | --- |
| Runtime depends on plugins | ✓123 `@notrecode/*` deps, 113 of them plugins | `packages/runtime/package.json:24-146` |
| Plugin entries written in the runtime | ✓54 `packages/runtime/src/*-builtin(s).ts` (~3 075 lines) + 11 inline entries in `builtins.ts:527-932` + 13 in `packages/capability-builtins` + a 3rd copy in `packages/sdk/src/local.ts:24-107` | `agent-browser-builtin.ts` (all `browser.*` exposures), `activity-builtin.ts` (an `activity.scan` impl), `chat-bridge-builtin.ts` (Discord adapter) |
| Plugins owning their entry | ✓28 of 128 have `src/builtin.ts` | workstream, tailscale, comments, evals, disk |
| Ways to register a plugin | 7 (wrappers, gen `/builtin`, host-appended, capability-builtins, sdk local, hosted extras, plugin-host) | the audit's runtime findings, summary 2 |
| Static plugin tables in apps | ✓144 island rows `apps/web/src/web/plugin-islands.gen.ts`, ✓60 `apps/tui/src/app/screens.gen.ts`, CLI `contract-loaders/contributed-*.gen.ts` | all scanned from `plugins/*`, not from a profile |
| App deps on plugins | ✓apps/web 100, cli 66, tui 67 `@notrecode/*` deps; ≈64 web / 14 cli / 7 tui `src` files value-import a plugin | `views/discover-panel.ts`, `views/picker-component.ts`, `cli/src/repl-loop.ts` |
| Plugin features living in shells | web ≈17.8 k lines outside `views/` (thread panel 7 517), plugin-manager ≈7.2 k, config Settings ≈4.5 k, agent-loop ≈3 k, drafts 1.2 k; TUI 9 features in `model/update/commands`; CLI REPL/chat/headless/TUI/replay | `apps/web/src/web/shell/thread/*`, `ui-control/commands.ts:46-216` (133 rows), `replay/page.ts`, `apps/cli/src/commands/replay.ts`, `apps/tui/src/app/update.ts` (2 174) |
| Central hand lists of other plugins' ops | ✓`packages/runtime/src/exposure.ts` 1 136 lines (~728 op ids); ✓`plugins/mcp/src/harness-exposures.ts` 2 588 lines (CLI/render of ~50 plugins) | golden rule 16 |
| mcp is a fake plugin | 124 `plugins/*/src` imports of `@notrecode/mcp/contracts` for `exposeTools` | disabling mcp kills the generated CLI and the palette catalog |
| Raw HTML/JS UI | ✓19 files, 7 290 lines in 10 places | `packages/runtime/ui/secrets.js` 1 384, `plugins/fleet/ui/fleet-panel.js` 954, `server-clients/ui/clients-*.js` 1 367, `presence/ui/watching.js` 785, `compositions/ui/operations.*` 1 083, `agent-mail`, `task-collab`, `agent-loop/ui/*.js`, `artifacts/ui/render-card.js`, `portals/ui/portals-status.js` |
| Plugins depending on docklayout | ✓12 `plugins/*/package.json` | root cause: generic `serveUiFolder` lives in `packages/docklayout/src/serve-ui.ts` |
| UI source kinds | 5 + a core-island registry (`Builtin` dead, `Module`, `Island`, `Island.path`, `Frame`) | `runtime-contracts/src/ui.ts:153-176`, `apps/web/src/web/effect-ui/islands.ts` |
| Boot order = list order | ~40 ordering comments | `packages/runtime/src/builtins.ts:589-931` (breaks architecture rule 3) |
| Evidence outside plugins | most `features.json` point at `apps/*/artifacts`, `apps/*/test` | ≈60+60+60 web system tests test one plugin each |
| Comment garbage | `apps/web/src/bundle-size.ts` ✓1 014 lines, ~872 comment | `// Raised … on …` changelog |
| Research weight | `docs/research/` 171 entries, 60 MB (51 MB artifacts) | council PNG folders |
| Browser test cost | 357 `apps/web/test/*.system.test.ts`; ≈230 full dev-server boots removable | `dev-session.ts` 36–62 s cold boot each |

Root causes (fix these, the rest follows): (1) the runtime service tags (`RuntimeConfig`, `Secrets`, `PluginControl`,
`ConfigStore`, `LiveConfig`, `WebAppMount`, `TrustStore`, `FederationMount`) live in `packages/runtime`, so a plugin's
`./builtin` cannot reach them (`builtin-kit.ts:4-6`); (2) the exposure SDK lives in a plugin (mcp); (3) UI-folder
serving and the `ui.*` contribution base live in a plugin (docklayout); (4) surface tables are generated from the
monorepo, not from the resolved profile; (5) shells have no seam for several contribution kinds (boot routes, snapshot
lists, TUI slots/cards, CLI status sections, approval previews), so features were hard-wired instead.

## 2. Target architecture

### 2.1 One plugin anatomy (workstream shape; the audit's anatomy note §1)

```
plugins/<id>/  package.json (exports + notrecode manifest) · README.md · features.json · ui/scenes.ts · artifacts/ · test/
  src/builtin.ts    data: id, description, enabledByDefault, config Schema, requires, load() => import('./plugin.ts')
  src/plugin.ts     one definePlugin; everything is a contribution (impl, exposeTools, contributeUi, migrations, mounts)
  src/contracts.ts  Schemas + operation contracts (exposure audience declared per operation)
  src/ui-metadata.ts UiContribution rows; src/ui/*.ts Effect UI islands; src/tui/*.ts screens; src/cli/* only if exceptional
```

Manifest (`package.json#notrecode`, Schema in `packages/runtime/src/manifest.ts:197-262`) gains: `entries.builtin`,
`requires.plugins` (moved from code), `notifications`, `serves` (long-lived ops for `notre serve`), `mounts` (HTTP
prefix → module), `ui.root`, `cliGroups`/`cliGuide`, `web.lazyDeps`, `web.lends`, `extends` (documented extension
subpaths). Privileges (approval issuer, arranger) are **granted by the profile**, never self-declared.

### 2.2 Profile-driven dynamic loading

1. An app parses argv/URL, picks a profile (distribution default ⊕ installation ⊕ user ⊕ project overlay,
   `UserProfiles.overlay`), and asks the runtime for the **plugin index** of that profile.
2. The index resolves each enabled id through sources: distribution packages → `plugins.lock.json`/marketplace
   installs → `.notrecode/plugins` → project dirs (`packages/runtime/src/profiles.ts:112-135`, already exists for
   third-party). Each row: `{ id, package, manifest, entryPath, configJsonSchema, operationIds, surfaces }`.
3. **Boot cache/snapshot.** `<home>/cache/plugin-index.<profileHash>.json`, keyed by a stat signature of
   `config.json`, `plugins.lock.json`, the profile files and the build id (pattern: `apps/cli/src/exposed/manifest-file.ts:56-113`).
   A hit = one JSON parse + one lazy `import()` per enabled entry. A release build embeds the same index for the default
   profile plus a `{ spec → chunk }` import map owned by `apps/cli/build.ts` (bundlers cannot follow `import(var)`); a
   marketplace install invalidates it. The CLI's command snapshot (`command-boot.ts`), the TUI screen table and the web
   island map are **derived from the index**, not from `plugins/*`.
4. Web: the server sends the active `UiContribution` rows; one resolver imports islands by specifier (bundled chunk map
   for shipped packages, served `ui.module` URL for installed ones, cached by content hash in the service worker).
5. Hot reload: built-ins load from manifest paths, so `--hot` becomes plugin-host's closure loader; delete
   `packages/runtime/src/hot-plugins.ts` maps (R30).
6. Order comes only from `requires`/`after`; per-surface sets (`cli`, `web`, `server`, `sdk`, `tui`) are profile
   documents in `distribution.json`, which deletes `packages/capability-builtins` and `sdk/src/local.ts`'s registry.

### 2.3 Dependency rules (enforced in §3)

1. `apps/*` → `packages/*` only (type-only imports of plugin `contracts` allowed until wave 6, then none).
2. `packages/*` → `packages/*` only. Runtime keeps: kernel, storage, transport, host, plugin-host, runtime-contracts.
3. `plugins/A` → `packages/*`; → `plugins/B` only via B's `contracts|settings|config|schemas` or a subpath B lists in
   `notrecode.extends`, and B ∈ A's `requires.plugins`. Prefer `Kernel.invoke` over importing B.
4. `src/ui/*` → `@effect/ui*`, `@notrecode/web-plugin/*`, `@notrecode/design/css`, own contracts. No `apps/**`.
5. `src/builtin.ts` → own contracts only; `plugin.ts` via dynamic import.
6. No relative import across roots (`../../../tooling/...`, `../../../apps/web/test/...`).

### 2.4 What stays outside `plugins/`

`apps/web`: entry, page-route resolver, layout host, slot/panel/palette/settings renderers, generic `ui-control`,
service worker. `apps/cli`: argv, help tiers, generic contributed-command loader, `ops`, `serve`, `server`, `plugins`,
`trust`, `lkg`, `upgrade`, `status` (core block). `apps/tui`: render engine, input, screen host, palette, generic
cards/slots. `packages/*`: kernel, runtime (config store, kernel assembly, profile + index resolution, generic
exposure), runtime-contracts (+ `services`, `exposure`, `ui-host`), plugin-host, web-plugin/cli-plugin SDKs (stripped
of feature code), design, storage (absorbs storage-sqlite), transport, host, sync, task-graph, replay (library),
ui-control, conformance, new `events-bus`, `web-testing`, `cli-testing`, `serve-testing`, `ui-scenes`.

## 3. Guards (land in wave 0; each freezes today's offenders in a JSON list that may only shrink)

All guard tests read the tree, so each is listed in `plugins/project-checks/src/tree-guards.ts` and runs in the land
gate. Allow files sit next to the test; a test also fails when an allow entry no longer offends (forces the shrink).

| # | Guard (test file) | Rule | Frozen today |
| --- | --- | --- | --- |
| G1 | `tooling/composition/test/apps-no-plugin.test.ts` | `apps/*/src/**` (not `*.gen.ts`) has no value import of a package under `plugins/` | ≈85 files (64 web, 14 cli, 7 tui) |
| G2 | same file, `literals` | no plugin package specifier or plugin op id string (`invokeById('starters.list')`, `'agent-loop.modelRoute'`) in `apps/*/src` | per-file counts, generated by the test's `--write` |
| G3 | `tooling/composition/test/packages-no-plugin.test.ts` | `packages/*/package.json` deps ∩ plugin packages = ∅ | runtime 113, capability-builtins 16, sdk 10, conformance 3, fanout 2, docklayout 1, language-host 1 |
| G4 | extend `tooling/plugin-boundaries/imports.ts` | cross-plugin imports only via contract subpaths or declared `extends`, and the target ∈ `requires.plugins` | from findings: ≈60 edges (runs root ×8, models root ×5, agent-loop root ×4, federation root ×5…) |
| G5 | `tooling/composition/test/no-raw-ui.test.ts` | no `*.html`/`*.js` under `plugins/*/ui`, `packages/*/ui`; no `Frame` source in first-party `ui-metadata` | 19 files |
| G6 | `packages-no-plugin` + knip | no plugin `package.json` dep on `@notrecode/docklayout` or any shell package; test-only deps in `devDependencies` | 12 docklayout dependents |
| G7 | `tooling/composition/test/builtin-home.test.ts` | no `packages/runtime/src/*-builtin(s).ts`; every plugin has `src/builtin.ts` exported `./builtin` | 54 files; 100 plugins without builtin |
| G8 | `exposure-ids.test.ts` | count of plugin op-id literals in `packages/runtime/src/exposure.ts` + `plugins/mcp/src/harness-exposures.ts` | ~728 (0 after 6b) + 358 rows |
| G9 | `apps-deps.test.ts` | `@notrecode/*` dep count per `apps/*/package.json` ≤ frozen | web 100, cli 66, tui 67 |
| G10 | `comment-blocks.test.ts` | no contiguous comment block > 40 lines in `src/**` | `bundle-size.ts`, `builtins.ts`, … (`--write`) |
| G11 | `evidence-home.test.ts` | `features.json` proof paths resolve inside the plugin, or in `apps/*/test` only for rows tagged `shell` | per-plugin counts |
| G12 | `no-cross-root.test.ts` | no `../../../{tooling,apps,packages,plugins}` imports | every `ui/scenes.ts` + ≈20 tests |
| G13 | widen `tooling/plugin-boundaries/cli-commands.ts` | scan all `apps/cli/src/**`, any plugin subpath (today only `commands/*.ts` + `/contracts`, evaded per `repl-loop.ts:252-256`) | 7 rows → ≈35 |
| G14 | `system-boots.test.ts` | count of `openSession`/`startServe`/`chromium.launch` calls in `apps/web/test` ≤ frozen | ≈360 |
| G15 | `fan-in.test.ts` | static import graph from source: no module grows its share of the unit test files that load it past its frozen cap (+2 points), none crosses the hub share, the mean closure per unit file stays within 2 %; a failure prints the import chain; a proven move carries its cap; `--write` never freezes a new hub or raises a cap (`DECIDED` 2026-12-13, Opus+Astra council) | per-module shares + suite budget |

## 4. Migration in waves

Sizes: S < ½ day, M 1–3 days, L > 3 days of executor work. Every wave lands as **one stacked line through one
gate**. Shared registry files are **integrator-owned**: executors never edit `packages/runtime/src/builtins.ts`
lists, `packages/runtime/package.json`, `distribution.json`, any `*.gen.ts`, `exposure.ts`, lockfile; they leave a
`INTEGRATOR.md` note per chunk, and the integrator applies them once and runs `node --run regen` on the stacked line.
Codemods touching > 50 files are **lead scripts in a quiet window** ([repo-layout §7](repo-layout.md#7-execution-method-one-script-one-quiet-window-pushed-by-the-lead) method), never executor chunks.

### Wave 0 — guards and loader seams (makes moving possible)

0A, lead scripts, sequential, quiet window (each one revision, verified with `test:remote -- typecheck`):
1. S1 service tags → `packages/runtime-contracts/src/services.ts` (8 tags, R4); rewrite importers. M.
2. S2 exposure SDK (`Exposure`, `exposeTools`, `toolsList`, `ToolDescriptor`) `plugins/mcp/src/contracts.ts` →
   `packages/runtime-contracts/src/exposure.ts`; codemod the 124 importers; drop mcp from ≈80 manifests. M.
   1. Then move the leftovers exposure out of `packages/runtime/src/leftovers-builtin.ts` into
      `plugins/leftovers/src/plugin.ts` (`whenLoaded(exposeTools(...))`). 1c kept it in the runtime because importing
      `@notrecode/mcp/contracts` from the plugin grew G15 fan-in by 4 (mcp contracts → cli-naming, render, settings).
3. S3 `packages/docklayout/src/{serve-ui,embedded-ui}.ts` + `ui.contributions/statusItems/contextCards/module` base →
   `packages/runtime-contracts/src/ui-host.ts` with manifest `ui.root`; then the `docklayout` →
   `plugins/docklayout` move (§10.3). L.
4. S4 `tooling/ui-scenes` → `packages/ui-scenes`; `apps/web/test/{dev-session,paired-page,served-app,scene-captures}.ts`
   + `fixtures/{appeared,plugin-slots,shell-root}.ts` → `packages/web-testing`; `apps/cli/test/harness.ts` →
   `packages/cli-testing`; rewrite relative imports. M. `tooling/ui-scenes` → `packages/ui-scenes` `DONE` 2026-12-21
   (97c706c7); `packages/cli-testing` open.
   1. Still open after `packages/web-testing` landed (2026-12-13), which froze test-only edges: move
      `tooling/ui-scenes` → `packages/ui-scenes` (drops G12 `packages/web-testing/src/scene.ts` →
      `tooling/ui-scenes/{contracts,kernel}.ts`), and give `packages/web-testing` `@notrecode/{artifacts,models,webmcp}`
      through contracts or injection (drops G3); then shrink the lists with `node tooling/composition/guards.ts --write`.

0B, executor chunks in parallel (disjoint files):

| Chunk | Files | Output | Tests | Size |
| --- | --- | --- | --- | --- |
| 0.G guards | `tooling/composition/test/*` (new), `tooling/plugin-boundaries/{imports,cli-commands}.ts`, allow JSONs, `plugins/project-checks/src/tree-guards.ts` | G1–G14 with frozen lists | the guards themselves (fail-first: add a fixture offender) | M |
| 0.M manifest + index | `packages/runtime/src/manifest.ts`, new `plugin-index.ts`, `plugin-index-cache.ts`, `profiles.ts:112-135` | §2.1 fields, index + stat-signature cache, read alongside the gen tables (fallback kept one wave) | `packages/runtime/test/plugin-index.test.ts` (hit/miss/invalidate, profile overlay, missing source → hint) | L |
| 0.W web seams | `apps/web/src/web/shell-actions.ts` (`action()` gains `affects/keys/when/paletteless`), `ui-control/commands.ts` (delete `specs`), `ui-control/snapshot.ts` (list-provider contribution), `runtime-contracts/src/ui.ts` (`PageRoute`, `ToolView.approval`, `ListProvider`, delete `Builtin`) | one command shape, page-route and snapshot seams | `apps/web/test/{shell-actions,ui-control-*}.test.ts` | L |
| 0.T TUI seams | `apps/tui/src/app/{regions,layout,view}.ts`, `packages/cli-plugin/src/tui.ts` | TUI contribution source: `tui.status.items`, `tui.thread.card`, `tui.composer.above`, keys, from `ui.contributions` | `apps/tui/test/contributions.test.ts` | M |
| 0.C CLI seams | `apps/cli/src/commands/status.ts` (generic `StatusItem.section`), `command-table.ts` reads `cliGroups`, `guide.ts` reads `cliGuide`, `exposed/manifest.ts` reads runtime `exposure.list` not mcp | data paths only, rows still hard-coded | `apps/cli/test/{status,guide,command-table}.test.ts` | M |
| 0.X cleanup (`DONE` but for A26) | `apps/web/src/bundle-size.ts` (keep 2-line rule + numbers), delete `web/instant/file-system.ts`, shims `web/design/*.ts`, `web/ui/button-classes.ts`, `effect-ui/plugin-module.ts`, `shell/lend-modules.ts`, Foldkit comments | — | `apps/web/test/bundle-budget.test.ts` unchanged | S |

### Wave 1 — runtime gives entries back (mechanical, after S1)

| Chunk | Plugins (wrapper → `plugins/<id>/src/builtin.ts` + `./builtin` export + manifest + `requires`) | Size |
| --- | --- | --- |
| 1a | activity, advisor, agent-browser (+ exposures into `plugin.ts`), agent-mail/thread-notify/task-collab (`collab-builtin.ts`), agent-plan/policies/references/project-checks (`dsh-ports-builtins.ts`), agent-presets, backup | M |
| 1b | best-of, carrier-iroh, carrier-lan, compositions (+ drop eager `external-hooks/block`), decide, delegation (from `triggers-builtin.ts`), goals, handoff, integration-queue, invites | M |
| 1c | keep-awake, leftovers (config Schemas from wrappers), launcher/prompt-stash/skills/ui-kit/whiteboard (`content-builtins.ts`), members, notification-os, observability, portals, pools, pr-steward | M |
| 1d | secret-stores (+ runtime `secrets-catalog.ts`, `secret-activity.ts`, `ui/secrets.js` → `plugins/secret-stores`), secret-vaults, self-improve, share-links, side-chat, spaces, starters, team, tui-mcp, web-auth, web-tools, web-app, workflows, toolchain (+ `doctor-plugin.ts` → new `plugins/doctor`) | L |
| 1e | capability-builtins dissolve: agent-loop, agent-runtimes, ai-accounts, checkpoints, code-intel, codemode, instructions, memory, models, processes, terminal, sessions, tools-core, watchtower, workspace (id `workspace` → `workspace`); chat-discord profile | L |
| 1f | `builtins.ts` inline: threads, runs (+ `elsewhere-server.ts`), inbox (+ web-push sibling), notification-routing, mcp (+ `mcp-endpoint.ts`), budgets, presence, participants, server-clients; notification kinds → manifest (R6–R8) | L |
| 1g | `profiles.ts` + `compute-hosted.ts` + `config.ts`: fleet, federation, compute + 5 adapters as profile plugins with `requires` (R10); `serves` (R9); relay wiring (R15–R16); integration-queue swap (R17) | L |
| 1h | `server.ts` mounts → `mounts` manifest: artifacts, share-links, cache (+ `cache-tokens.ts`), triggers webhook, mcp path (R11, R19) | M |

Integrator: delete `packages/capability-builtins`, `sdk/src/local.ts` registry (boot an `sdk` profile), gen tables
from runtime (`builtin-entries.gen.ts`, `plugin-loaders.gen.ts` → CLI build map), runtime deps → 6. Tests: each
chunk moves the wrapper's test (`packages/runtime/test/<id>-builtin.test.ts`) into the plugin; integrator runs
`packages/runtime/test/{builtins,profiles,boot}*.test.ts` + `tooling/composition/test/*` remotely, plus the CLI start
bench (`node --run test:remote -- unit apps/cli/test/start-budget*`).

### Wave 2 — raw UI → Effect UI islands, drop docklayout deps, test kit adoption

One chunk per plugin folder (disjoint): 2a agent-mail, 2b task-collab, 2c compositions (Operations browser as island,
optionally own plugin), 2d fleet (panel + chip, `ui-metadata.ts`), 2e presence (watching chip), 2f server-clients,
2g portals chip (reuse `src/ui/portals.ts`), 2h artifacts `render-card` (no jsDelivr), 2i agent-loop `question-card`,
`tool-meta`, `turn-footer` (one question card replaces 3 copies; delete `src/web-views.ts`), 2j secrets UI in
secret-stores. Each: `src/ui/<view>.ts`, `ui-metadata.ts`, `ui/scenes.ts`, `test/<view>.effect.test.ts` (2 instances),
desktop+phone screenshots in `artifacts/`. Sizes M except 2d, 2f, 2j L. Integrator: delete `Frame`/`Module` kinds and
`apps/web/src/web/effect-ui/islands.ts` once G5 list is empty. 2k (test track): the 40 MERGE/DELETE web system tests
and adoption of `web-testing` helpers (viewports, `runPageCommand`, `servedSession`, `sandboxSession`) — `apps/web/test`
only, chunked by filename a–f / g–p / q–z. M each.

### Wave 3 — web leaf moves (one plugin per chunk; mount-line removals in shared shell files are integrator-owned)

| Chunk | Moves | Target |
| --- | --- | --- |
| 3a | `views/islands/health-component.ts` | `plugins/health/src/ui/health.ts` (`SettingsSection`) |
| 3b | `views/discover-{component,panel,render}.ts` + `packages/discover-ui` + `url-state.ts` discover fields | `plugins/plugin-manager/src/ui/discover/` (`PanelKind discover`) |
| 3c | `views/plugin-manager-component.ts`, delete `plugins-component.ts` + packs duplicate, `plugin-groups.ts`, setup/onboarding sections | `plugins/plugin-manager/src/ui/manager.ts` |
| 3d | `views/starter-tasks.ts`, `starters-mount.ts` | `plugins/starters/src/ui/starters.ts` slot |
| 3e | `views/thread-holds-*.ts`, `shell/thread/holds-part.ts` | `plugins/threads/src/ui/holds.ts` |
| 3f | `views/reminders-component.ts` | `plugins/triggers/src/ui/thread-reminders.ts` dock slot |
| 3g | `views/review-card-*.ts`, `shell/thread/review-card-part.ts`, `review.*` commands | `plugins/reviews/src/ui/review-card.ts` + `PageCommand`s |
| 3h | `views/add-machine-dialog.ts`, `add-flow-drafts.ts`, `shell/thread/fleet-link.ts` | `plugins/web-app/src/ui/` (or the servers split, §8 D9) |
| 3i | `views/{draft-sync,composer-cursors,composer-presence,cursor-overlay,perfect-cursor}.ts` | `plugins/drafts/src/ui/` behind a composer-binder slot |
| 3j | `views/config-component.ts`, `setting-*.ts`, `settings-sections-*`, `save-target.ts`, theme picker | config → `plugins/config/src/ui/`; generic setting controls → `packages/web-plugin/settings-form`; picker → themes |

Each chunk carries its own CONVERT-TO-SCENE tests from the test triage (the plugin's rows in the audit's web test triage)
into `plugins/<id>/test/`. Sizes: 3a S, 3d S, 3e S, 3f M, 3g L, 3b L, 3c L, 3h M, 3i M, 3j L.

### Wave 4 — the thread panel and the chat stack (L; sub-waves keep one executor per shared file)

1. 4a agent-loop dock: `views/queue-component.ts`, `queue-change.ts`, `thread-context-component.ts`,
   `running-tool-component.ts`, `live-work-component.ts` → `plugins/agent-loop/src/ui/*` slot items; approval
   commands as `PageCommand`s; palette Approve/Reject/Interrupt tags deleted; palette catalog from `ops.list`.
2. 4b `approval-preview.ts` per-tool switch → `ToolView.approval` data in tools-core, processes, web-tools.
3. 4c models picker (`views/picker*.ts`, `shell-model.ts` picker state) → `plugins/models/src/ui/picker.ts` with
   `models.route.set`/`models.fallbacks.set` ops.
4. 4d webmcp page half (`web/page-agent.ts`, `shell/webmcp-strip.ts`, model fields) → `plugins/webmcp/src/web/`;
   presence follow mode → `plugins/presence`.
5. 4e **new `plugins/replay`**: `apps/web/src/web/replay/{page,replay-page,player,transport,scene}.ts`,
   `apps/tui/src/replay/*` (≈1 000 lines), `apps/cli/src/commands/replay.ts`, cli rows `replay*`; `PageRoute
   {param:'replay'}`; Replay *mode* (`thread-replay`, `scrub*`, `presenter`) goes with 4f.
6. 4f threads takes its panel: `shell/thread/*` (7 517), `timeline.ts`, `find-in-thread.ts`, thread list state, default
   layout as profile data, lent modules via `web.lends`; split by region (header, timeline, composer, run-control).
7. 4g boot routes as `PageRoute`: login (web-auth), `#pair` (relay), `?setup` (plugin-manager), `?gallery` (design).

Required follow-ups of the first wave-4 line (2026-12-13, owner rule: everything a feature owns ends up in its plugin;
what stayed in an app is temporary, not a design choice). Each is `MUST`, starts once waves 0B/1 and the first 4 line
are on main, and shrinks the G1/G2 rows it names:

| Chunk | Moves | Seam it needs (new seams go in `@notrecode/cli-plugin` or `@notrecode/web-plugin`) |
| --- | --- | --- |
| 4c-seams `DONE` (2026-12-22) | the model chip (`shell-view.ts`, `shell/model-picker-item.ts`, the `'models.picker'` G2 literal) → a models `SlotItem` in `thread.composer.end` opening its own popover; `page.picker.effort` → a models `PageCommand` (`page.models.effort`, run `models.route.set`), then delete `KeepPickerRoute`, `PickerEffort` and the `picker.effort` action; `page.picker.applied` / `page.picker.newthreads` deleted once 4f-panel re-reads `models.route.get` on a change signal; `page.picker.agent`'s default-role check → agent-loop (`agents.ofThread` / the agent select); the picker's Settings fix lookup follows the page registry live | a web-plugin `settingsFix(need)` stream over the page registry. **Landed 2026-12-22** (`l-comp-4c-seams-rest`): the seat was already a models `SlotItem` and `page.picker.effort` already a models `PageCommand`; this change finishes the rest. `page.picker.applied` and `page.picker.newthreads` are deleted: the pick stays an island event the thread panel's own item handler adopts (`ThreadViewMessage.RoutePicked`), which also proves the composer popover is untouched by a pick; what this browser's new threads start on moved from the shell (`shell/new-thread-model.ts`, deleted) into the panel (`plugins/threads/src/ui/new-thread-route.ts`, still published as `composerSeat.newThread` for backlog, which this line may not edit, and published as that module loads so a reload with no new-thread page still tells its readers; Use for new threads forgets the pick through the seat's own `NewThreadRouteForgotten`, never through a page command), and the installation route is read again on `config.changes` (`shell-subscriptions.ts` `installation-route` → `InstallationRouteChanged`), so `seatReport` and `agentChoices`/`newThreadModel` are gone from `ShellModel`. `page.picker.agent` keeps its id and behaviour and its default-role check moved to the panel: `ThreadViewMessage.PickedAgent` normalises against `defaultAgent`/`agents.ofThread` (`roleNamed`, `KeepThreadAgent` now a threads-plugin Command over the new `PageSettings.unsetThread`), the shell only forwards. `settingsFix(need)` was already live over the page registry; its missing proof is `packages/web-plugin/test/settings-fix.test.ts`. Guards unchanged (G1 54 keys, G2 22, G15 56; no list grew or went stale). Left: nothing in this row; the panel's read of a thread's route still goes through `pageSettings.thread` (`config.get`), not the `models.route.get` operation the row named, and `plugins/threads` now names `agent-loop.modelRoute` and `agent-loop.agent` itself |
| 4e-host `MUST` | `apps/tui/src/replay/{player,recorder,viewer,frames,archive-connection,connection,divergence,writer,messages}.ts` → `plugins/replay/src/tui/`; `apps/tui/src/replay/cast.ts` deleted with its test (no product caller) or moved with `frames.ts`; `apps/web/src/web/replay/{page,replay-page,player,transport,scene}.ts` → `plugins/replay/src/web/` and the `?replay` branch of `web/entry.ts:242` deleted. `apps/cli/src/tui-replay-host.ts` stays: it is the CLI's implementation of `TuiReplayHost` | 0.T: a TUI-loop host contract in `@notrecode/cli-plugin/tui` that exposes the loop as data (`step`, `view`, the model codec, the painter, the input decoder); 0.W: `PageRoute {param:'replay'}` mounted from the plugin's `ui-metadata.ts`, a thread-view host (`ThreadViewPart`, `Recording`, the timeline and `Scrubber` lent through `web.lends` after 4f-panel) and a kernel-client seam for `transport.ts` in `@notrecode/web-plugin` |
| 4f-run-control `MUST` | `apps/web/src/web/shell/thread/run-control-part.ts`, `views/run-control-component.ts`, `views/run-control-facts.ts`, `views/waiting-question.ts`; repoint `shell/thread/thread-panel-part.ts`, `shell-actions.ts`, `views/composer-component.ts` and the tests `apps/web/test/{run-control,run-control-phone,guest-thread,composer}.effect.test.ts`, `errors.test.ts`, `thread-child-parts.test.ts`, `thread-panel-part.test.ts`. Home: `runs` (approvals) and `agent-loop` (questions), per the audit (`findings/plugins-11.md` #14, `plugins-01.md` #5), not `threads` | panel channels (`effect-ui/panel-channel.ts` `makePanelChannels`, also used by `composerChannels` / `composerAnswers`), kept streams (`kept-streams.ts` `makeKeptStreams`), id scope (`id-scope.ts` `scopedId`: one module instance, or a `scope` input the panel passes), the page-command request (`ui-control/palette-command.ts` `pageCommandId`), the composer-requests queue (`views/composer-requests.ts`: one package home, or an outbox message) — each into `@notrecode/web-plugin` |
| 4f-panel `MUST` | Split measured 2026-12-14 before starting (7 744 L in 17 files: `thread-panel-part.ts` 1 794, `thread-view-part.ts` 3 559, `views/timeline-component.ts` 2 338, `views/timeline-facts.ts` 52, the other 11 `shell/thread/*` 1 135; the moved code needs 25 shell modules, 2 453 L) into three lined up lines: **4f-panel-seams** (the read APIs below; one remote cycle), **4f-panel-chat-stack** (`views/composer-component` 375 + `composer-facts` 58 + `composer-field` 26 + `composer-recall` 63 + `composer-tray-component` 249, the drafts/attachments cluster 325 — `attachments` 119, `queue-change` 19, `image-draft` 87, `draft-store` 90, `clone-draft` 10 — the mentions cluster 427 — `mention-labels` 151, `mention-chips` 201, `message-copy` 75 — and `start-memory`/`recent-threads`/`web-settings` 138), and **4f-panel** itself (the panel and timeline → `plugins/threads/src/ui`, the default layout as profile data, replay imports inverted: 4e-host lends `ThreadViewPart`/`Recording`/timeline/`Scrubber` through `web.lends`) | **landed 2026-12-14 in 4f-panel-seams:** `pageRegistry` behind `@notrecode/web-plugin/page-registry` as a `PageRegistry` view (`hasItems`, `toolView`, `version`, `subscribe`; the registry itself stays the shell's `@notrecode/docklayout/ui/body`, because `packages/web-plugin` may not depend on a plugin — G3), and `threadHeaderChannels`/`headerId` → `@notrecode/web-plugin/thread-header-channels` (via `panel-channel`); mention labels cannot live in a package (`mention-labels.ts` imports `@notrecode/agents/agent-glyphs`, a plugin), so they move with the chat stack; lent modules via `web.lends` |
| 4g-setup `DONE` (2026-12-13) | `?setup` boot path (`entry.ts` `mountShell` → `setup-page.ts`, `BootFlags.setup`) → `./page/setup` of plugin-manager, after onboarding (`views/onboarding-component.ts`) moves to `plugins/plugin-manager/src/ui/onboarding.ts` (3c). The other boot routes were already `PageRoute`s (login → web-auth `SignIn`, `#pair` → relay and `?gallery` → web-plugin `Detached`); `?replay` goes with 4e-host. Left: guard debt A17 | a `Connected` kind of `PageRoute` (`open({ container, address, resources })`) and `PageThemeHost` (`@notrecode/web-plugin/page-theme`), the theme a plugin's page paints with |

G1 rows the first line grew on purpose (the shell now imports the moved modules from their plugin's subpath, often
lazily) and that the follow-ups above must bring back down: `apps/web/src/web/entry.ts` (2, `@notrecode/webmcp/web/page-agent`),
`shell/shell-view.ts` (`@notrecode/webmcp/web/pairing-strip`, `@notrecode/presence/web/follow-frame` ×2,
`@notrecode/threads/header-measures`), `shell/shell-subscriptions.ts` and `shell/shell-update.ts`
(`@notrecode/presence/web/follow`), `shell/thread/thread-panel-part.ts` and `thread-view-part.ts`, `shell-actions.ts`,
`views/timeline-component.ts`, `views/timeline-facts.ts` (`@notrecode/threads/{timeline,find-in-thread,header-measures}`).
G3 `packages/runtime → @notrecode/replay-plugin` and G9 (`apps/cli` and `apps/tui` +1 each for the replay plugin) go
with wave 1 (the gen tables out of the runtime) and 0.C (the CLI assembled from the distribution).

### Wave 5 — TUI and CLI features to their plugins

TUI (one chunk per plugin, each deletes its `Feature` literal, model fields and cases): budgets chip (S), ctx chip →
agent-loop (S), slash aliases → owners (S), plugins screen → plugin-manager (S), goals (M), reviews card (M), question
card (M), starters `composer.above` (M), inbox as screen + web-auth row renderer (L), tui-mcp pairing (M).
CLI: 5a new `plugins/chat-cli` (or agent-loop, §8 D3) takes `repl-loop.ts`, `turn*.ts`, `thread-picker.ts`,
`mentions.ts`, `commands/{chat,headless,repl}.ts`, `replCommands`; delegation wait loop (`turn.ts:612-684`) →
delegation op (L). 5b `commands/tui.ts`, `shared-server/thin-tui.ts` → apps/tui manifest `cli` rows (M). 5c status
sections → inbox, models, runs, processes, keep-awake, leftovers, fleet (M). 5d `setup` → plugin-manager, `logs`
named-process → processes, `redactText` → `runtime-contracts/text`, `scripted.ts` → models, web stitches
(`login-link.ts`, `hot-web.ts`, `servers-config.ts`) → web-auth/web-app (M). 5e groups/aliases/guide chapters →
manifests; codemode ops renamed `codemode.run/api` (S).

### Wave 6 — profile drives every surface; security metadata

1. 6a islands/screens/CLI tables generated from the plugin index (fix `tooling/plugin-islands`,
   `tooling/plugin-surfaces`); server sends active contributions; apps deps → web ≈5, cli ≈6, tui < 10 (G9 → floor).
   `DONE` 2026-12-14 (tables half). Every table generator now reads `packages/runtime/distribution.json` and holds only
   the plugin packages a build ships: `tooling/plugin-islands` was the last one walking `plugins/*` (islands, theme
   decorations, kit sources, page routes; `packages/*` rows stay unscoped, a package is not a plugin), its four renderers
   take `{ root, distribution }` like its siblings, and it declares the distribution as a `regen` input — the fixtures in
   `tooling/plugin-islands/test/distribution.test.ts` prove an unshipped plugin has no row of any of the four tables.
   `tooling/plugin-surfaces`, `tooling/composition/loaders.ts`, `tooling/plugin-contracts` and
   `tooling/regen/alias-levels.ts` already read the distribution, and `ui.contributions` already sends the active
   contributions (apps/web/src/web/shell/plugin-contributions.ts), so nothing there was left to fix.
   The dep floor was **not** reached and cannot come from tables work: measured 2026-12-14 with G9's own rule (every
   `@notrecode/*` in `dependencies|devDependencies|peerDependencies|optionalDependencies` of `apps/*/package.json`)
   **web 103, cli 69, tui 66**, of which 70 / 48 / 51 plugin packages are reached by a generated table and no app source
   (3 / 2 / 1 are read by nothing in `src` or a table). The floor is A20 (waves 3–5 plus the index-driven loader), tracked
   as debt, not as 6a.
2. ✓ 6b exposure audiences on `defineOperation` (`exposure: ['default'|'ui'|'admin'|'guest']`), one chunk per plugin
   group, **with a set-equality snapshot test** of today's four lists taken first (`apps/cli/test/exposure-audiences.test.ts`,
   the one place that sees the whole distribution); `exposureOf` expands the groups over each generation's operations and
   `exposure.ts` names no id (G8 there: 0). Privileges → profile (R20) not done: not trivial, no R20 row says what a
   profile may change; a follow-up.
3. ✓ 6c dissolve `harness-exposures.ts` into each owner's `exposures.ts` (one chunk per prefix: runs, threads, accounts,
   vcs, config, workspaces, backlog, inbox, sessions, memory, models, observability). Landed 2026-12-14 in five lines
   (6c-2 a–f): every row now lives beside the plugin that contributes the operation's `impl`, the mcp plugin's
   `toolsExposed` impl returns its own `defaultExposures` only, and `plugins/mcp/src/harness-exposures.ts` is deleted.
   G8 went 358 → 0 and the `exposure-ids` allow list is empty. Each moved plugin contributes from its built-in entry
   (a local `withCatalog` wrapper over the setup) whenever its plugin module does not already import the exposure
   contract, which is what keeps G15 at 0 grown: the observability rows use `ObservabilityCatalog.withRows` in
   `packages/runtime/src/observability-catalog.ts`, one module per observability plugin's rows
   (`plugins/usage/src/usage-exposures.ts`, `plugins/tracing/src/tracing-exposures.ts`, `plugins/health/src/health-exposures.ts`, `plugins/decisions/src/decisions-exposures.ts`).
   Decision (owner, 2026-12-14): a row moved out of the catalog keeps its provenance as `harnessDefault` on the exposure
   entry — stamped by `exposeTools({ defaults: true })` — and the mcp plugin's finalizer ordered `outermost` drops exactly
   those when `mcp.defaultExposures: false`, so an installation that turned the harness catalog off keeps seeing what it
   saw before; `plugins/mcp/test/default-exposures.test.ts` pins both halves.
4. 6d remaining test relocation + evidence moves per plugin (G11 → 0); fold research notes per plugin (§6).

Rough total: ≈95 chunks, ≈45 executor-weeks; waves 0–1 are the critical path (≈2 weeks with 6 executors).

## 5. Per-plugin verdicts (all 128)

| Verdict · top issue | Plugins |
| --- | --- |
| **self-contained** (model shape; gaps: evidence in `apps/*`, scenes import `tooling` relatively, ops in `exposure.ts`) — 24 | workstream, workstream-github, timestamps, themes, thread-titles, tailscale, swarm, tunnel, tweet-context, vision, evals, disk, diagrams, catch-up, comments, fork-sync, host-monitor, host-open, inspect, project-scripts, secret-sharing, agents (AgentTones leak), agent-toolkit (builtin not data-only), annotations |
| **self-contained**, only the entry lives in the runtime — 10 | carrier-iroh, carrier-lan, policies, pools, pr-steward, prompt-stash, references, secret-vaults, side-chat, acp (no manifest/`requires`; CLI-only) |
| **needs-rewrite** (raw HTML/JS UI, docklayout dep) — 9 | agent-mail (Frame), task-collab (Frame), compositions (Operations browser 1 083 l), fleet (954+85 l JS, hosted extra), presence (785 l JS + follow mode in shell), server-clients (1 367 l JS), portals (status chip JS dup), artifacts (`render-card.js`, CDN Mermaid), observability (4 plugins in 1 package + runtime stores) |
| **needs-split XL** (feature lives in the shells) — 9 | threads (7.5 k-line panel, Replay mode), agent-loop (3 raw JS, queue/context/run-control/picker/REPL, 4 answer UIs), plugin-manager (≈7.2 k web UI, TUI plugins screen, setup), config (≈4.5 k Settings UI; depends on runtime), runs (1.6 k run-control, inline entry; core? §8 D1), mcp (exposure SDK + 2 588-line foreign renders), webmcp (page half in shell), web-app (two jobs; fleet UI in shell), tools-core (approval preview switch; `approvals` sub-plugin) |
| **needs-split HIGH** (runtime glue or shell feature) — 21 | inbox (inline 250 l, 13-producer list, TUI overlay), notification-routing (runtime glue), triggers (serve, webhook, dock), relay (`profiles.ts`, pair page), chat-bridge (adapter in runtime), cache (HTTP mount), share-links (mount), external-hooks (always loaded via compositions), secret-stores (absorb runtime `secrets` + 1 384 l JS), reviews (card in web+TUI), models (picker; no manifest), ai-accounts (capability entry; onboarding literals), workspace (wrong id; clone dialog in shell; oversized), web-auth (login page, `session.ts` import), drafts (1.2 k composer collab in shell), starters (both shells), processes (capability entry; approval preview; `logs`), budgets (TUI chip), goals (TUI chip/slash dup), federation (hosted extra; top-level config), delegation (CLI wait loop) |
| **needs-split M/S** (entry in runtime/capability-builtins + small leaks) — 52 | activity (impl in runtime; 2 CLI renderings), advisor (models root), agent-browser (exposures in runtime), agent-plan (test-only deps), agent-presets (`widened.ts`), agent-runtimes (5 definePlugins, capability entry), assist (CLI-only, depends on runtime), backlog (dead docklayout row), backup (staged restore in runtime), best-of (runs root), chat-discord (composed in runtime), checkpoints, code-intel, codemode (`code.*` clash), compute (adapter switchboard), compute-hetzner, compute-local (test adapter in product), compute-microvm (dangling `relay-main.ts`), compute-ssh, decide (models root), discovery (name clash with Discover), drop (`seal.ts` crypto dup of relay), dsh-compat (owner path hard-coded), handoff, instructions (wrapped twice), integration-queue (1 832-line plugin.ts), invites, keep-awake (config in wrapper), launcher (features.json owned by shell), leftovers (ledger dup in CLI daemon), members, memory (owns generic `redaction`), notification-os, pairing (loads inside relay), participants, plans (runs root), project-checks (repo policy in plugin), self-improve, sessions (3 plugins, 1 row), skills (double wrap), spaces, storage-libsql (no manifest), team (federation root), terminal, thread-notify, toolchain (inline in doctor), tui-mcp (id `tui`), ui-kit, watchtower (1 750-line TS catalog), web-tools, whiteboard (dup config Schema), workflows (Schema only in runtime) |
| **delete / relocate** — 3 | storage-sqlite (merge into `packages/storage`), events-bus (→ `packages/events-bus`, a library), compute-docker (⚠ overlaps compute-microvm `docker` engine; §8 D8) |

Totals: 34 self-contained · 9 needs-rewrite · 82 needs-split · 3 delete/relocate.

## 6. docs/research triage

171 entries, 60 MB. Outcome (the audit read entries 1–86 and 87–171 in two passes):

1. **KEEP → root `research/`: 21 notes + the generated index** (8 + 13: e.g. `cli-core-split-2026-12-06.md`,
   `agents-as-players`, `memory-review`, `multiplayer`, `model-picker`, `workstream-backends`, `work-hierarchy`,
   `ux-patterns` source, `synthesis`). The move is one scripted revision: `tooling/regen/research-index.ts:10`,
   `tooling/regen/generated.ts:133`, `tooling/land-line/classify.sh:16`, `tooling/land-shard`,
   `tooling/agents-md/{agents-md.ts:645,baseline.json}` and their tests, and `../../` → `../` in 55 files.
2. **FOLD then delete: ≈77 notes** into the owner README "Design" section (one revision per plugin, comments in
   code repointed to the README anchor). Notes whose code still sits in a shell (replay, Settings, setup, Health,
   carets, Discover) fold **in the revision that moves the code** (waves 3–5), never into `apps/web/README.md`. Two
   become package docs: `sync-engine-2026-12-07.md` §9.9 → new `packages/outside-sync/README.md`; `thread-questions` → the
   questions owner's README. `composition-audit-2.md` → `tooling/composition/README.md` (a test reads it by path).
3. **DELETE: ≈67 notes + all council/artifact folders** (≈55 MB, ≈190 files; every decision is already a `plans/` row).
4. Order: deletes first (S), folds per plugin with its wave, the `research/` move last.

## 7. Browser-test triage (357 `apps/web/test/*.system.test.ts` + 21 in plugins/packages)

| Verdict | a–f | g–p | q–z | plugins/pkgs | Total |
| --- | --- | --- | --- | --- | --- |
| KEEP-E2E (real network, SW, HMR, identity, layout/pointer) | 30 | 18 (+17 retarget to scene viewer, no dev process) | 79 | 12 | 156 |
| SPLIT (keep layout part) | 9 | — | — | — | 9 |
| CONVERT-TO-SCENE (plugin `ui.effect` scene, `bootShell` shell scene, or op test) | 35 | 59 | 70 | 4 | 168 |
| MERGE/DELETE | 11 | 15 | 14 | 2 | 42 |

Shared helpers (wave 0 S4 + wave 2k; one each): `packages/web-testing` (dev-session, paired-page, served-app,
`SessionLayer` one session per file, `launchBrowser` honouring `NOTRECODE_BROWSER`, `sandboxSession`,
`sceneViewerPage`, `runPageCommand` replacing ≈30 palette-typing helpers, `viewports` replacing ≈255 literals,
`waitConnected`, `openThread`, `threadRow`, `attachedWithin`, `pointer-drag`, `seeTouchTarget`, `shootInto`,
`scriptedTurns` builder, `fixtures/scratch-project`); a generic `scene-layout-probes.system.test.ts` (44 px,
overflow, focus ring over every phone scene); `packages/cli-testing` (`runCliIn`, `runMainIn`, `startCli`,
`spawnCli`, `serveCli`); one `eventually`; `Host.isAlive` everywhere. Also fix `web-serve` (Vite build inside a
unit test) and `leftovers/test/daemon-owner.test.ts` (daemon in the unit project).

Time saved (estimate from the tests' own boot comments, **not measured** ⚠): ≈230 cold dev-server boots removed
(a–f 54, g–p ≈91, q–z ≈84) at 20–62 s each ≈ **75–230 boot-minutes per full system run**, plus the ≈22 multi-boot
files sharing one session. Measure before/after with `verification/bench/` on one fleet host.

## 8. Decisions

Every row is `OPEN` until the owner answers; the recommended pick is what the waves assume.

| #   | Question | Recommended pick | Status |
| --- | --- | --- | --- |
| D1  | Are threads/runs/agent-loop "core" for the chat surfaces? | **No special status**: each surface profile declares `requires.plugins: [threads, runs, agent-loop]`; apps import nothing; with them off a surface names the next step | `DECIDED` (owner, 2026-12-13) |
| D2  | `apps/tui` → `plugins/tui`? | **Keep `apps/tui` as a shell**; its CLI rows come from its manifest | `DECIDED` (lead pick, owner did not object, 2026-12-13) |
| D3  | REPL/chat/headless home | **One plugin per surface**: `plugins/cli-repl`, `plugins/cli-chat`, `plugins/cli-headless`, each requiring agent-loop/threads/runs; shared turn code stays in agent-loop | `DECIDED` (owner, 2026-12-13) |
| D4  | Replay | **New `plugins/replay`** owning web player, TUI recorder, CLI command; `packages/replay` stays the library | `DECIDED` (owner, 2026-12-13) |
| D5  | Discover home | **Discover moves into plugin-manager**; `plugins/discovery` (federation public discovery) is renamed `federation-discovery` (an explicit name, not `directory`); `packages/discover-ui` folds in | `DONE` 2026-12-20 (427037e0: `plugins/discovery` renamed `federation-discovery`, carries its built-in entry; G3 67→66, G7 28→27 / 35→34) |
| D6  | `capability-builtins` | **Delete `packages/capability-builtins`**; per-surface sets become profile documents | `DECIDED` (owner, 2026-12-13) |
| D7  | Web island delivery | **One island resolver** from the distribution chunk map; installed plugins prebuilt | `DECIDED` (lead pick, owner did not object, 2026-12-13) |
| D8  | compute-docker vs compute-microvm `docker` engine | **Merge compute-docker into compute-microvm**, delete compute-docker | `DONE` 2026-12-20 (3b3dc071: compute-docker folded into the compute-microvm `docker` engine; G4 211→209) |
| D9  | web-app's paired-servers half | **New `plugins/paired-servers`** (explicit name): servers.\*, add-machine, fleet-link, start-bar host | `DECIDED` (owner, 2026-12-13) |
| D10 | Exposure per operation (security surface, ~728 ids) | **Yes, wave 6, set-equality snapshot first**, each move reviewed; deny by default | `DECIDED` (owner, 2026-12-13) |
| D11 | observability | **Split into usage, decisions, tracing, health plugins** in wave 1c | `DONE` 2026-12-22 (#3020, fef04177; `DECIDED` owner, 2026-12-13) |
| D12 | docs/research weight | **Delete outright**, done by the research fold line: council artifacts deleted, live notes in `research/`, the rest folded into docs | `DECIDED` (owner, 2026-12-13) |
| D13 | Evidence home | **Plugin `artifacts/`**; only shell-level claims stay in `apps/*/test` | `DECIDED` (lead pick, owner did not object, 2026-12-13) |
| D14 | Questions board | **Stays in agent-loop for now** | `DECIDED` (lead pick, owner did not object, 2026-12-13) |
| D15 | TUI plugin features | **Declared as data, drawn by kind**: a plugin's `notrecode.tui` row carries an opaque `feature` id, a `kind` naming what the shell can draw, the operations it owns and a module loaded when it first runs; the shell compares ids and names no plugin. Four kinds ship, one per drawing that exists: `lease` (the terminal pairing chip), `choice-card` (the card under the transcript), `context-source` (the mode chip and the read it waits on) and `picker-source` (rows a picker chooses from). A kind nothing draws is refused at the manifest, so a plugin cannot ship a feature the terminal would silently drop. Landed: 1 `lease` (tui-mcp pairing, `l-comp-w5-tui-1`), 2 `choice-card` (questions, `-2`), 3 `context-source` (context, `-3`), 4 `picker-source` (models, `-4`), 5 the shell's one capability lookup (`-5`). **Stays in `apps/tui`, by the orchestrator's decision (2026-12-22, owner can veto):** search (`threads.search`), tools (`ui.*`, the palette's operation rows) and the agents half of the picker — each moves nothing out of a contract the shell still needs for messages, receipts and run control (`agents.list` also feeds the default agent and the mention menu), so no slice there shrinks a guard row; `apps/tui/src/app/update.ts` therefore keeps its 15 frozen G2 literals (`agent.mode`, `threads.archive`, `questions.ask`, …), which the agents and run-control slices would take, not a TUI slice | `DECIDED` (orchestrator's conditions, 2026-12-22, owner can veto) |

## 9. Execution strategy

1. **Roles.** Planner (this file, read-only). Executors: DeepSeek Flash, one chunk each, **each in its own jj
   workspace** (`jj workspace add ../<chunk-workspace> -r <wave base>`), editing only. Integrator: one per wave, own
   workspace, stacks the chunks in chunk order onto one line, applies the integrator-owned shared edits, runs `regen`
   and `fmt` once, and gates. Lead: runs the 0A scripts and pushes.
2. **No heavy checks on the lead's laptop.** Executors run nothing heavier than `ast-outline`/grep; every test and typecheck
   goes through `node --run test:remote -- unit <files>` / `-- typecheck` (fleet hosts from the untracked
   `.notrecode/test-workers.json`). Executor workspaces need no `node_modules` for editing; the integrator's workspace
   is the one installed (thread `setup.sh`) and fires `test:remote` per chunk revision. ⚠ verify `test:remote` can
   target a revision it did not check out; otherwise each executor workspace runs `setup.sh` (pnpm store hardlinks,
   no build).
3. **Each chunk ends with:** files touched ⊆ its list (integrator rejects extras), failing-first test, `features.json`
   proof rows inside the plugin, a guard allow-list shrink, a Conventional Commit with `Changelog:` line.
4. **One wave = one stacked line = one gate** (`checks.select` + tree guards, ≤ 3 min per AGENTS). Full unit project
   and `typecheck:all` run once on the fleet before the push; the bundled CLI is checked for waves 0, 1, 5, 6.
5. **One shared jj workspace for all executors? No.** jj snapshots the whole working copy into one `@`, so N writers
   interleave edits into one change that cannot be split or reverted per chunk; `fmt`, `regen` and codemods rewrite
   files another executor is mid-edit (silent stomps, no conflict marker); concurrent `jj` commands race on the
   working-copy snapshot and produce divergent operations; one executor's broken file reds everyone's checks.
   **Recommendation: one workspace per executor + one integrator workspace**; disjoint file lists per chunk;
   integrator-owned shared files; formatters/regen only in the integrator workspace; `jj workspace forget` +
   directory removal when a chunk lands (golden rule 13).

## 10. Absorbed from earlier plans

### 10.1 The composition plan

Written 2026-11-28, last chunk 2026-12-06.

Landed, and the base this plan builds on: chunk 1 inventory and guard (`tooling/composition/imports.ts`,
`test/boundary.test.ts`; `node tooling/composition/inventory.ts --markdown` regenerates the measured inventory and
`tooling/composition/dependencies.ts` the dependency classification, so neither is copied here); chunk 2 the
distribution file (`packages/runtime/distribution.json`, `tooling/composition/distribution.ts`); chunk 3 in part
(distribution layering, `UserProfiles.overlay` applies it first, loader tables); chunk 4 the per-command closure manifest (lazy
graph and per-command closures, measured on cachyos with no change; A16 folded it into `dist/plugin-index.json`);
chunk 5 the libSQL pilot
(`plugins/storage-libsql`, not shipped: +7–15 ms cold boot, 3–5× per statement in a transaction, 7.5 MiB native).

Rules kept: a boot reads a plugin's `contracts`/`builtin` subpaths and the generated CLI manifest to answer help and
dispatch without loading the plugin; a per-command closure falls back to the full profile when unknown, never silently
omitting a plugin; no performance claim without a measurement on a named host.

### 10.2 The CLI core split

Written 2026-12-06, owner decisions 2026-12-06 and 2026-12-07.

Decided and kept: S1 the bootstrap (what boots, explains itself and installs the rest) and S15 the offline set the
binary carries, both written as `distribution.json` `bootstrap`/`offline` lists (C1, built for the CLI, guarded by
`tooling/composition/core-split.allow.json` and `test/core-split.test.ts`); S2 a profile names each plugin by id, source
and range, resolved by an install and never by a boot (C2, built); S8 release terminals use Bun's PTY (C0, built); S12
startup no slower than today is a hard gate, sizes are a target. Owner S11 (2026-12-07): **no split**, the release stays
one binary, so packs, the pack load plan, `plugins sync` and the release split (C3–C6) are `REJECTED`
([31-deferred](../31-deferred.md#composition-manifests-and-the-loader-tables)). C0b's size breakdown is in
[binary-size.md](../../apps/cli/bench/binary-size.md). The research and council answers stay in
[cli-core-split-2026-12-06](../../research/cli-core-split-2026-12-06.md).

The plugin index of §2.2 is what "a small core that loads the plugins a profile names" becomes without packs: the
release still carries every first-party plugin, the profile decides which ones load.

### 10.3 The package half of repo-layout

Decided 2026-12-13.

The test for "package or plugin": a package is a plugin when it contributes a capability to the kernel (operations it
defines and implements, UI parts, a config Schema, a storage migration, a builtin entry the distribution loads); a
library others call (kernel, contracts, SDK, design tokens, a protocol) is a package even when it defines operation
contracts. Verdicts: `docklayout` is a plugin; `plugin-host`, `conformance`, `kernel`, `runtime`, `runtime-contracts`,
`agent-runtime-contracts`, `storage`, `transport`, `host`, `language-host`, `sdk`, `design`, `web-plugin`, `cli-plugin`,
`ui-control`, `replay`, `task-graph`, `fanout` stay packages. `capability-builtins` and `discover-ui` were "keep";
D6 and D5 propose deleting and folding them.

`docklayout` → `plugins/docklayout` (`DECIDED` 2026-12-13, lead; owner delegated) runs in wave 0 after S3 as a lead
script in a quiet window ([repo-layout §7](repo-layout.md#7-execution-method-one-script-one-quiet-window-pushed-by-the-lead)),
with the hand edits the move script cannot make, because `tooling/plugin-islands` and `apps/web/src/vite-config.ts`'s
`scannedSources` treat `plugins/*/src/ui` as island modules that must default-export an island while `docklayout`'s UI
modules are the shell's own components (the typecheck names it: `view-tables.ts`, `Property 'default' is missing`):

1. The directory move, the same script rule repo-layout Slice 1 uses.
2. `tooling/plugin-islands`: `docklayout`'s `src/ui` stays out of the island table (a shell-plugin exception).
3. `apps/web/src/vite-config.ts`: `scannedSources` names `plugins/docklayout/src/ui` in the shell set instead of the
   `packages/(?:discover-ui|docklayout|design|web-plugin)` alternation.
4. The budget path in `tooling/land-queue/land-git.sh`, `tooling/land/gates.ts`, `tooling/land-line/{classify,set-budgets}.sh`
   becomes `plugins/docklayout/test/bundle-size.ts`, and the fleet copies are redeployed.

One home for a plugin's builtin entry (was repo-layout Slice 4.2/4.3) is wave 1; `packages/sdk/src/local.ts`'s own copy
of the capability list goes with D6.

### 10.4 Open items carried over

| #   | Item | From | Status |
| --- | --- | --- | --- |
| A5  | A distribution names its storage drivers in code (`runtimeProfile({ storageDrivers })`), not as data, so the CLI cannot select libSQL; becomes a manifest/profile field with wave 0.M | composition chunk 5 | `DEFERRED` ([31-deferred](../31-deferred.md#composition-manifests-and-the-loader-tables)) |
| A6  | libSQL driver options: a remote database (`libsql://`, token as `secret:ALIAS`) needs a `storage.libsql` section. Landed: `storage.libsql.{url,authToken}` in `StorageSettings` (a literal token is refused at decode), `openStorage({ resolveSecret })` fed by the runtime's Secrets before the kernel boots, the driver opening the remote URL or, unset, the installation file as before; `plugins/storage-libsql/test/libsql.test.ts` covers the combinations | composition chunk 5 | `DONE` 2026-12-20 (`comp-a6`, change `rtxpukrr`) |
| A7  | Verification debt CF2: another engine family running the plugins' SQL (libSQL speaks SQLite) | composition chunk 5 | `DEFERRED` |
| A8  | Rest of C1: MCP, web and TUI boot with only the bootstrap set; a generated command of a missing plugin names the install, not `plugins enable`; `plugins list` shows "not installed", not "settings only"; the bootstrap alone still carries 18 packages | CLI core split C1 | `DONE` 2026-12-20 (02286015: a missing plugin's generated command names the install; `plugins list` says "not installed"; guards unchanged); A8b `DONE` 2026-12-21 (1072f830: the bootstrap set alone boots MCP, the web server and the TUI) |
| A9  | C7: migrate `distribution.json` so `core`/`bootstrap`/`offline` and the default profile are one profile document per surface (folds into D6 and §2.2 step 6) | CLI core split C7 | `DONE` 2026-12-21 (46e5be86: `packages/runtime/profiles/{bootstrap,core,minimal-distribution,offline,standard}.json`, one profile document per surface) |
| A10 | Wave 5 guard debt G1 + G9: `apps/cli/src/commands/repl.ts` (2) and `shared-server/thin-repl.ts` (1) value-import `@notrecode/cli-repl/loop` and `@notrecode/agent-loop/cli/turn` (`shared-server/thin-repl-attach.ts` type-imports both; the four shared-server imports are `knownDebt` in `apps/cli/test/core-imports.test.ts`), and `apps/cli` gains `@notrecode/cli-repl` (the REPL host) plus `@notrecode/cli-chat` and `@notrecode/cli-headless` (their `contributed-loaders.gen.ts` rows resolve through the app's dependencies), 67 → 70. Shrinks with the `ReplHost` reference in `@notrecode/cli-plugin` that makes `notre repl` a contributed row of cli-repl, and with the plugin index's import map (§2.2 step 3) loading contributed modules without an app dependency | wave 5 (5cli-repl) | `ACCEPTED` 2026-12-21: the owner keeps it as frozen known guard debt that shrinks as the named slices land |
| A11 | Wave 5 guard debt G3: `packages/runtime` depends on `@notrecode/cli-repl` (a new built-in, listed in `builtin-entries.gen.ts`). Shrinks when the profile's plugin index replaces the runtime's package dependencies (§2.2 step 6, wave 6) | wave 5 (5cli-repl) | `DONE` 2026-12-14 with A16: the runtime no longer depends on `@notrecode/cli-repl` |
| A12 | Wave 5 guard debt G7 + G11: `plugins/cli-chat` and `plugins/cli-headless` are CLI-only manifests (like `acp`) with no `src/builtin.ts`, and their `features.json` proofs stay in `apps/cli/test` (`chat*`, `headless*`, `remote-chat`), which need the CLI harness. Shrinks when `packages/cli-testing` (wave 0 S4) takes the harness and the profile index loads CLI-only manifests (wave 6) | wave 5 (5cli-chat) | `ACCEPTED` 2026-12-21: the owner keeps it as frozen known guard debt that shrinks as the named slices land |
| A13 | Wave 5 guard debt G8 + G15: `packages/runtime/src/exposure.ts` names `reviews.waiting` (the Review `ContextCard`'s query must reach clients; 691 → 692), and the new `packages/runtime-contracts/src/draft-suggestions.ts` joins the `UiContribution` union in `ui.ts`, so every unit test that loads `ui.ts` loads it (as `context-cards.ts`). G8 closed by 6b (`reviews.waiting` declares its `ui` audience on its contract; `exposure.ts` names no id); G15 with the per-kind `ui.ts` split that lets a reader decode only the kinds it draws | wave 5 (5tui-c) | `ACCEPTED` 2026-12-21: the owner keeps it as frozen known guard debt that shrinks as the named slices land (progress: 2026-12-21 0a2ca068: the `UiContribution` union moves out of `ui.ts` into `ui-contribution.ts`; G15 70 → 64) |
| A14 | Wave 5 guard debt G8 + G15: the status sections' four new reads (`runs.statusLines`, `runs.elsewhereLines`, `processes.statusLines`, `models.readiness`) were named in `packages/runtime/src/exposure.ts` and classified `Internal` in `plugins/mcp/src/harness-exposures.ts`; `plugins/runs/src/status-lines.ts` joined the runs plugin's plateau. Both halves closed 2026-12-14: the `exposure.ts` half by 6b (the four reads declare their audiences) and the `harness-exposures.ts` half by 6c-2 (the file is deleted, G8 = 0), with G15 at 0 grown through the built-in-entry contributions | wave 5 (5cli-status) | `DONE` 2026-12-14 |
| A15 | Wave 1g namespace debt: with fleet, compute and federation as built-in entries, `apps/cli/test/operation-namespaces.test.ts` saw federation share the generic namespaces `agents.share`/`agents.remote.*`, `events.sharedWatch` and `installation.info`. They are now `federation.agents.share`, `federation.agents.remote.*`, `federation.events.watch` and `federation.installation.info` (CLI paths unchanged) and left `sharedNamespaces`; `compute.microvm.*` and `peers.host.*` stay there as backend verbs on an owner's noun | wave 1g (main red 2026-12-13) | `DONE` |
| A16 | Boot reads the plugin index. Wave 1e dissolved `packages/capability-builtins` into each plugin's `./builtin`, listed in `builtin-entries.gen.ts`, so `packages/runtime` gains ten plugin dependencies (G3: checkpoints, code-intel, codemode, instructions, memory, models, processes, sessions, terminal, watchtower; net −8 with the capability-builtins and sdk rows gone) and the G15 suite mean rises 498.6 → 539.0 (481.7 without the 15 rows): G15 follows each row's `import('./index.ts')`, so every runtime-importing unit file loads those plugins. Done when boot resolves the default profile's entries through the plugin index (§2.2, `plugin-index.ts` imports `entryPath` by file URL) instead of the static table: the runtime's plugin dependencies go (also A11) and the suite mean returns below 498.6. Landed: `packages/runtime/src/distribution-entries.ts` reads the index (a source run indexes the checkout's `plugins/`, cached per home; a release embeds each entry's chunk through `apps/cli/distribution-entries.ts`), entries order by `requires`, `ProfileOptions.builtins` is `distribution => entries`; `builtin-entries.gen.ts` and its generator are gone; the runtime drops 74 plugin dependencies (G3 141 → 67 keys; `@notrecode/models` stays for `scripted.ts`, `@notrecode/docklayout` for `layout-builtin.ts` and the plugin API modules, A18's part); the G15 suite mean is 312.2 (was 539.5). The forge (`dist/forge.json`, `tooling/composition/forge.ts`, `--distribution`, the forge-graph bench; old A1–A4) is folded into the release half of the index: `dist/plugin-index.json` names each embedded entry's chunk and each command's closure (`tooling/composition/plugin-index-build.ts`) | wave 1 (1e) | `DONE` 2026-12-14 |
| A17 | Wave S2 guard debt G15: the exposure SDK moved from `plugins/mcp/src/contracts.ts` (cap 1090) to `packages/runtime-contracts/src/exposure.ts`, and more unit files load it there than loaded mcp's contracts: the leftovers plugin now wires its own exposure (`plugins/leftovers/src/plugin.ts` imports `exposeTools`), and every file the codemod rewrote reaches it without mcp. `exposure.ts` and `cli-naming.ts` 1090 → 1153, `render.ts` 1118 → 1181 of 2341 (over the +2-point limit); mcp's contracts fall 1090 → 746. Shrinks when `exposure.ts` stops importing `render.ts` and `cli-naming.ts` at module load (the descriptor renderers move behind the exposure builder that uses them) | wave S2 (integ-f1) | `DONE` 2026-12-20: `RenderSpec` and `CliNaming` moved into `packages/runtime-contracts/src/exposure-presentation.ts` (`cli-naming.ts` folded in), `render.ts` keeps the interpreter and type-imports the spec, so `exposure.ts` no longer loads the renderer; G15 `render.ts` leaves the hub list (1208/2591 → 792/2680) |
| A18 | Wave S3 guard debt G1 + G2 + G3 + G8: docklayout is now a plugin, so the shell's 19 `apps/web/src/web` files that import `@notrecode/docklayout` (and one literal in `shell-actions.ts`) count as app → plugin imports (G1 65 → 76 keys, the shell-plugin exception of §10.3), `packages/runtime` depends on it like every carried built-in (G3), and the five `docklayout.*` ids in `packages/runtime/src/exposure.ts`'s client lists now count as plugin ids (G8 695 → 701). G1/G2 shrink when the shell reads the layout through `docklayout.*` operations and a layout contract in runtime-contracts; G3 with A16; G8 with 6b (exposure audiences on `defineOperation`) | wave S3 (integ-f1) | `ACCEPTED` 2026-12-21: the owner keeps it as frozen known guard debt that shrinks as the named slices land (progress: partial 2026-12-20: tree, operations, slot order; 2026-12-21 c5bce2c3, megaland pass 5: the shell reads the layout through a `runtime-contracts` layout contract instead of the docklayout plugin) |
| A19 | 4g-setup guard debt G1 + G4: the shell reaches the moved setup views by their plugin subpath (`shell/children.ts` → `@notrecode/plugin-manager/web/onboarding`, `shell/chrome-parts.ts` → `@notrecode/plugin-manager/web/setup-first-visit`, +1 each; net G1 −9 with the old app files gone), and `plugins/plugin-manager/src/ui/onboarding.ts` draws three other plugins' views inline (`@notrecode/ai-accounts/ui/accounts`, `@notrecode/threads/project-picker`, `@notrecode/workspace/clone-dialog`: G4 +3, moved from `apps/web`). Shrinks when the first-run card and the first-visit hand-over are plugin-manager slot contributions the shell renders generically, and when an onboarding step's form is an island its owning plugin declares | 4g-setup | `DONE` 2026-12-21 (2cea9008: the setup forms draw through slots the owning plugins fill; a19-shell stays a later slice) |
| A20 | Wave 4f-run-control guard debt G1: the run control moved to `plugins/runs/src/ui/`, and until 4f-panel moves the rest of the thread panel the shell reaches it by its plugin subpath `@notrecode/runs/web/run-control-*`: the card takes a `panel` prop and the part is a Model the shell composes, so none of the three is a page island (`./ui/*` exports are, `./web/*` are not, as plugin-manager's onboarding). `apps/web/src/web/shell-actions.ts` 4 → 5, `shell/thread/thread-panel-part.ts` +1, `views/composer-component.ts` 0 → 1 (`RunControlFacts`, `runControlChannels`), against −3 keys (`run-control-part.ts`, `run-control-component.ts`, `run-control-facts.ts`) and −2 G2 keys. 4f-panel's first move (the chat stack's leaves: `message-copy`, `start-memory`, `recent-threads`, `clone-draft` → `@notrecode/threads/web/*`) adds `shell/thread/thread-view-part.ts` 13 → 16 and `views/timeline-component.ts` 2 → 3, both files the panel move deletes; it also removes the `views/recent-threads.ts` row. Shrinks with 4f-panel. 4f-panel's replay slice (`replay/scrub`, `thread-replay`, `scrubber` → `@notrecode/threads/web/*`) adds `shell-actions.ts` 5 → 7, `shell/shell-update.ts` 7 → 8, `shell/thread/thread-panel-part.ts` 7 → 10, `shell/thread/thread-view-part.ts` 16 → 19, `replay/page.ts` 0 → 1, `replay/replay-page.ts` 0 → 3 and removes `replay/scrubber.ts`, `replay/thread-replay.ts`, `views/timeline-component.ts` and `views/timeline-facts.ts`; all of them shrink again when the panel itself moves. `runs → threads` is gone (the digest CLI and the replay approvals moved into `plugins/threads`, runs reads a thread by id), but **the panel's other reads still close a cycle**: `agent-loop`, `web-app` and `artifacts` list `@notrecode/threads` in `dependencies`, `ai-accounts` in `devDependencies` (counted alike), and `tools-core`/`config` reach it through `inbox`/`plugin-manager` — measured 2026-12-14 09:20 with `node tooling/workspace-cycles/main.ts` after adding the six deps (probe reverted; §10.5). So 4f-panel cannot move `thread-view-part`, `thread-panel-part`, `composer-bar`, `attachment-io`, `image-actions`, `paste-restore`, `queue-change-run`, `views/queue-component` or `views/thread-context-component` as briefed. Landed 2026-12-14 (`comp-4fp2`, `l-comp-4f-panel-2`, change `vpzvruzk`): the leaves that read no other plugin — `views/{composer-more,start-bar,turn-rail,image-gallery,image-menu,image-zoom,settings-fix,settings-fix-component,steer-guard}-component` and `shell/thread/{thread-regions,thread-rights,turn-scope,thread-start}` → `plugins/threads/src/ui`, `thread-launchers` → `@notrecode/web-plugin/thread-launchers` (a plugin may not depend on `docklayout`, G6), `settingsFixNow` on `@notrecode/web-plugin/settings-fix`; G1 `shell-actions` 10 → 11, `shell/regions` 2 → 3, `shell-view` 8 → 10, `thread-panel-part` 12 → 18, `thread-view-part` 27 → 33, `ui-control/snapshot` 0 → 1, G2 −2 keys. The panel itself moved in `l-comp-4f-moves` (`4f-panel`'s last step, §10.5): `apps/web/src/web/shell/thread/` holds no panel code, the panel's last reads go through four more page views (`@notrecode/web-plugin/{add-flow,thread-views,presence-reads}`, plus `runs`' `./web/run-control-part` row), and G1 lost the three provider rows with the panel: **69 keys / 158 offences**, G2 27, G15 101. | wave 4f-run-control (integ-f1) and 4f-panel (comp-4fp) | `DONE` |
| A21 | 6a's app-dep floor (G9 → web ≈5, cli ≈6, tui < 10). Measured 2026-12-14 with G9's own rule (every `@notrecode/*` in `dependencies`/`devDependencies`/`peerDependencies`/`optionalDependencies` of `apps/*/package.json`): **web 103, cli 69, tui 66**, of which plugin packages **92 / 57 / 58** and library packages **11 / 12 / 8**. Most plugin deps hang on a generated table, not on app code: only **19 / 7 / 6** plugin packages have an `apps/<app>/src`-file importer, while **70 / 48 / 51** are reached by a `*.gen.ts` row alone (`apps/web/src/web/{plugin-islands,page-routes,lent-members}.gen.ts`, `apps/cli/src/{contributed-loaders,contributed-entries,contributed,contract-loaders,replaces}.gen.ts`, `apps/tui/src/app/screens.gen.ts`). A generated table's `import()` is what forces its dep, so the index-driven loader — 6a's other half, §2.2 steps 3–4, `dist/plugin-index.json`'s chunk map plus one resolver — drops those 70 / 48 / 51 without moving feature code. The app-source importers, top 10 per app by number of `apps/<app>/src` files value-importing the package, and the slice that moves each: **web** docklayout 27 (A18: the shell reads the layout through `docklayout.*` and a `runtime-contracts` layout contract; `web/entry.ts`, `layout-url.ts`, `shell/children.ts`), threads 20 (`shell/thread/*`, `web/replay/{replay-page,scene,scrub,scrubber}.ts` → 4f-panel, 4e-host), agent-loop 12 (`shell/shell-model.ts`, `shell/shell-update.ts`, `shell/thread/queue-change-run.ts` → 4a, 4f-run-control), config 9 (`shell/children.ts`, `shell/shell-subscriptions.ts`, `shell/shell-update.ts` → 3j), runs 8 (`shell/thread/{run-control-part,thread-view-part}.ts` → 4f-run-control), webmcp 6 (`web/entry.ts`, `page-actions.ts`, `page-agent-host.ts` → 4d), plugin-manager 4 (`shell/children.ts`, `shell/chrome-parts.ts` → 3c, 4g), models 4 (`server/profile.ts`, `server/scripted.ts`, `shell/shell-update.ts` → 4c), presence 4 (`shell/shell-subscriptions.ts`, `shell-view.ts` → 4d), artifacts 3 (`shell/thread/{attachment-io,image-actions,paste-restore}.ts` → 2h); **cli** plugin-manager 4 (`commands/setup.ts`, `exposed/manifest.ts`, `profile.ts`, `runtime.ts` → 5d), agent-loop 3 (`commands/repl.ts`, `shared-server/thin-repl{,-attach}.ts` → wave 5, plus A10's `ReplHost` seam), cli-repl 3 (same three files → 5cli-repl), web-auth 3 (`commands/serve.ts`, `commands/setup-web.ts`, `login-link.ts` → 5d), config 1 (`profile.ts`), mcp 1 (`exposed/manifest.ts` → 0.C's `exposure.list`), runs 1 (`serve-handoff.ts` → 1f, 5); **tui** threads 9 (`app/{actions,commands,first-frame,lists,prompt-history}.ts` → 4f and wave 5), runs 4 (`app/{commands,model,update,view}.ts` → 5), agent-loop 4 (`app/{commands,model,timeline,update}.ts` → 5), models 2 (`app/{commands,model}.ts` → 5), tui-mcp 2 (`app/commands.ts`, `runtime.ts` → 5e), tools-core 1 (`app/commands.ts` → 5). Six declarations nothing in `src` or a generated table reads (`@notrecode/{events-bus,federation,storage-sqlite}` in web, `{events-bus,storage-sqlite}` in cli, `replay-plugin` in tui — their readers are tests, and a `devDependencies` row still counts) shrink the count before any move . **First slice 2026-12-14** (`l-comp-a20`): four of the six are removed — web 103 → 101 and cli 69 → 67 (`apps-deps.allow.json` hand-shrunk), by giving the app tests the kernel test kit instead of the plugins: `makeKernelWithBus` from `@notrecode/kernel-test/events`, `SqlitePlatform` from `@notrecode/kernel-test/database` in web (3 files) and from `@notrecode/storage/platform-sqlite` in cli (10 files, joining the 2 that already did), a package the CLI already declares. Two stay: `federation` in web (the Discover system test signs a catalog release with `KeyIdentities`; `web-testing` would make a package depend on the plugin, which G3 refuses, and the nested `kernel-test` would only hide that edge) and `replay-plugin` in tui (nine replay tests and `scripts/replay-transcript.ts` drive the app's own `loop-host`/`runtime`, so both move to the plugin before the declaration does; 6d) | 6a | `DONE` 2026-12-14: `TuiLoopHost` test seam (`@notrecode/cli-plugin/testing/tui`, the app side registered by path in `apps/tui/test/tui-boot.ts`), the `apps/tui` replay tests/script in `plugins/replay`, and the TUI evidence for `fleet`, `leftovers`, `notification-routing`, `portals`, `starters`, `tui-mcp` plus the TUI halves of `agent-loop`, `checkpoints`, `config`, `memory`, `processes`, `reviews`, `team`, `threads`, `workstream` moved into their plugins; `replay-plugin` leaves `apps/tui` (G9 tui 66 → 65); G9 web 103 → 104 on 2026-12-18 for the bubblify plugin (views-and-projects VP19): its three islands are rows of `plugin-islands.gen.ts`, and a generated row's `import()` forces the dep until the index-driven loader above drops it, as `branch-map` took 102 → 103. D11 (2026-12-21) grows G9 cli 67 → 68, tui 64 → 67, web 105 → 107, each dep forced by a generated row the index-driven loader takes back out: cli `@notrecode/decisions` (`contract-loaders.gen.ts`), `@notrecode/usage` (`contract-loaders.gen.ts`, `contributed-loaders.gen.ts` `usage`/`usage report`); tui `decisions`, `health`, `tracing`, `usage` (`screens.gen.ts` rows `decisions`, `health`, `traces`, `usage`); web `health`, `tracing`, `usage` (`plugin-islands.gen.ts`: `health/ui/health`, `tracing/ui/traces`, `usage/ui/{thread-meter,usage}`). No hand-written app import forces one |
| A22 | The boot-set check: a test that boots each command of the release bundle and fails when the plugins it loaded differ from the closure `dist/plugin-index.json` records for it (an unknown closure must boot the full profile, never a short list). Replaces the forge idea's "compare two builds" half (VISION 118) | forge retirement (2026-12-19) | `DONE` 2026-12-20 (c21a7b2b: each command's boot set checked against its recorded closure) |
| A23 | A slim profile built and booted end to end: `minimal` and `core` built from their profile document (A9) into a bundle whose plugin index names only their plugins, booted in CI, each row of [composability §3](composability.md#3-performance-gates-todays-numbers-are-the-floor) no slower than the full build. Replaces the forge idea's per-profile artifact; one inlined program per profile stays `DEFERRED` ([31-deferred](../31-deferred.md)) | forge retirement (2026-12-19), composability P10 | `DONE` 2026-12-21 (6935b6ba: a slim distribution is built from its profile document; static imports outside the surface, 8 for minimal and 10 for core, are a follow-up) |
| A24 | 3j's shell part: `apps/web/src/web/shell/settings-sections-part.ts` and `shell/setting-pickers.ts` stay in `apps/web` after 3j moved the settings-sections component and facts to `plugins/config/src/ui/` (#2912, f75e4fe0). Five seams must exist before a plugin may hold the part: (1) a page-settings URL seam (the part reads and writes `configQ`, `configOnly`, `settingsIn`, `settings.*`; plugins only have `p.<plugin>.*` panel params); (2) a settings-registry view in `@notrecode/web-plugin` (`settingsSections`, `kinds`, `registerSlotItem`) plus a home for `SettingsGroups` and `settingsPanelLink`, since plugins may not import `apps/web` (G12) or docklayout (G4, G6); (3) a layout-message contract in `runtime-contracts` for the `LayoutMessage` values the part returns; (4) a web-plugin seam that mounts the part, so `shell-view`, `shell-update`, `shell-actions` and `shell-model` do not each value-import config (+1 G1 each); (5) `views/id-picker-control.ts` leaves `apps/web` with the pickers (G2 2) | 3j | `DONE` 2026-12-22 (#3057, 84eed21c … cb58490f, on main in 05c9d953: the five seams are in `@notrecode/web-plugin` and `runtime-contracts`, and the Settings part, the setting pickers and the id picker left `apps/web`; the guard gap it opened is A25) |
| A25 | Guard gap from A24: `packages/web-plugin/src/id-picker-component.ts` calls `models.list`, `accounts.list` and `models.recommend` by name, and the moved `setting-pickers.ts` in `plugins/config` named `models.list`, `accounts.list`, `secrets.list`; G2 only scans `apps/*/src`, G8 only `packages/runtime-contracts/src/exposure-groups.ts`, and no guard scans `packages/*/src` or a plugin's own `src/ui` for another plugin's operation id or package specifier. The G2 drop (26 → 24 keys) is a move out of the guarded folder, not a removal of those names | A24 | `OPEN` 2026-12-22: add a guard for plugin operation ids in `packages/*/src` (and plugin-to-plugin literals) before the drop is read as fully earned |
| A26 | 0.X named `web/instant/file-system.ts` and `shell/lend-modules.ts` for deletion. Both stay: `file-system.ts` is the browser `FileSystem` over a picked folder, a live feature, and `lend-modules.ts` is a lazy chunk boundary (its modules are never in the page chunk), not a shim | 0.X | `DECIDED` 2026-12-22: not slices (orchestrator's decision, the owner may veto) |
| A27 | §5 verdict "delete / relocate": events-bus → `packages/events-bus`, storage-sqlite → `packages/storage`. The move touches most plugins, so it lands last, as one mechanical change when no other composition line is open. storage-libsql stays a plugin (not shipped, §10.1) | §5 | `DECIDED` 2026-12-22: last slice (orchestrator's decision, the owner may veto) |
| A28 | 5d: only `setup.ts` (→ plugin-manager) and `logs.ts` (→ processes) move (thread 4cd6711e: #3052 logs, #3053 setup). Four files stay in `apps/cli` as accepted: `servers-config.ts` imports no plugin, decodes the `runtime-contracts/servers` shape and is pinned by `plugins/paired-servers/test/servers-setting.test.ts`; `hot-web.ts` imports no plugin, `notre serve --hot` owns the child, and moving it raises G9/G1; `login-link.ts` has one contract import and answers None when web-auth is off, so calling it by id only moves the row from G1 to G2; `setup-web.ts` stays because the setup move adds one `CliHost` member, `openSetupPage`, that it serves | 5d | `DECIDED` 2026-12-22 (orchestrator's decision, the owner may veto) |


### 10.5 4f-panel proper: the cycle claim was false, and the re-plan (measured 2026-12-14 09:20, `comp-4fp2`)

A20 and the 06:55/07:15/09:12 helper notes said `runs → threads` was the edge in the way, "so the panel can read runs,
agents, accounts and artifacts without closing a cycle". Only half true: breaking `runs → threads` (landed `c3115a88`)
made `threads → runs` legal, but every other plugin package the panel reads depends on `threads` itself, so `threads → X`
is a workspace cycle (`node tooling/workspace-cycles/main.ts` counts `dependencies` and `devDependencies` alike, as pnpm
links them):

| target package | edge into `threads` | panel imports that need it |
| --- | --- | --- |
| `@notrecode/agent-loop` | `dependencies: @notrecode/threads` | `thread-view-part.ts` (`/contracts`), `views/thread-context-component.ts` (`/contracts`, `/context`, `/modes`), `views/queue-component.ts` and `queue-change-run.ts` (`/queue`) |
| `@notrecode/web-app` | `dependencies: @notrecode/threads` | `thread-view-part.ts` (`fleet-link`, `add-machine-draft`), `thread-panel-part.ts` (`fleet-link`) |
| `@notrecode/artifacts` | `dependencies: @notrecode/threads` | `attachment-io.ts`, `image-actions.ts`, `paste-restore.ts` (`/contracts`) |
| `@notrecode/ai-accounts` | `devDependencies: @notrecode/threads` | `thread-view-part.ts` (`accountsList`) |
| `@notrecode/tools-core` | reaches `threads` via `inbox` | `attachment-io.ts` (`/contracts`) |
| `@notrecode/config` | reaches `threads` via `plugin-manager` | `thread-view-part.ts` (lazy `config/contracts`; the `page-settings` seam already removes it) |
| `@notrecode/runs` | **no edge** (legal since `c3115a88`) | `thread-panel-part.ts` (`web/run-control-part`): add `@notrecode/runs` to `plugins/threads` and `./web/run-control-part` to runs' `notrecode.extends` |
| `@notrecode/docklayout` | plugin package, G6 forbids a plugin dependency | `thread-launchers.ts` — moved to `@notrecode/web-plugin/thread-launchers` in this change |

Proof: adding those six packages to `plugins/threads/package.json` and running `node tooling/workspace-cycles/main.ts`
prints `cycle: @notrecode/agent-loop → @notrecode/threads → @notrecode/agent-loop (one of 45 packages…)`; the probe was
reverted. The falsifier is general: any `threads → X` whose target reaches `threads` is refused, a contracts subpath
included.

**Landed in `vpzvruzk`** (one green commit, `l-comp-4f-panel-2`): the fourteen leaves that read no other plugin (the list
in A20), `thread-launchers` → `@notrecode/web-plugin`, `settingsFixNow`. `apps/web/src/web/shell/thread/` keeps
`thread-panel-part.ts`, `thread-view-part.ts`, `composer-bar.ts`, `attachment-io.ts`, `image-actions.ts`,
`paste-restore.ts`, `queue-change-run.ts`, and `apps/web/src/web/views/` keeps `queue-component.ts` and
`thread-context-component.ts`. The line could not land yet: the gate (no system baseline) refused it twice on two region
system tests that were red on main; fixed on their own line `l-red-regions-1214` (`69a935ab`: the core-item filter, the
models seat's island wait, the first-run card's old line and the two region names `regions.ts` already declares), on which
the panel line rebases. `thread-header.system.test.ts` is still red on main on its own: after scoping the reply wait to
`#messages`, the models seat chip is 64 px with its label at 4 px on a 390 px phone — a CSS decision on the seat, not the
panel move.

#### The re-plan: page seams or contracts in leaves

**A — the panel reads the page's view of those services (`PREFERRED`).** The shell is an app and may import any plugin,
so it provides a narrow view on `@notrecode/web-plugin` — the `page-registry`/`page-settings`/`settings-fix` shape — and
the panel imports the seam, never the plugin. Per read:

| seam (new `packages/web-plugin/src/…`) | interface | shell provider (`apps/web/src/web/…`) | per-file cost |
| --- | --- | --- | --- |
| `fleet-link.ts` | `FleetLinks.watch/down/sentence`, `FleetCatalog.agents/models/accounts` | `shell/fleet-link.ts` imports `@notrecode/web-app/fleet-link` and provides the seam (the plugin keeps its module and its test; 1 G1 row) | 1 seam + 1 provider + 2 panel imports |
| `agent-reads.ts` | the operation contracts the panel calls — `agent.run/steer/interrupt/events/list/ofThread`, `agent.queue.*`, `agent.context`, `agent.mode/planApprove`, `ThreadModelRoute`, `accounts.list` | `shell/agent-reads.ts` re-exports them from `@notrecode/agent-loop/{contracts,queue,context,modes}` and `@notrecode/ai-accounts/contracts` (≈15 L) | 1 seam + 1 provider + 5 panel imports (4 files) |
| `attachment-reads.ts` | the `artifacts.*`/`tools-core` contracts the attachment cluster invokes | `shell/attachment-reads.ts` re-exports them | 1 seam + 1 provider + 3 panel imports |
| — (no seam) | `runs` directly (`web/run-control-part`) | — | one `package.json` dep + a `notrecode.extends` row on runs |
| — (no seam) | `add-machine-draft` is a 10 L Schema with no plugin import | — | moves into `packages/web-plugin/src/add-machine-draft.ts` |

Then the three commits the brief asked for, one remote cycle each (≈3 × 16 min). Behaviour unchanged: the seams hand
typed values through and the panel keeps its own state. Risk: a new operation needs both sides edited, which the
`page-registry` pattern already pays.

**B — re-home the operation contracts into a leaf package (`CANDIDATE`).** Move what the panel reads out of the plugins
into `packages/runtime-contracts` (or a new `packages/thread-reads`): the `agent-loop` contract/queue/context/modes
slices the panel uses, `artifacts/contracts`, `ai-accounts`' `accountsList`, `web-app`'s `add-machine-draft`. The owning
plugin keeps the contribution and re-exports; every importer updates. Cost: 5 packages × 1 commit + the panel commits +
regen follow-ups, ≈8–12 remote cycles; each moved operation is a contract change, and `fleet-link` cannot live in a
package while it reads `agent-loop` (G3), so that module stays a page seam either way. Benefit: no per-read interface,
any plugin may read the operations, and it is the end state A20's original claim assumed (`runtime-contracts` already
holds `approvals`, `tool-view`, `slot-when`).

**Pick: A.** It is the repo's shape for a page view (the panel is one), it keeps the growth inside the frozen G1 list (a
row per provider, no new plugin edge), and it needs 3 seams against B's 5 package-wide contract moves. B is the right end
state for the operations once the panel is out of the shell — the seams then delete themselves.

The owner picks in the morning; the row stays `OPEN` until `apps/web/src/web/shell/thread/` holds no panel code.

#### 13:30 — A's seam half is in the tree (`comp-4f-seams`): the moves are pure file moves now

`@notrecode/web-plugin` gains seven page views: `page-url` (`PageUrlView`: the thread and the Replay playhead), `context-column`
(`ContextColumnPlace`), `page-settings` (`PageSettings`: the `web.*` follow and one thread's setting), `fleet-link`
(`FleetLink`, `FleetLinksView.watch/down/sentence`, `FleetCatalogView.agents/models/accounts`), `agent-reads` (`AgentReads`
and its `AgentQueueReads`, the `AgentEvent` union, `ThreadModelRoute`, the agent/account/queued rows), `attachment-reads`
(`AttachmentReads`: `artifacts.get/put/reveal` and `fs.readImage`), and `add-machine-draft` (moved out of `web-app`). The page
names each view once at boot: `url-state.ts`, `web-settings.ts`, `context-column-state.ts`, and the new
`shell/{fleet-link,agent-reads,attachment-reads}.ts`, called from `shell/page-registry.ts`.

The seven files `apps/web/src/web/shell/thread/` still holds now read those views instead of the plugins they came from:
`agent-loop` (`/contracts`, `/queue`), `ai-accounts`, `web-app` (`fleet-link`, `add-machine-draft`), `artifacts`,
`tools-core` and `config`. That is what made the moves impossible: each of those plugins lists `@notrecode/threads`, so a
`threads → X` import is a workspace cycle. Nothing in `shell/thread/` names one of them any more, and
`node tooling/workspace-cycles/main.ts` is clean.

Behaviour is identical: the page hands the plugin's **own** operations over (`agent.run`, `agent.steer`, `agent.events`,
`agents.list`, `agent.queue.*`, `accounts.list`, `artifacts.*`, `fs.readImage`), so the transport's contract-drift check
compares the real contracts; only the rows and events the panel names are the page's narrowed shapes, decoded by the plugin's
schemas. The queue's contracts still load with the first queued message (the provider imports them lazily, as the panel did).

G1: **71 keys / 197 offences → 72 keys / 192 offences**. Three provider rows join (`shell/agent-reads.ts` 4,
`shell/attachment-reads.ts` 2, `shell/fleet-link.ts` 1) against six panel rows shrinking and two leaving
(`thread-view-part` 33 → 27, `thread-panel-part` 18 → 17, `attachment-io` 3 → 1, `paste-restore` 2 → 1, `image-actions` and
`queue-change-run` gone). The three providers are the rows the panel move then deletes with the panel; A20 stays `OPEN`
until `apps/web/src/web/shell/thread/` holds no panel code. `packages/web-plugin` keeps no unused export (knip's cap is 0
for it), so every view has its real consumer in the tree. Unit tests that run the panel's commands without booting the
shell fill the views through `apps/web/test/fixtures/page-views.ts`.

Next: the moves, in typecheck-green subsets over this line — `attachment-io`/`image-actions`/`paste-restore`/`queue-change-run`,
then `composer-bar` + `thread-view-part`, then `thread-panel-part`, each importing `./attachments.ts`-style relatives once
inside `plugins/threads/src/ui`. `plugins/threads` gains `@notrecode/runs` (the run card) and the `./web/run-control-part`
row in `runs`' `notrecode.extends`; every test importing a moved path repoints at `@notrecode/threads/web/*`.

#### 14:45 — the panel moved (`l-comp-4f-moves`): A20 is done

The two seam lines landed first, so the moves were the pure file moves §10.5 predicted: `l-comp-4f-seams` seq **1211**
(`f4924c6167`) and `l-comp-4f-seams-2` seq **1213** (`400a16663b`). (The 13:30 note below said "queued as
`l-comp-4f-seams`" with no seq; the rows above are the landed ids of both.)

`apps/web/src/web/shell/thread/` holds no panel code. Three commits, one line (`l-comp-4f-moves`):

1. `attachment-io`, `image-actions`, `paste-restore` and `queue-change-run` → `plugins/threads/src/ui` (`./web/*`); the
   panel reads them as plugin subpaths.
2. `composer-bar` and `thread-view-part` → the plugin; the replay page, the shell's model/view/update/subscriptions and
   the app tests read `@notrecode/threads/web/{composer-bar,thread-view-part}`.
3. `thread-panel-part` → the plugin. It still read five things a plugin may not name without a cycle, and each became a
   page view: the two add dialogs (`workspace`, `web-app`), the queue and the header's context view (`agent-loop`), and a
   presenter's playhead (`presence`). `apps/web/src/web/shell/page-views.ts` names all three, a chunk of its own that
   `entry.ts` awaits before it mounts the shell — the page's entry carried the seam modules and lost them again (entry
   **83 293 B gz** against 83 400, initial **385 453 B gz** against 386 000, both measured with
   `node apps/web/src/bundle-size.ts`). `call-reveal.ts` and `replay/presenter.ts` moved with the panel; `runs` lists
   `./web/run-control-part` in `notrecode.extends`; `plugins/threads` gained `@notrecode/{drafts,ui-control}`.

G1 69 keys / 158 offences (72/192 at the seams line), G2 27 keys, G4 223, G15 101 — 16/16 guards, 0 grown, 0 stale.
`packages/web-plugin` keeps no unused export (knip's cap is 0). A20 is `DONE`.
