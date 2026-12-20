# Composability: ship what the distribution names, and nothing else, at today's speed

Owner, 2026-12-06: "where do we ship too much and should rely more on composability, while keeping EXCELLENT performance
at least on par with today". Input: a blind three-seat review (Claude Opus 5.5, GPT 6.2 Sol, DeepSeek 4.1 Flash) that read
the repository as a third-party "Harness X" and scored composability 5 / 6 / 5. This plan verifies every claim against
`main@origin` (`vsqqklou`, 2026-12-06) and turns the confirmed ones into slices.

It extends the composition plan (distribution manifest, loader tables, the release plugin index, libSQL pilot) and
the CLI core split (thin core, first-party packs, install never at boot, C0–C7). It does not repeat
their decisions: a slice here either finishes a step those plans left open or covers the web and runtime halves they do
not. Siblings from the same review: [themes-v2](themes-v2.md), [portability](portability.md),
[solo-and-team](solo-and-team.md), [extensibility-gaps](extensibility-gaps.md). Status tags as in
[plans/README.md](../README.md).

## 1. Review claims, verified (2026-12-06)

✓ confirmed on main, ✗ wrong, ⚠ unverified (nobody ran it). The reviewers read a snapshot a few hours older than main.

| # | Claim (seat) | Verdict | Evidence |
| - | ------------ | ------- | -------- |
| 1 | The runtime is the monolith: ~114 `@notrecode/*` deps (Opus) | ✓ | `packages/runtime/package.json`: 114 entries |
| 2 | 60 `*-builtin.ts` files live in the runtime (Opus) | ✗ count, ✓ shape | 52 files `packages/runtime/src/*-builtin.ts`; 20 packages load through their own `./builtin` (`packages/runtime/src/builtin-entries.gen.ts`, 20 `import()` rows) |
| 3 | `apps/web` has 93 workspace deps; islands and decorations are build-time `import()` maps (Opus) | ✓ | `apps/web/package.json` 94 entries; `apps/web/src/web/plugin-islands.gen.ts` (123 lines), `apps/web/src/web/theme-decorations.gen.ts:2-7` |
| 4 | The CLI subcommand table is built the same way (Opus, Flash) | ✓ | `apps/cli/src/contributed-loaders.gen.ts` (124 lines), `contract-loaders.gen.ts`, `apps/tui/src/app/screens.gen.ts` |
| 5 | `layout-builtin.ts` hard-codes `uiPackages` (Opus) | ✓ | `packages/runtime/src/layout-builtin.ts:14-17` (`backlog`, `task-collab`, `agent-mail`) |
| 6 | `builtins.ts` eagerly imports settings from relay, participants, presence, server-clients (Opus) | ✓ | `packages/runtime/src/builtins.ts:21,56,61,62` (`/settings` and `/config` subpaths: contract modules, small, but static) |
| 7 | 48 built-ins on by default, multiplayer ones included (Opus) | ✓ | 48 files carry `enabledByDefault: true`; members `members-builtin.ts:19`, invites `invites-builtin.ts:17`, web-auth `web-auth-builtin.ts:22`, drafts `drafts-builtin.ts:18`, collab `collab-builtin.ts:63,76`, comments `plugins/comments/src/builtin.ts:13` |
| 8 | `apps/cli/package.json` declares ~61 plugin deps (Flash) | ✓ | 64 entries (cli-core-split counts 60 plugin packages) |
| 9 | Every plugin `ui/` folder is embedded in every CLI artifact, `--no-web` included (Sol, Flash) | ✓ | `apps/cli/build.ts:90` calls `readUiFolders` unconditionally, after the `web` branch at :83 |
| 10 | `themesBuiltin` is a static import though it is data (Flash) | ✓ | `builtin-entries.gen.ts:19,80` |
| 11 | `chat --follow` boots the full capability profile for a read (Sol) | ✓ | `apps/cli/src/commands/chat.ts:217-218` (the comment says so: every capability, boot recovery off) |
| 12 | Every runtime boot opens SQL (Sol) | ✓ | `packages/runtime/src/profiles.ts:517` (`openStorage` in the standard profile) |
| 13 | The web shell eagerly mounts docklayout (Sol) | ✓ | `apps/web/src/web/shell/root.ts:3` static `makeLayoutView` import |
| 14 | One stylesheet scanned across every plugin's UI code (Sol) | ✓ | `apps/web/src/vite-config.ts:47` `scannedSources` includes `/plugins/[^/]+/src/ui/` |
| 15 | `distribution.json` is the real knob and generators read it (Flash) | ✓ | `packages/runtime/distribution.json`, `tooling/plugin-surfaces/main.ts`, `tooling/composition/distribution.ts` |
| 16 | Startup, first paint and memory would hold under the proposed changes (all) | ⚠ | Nobody measured; §3 sets the gates |

Landed today and relevant: the CLI core split plan and its C0 (Bun PTY in the release binary, `rynynvqm`); the closure
graph comparison (`urrvoyst`); `cli.queriesViaDaemon` (`srsutvrk`); generated built-in placements for the off-plugin guard
(`rnrxoywv`). The animated theme contract (`qxqszpun`) is the theme half: see [themes-v2](themes-v2.md).

## 2. Decisions

| #   | Decision | Status |
| --- | -------- | ------ |
| D1  | **One distribution manifest drives every generated table.** `distribution.json` grows, per package, the facts the five `.gen.ts` maps hold today: built-in entry, CLI commands and contract loaders, TUI screens, web islands, theme decorations. Each table is generated from the manifest (not by scanning the workspace), so a forged distribution without a package has none of its rows. The tables stay as generated files for bundlers; the manifest is their only input. | `PREFERRED` |
| D2  | **Every `*-builtin.ts` moves into its plugin** as `plugins/<id>/src/builtin.ts` behind the package's `./builtin` subpath, loaded through `builtin-entries.gen.ts` like the 20 already moved. The runtime keeps only the registry, the drift check and the boot's own Layer composition. `layout-builtin.ts`'s `uiPackages` becomes manifest data. | `PREFERRED` |
| D3  | **Dependencies are generated from the distribution.** `apps/cli`, `apps/web` and `packages/runtime` `package.json` plugin entries are written by `tooling/composition` from the manifest (one regen target, `--check` in CI); hand-listed plugin deps are an error. Type-only and test needs go to `devDependencies` per the composition inventory ([composition-from-profiles §10.1](composition-from-profiles.md#101-the-composition-plan)). | `PREFERRED` |
| D4  | **`ui/` assets are embedded per distribution.** `readUiFolders` takes the manifest's package list; `--no-web` embeds none. A core-only binary (cli-core-split S7) carries none and serves a pack's `ui/` from the pack. | `PREFERRED` |
| D5  | **Islands and decorations load from the plugin's own `ui.module`, not only the gen maps.** The page tries the bundled map first (no extra fetch for first-party code, same chunks as today), then `ui.module` for an installed plugin's `Module` source. `theme-painter.ts:70-71` stops returning "no decoration" for a module the map lacks. Shared with extensibility-gaps X3 and themes-v2 T6. | `PREFERRED` |
| D6  | **Settings Schemas read at boot stay contract imports, but lazy where the plugin is off.** The four static settings imports in `builtins.ts` become manifest-declared `settings` loaders resolved on first read; an installation with relay, participants, presence and server-clients off evaluates none of them. | `PREFERRED` |
| D7  | **A read boots a read profile.** `chat --follow`, `threads list`, `runs show` and other queries the plugin index marks read-only boot the closure it records, falling back to the full profile when the closure is unknown (the F5 rule of [composition-from-profiles §10.1](composition-from-profiles.md#101-the-composition-plan): never silently omit). `cli.queriesViaDaemon` stays the faster path when a daemon runs. | `PREFERRED` |
| D8  | **Web first paint keeps the thread shell only.** Docklayout's interaction layer (drag, split, drop targets) loads on first use; the static layout of the current panels paints from the shell. Optional CSS stays in the one scanned sheet until a measurement shows its share of first paint; splitting it is `CANDIDATE`. | `PREFERRED` (layer split), `CANDIDATE` (CSS split) |
| D9  | **The `full` distribution stays byte-for-byte equivalent at boot.** Every slice compares the full build's entry chunk, initial web chunks and boot set before and after; a slim distribution may only get faster. | `DECIDED` (owner ask: "at least on par") |
| D10 | Storage stays mandatory at boot for now: config, profiles and generations live in SQLite. Making a pure-read command skip it is `CANDIDATE` behind D7's measurement. | `CANDIDATE` |

## 3. Performance gates (today's numbers are the floor)

A slice may not make any row worse on the full distribution beyond the stated noise band; a slim distribution must be
equal or better. Numbers are copied from their source, with host and date; a row marked ⚠ is measured as the first step
of slice P0.

| Gate | Floor today | Source | Noise band |
| ---- | ----------- | ------ | ---------- |
| Cold CLI start | Node 82 ms, Bun 55 ms (Apple M1 Pro, 2026-11-25) | [plans/03](../03-harness.md#performance-budgets) | budget < 200 ms |
| Warm CLI start | Bun 35.5 ms, Node 71.1 ms (M1 Pro, load 80, 2026-11-30) | plans/03 | budget < 50 ms |
| `--version` / `--help` / `threads list --json` | 60.3 / 322.6 / 816.8 ms; peak RSS 73 / 117 / 167 MB (cachyos, 2026-12-06) | closure-graph run (`apps/cli/bench/forge-graph.ts`, deleted with composition A16) | ±10 % (load 10–18) |
| `notre tui` first frame / bare `notre` prompt | 177 / 205 ms (emi, 2026-11-30) | plans/03 | budget < 200 ms |
| Idle REPL phys_footprint | Node 62 MB, Bun 60 MB | plans/03 | budget Node < 80, Bun < 115 MB |
| `notre threads list` peak phys_footprint | Node 68.2 MB (over its 65 MB budget), Bun 82.4 MB | plans/03 | must not grow |
| CLI release bundle | 607 chunks, 12.3 MiB emitted (cachyos, 2026-12-06) | `apps/cli/bench/forge-graph.md` (deleted with composition A16) | slim distribution smaller |
| Release binary without web | 124 856 946 B (darwin-arm64, Bun 1.4.2) | [cli-core-split](composition-from-profiles.md#102-the-cli-core-split) S12 | slim smaller |
| Web entry / initial chunks, gzip | 71 023 / 340 062 B gz, all chunks 4 699 147 B gz (Apple M4, this checkout, 2026-12-06, morning); budgets since raised by four landings (kit, context column, r38-perf, r38-audit) to 72 100 / 346 100 B (`apps/web/src/bundle-size.ts:906`, review 2026-12-06): the measured floor is stale, P0 re-measures it | `node apps/web/src/bundle-size.ts` | must not grow |
| Web first render / thread open painted | 7.3–10.8 s dev entry first render; open painted 266–624 ms at 5 000 messages (`verification/bench/web-open`) | [verification/bench/web-open](../../verification/bench/web-open/README.md) | must not grow |
| Cached thread switch, click → painted | 25.9 ms (200 messages, 2026-11-25); 55.4 ms task on the built page (`verification/bench/web-frame`, M4, 2026-12-06) | plans/03, [verification/bench/web-frame](../../verification/bench/web-frame/README.md) | budget < 50 ms |
| Web time to first interaction | served page, navigation → composer accepts input: desktop 288 / 302 ms cold / warm; 4× phone on Wi-Fi 1 277 / 1 047 ms; Lighthouse 4G 4 906 / 1 961 ms (M-series Mac, load 24–34, 2026-12-06); owner target < 1 s, phone over | [plans/03](../03-harness.md#performance-budgets), [verification/bench/tti](../../verification/bench/tti/README.md) | must not grow |

## 4. Slices (failing-first)

Each slice names the test that fails before it and passes after, and the gates it re-measures.

| Slice | What | Fails first | Gates | Depends | State |
| ----- | ---- | ----------- | ----- | ------- | ----- |
| P0 | Record the floor: one script `verification/bench/composability/floor.ts` runs the table above on one named host and writes `results/floor-<date>.json`; the web TTI row comes from r38-perf's measurement | none (a measurement) | all | — | open |
| P1 | Manifest schema v2: per-package `builtin`, `commands`, `screens`, `islands`, `decorations`, `settings` (D1); `tooling/composition/distribution.ts` decodes it; generators read only it | `tooling/composition/test/boundary.test.ts`: a forged manifest without `@notrecode/backlog` produces tables with no backlog row (today the islands map still has one) | build graph identical for `full` | — | open (new case in existing test) |
| P2 | Generated deps (D3): regen target `distribution-deps` writes the plugin entries of `apps/cli`, `apps/web`, `packages/runtime`; `--check` fails on a hand edit | a new boundary case: a hand-added `@notrecode/x` dep in `apps/cli/package.json` fails `node --run regen -- --check` | install time, lockfile size | P1 | open |
| P3 | Built-ins into their plugins (D2), in batches of ~10 by owner directory; `uiPackages` into the manifest | `packages/runtime/test/builtins.test.ts` pins `ls packages/runtime/src/*-builtin.ts` to the shrinking list (52 → 0 kept files besides registry) | cold start, `--help`, entry chunk unchanged | P1 | ◐ (27 `*-builtin.ts` files remain in `packages/runtime/src`, down from 52) |
| P4 | Per-distribution `ui/` embedding (D4) | `apps/cli/test/build-ui-assets.test.ts`: `--no-web` build lists 0 ui files; a forged two-plugin manifest lists only theirs | binary size (smaller), panel load still works (`ui.module`) | P1 | open |
| P5 | `themes` and the other data-only built-ins behind `load` (Flash #3) | `builtin-entries.gen.ts` boundary: no static `./builtin` import for a package whose entry is data | entry chunk ≤ today | P3 | open |
| P6 | Lazy settings loaders (D6) | `packages/runtime/test/boot-closure.test.ts`: with relay/participants/presence/server-clients off, none of their modules is in the evaluated set | `threads list` RSS | P1 | open |
| P7 | Read boots (D7) | `apps/cli/test/chat-follow-closure.test.ts`: `chat --follow` evaluates only the closure the plugin index records (today: the full profile) | `threads list` RSS back under 65 MB | composition F5 | open |
| P8 | Web: island and decoration fallback to `ui.module` (D5) | `apps/web/test/theme-painter.test.ts`: a `Module` decoration absent from the gen map paints (today: returns false) | web entry/initial gzip unchanged | — | open |
| P9 | Web: docklayout interaction layer on demand (D8) | `apps/web/test/bundle-budget.test.ts`: the drag/split module is not in the initial set | initial gzip down; thread switch unchanged | P0 | open (new case in existing test) |
| P10 | Slim distributions built and booted end to end ([composition A23](composition-from-profiles.md#104-open-items-carried-over)): `minimal` (see [solo-and-team](solo-and-team.md) M1) and `core` (cli-core-split C1) built and booted in CI | `tooling/composition/test/slim-distribution.test.ts` | slim ≤ full on every row | P1–P4 | open |

## 5. Ranked build order (top 10, 2026-12-06)

Impact over effort, across the five plans of this review. "∥" marks slices that touch disjoint files and can run in
parallel with the ones above them in the same group.

| Rank | Slice | Plan | Why first | Parallel group |
| ---- | ----- | ---- | --------- | -------------- |
| 1 | P0 measure the floor | composability | every other slice is gated on it | A |
| 2 | R1 installed-plugin config round-trip bug | [portability](portability.md) | a real data-loss bug in a ✓ VISION claim; small | A ∥ |
| 3 | P8 / T6 decorations and islands from `ui.module` | composability, [themes-v2](themes-v2.md) | third-party themes and islands silently draw nothing today | A ∥ |
| 4 | P1 manifest v2 | composability | unlocks P2–P5, P10 | B |
| 5 | T1 full token roles + T2 `extends` | themes-v2 | the "drastically change the look" ask; contract only | B ∥ |
| 6 | M1 `minimal` as the true solo default (multiplayer plugins off) + M2 lazy-on at first share | [solo-and-team](solo-and-team.md) | the solo half of the multiplayer-and-solo ask, with a zero-cost proof | B ∥ |
| 7 | P4 per-distribution `ui/` + P2 generated deps | composability | biggest artifact and install win, no runtime risk | C |
| 8 | R2 layouts, presets, themes, packs in `config.export` + R4 profile diff with theme/layout/plugins | portability | profile export the owner asked for | C ∥ |
| 9 | T3 `themes.export/import/diff` + T4 deterministic previews | themes-v2 | fork and preview a theme | C ∥ |
| 10 | X4 typed slot contracts, then X1 region placement and X2 TUI regions as slots | [extensibility-gaps](extensibility-gaps.md) | VISION 1.30: web regions already replace and reorder; placement and the TUI are the last UI seams | D |

Group A runs now (three disjoint workspaces); B after P0 lands its floor; C after P1; D after the r40 design and kit work
lands, since it reshapes the same shell files (landed 2026-12-06: `tztytswy`, `tyozoysx`, `qnoltkkl`, so D may start).

Superseded as the cross-plan order by the plans review of 2026-12-06, which added the other plans of the day.

Resume here: nothing built from this plan (checked on main `ruxnxxtu`, 2026-12-06); next P0, R1 and P8 in parallel.

## Owner decisions (2026-12-06)

The registry row was written as D10, which §2 already used for storage at boot (and plans/31 cites); renumbered D17
by the 2026-12-06 review. D9 restates §2's D9 in the owner's words; both hold.

| #   | Decision                                                                                                                                                                                                                                                                      | Status    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| D9 (owner wording) | Improve every "ships too much" case found (CLI deps, runtime built-ins, web plugin screens, generated SDK/TUI tables, default-on plugins); startup, first paint and memory no worse than today.                                                                                | `DECIDED` |
| D17 | The plugin catalog may stay baked in as the **default registry**, but registries are pluggable sources: a person adds source URLs (like shadcn registries or manga-reader extension sources), each listed, trusted and removable, with the catalog merged and labelled by source. | `DECIDED` |

## 6. Blind council 2026-12-06 (per-question seats), verified

A second pass ran one seat set per question on a "Harness X" snapshot ([.agents/skills/blind-council](../../.agents/skills/blind-council/SKILL.md)). Q1 (shipping too
much, registries): Sol 6.5, Opus 6, Flash failed (preamble only). New claims only; the ones §1 already holds are not
repeated. Checked on main `wntxnksu` (2026-12-06).

| # | Claim (seat) | Verdict | Evidence |
| - | ------------ | ------- | -------- |
| 17 | CLI narrowing imports a ~700 kB snapshot (Sol) | ✓ size, ⚠ cost | `apps/cli/src/exposed/builtin-operations.gen.ts` is 700 881 B; imported on demand only for a bundled query command (`apps/cli/src/exposed/command-boot.ts:25`); its comment still says 400 KB (:8, stale) |
| 18 | The local SDK statically imports agent loop, models, memory, instructions, plugin manager (Sol) | ✓ | `packages/sdk/src/local.ts:2-10` |
| 19 | The first static request decodes the whole embedded web build (Sol) | ✓ | `plugins/web-app/src/assets-source.ts:47-56` `decodeEmbedded` base64-decodes every asset into one map |
| 20 | Catalog: one URL on raw `main`, replacing not adding; one cache; bundled fallback only for the default; signatures shown, never enforced; merged by bare id (Opus, Sol) | ✓ | `plugins/plugin-manager/src/plugin-index.ts:13,16` (default URL on `main`), `:126` (`url: string \| null`), `:134` (`cache/plugin-index.json`), `:205` (bundled only when `url === defaultUrl`); `plugins/plugin-manager/src/marketplace.ts:91-92` joins "by id" |
| 21 | `marketplace.gen.json` is ~404 kB, lazy (Opus) | ✓ | 405 103 B; `marketplace.ts:26-28` imports it on first Discover; its comment says 360 KB (stale) |
| 22 | 60 `enabledByDefault: true` in 48 files (Opus) | ✓ shape, ✗ count | 64 occurrences in 51 files under `packages/` and `plugins/` (tests excluded) |
| 23 | Self-improve and WebMCP are on by default (Sol) | ✓ | `packages/runtime/src/self-improve-builtin.ts:16`, `plugins/webmcp/src/builtin.ts:20` |
| 24 | On/off defaults sit in code per entry, not in the distribution (Opus) | ✓ | every `*-builtin.ts` carries its own `enabledByDefault`; `packages/runtime/distribution.json` names packages only |
| 25 | `plans/` folder missing, design reasoning uncheckable (Opus) | ✗ | snapshot artefact: the council removes `plans/` on purpose |

### Decisions from the council

| #   | Decision | Status |
| --- | -------- | ------ |
| D11 | **On/off defaults move into the distribution profile.** `enabledByDefault` stays the plugin's suggestion; the distribution (and the `minimal` profile of [solo-and-team](solo-and-team.md) M1) decides what a fresh install runs. `core` and `full` distributions both build in CI (P10). Built through P1 (the manifest's per-package `enabled` default), read before solo-and-team M4. | `DECIDED` (lead for the owner, 2026-12-06: the distribution, not each plugin, decides what is on by default) |
| D12 | **Registry sources (owner D17 above), shape.** `plugins.catalog.sources[]` with `{ id, url, trust }`; the baked default is pinned to a release tag, not `main`; one cache per source with last-copy fallback for every source; entries are qualified `source/id` so two sources never collide; a user source's releases need a valid signature unless the person marked it `trusted`; nothing fetches at boot, only when Discover opens. | `PREFERRED` |
| D13 | **The command snapshot splits per command group.** `builtin-operations.gen.ts` becomes a small index plus one chunk per group, so a narrowed query parses its group only. | `PREFERRED` |
| D14 | **Web assets decode per request.** The embedded build keeps a path → offset table and decodes one asset on its first request (cached by hash); precompressed bytes are served as they are. | `PREFERRED` |
| D15 | **The local SDK boots through the runtime's selected loaders** instead of importing implementations statically. | `PREFERRED` |
| D16 | Self-improve and WebMCP are off on a fresh install (an existing installation keeps its setting); each turns on with one switch from Settings, the palette or `notre plugins enable`. Code today: `plugins/self-improve/src/builtin.ts:12`, `plugins/webmcp/src/builtin.ts:20` still `true`; slice P15. | `DECIDED` (lead for the owner, 2026-12-06) |

| Slice | What | Fails first | Gates | Depends | State |
| ----- | ---- | ----------- | ----- | ------- | ----- |
| P11 | Per-group command snapshot (D13) | `apps/cli/test/command-boot.test.ts`: narrowing `threads list` loads no chunk of another group | `threads list` RSS, `--help` | — | open (new case in existing test) |
| P12 | Lazy web asset decode (D14) | `plugins/web-app/test/assets-source.test.ts`: serving `/index.html` decodes one asset, not all | first paint, server RSS | — | open |
| P13 | Registry sources (D12) | `plugins/plugin-manager/test/plugin-index.test.ts`: two sources with the same id list as `a/x` and `b/x`; an unreachable user source falls back to its own last copy; an unsigned release from an untrusted source is refused at install | Discover open time | — | open (new case in existing test) |
| P15 | Self-improve and WebMCP off on a fresh install (D16) | `packages/runtime/test/builtins.test.ts`: a fresh home's default profile has neither on; turning one on through `plugins.enable` works and survives a restart | WebMCP's +259 B feature check gone from a fresh page | — | open (`self-improve` and `webmcp` still `enabledByDefault: true`) |
| P14 | SDK local through loaders (D15) | `packages/sdk/test/local-closure.test.ts`: creating a local client with agent-loop off evaluates no agent-loop module | SDK bundle budget | P1 | open |

## 7. Lead's second pass (2026-12-06)

| #   | Decision | Status |
| --- | -------- | ------ |
| D18 | **Bundle budgets are set at landing, by the landing script, from the measured build of the integrated tree.** A helper never edits a budget constant: on 2026-12-06 fifteen lines each raised `webBudgets` by ~100 B and every one conflicted with the next. The web initial budget still went 337 500 → 346 200 B gz (+2.6 %) in one day while the phone's first-interaction target was being chased; once a week the lead compares the budgets with P0's floor and opens a give-back slice when initial grew more than 2 %. | `DECIDED` (lead) |
| D19 | **P3 (52 built-in files into their plugins) is one codemod landing with the queue idle**, not batches of ten beside feature lines: it touches every plugin's `package.json` exports and the generated entries, which is where parallel lines collide. | `DECIDED` (lead) |
| D20 | **P0's host is cachyos** (where the closure graph was measured), and P0 runs before any other slice of this plan and of [cli-core-split](composition-from-profiles.md#102-the-cli-core-split) C0b. | `DECIDED` (lead) |
