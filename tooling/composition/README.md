# composition

The CLI is meant to be a small composition host: it assembles plugins from a distribution manifest instead of importing
each plugin's package. This directory measures how far `apps/cli/src` is from that, and refuses the imports that make the
gap wider. It also holds the rules every plugin, package and app follows ([one plugin anatomy](#one-plugin-anatomy)), the
guards that enforce them and the decisions behind them.

## The inventory

    node tooling/composition/inventory.ts              # aligned tables
    node tooling/composition/inventory.ts --markdown    # the measured inventory as markdown
    node tooling/composition/inventory.ts --no-graph    # skip the bundle

It classifies every `@notrecode` specifier `apps/cli/src` and `packages/runtime/src` write (static, re-exported and
dynamic) into one of five kinds:

1. `type-only`: the clause binds nothing at runtime, so it loads nothing.
2. `contract`: a published contract surface — a `packages/*` library's API, or a plugin's `contracts`/`settings`/`schemas`/
   `config` subpath. The subpaths are `contractSubpaths` in `imports.ts`; `config` is the settings Schema a boot decodes,
   with the services and errors a composition root wires from it, so no plugin is constructed there.
3. `built-in registry`: a `/builtin` or `/builtins` subpath: registry entries, not an implementation.
4. `runtime`: a plugin's implementation — its root entry or any subpath that is not a contract.
5. `test-kit`: a package `apps/cli` declares in `devDependencies`.

For a plugin's runtime code it also splits the two shapes apart, because only one of them is a dependency at the module
level: a **static** import is an edge its importer always evaluates, a **dynamic** one is a row of a loader table and a
lazy chunk. Both scopes print their static edges, which is the list a distribution has to shrink.

It also classifies every direct dependency of `apps/cli/package.json` and `packages/runtime/package.json` from the
imports those packages write, `src/` read apart from the tests and build scripts (`dependencies.ts`): `runtime` (a value
import under `src/`, so a `dependency`), `built-in registry` (only a `/builtin` subpath), `type-only` (erased, so a
`devDependency`), `test kit` (nothing under `src/` names it) and `unused` (nothing names it). The table says what each
declaration is for; the removals it justified are in the version control log of the composition plan it came from
(`jj file show -r 5b3f4da4 plans/work/composition.md`, "Dependency classification").

Then it bundles `apps/cli/src/main.ts` exactly as `apps/cli/build.ts` does (same externals, same module split) and reports
the entry chunk, what the entry imports statically, and the whole release. The classification says what the source
imports; the bundle says what the binary ships. They differ on purpose: a dynamic import is one row of a loader table and
one lazy chunk.

## The boundary

`node --run tree:check` (`tooling/tree-rules/composition-verdicts.ts`) fails when `apps/cli/src` imports a plugin's runtime code that `allow.json` does not review, and
when `packages/runtime/src` grows a static plugin import outside `allow.json`'s `runtimeStatic` list — the edges a boot
pays for before any plugin loads. An
entry names the file, the specifier (`@notrecode/runtime-contracts/render`), and the reason it stays; omitting the specifier reviews every
specifier of that file, which is how the generated command loader table is covered. An entry matching nothing fails too,
so a moved import does not leave a stale decision behind.

It also fails when either manifest declares a direct dependency the package's own imports do not name (`unused`), and
when the section disagrees with the verdict: a package `src/` loads belongs in `dependencies`, one `src/` only erases, or
only the tests and build scripts name, belongs in `devDependencies`. That is what keeps a removed plugin package from
coming back as a direct dependency of the CLI.

`allow.json` also names the distribution (`packages/runtime/distribution.json`), and the test loads it.

## The distribution

A distribution is not a new format. It is two things, and the file keeps them separate:

1. `packages`: the plugin packages this build ships or makes installable, a minimal list of names. The inventory compares
   it with the bundle's own plugin packages, so the list cannot claim a set the binary does not contain or leave one out.
2. `profiles`: one `notrecode.profile` document per surface, by path under `packages/runtime` — the format
   `notre --profile` reads and `packages/runtime/src/config.ts` defines, so each one loads on its own:
   1. `default` (`profiles/standard.json`): the default profile. Its `plugins.builtin` record names the built-in set (a
      profile already treats that record's keys as the built-in ids it switches), each entry keeping its own default.
   2. `core`, `bootstrap`, `offline`: the plugin packages the `notre` core names by hand, the ones that boot and install
      the rest (S1), and what the binary carries beyond them (S15), each under the document's `packages`.
   3. `minimal-distribution`: core ∪ bootstrap, the smallest set that boots every surface. `node apps/cli/build.ts
      --no-binaries --profile <surface> --out-dir <dir>` builds any slim surface: its built-in entries and plugin index name
      only that surface's packages, and every other plugin package stays out of the bundle (`slimDistribution` in
      `distribution-entries.ts`). `test/slim-distribution.system.test.ts` boots each one beside the full build and fails
      when a start loads more of the bundle than the full build's does; `verification/bench/slim-distribution/` times both.

`packages/runtime/src/builtins.ts` declares the runtime's own entries and reads that profile; the entries a plugin
package carries (`./builtin`) come from the plugin index (`packages/runtime/src/distribution-entries.ts`): a source run
indexes the checkout's `plugins/` and imports each entry by file URL, and a release build embeds the default profile's
entry chunks (`apps/cli/build.ts`). Each entry boots after the entries it requires, otherwise in the record's order.

`packages/runtime/src/plugin-loaders.gen.ts` is the other half, and it is generated too (`node
tooling/composition/loaders.ts`, registered in `tooling/regen`): one row per plugin package the core loads, so a built-in
entry names the package it needs — `loadPlugin('@notrecode/threads')` — instead of writing the specifier itself. The
manifest decides what may appear, `regen --check` keeps the table current, and `node --run tree:check` fails on a source
that writes a package root by hand.

## The generators read the distribution

`distribution.ts` is the one reader: `readDistribution({ root })` decodes `packages/runtime/distribution.json` and the
profile document of each surface into the plugin packages a build ships and each surface's set. Both table generators go through it, and
each takes it as an argument and returns text instead of writing its own file:

    renderPluginSurfaces({ root, distribution })   # apps/cli/src/*.gen.ts, apps/tui/src/app/screens.gen.ts
    renderPluginLoaders({ root, distribution })    # packages/runtime/src/plugin-loaders.gen.ts

A plugin package the distribution leaves out is not read at all: it has no command row, no flag syntax, no lazy loader
and no core loader. That is the difference the release distribution hides — every workspace plugin is in it, so
`regen --check` stays byte-identical — and a build with a smaller one shows.

`tooling/regen` lists `packages/runtime/distribution.json` and `packages/runtime/profiles/*.json` as inputs of both generators, so changing what a build ships
reruns them instead of trusting a cached verdict.

The profile is also the defaults every boot starts from (`UserProfiles.overlay`): the distribution's settings first, the
installation over them, the selected user profile over both, then the project. An entry that sets no field states only
"shipped, default unchanged", so naming the built-in set this way adds no installation setting. `profiles.list` reports
it as `base`, apart from the profiles a person can switch to.

Run each half on its own:

    node --run tree:check
    pnpm exec vitest run --project unit --maxWorkers=2 tooling/composition/test/boundary.test.ts

The first judges what the sources import, over the one reading every tree rule shares. The second imports the runtime's
registry and loader table, and checks them against the distribution and its profile documents.

## One plugin anatomy

Every plugin has one shape, and everything about it is under `plugins/<id>/`: `package.json` (exports and the `notrecode`
manifest), `README.md`, `features.json`, `ui/scenes.ts`, `artifacts/`, `test/`, and

1. `src/builtin.ts`: data only (id, description, `enabledByDefault`, config Schema, `requires`,
   `load: () => import('./plugin.ts')`), exported as `./builtin`.
2. `src/plugin.ts`: one `definePlugin`; implementations, exposures, UI rows, migrations and mounts are contributions.
3. `src/contracts.ts`: Schemas and operation contracts, each with its exposure audience.
4. `src/ui-metadata.ts` for the UI rows, `src/ui/*.ts` for Effect UI islands, `src/tui/*.ts` for terminal screens;
   `src/cli/*` only for a command the generated one cannot replace.

A privilege (approval issuer, arranger) is granted by the profile, never declared by the plugin that wants it.

**Plugin or package?** A plugin contributes a capability to the kernel: operations it defines and implements, UI parts, a
config Schema, a storage migration, a built-in entry the distribution loads. A library others call is a package, even when
it defines operation contracts. That is why the event bus is `packages/events-bus` and the SQLite driver is
`packages/storage` (`./platform-sqlite`), while `plugins/storage-libsql` stays a plugin.

What stays outside `plugins/`:

1. `apps/web`: entry, page-route resolver, layout host, the slot, panel, palette and settings renderers, the generic
   `ui-control`, the service worker. `shell/lend-modules.ts` (a lazy chunk boundary) and `instant/file-system.ts` (the
   browser `FileSystem` over a picked folder) stay too.
2. `apps/cli`: argv, help tiers, the loader of contributed commands, `ops`, `serve`, `server`, `plugins`, `trust`, `lkg`,
   `upgrade` and the core block of `status`. `servers-config.ts`, `hot-web.ts`, `login-link.ts` and `setup-web.ts` stay:
   moving them only trades one guard's row for another's.
3. `apps/tui`: render engine, input, screen host, palette, generic cards and slots.
4. `packages/`: the kernel, the runtime, storage, transport, the SDKs, the design system, the test kits and the libraries.

## How a surface composes

1. An app reads its argv or URL, picks a profile and asks the runtime for that profile's **plugin index**
   (`packages/runtime/src/plugin-index.ts`): one row per enabled plugin, resolved through the distribution, the lock file and
   the plugin folders.
2. The index is cached per profile hash, under a stat signature of the configuration, the lock file, the profile files and
   the build id. A hit costs one JSON parse and one lazy `import()` per enabled entry.
3. A release build writes `dist/plugin-index.json` with a map from specifier to chunk, because a bundler cannot follow
   `import(variable)`. It also records the plugins each command boots.
4. A command whose closure is unknown boots the full profile. It never silently leaves a plugin out.
   `test/boot-set.system.test.ts` compares what each command loads with what the index records.
5. Order comes from `requires` and `after`, never from the position in a list.

## Dependency rules

1. `apps/*` import `packages/*`; from a plugin, types of its contracts only.
2. `packages/*` import `packages/*` only.
3. Plugin A imports `packages/*`, and plugin B only through B's `contracts`, `settings`, `config` or `schemas` subpath, or one
   B lists in `notrecode.extends`, with B in A's `requires.plugins`. Prefer `Kernel.invoke` to an import.
4. `src/ui/*` imports `@effect/ui*`, `@notrecode/web-plugin/*`, `@notrecode/design/css` and its own contracts, nothing of an app.
5. `src/builtin.ts` imports its own contracts only, and `plugin.ts` by dynamic import.
6. No relative import crosses a root.

A `threads → X` import whose target reaches `threads` again is a workspace cycle. That is why the thread panel reads page
views through `@notrecode/web-plugin` instead of importing the plugins that draw them.

## The guards

`node tooling/composition/guards.ts` prints them. Each freezes its offenders in `test/<name>.allow.json`, which may only shrink:
a new offender fails, and so does a row that no longer offends. `--write <name>` rewrites a list after a fix or a rebase.

| Row | What it refuses                                                                                                   |
| --- | ----------------------------------------------------------------------------------------------------------------- |
| G1  | a value import of a plugin in `apps/*/src`                                                                        |
| G2  | a plugin package specifier or plugin operation id written as a string in `apps/*/src`                             |
| G3  | a `packages/*/package.json` that depends on a plugin                                                              |
| G4  | a cross-plugin import outside the subpaths of dependency rule 3                                                   |
| G5  | hand-written HTML or JS under a `ui/` folder, and a `Frame` source                                                |
| G6  | a plugin that depends on docklayout or on an app, but for its tests alone                                         |
| G7  | a `*-builtin.ts` in the runtime, and a plugin without `src/builtin.ts`                                            |
| G8  | a plugin operation named in the core exposure tables                                                              |
| G9  | more `@notrecode/*` dependencies in an app than its recorded count                                                |
| G10 | a comment block longer than 40 lines                                                                              |
| G11 | a plugin feature whose evidence is outside the plugin; `apps/*/test` proves `shell` rows only                     |
| G12 | a relative import across roots                                                                                    |
| G13 | a hand-written CLI command nobody reviewed (`tooling/plugin-boundaries/cli-commands.ts`)                          |
| G14 | more server boots in `apps/web/test` than its recorded count                                                      |
| G15 | a module too many unit tests load ([test fan-in](#test-fan-in-g15))                                               |
| G16 | a plugin operation a library names ([plugin operations a library names](#plugin-operations-a-library-names-g16))  |
| G17 | more direct `page.screenshot` calls in a test file than its recorded count: use `shootInto` or `paths.shoot`      |
| G18 | a test that imports a package whose own code needs the tested one ([neighbours](#neighbours-g18-g19))             |
| G19 | a plugin that imports more than five others, past its recorded count ([neighbours](#neighbours-g18-g19))          |
| G20 | a path that leaves its plugin ([a plugin on its own](#a-plugin-on-its-own-g20-g22))                               |
| G21 | a plugin named by id in an app or a library ([hard-coded plugins](#hard-coded-plugins-g21))                       |
| G22 | a package a plugin or its tests import without declaring it ([a plugin on its own](#a-plugin-on-its-own-g20-g22)) |

`test/server-start.test.ts` stands beside them with no list: a server's start loads no `@effect/ui`, `@effect/ui-kit` or
`yumcss`. It follows the plugins that are on by default through their static imports and prints the chain of files that reaches one. A plugin's
server side reads names, readers and schemas from a module without drawing code, and the drawings import the same one
(`plugins/notreui/src/lang/`; it took 10 MB off every server, 2026-12-24).

Accepted as frozen debt (`ACCEPTED`, owner, 2026-12-21), each with what would shrink it:

1. `notre repl` imports `cli-repl` and `agent-loop` (`commands/repl.ts`, `shared-server/thin-repl.ts`). A `ReplHost` seam in
   `@notrecode/cli-plugin` would make it a contributed command.
2. Five plugins have no `src/builtin.ts`: `acp`, `assist`, `cli-chat` and `cli-headless` are CLI-only manifests, and
   `storage-libsql` is not shipped.
3. The web shell reads the layout from docklayout directly. A layout contract in `runtime-contracts` would end that.
4. Every unit test that loads `runtime-contracts/src/ui.ts` loads each contribution kind with it. A per-kind split would end that.
5. The apps' dependency counts are a floor, not a backlog: on 2026-12-14 the web app had 103, the CLI 69 and the TUI 66, and
   most plugin packages among them are there because a generated table resolves its rows through the app's manifest.

## Decisions

Composition (owner, 2026-12-13, unless a row says otherwise):

1. `DECIDED` Threads, runs and the agent loop have no special status: a surface's profile requires them, and with them off the
   surface names the next step.
2. `DECIDED` `apps/tui` stays a shell. Each CLI surface is one plugin (`cli-repl`, `cli-chat`, `cli-headless`); the shared
   turn code stays in `agent-loop`. The questions board stays there too, for now.
3. `DECIDED` `plugins/replay` owns the player, the recorder and the command; `packages/replay` is the library.
4. `DECIDED` Discover belongs to `plugin-manager`; public discovery between servers is `federation-discovery`. Paired servers
   are `plugins/paired-servers`. Docker is an engine of `compute-microvm`. Usage, decisions, tracing and health are four plugins.
5. `DECIDED` Per-surface plugin sets are profile documents, not a package.
6. `DECIDED` One resolver loads web islands, from the distribution's chunk map; an installed plugin ships them prebuilt.
7. `DECIDED` Each operation declares its exposure audiences, denied by default, and a snapshot pins the whole set
   (`apps/cli/test/exposure-audiences.test.ts`). The rows a plugin ships are marked `exposeTools({ defaults: true })`;
   `mcp.defaultExposures: false` drops exactly those.
8. `DECIDED` Evidence lives in the plugin's `artifacts/`. A test of what a plugin does sits in the plugin; a test of a package's
   engine stays in the package, and no plugin feature cites it.
9. `DECIDED` (orchestrator's decision, the owner may veto) A terminal feature is data, drawn by kind: `lease`, `choice-card`,
   `context-source`, `picker-source` or `markdown-comment`. A kind nothing draws is refused at the manifest, so a plugin cannot
   ship a feature the terminal would silently drop. Search, tools and the agents half of the picker stay in `apps/tui`.

Distribution (owner, 2026-12-06, unless a row says otherwise):

1. `DECIDED` The full distribution stays at least on par with the day before a change; a slim one may only be faster and lighter.
2. `DECIDED` The distribution's profile holds the on and off defaults (`packages/runtime/profiles/standard.json`); a plugin's own
   default is a suggestion. A feature that spends tokens or machine time on its own ships off, and so does WebMCP, which lets an agent drive a
   person's page. Self-improve ships on because it only records; its model review and automatic retro ship off (owner, 2026-12-24).
3. `DECIDED` Plugin registries are pluggable sources, and signatures are shown but never block
   ([plugin-manager](../../plugins/plugin-manager/README.md)).
4. `DECIDED` The landing script sets bundle budgets when a change lands.
5. `DONE` A build embeds only the plugin views it ships, and `--no-web` embeds none: 332 KB (94 KB gzipped) less.
6. `DONE` A binary decodes an embedded web file on its first request, not the whole build on the first page.
7. `DONE` A hand-written command reads its boot set from a 37 KB file (0.6 ms, under 1 MB) instead of the 1.3 MB operation table
   (14 ms, 24 MB; Apple M4, 2026-12-23).
8. `DONE` Relay, server clients, participants and presence evaluate only their declarations while off
   (`packages/runtime/test/minimal-boot-closure.test.ts`), and a local SDK client without the agent loop evaluates none of its code.
9. `REJECTED` (agent's decision, 2026-12-24, the owner may veto) The compiled binary carries `plugin-index.json`. Only four
   test files read the index and no command or server does, so the binary would hold data nobody reads. The wish came from an
   agent's list of leftovers (`64db9531c52`, 2026-12-06). Reopen it together with the command that would read the index.

### The CLI core split

Kept from the 2026-12-06 plan; the research is in [research/cli-core-split-2026-12-06.md](../../research/cli-core-split-2026-12-06.md).

1. `DECIDED` S1, S15: the bootstrap is what boots, explains itself and installs the rest; the offline set is what the binary
   carries beyond it. `core-split.allow.json` and `test/core-split.test.ts` hold both. The check follows the
   built-in entry of every package a core keeps, as the bundle does. A plugin a build does not carry is left
   out of the boot, and its commands name the install.
2. `DECIDED` S2: a profile names each plugin by id, source and range. An install resolves the range; a boot never does.
3. `DECIDED` S8: a compiled binary opens terminals through Bun's PTY.
4. `DECIDED` S12: startup no slower is a hard gate; size is a target.
5. `REJECTED` S11: splitting the release into a thin binary and packs. A pack removes 14 % (22.2 of 159.4 MiB,
   [binary-size.md](../../apps/cli/bench/binary-size.md)).

### Measured and not built

1. **libSQL as the shipped driver**: 7 to 15 ms more cold boot, 3 to 5 times slower per statement in a transaction, 7.5 MiB of
   native code. The pilot stays in [plugins/storage-libsql](../../plugins/storage-libsql/README.md).
2. **`chat --follow` on a narrowed boot**: it reads two live streams whose closure holds the agent loop anyway, and widening the
   boot mid-stream would print a turn twice. Other reads boot narrowed (`tooling/cli-exposed-snapshot/compared.ts`).
3. **Docklayout's drag and split code loaded on demand**: 909 B gzipped of a 422,000 B initial budget (0.2 %).

Two ideas stay `DEFERRED` because nobody measured what they would save ([31-deferred](../../plans/31-deferred.md)): one
stylesheet per plugin, and a read that skips SQLite.

## The floor a change is held to

A change may not make a row worse on the full distribution beyond noise. The budgets and their sources are in
[plans/03](../../plans/03-harness.md#performance-budgets); `apps/web/src/bundle-size.ts` holds the web chunk budgets.

| What                                                  | Measured                                                                     |
| ----------------------------------------------------- | ---------------------------------------------------------------------------- |
| Cold CLI start (budget 200 ms)                        | Node 82 ms, Bun 55 ms (M1 Pro, 2026-11-25)                                   |
| Warm CLI start (budget 50 ms)                         | Node 71.1 ms, Bun 35.5 ms (M1 Pro under load, 2026-11-30)                    |
| `--version`, `--help`, `threads list --json`          | 60.3, 322.6, 816.8 ms; peak RSS 73, 117, 167 MB (cascade, 2026-12-06, ±10 %) |
| `notre tui` first frame, bare `notre` (budget 200 ms) | 177 ms, 205 ms (2026-11-30)                                                  |
| Idle REPL footprint (budget Node 80, Bun 115 MB)      | Node 62 MB, Bun 60 MB                                                        |
| `threads list` peak footprint                         | Node 68.2 MB, Bun 82.4 MB                                                    |
| CLI bundle                                            | 607 chunks, 12.3 MiB (2026-12-06)                                            |
| Release binary without the web app                    | 124,856,946 B (darwin-arm64, Bun 1.4.2)                                      |
| Thread open, painted, at 5,000 messages               | 266 to 624 ms ([web-open](../../verification/bench/web-open/README.md))      |
| Cached thread switch (budget 50 ms)                   | 25.9 ms ([web-frame](../../verification/bench/web-frame/README.md))          |
| Navigation until the composer accepts input, desktop  | 288 ms cold, 302 ms warm ([tti](../../verification/bench/tti/README.md))     |

`test/slim-distribution.system.test.ts` holds the CLI rows for slim builds: each surface is built from its profile document and
measured beside the full build.

## God plugins

Does a plugin bundle parts that could swap? Interface first, one or more adapters, some parts optional, no god plugins.
The measurement and the check are decided; each split below is a candidate, its own order and its own second adapter,
never a refactor for size.

### What this ranks

A plugin is ranked when its non-test `src/**/*.ts` holds at least 1,500 lines or declares at least 8
`defineOperation({…})` calls: past either line, a plugin may be holding concerns that deserve their own interface.
`node tooling/composition/god-plugins.ts` prints this ranking from the sources, and `tooling/composition/god-plugins.allow.json`
holds the verdict for every ranked plugin. The check fails on three things:

1. a ranked plugin with no reviewed row — a plugin grew past a threshold and nobody asked whether its parts should split;
2. a row whose plugin is under both thresholds — the split landed (or the plugin left), so the row is a stale decision;
3. nothing else: the ranking is measured, the concern counts are the audit's, and the two must describe the same tree
   (the `god-plugins` rule of `node --run tree:check` compares each row's plugin, concern count and verdict with `--markdown`).

Concern counts are the audit's judgement, not a second measurement: a concern counts when a different implementation could
plausibly replace it, which is why a 7,000-line plugin can hold four and a 1,000-line one exactly one. Ranking is by concern
count, then by size: the plugin whose one package would free the most parts, not the longest one.

### The ranking

Generated by `node tooling/composition/god-plugins.ts --markdown`; `node --run tree:check` fails when a row's plugin, concern count or verdict disagrees with the sources. The line and operation counts are the snapshot the audit was written from: informative, never compared, so a landing that grows a ranked plugin leaves the check green.

| # | plugin | source lines | operations | concerns | verdict |
| --- | --- | --- | --- | --- | --- |
| 1 | `plugins/agent-loop` | 36873 | 58 | 4 | split |
| 2 | `plugins/ai-accounts` | 35977 | 68 | 4 | split |
| 3 | `plugins/plugin-manager` | 29649 | 55 | 4 | split |
| 4 | `plugins/runs` | 19974 | 48 | 4 | split |
| 5 | `plugins/workstream` | 15898 | 32 | 4 | split |
| 6 | `plugins/tools-core` | 15052 | 34 | 4 | keep |
| 7 | `plugins/federation` | 10437 | 45 | 4 | split |
| 8 | `plugins/relay` | 8455 | 14 | 4 | split |
| 9 | `plugins/threads` | 67756 | 66 | 3 | keep |
| 10 | `plugins/pr-cockpit` | 47766 | 64 | 3 | keep |
| 11 | `plugins/workspace` | 30405 | 62 | 3 | split |
| 12 | `plugins/agent-runtimes` | 26318 | 3 | 3 | keep |
| 13 | `plugins/fleet` | 21354 | 23 | 3 | keep |
| 14 | `plugins/members` | 14071 | 43 | 3 | keep |
| 15 | `plugins/backlog` | 13335 | 29 | 3 | split |
| 16 | `plugins/usage` | 12585 | 15 | 3 | keep |
| 17 | `plugins/config` | 12474 | 24 | 3 | keep |
| 18 | `plugins/artifacts` | 11317 | 17 | 3 | keep |
| 19 | `plugins/inbox` | 10669 | 27 | 3 | split |
| 20 | `plugins/web-auth` | 10138 | 34 | 3 | keep |
| 21 | `plugins/docklayout` | 9512 | 1 | 3 | keep |
| 22 | `plugins/triggers` | 9028 | 18 | 3 | keep |
| 23 | `plugins/mcp` | 8014 | 23 | 3 | split |
| 24 | `plugins/processes` | 7717 | 24 | 3 | keep |
| 25 | `plugins/reviews` | 6860 | 19 | 3 | keep |
| 26 | `plugins/code-intel` | 5700 | 10 | 3 | keep |
| 27 | `plugins/sessions` | 5646 | 12 | 3 | keep |
| 28 | `plugins/team` | 5518 | 23 | 3 | keep |
| 29 | `plugins/portals` | 5436 | 12 | 3 | keep |
| 30 | `plugins/drop` | 5163 | 14 | 3 | keep |
| 31 | `plugins/tracing` | 4957 | 8 | 3 | keep |
| 32 | `plugins/spaces` | 4106 | 22 | 3 | keep |
| 33 | `plugins/web-tools` | 3988 | 5 | 3 | keep |
| 34 | `plugins/goals` | 3904 | 14 | 3 | keep |
| 35 | `plugins/disk` | 3763 | 9 | 3 | keep |
| 36 | `plugins/webmcp` | 3547 | 6 | 3 | keep |
| 37 | `plugins/compositions` | 3210 | 12 | 3 | keep |
| 38 | `plugins/checkpoints` | 3042 | 4 | 3 | keep |
| 39 | `plugins/terminal` | 2512 | 9 | 3 | keep |
| 40 | `plugins/swarm` | 2214 | 4 | 3 | keep |
| 41 | `plugins/participants` | 2174 | 9 | 3 | keep |
| 42 | `plugins/assist` | 2140 | 2 | 3 | keep |
| 43 | `plugins/compute` | 1998 | 12 | 3 | keep |
| 44 | `plugins/policies` | 1978 | 4 | 3 | keep |
| 45 | `plugins/shared-work` | 1147 | 9 | 3 | keep |
| 46 | `plugins/integration-queue` | 28406 | 30 | 2 | keep |
| 47 | `plugins/device-cockpit` | 27586 | 27 | 2 | keep |
| 48 | `plugins/delegation` | 12303 | 19 | 2 | keep |
| 49 | `plugins/themes` | 11285 | 0 | 2 | keep |
| 50 | `plugins/notreui` | 10522 | 6 | 2 | keep |
| 51 | `plugins/presence` | 9914 | 18 | 2 | keep |
| 52 | `plugins/models` | 8065 | 16 | 2 | keep |
| 53 | `plugins/leftovers` | 7506 | 20 | 2 | keep |
| 54 | `plugins/project-checks` | 7406 | 6 | 2 | keep |
| 55 | `plugins/agent-browser` | 7145 | 24 | 2 | keep |
| 56 | `plugins/chat-bridge` | 6778 | 25 | 2 | keep |
| 57 | `plugins/invites` | 6328 | 18 | 2 | keep |
| 58 | `plugins/skill-bench` | 5811 | 8 | 2 | keep |
| 59 | `plugins/watchtower` | 5744 | 7 | 2 | keep |
| 60 | `plugins/memory` | 5395 | 18 | 2 | keep |
| 61 | `plugins/drafts` | 4872 | 14 | 2 | keep |
| 62 | `plugins/backup` | 4658 | 5 | 2 | keep |
| 63 | `plugins/plans` | 4361 | 12 | 2 | keep |
| 64 | `plugins/agents` | 4348 | 6 | 2 | keep |
| 65 | `plugins/budgets` | 4347 | 9 | 2 | keep |
| 66 | `plugins/code-viewer` | 4310 | 3 | 2 | keep |
| 67 | `plugins/branch-map` | 4306 | 2 | 2 | keep |
| 68 | `plugins/annotations` | 4265 | 9 | 2 | keep |
| 69 | `plugins/host-monitor` | 4082 | 12 | 2 | keep |
| 70 | `plugins/secret-stores` | 3699 | 0 | 2 | keep |
| 71 | `plugins/evals` | 3407 | 9 | 2 | keep |
| 72 | `plugins/agent-presets` | 3337 | 9 | 2 | keep |
| 73 | `plugins/paired-servers` | 3270 | 9 | 2 | keep |
| 74 | `plugins/self-improve` | 3219 | 10 | 2 | keep |
| 75 | `plugins/pools` | 3119 | 16 | 2 | keep |
| 76 | `plugins/agent-mail` | 3072 | 4 | 2 | keep |
| 77 | `plugins/skills` | 3008 | 9 | 2 | keep |
| 78 | `plugins/replay` | 2960 | 0 | 2 | keep |
| 79 | `plugins/secret-sharing` | 2868 | 12 | 2 | keep |
| 80 | `plugins/tweet-context` | 2811 | 3 | 2 | keep |
| 81 | `plugins/compute-microvm` | 2717 | 2 | 2 | keep |
| 82 | `plugins/server-clients` | 2539 | 6 | 2 | keep |
| 83 | `plugins/notification-routing` | 2437 | 6 | 2 | keep |
| 84 | `plugins/approved-command` | 2403 | 7 | 2 | keep |
| 85 | `plugins/guards` | 2353 | 10 | 2 | keep |
| 86 | `plugins/projects` | 2307 | 1 | 2 | keep |
| 87 | `plugins/browser-use` | 1982 | 17 | 2 | keep |
| 88 | `plugins/best-of` | 1911 | 6 | 2 | keep |
| 89 | `plugins/chat-discord` | 1801 | 0 | 2 | keep |
| 90 | `plugins/inspect` | 1799 | 2 | 2 | keep |
| 91 | `plugins/health` | 1748 | 0 | 2 | keep |
| 92 | `plugins/agent-toolkit` | 1651 | 1 | 2 | keep |
| 93 | `plugins/external-hooks` | 1651 | 4 | 2 | keep |
| 94 | `plugins/draft-names` | 1509 | 0 | 2 | keep |
| 95 | `plugins/pr-cockpit-github` | 6701 | 0 | 1 | keep |
| 96 | `plugins/whiteboard` | 3307 | 9 | 1 | keep |
| 97 | `plugins/thread-notify` | 2666 | 5 | 1 | keep |
| 98 | `plugins/shared-panels` | 2482 | 6 | 1 | keep |
| 99 | `plugins/comments` | 2451 | 7 | 1 | keep |
| 100 | `plugins/codemode` | 2343 | 2 | 1 | keep |
| 101 | `plugins/cloud-sessions` | 2261 | 7 | 1 | keep |
| 102 | `plugins/cli-repl` | 2057 | 0 | 1 | keep |
| 103 | `plugins/multiplayer` | 1988 | 5 | 1 | keep |
| 104 | `plugins/instructions` | 1935 | 3 | 1 | keep |
| 105 | `plugins/prompt-stash` | 1933 | 4 | 1 | keep |
| 106 | `plugins/share-links` | 1845 | 8 | 1 | keep |
| 107 | `plugins/side-chat` | 1726 | 3 | 1 | keep |
| 108 | `plugins/thread-titles` | 1691 | 3 | 1 | keep |
| 109 | `plugins/toolchain` | 1680 | 4 | 1 | keep |
| 110 | `plugins/task-collab` | 1643 | 9 | 1 | keep |
| 111 | `plugins/decide` | 1637 | 2 | 1 | keep |

### Split candidates

Eleven plugins hold a concern with a real second adapter today, or with a second lifecycle that already fails and tests apart.
Each row names the concern, the interface it would sit behind, the second adapter that exists now, and why the two are not
one plugin.

| plugin                   | concerns                                                                                | would-be interface                                                                                                                                                                                     | second adapter today                                                                                                                                   | why it is not one plugin                                                                                                                                                                                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins/ai-accounts`    | harness account provisioning, subscription billing, machine provisioning, release trust | `AccountProvider` (`detect`, `signIn`, `run`, `fingerprint`) and `HarnessRunner` (`which`, `launch`, `subscribe`)                                                                                      | yes, four harness CLIs in one package (`drivers.ts`, `harness.ts`, `cli-runner.ts`, `which.ts`)                                                        | Four concerns stand on one plugin: provider/harness detection and launch, subscription routes and billing, provisioning a remote machine's accounts, and the release/version inventory. Each has an independent lifecycle: a release trust check never runs in the launch path, and provisioning runs on another host.     |
| `plugins/plugin-manager` | plugin sources, packs, presets, onboarding                                              | `PluginSource` (`resolve`, `fetch`, `install`) for the installer half, and `PackEngine`/`PresetEngine` for the document half                                                                           | yes, `sources.ts` resolves a local directory, a git remote and an npm package with one switch                                                          | Installing a plugin (fetch, verify, write, activate) and composing packs/presets (documents that name plugins and settings) are two lifecycles with different failure modes and different tests. The installer half is the one a distribution or a remote host replaces; the document half is the one the setup UI drives. |
| `plugins/federation`     | carrier transport, peer identity, sharing, remote threads                               | `Carrier` (`connect`, `send`, `receive`, `close`) — the interface `@notrecode/relay` already describes as `CarrierPath`                                                                                | yes, `CarrierPath.kind` names four: relay WebSocket, LAN, iroh direct, iroh relayed (`@notrecode/carrier-lan`, `@notrecode/carrier-iroh`)              | The package holds the transport, the identity that rides it, the sharing policy and the mirrored thread records. Carriers already exist as separate plugins, so the transport half can leave without any other change; identity and sharing are what the rest of the plugin means.                                         |
| `plugins/runs`           | run machine, journal, replay, approvals                                                 | `RunStore` (`append`, `read`, `pin`) versus a `RunProjection` (`timeline`, `replay`, `compare`)                                                                                                        | partly, `journal.ts` writes SQLite rows while `records.ts`/`timeline.ts` read a projection of them                                                     | The XState run machine and its journal are the durable half; replay, timeline and approvals are read-side projections over the same rows. A run store adapter (another database, a remote host) should not have to carry replay, and replay should be testable without a run machine.                                      |
| `plugins/agent-loop`     | turn engine, tool scheduler, context and compaction, questions                          | `TurnStep` (`model`, `tools`, `context`) with the loop calling it, and `ToolScheduler` as its own port                                                                                                 | yes, tools arrive from `@notrecode/tools-core` and from every plugin's contributions, so the scheduler already crosses a seam                          | The loop, the scheduler that decides what runs in parallel, context assembly/compaction and the question/steering path are four concerns that fail and get tested separately. The seams that already exist (`seams.ts`, `default-tools.ts`, the tool registry) are the script for cutting them.                            |
| `plugins/relay`          | carrier, pairing, hub and door, device exposure                                         | `RelayCarrier` (`send`, `receive`, `close`), the same interface the LAN and iroh carriers implement                                                                                                    | yes, `@notrecode/carrier-lan` and `@notrecode/carrier-iroh` are separate plugins that already speak to it                                              | The hub, the device-side door, the pairing methods, the carrier and the QR/link join path are one package because they shipped together, not because they share a lifecycle: a device that pairs by QR never runs the hub, and a carrier swap touches one file of the five.                                                |
| `plugins/mcp`            | exposed server surface, upstream client, transport                                      | `McpTransport` (`start`, `request`, `close`) behind both a stdio and an HTTP client                                                                                                                    | yes, `client.ts` already builds a stdio transport or an HTTP one from `ServerConfig.transport`, while `stdio-transport.ts` only covers the server side | Serving notrecode's operations to an MCP client and consuming upstream MCP servers are opposite directions that share only the wire Schema. The client's two transports are already chosen by config, so the transport file is the cut line.                                                                               |
| `plugins/workspace`      | vcs backend, forge api, pull request workflow                                           | `VcsBackend` (`status`, `diff`, `log`, `revision`, `snapshot`, `changedFiles`, `exactChangedFiles`, `trackedFiles`) in `src/vcs-backend.ts`, with `src/vcs-jj.ts` and `src/vcs-git.ts` implementing it | yes, `jj.ts` and `git.ts` implement the same calls over the same repository, and `github-forge.ts` speaks the forge                                    | A repository managed by git alone still wants workspace records and pull requests; the jj adapter is one backend of three concerns. The two backends already exist side by side, which is the definition of a seam waiting for an interface.                                                                               |
| `plugins/backlog`        | tracker sync, board, references                                                         | `Tracker` (`list`, `create`, `close`, `link`) with a GitHub and a Linear implementation                                                                                                                | yes, `trackers/github.ts` and `trackers/linear.ts` are two implementations in the same package                                                         | One tracker interface with two implementations, a local board over the same records, and the `#123` reference grammar. Adding a third tracker should be a plugin, not a file next to `linear.ts` in a 3,600-line package.                                                                                                  |
| `plugins/inbox`          | center store, delivery channels, web push                                               | `DeliveryChannel` (`deliver`, `available`) with desktop, terminal (OSC) and web-push implementations                                                                                                   | yes, `desktop-notifications.ts`, `osc.ts` and `web-push/` are three channels behind one center                                                         | Three notification transports and the store that decides what to deliver. `web-push` is already shaped like its own package (contracts, crypto, endpoints, store); the terminal channel is the one a headless host drops.                                                                                                  |
| `plugins/workstream`     | work files and their hierarchy, asks, stage board, recap and changelog                  | `AskStore` (`capture`, `triage`, `close`) for the asks half, already a module of its own (`src/asks.ts`)                                                                                               | no second adapter: a second lifecycle, asks a person writes during a conversation, next to work files checked by lint                                  | Asks are edited in a conversation, the board reads items and asks, and the recap reads git history. The asks half is the next cut.                                                                                                                                                                                         |

### Kept, and why

The other 84 are past a threshold without holding a seam worth cutting: the interface the row names already exists inside
the plugin, its second implementation is configuration, or the parts share one lifecycle and one failure mode.

| plugin                         | concerns                                                                                           | why it stays one plugin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------ | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins/watchtower`           | source catalog, extract and report                                                                 | One curated catalog of other projects and one reader that extracts their features from a checkout; the report is a projection of both. No second catalog or reader is plausible, so the size is data plus one pass over it.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `plugins/config`               | settings registry, profiles, portable documents                                                    | A registry of every plugin's settings Schema, the profile that composes them, and the import/export of that profile. They share one document format and one decode path; splitting would put the Schema registry behind an interface nothing else implements.                                                                                                                                                                                                                                                                                                                                                                                |
| `plugins/code-intel`           | language server resolution, diagnostics, refactor and workspace edits                              | Per-language servers are resolved from settings (`lsp/servers.ts`), so a new language is configuration, not a second adapter. Diagnostics and refactors are LSP requests over the same client.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `plugins/fleet`                | coordinator, worker, planner                                                                       | One protocol (`protocol.ts`) with the coordinator and the worker on its two ends; the worker is spawned by this package and speaks to nothing else. A different scheduler is a product decision no plugin asks for yet.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `plugins/spaces`               | space store, search, text operations                                                               | Memory spaces are one store with a full-text index and the edits that write it; checkpoints already live in `@notrecode/checkpoints`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `plugins/triggers`             | sources, webhooks, pipeline                                                                        | `sources/` already is the interface, with kernel, time and command implementations. The package is that registry plus one pipeline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `plugins/threads`              | thread store, search, lineage                                                                      | One thread record with its index, migration set and lineage queries; search reads the same store.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `plugins/portals`              | mux, gateway carrier, attach carrier                                                               | `PortalBrowser` and `PortalClient` are the interface already: the `notre serve` gateway and `notre portals attach` are its two carriers, and both live here on purpose so a browser sees one behavior.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `plugins/drop`                 | drop store, target resolution, sealing                                                             | A file drop has one authorization path (the existing policies in `targets.ts`) and one sealed store; the target kinds are policies of `@notrecode/members`, not adapters of this plugin.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `plugins/members`              | roster, policy, access                                                                             | Who is a member, what a member may do, and the audience a notification reaches: one record, one policy set, one resolver.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `plugins/sessions`             | file sources, formats, lanes                                                                       | `SessionFormats` and `FileSource` are the interface, with a reader per harness tool (Claude Code, Codex, opencode, pi) already behind it; the lanes and planning are read over the union.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `plugins/web-auth`             | browser sign-in, sessions, access requests                                                         | Login links, sessions, access requests and the sign-out timer are one lifecycle; it left web-app (now under both thresholds) so notrecode can run with no sign-in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `plugins/reviews`              | diff and changes, guards, scope                                                                    | A review is the diff of a thread plus the guards that read it; changes and scope are views over the same diff.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `plugins/team`                 | roster, repository key, comments and feed                                                          | A team is its roster, the repository it maps to, and the feed its members read; visibility decides which of the three a caller sees.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `plugins/models`               | provider registry, catalog                                                                         | Each provider is its own operation (`models.provider.<id>`) registered like a third-party one, and an unknown provider already runs through `openai-compatible.ts`: the interface exists and six adapters implement it.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `plugins/processes`            | supervisor, protocol, logs                                                                         | One supervisor with one protocol and the log files it writes; the attention queue is a projection of the same events.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `plugins/tools-core`           | filesystem tools, shell, patch, sandbox                                                            | The tool registry is the interface and every tool here is one entry in it; a different filesystem or shell is a contribution, which plugins already make.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `plugins/artifacts`            | blob store, catalog, sources                                                                       | `blob-store.ts` is the interface with a local source and an R2 store (`r2-store.ts`) implementing it; the catalog and attachments are handles over the same store.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `plugins/agent-runtimes`       | protocols, process, turn                                                                           | `protocols.ts` is the registry, with a Copilot, an opencode and a vibe implementation already behind it; the process and turn files are the one host all three share.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `plugins/budgets`              | spend store, engine                                                                                | A spend row per scope, the windows that read it and the engine that refuses past a cap: one number, one place.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `plugins/compute-microvm`      | image build, relay and scripts                                                                     | A micro-VM compute adapter: the image build and the relay process it boots by path are its two halves and neither is swappable without the other.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `plugins/goals`                | rules, source, store                                                                               | A goal is a rule over a source, kept in one store; the run-kind and exposures are its registration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `plugins/assist`               | assist session, scopes, mcp surface                                                                | A remote-assist session with the scopes it grants and the MCP surface it serves; the invite path writes the same session.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `plugins/pools`                | lease policy, store                                                                                | A lease over a pool with the policy that grants it and the store that holds it; the peer file reads the same lease.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `plugins/checkpoints`          | capture, blobs, vcs backends                                                                       | `git.ts` and `jj.ts` are two backends of one operation surface (`contracts.ts` shapes both), so the interface is already the plugin's boundary; capture, blobs and rewind are the one checkpoint.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `plugins/webmcp`               | bridge, driver, polyfill                                                                           | One WebMCP bridge whose driver is the browser's own API or the polyfill: two implementations of one interface inside the plugin, already chosen at runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `plugins/shared-work`          | connection and membership, reviewed public text, claims and hand-in                                | All three speak to one shared work service over one connection and one token: the connection and who is a member, the public text of the tasks a person reviewed (read from the Workstream board through `workstream.board`), and the claims a member takes and hands in. Each needs the same connection, so a split would give three clients of one token and one membership with no lifecycle of its own that another could replace.                                                                                                                                                                                                       |
| `plugins/integration-queue`    | queue store, notification                                                                          | A queue of integration events and the notification that says one arrived; the exposures are its registration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `plugins/compute`              | machine, compute adapters, shell                                                                   | `adapter.ts` is the interface and the adapters are already separate plugins (`compute-local`, `compute-ssh`, `compute-hetzner`, `compute-microvm`, `compute-boatdev`); what stays here is the machine record and the shell.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `plugins/self-improve`         | signals, patterns                                                                                  | Friction signals recorded from operation traces and the patterns found across them: one store, one pass, one report.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `plugins/web-tools`            | search providers, fetch, html to markdown                                                          | `defineSearchProvider`/`registerSearchProvider` are the interface with five built-in providers registered through them exactly as a third-party provider would; `web.search` knows none of them by name.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `plugins/drafts`               | document, text diff                                                                                | A draft is its document and the diff that edits it; the store keeps the revisions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `plugins/agent-mail`           | mail store, notification                                                                           | A mailbox per agent with the notification a message arrives: one record, one audience.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `plugins/leftovers`            | leftover sweep, ownership ledger                                                                   | Each kind is already behind the `leftovers.scan`/`leftovers.reap` seams its owning plugin contributes; the package is that preview and removal plus the ownership ledger, whose records carry the removal proof the same sweep checks.                                                                                                                                                                                                                                                                                                                                                                                                       |
| `plugins/delegation`           | subagent runs, their report                                                                        | A coordinator's children are one record: starting them (agent.delegate), what each does now (delegation.activity, the composer stack's rows), the list (agent.children) and the report back read the same runs and threads; the panels are views of that one record, not a second backend.                                                                                                                                                                                                                                                                                                                                                   |
| `plugins/invites`              | invite links, their view                                                                           | The invite view moved in from apps/web (round 12, B1): it draws the same links the plugin mints and redeems, so the view and the store share one owner rather than a second backend.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `plugins/skills`               | skill store, their settings view                                                                   | The Skills settings view moved in from apps/web (round 12, B1): it lists and reads the same SKILL.md folders the operations serve; the view is not a separate concern.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `plugins/memory`               | memory notes, their settings view                                                                  | The Memory settings view moved in from apps/web (round 12, B1): it searches and edits the same notes the operations store; the view is not a separate concern.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `plugins/compositions`         | blocks, resolve, format                                                                            | A composition is blocks resolved against settings and formatted for a target; one document, one resolver.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `plugins/themes`               | theme catalog, theme decorations                                                                   | No operation and no runtime code beyond one UI contribution: the weight is the generated colour catalog (`catalog.gen.ts`) and the vendored Apache-2.0 scenes each decoration lazy-loads. A decoration is a chunk of the theme it paints, never a second backend.                                                                                                                                                                                                                                                                                                                                                                            |
| `plugins/task-collab`          | task collaboration                                                                                 | One concern: the task lifecycle shared by the peers of a thread, in one store. It is past the operation threshold, not past a seam.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `plugins/plans`                | plan store, rules                                                                                  | A plan record, the rules that guard it and the run-kind that names it: one document type.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `plugins/participants`         | peer, defaults, store                                                                              | Who takes part in a thread, the defaults a new thread gets, and the store that holds both.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `plugins/agent-browser`        | driver, sidecar supervisor                                                                         | One browser driver with the sidecar process that hosts it; the protocol file is the wire between the two halves of one concern.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `plugins/agent-presets`        | preset catalog, thread binding and tool policy                                                     | A preset file and the thread that runs it: the catalog reads the files, the binding and the policy apply one to a turn, and the tools picker only edits that policy. Past the line threshold by its picker, not past a seam.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `plugins/browser-use`          | the person's rules over a Chrome session, thread card                                              | Seventeen named actions over one program (`browse`), all through the same check of site, stop and yes; that check is the plugin, and an action outside it would be a way around it. The driver is one small file, and the card draws the one session the check keeps.                                                                                                                                                                                                                                                                                                                                                                        |
| `plugins/best-of`              | batch of attempts, evidence ranking                                                                | Starting N attempts of one task and ranking them by the evidence each left: the ranking is a pure function over the batch's own runs and patches (`compare.ts`, `diffstat.ts`), with nothing to substitute behind it today. A second ordering would be a policy on the same evidence, not an adapter, so the seam arrives with the first policy, not before.                                                                                                                                                                                                                                                                                 |
| `plugins/project-checks`       | declared checks and their run, test-report reading                                                 | Declared checks run in the workspace and their receipt is what a reviewer requires; the report reader that turns a check's output into failures, excerpts and diffs is the receipt's own format. Past the line threshold, not past a seam: a second reporter (Jest, `go test`) would make `report.ts` the interface, and today Vitest is the only one.                                                                                                                                                                                                                                                                                       |
| `plugins/agents`               | agent directory, directory view                                                                    | The agent definitions a person saves, enables and starts threads from, and the web directory that edits them: past the line threshold because the view (`ui/agents.ts`) is two thirds of it. The store is the only backend and the view reads nothing else.                                                                                                                                                                                                                                                                                                                                                                                  |
| `plugins/annotations`          | draft annotations, selection layer and drafts view                                                 | Quoted passages with comments waiting for the next message: one draft store, and the selection layer, chip and panel that write and read it. Past the line threshold on its views, with one store and no second implementation of either half.                                                                                                                                                                                                                                                                                                                                                                                               |
| `plugins/tweet-context`        | x post reading, frame sampling                                                                     | Reading a public X post and sampling stills from a local animation share one ffmpeg runner and one image store; X is the only post source and ffmpeg the only sampler, so neither half has a second adapter to cut around.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `plugins/host-monitor`         | host sampler and process attribution, host panel and status items                                  | One sampler reads this host (or a paired host or fleet worker) and attributes each process to its notrecode owner; the Host panel (`ui/host.ts`, about 40% of it) and the CPU, memory and disk status items only draw those samples. Past the line threshold on its views, with one sampler and no second implementation of it.                                                                                                                                                                                                                                                                                                              |
| `plugins/evals`                | eval runner and scorers, results store and view                                                    | An eval run executes task files through one runner, scores each answer (exact, script or a model judge, the variants of `options.ts`'s `Scorer` union) and stores the result the Evals view lists. A scorer is a variant of one union, not an adapter behind an interface, and there is one runner and one store.                                                                                                                                                                                                                                                                                                                            |
| `plugins/codemode`             | sandboxed code runs over the tool registry                                                         | One concern: an agent's program runs in a sandbox child against the exposed tools. The sandbox runner (the child that holds `node:vm`), the declarations it is typed against and the journal are the three halves of that one run, and nothing else implements any of them.                                                                                                                                                                                                                                                                                                                                                                  |
| `plugins/notification-routing` | routing rules and quiet hours, their settings screens                                              | Per-kind channel rules and quiet hours in one preferences store, with the web Settings page (`ui/settings.ts`) and the TUI `/notification-rules` screen that edit it. Past the line threshold by those two views; the store is the only backend and the routes are data.                                                                                                                                                                                                                                                                                                                                                                     |
| `plugins/secret-sharing`       | sealed grants and their store, secrets view                                                        | A grant seals one secret to one participant (drop's seal), the store keeps the grant and its state, and a run hands the secret over at call time; the Secrets view (`ui/secrets.ts`, over a third of it) lists and revokes the same grants. One grant lifecycle, with nothing to substitute behind it.                                                                                                                                                                                                                                                                                                                                       |
| `plugins/inspect`              | slot provenance, page inspector views                                                              | Which plugin drew each region item and how to hide or reorder it (`provenance.ts` over `ui.contributions` and `web.regions`), and the in-page picker and panel that show it. The weight is the two views (`ui/inspector.ts`, `ui/inspect-panel.ts`); the provenance read is the only backend.                                                                                                                                                                                                                                                                                                                                                |
| `plugins/chat-discord`         | Discord REST and interactions, inbound transports (gateway, relay)                                 | The Discord half of chat-bridge's `ChatAdapter`: REST posting and slash-command interactions, and two inbound transports chosen by `chat-bridge.transport` (a Gateway socket, or the Cloudflare relay Worker). The second transport is configuration of the same adapter, already behind one switch, and no other platform lives here.                                                                                                                                                                                                                                                                                                       |
| `plugins/disk`                 | workspace and cache cost measurement, preview-first reclaim, low-space notice                      | One face, measured once: the walk and its store say what a thread workspace and a cache cost, the reclaim acts on that measurement through a preview a person confirms, and the low-space notice is the same read on a timer. The Storage and Leftovers views draw those results and own no lifecycle of their own, so a second implementation replaces the measurement or the reclaim behind the operations, not a part of this package.                                                                                                                                                                                                    |
| `plugins/agent-toolkit`        | toolkit read, toolkit panel                                                                        | One read-only operation (`toolkit.describe`) that asks each owner's operation for its part, and the panel that draws that one answer. Past the line threshold by the panel's folds, counts and source links (`ui/toolkit.ts`), not past a seam: the read already reaches every registry through its owner, and another view is a panel, not a second adapter.                                                                                                                                                                                                                                                                                |
| `plugins/whiteboard`           | boards                                                                                             | Eight verbs over one stored Excalidraw scene per board (create, read, draw, update, export, list, remove, restore): one document and one store, so the operation count is the verb set of a single concern, not several.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `plugins/chat-bridge`          | thread mirror and prompting, guest admission drafts                                                | The mirror (bindings, relays both ways, owner prompting, routes, move) is one lifecycle behind one ChatAdapter; the platform already lives in chat-discord. About half the lines are the pure CB2/CB3 guest-admission and budget modules that nothing loads yet; they join the same lifecycle when guest turns land, so there is no seam to cut today.                                                                                                                                                                                                                                                                                       |
| `plugins/swarm`                | a DAG plan whose tasks claim files, layered fan-out and one land, retry and per-task budget caps   | One orchestration face: the plan is what the layers drive, a layer is that plan cut by dependency, and the join/land call operations the plan already names; retry and the budget cap read the same run records, so a second implementation replaces the plan or the drive behind the operations rather than a part of this package.                                                                                                                                                                                                                                                                                                         |
| `plugins/docklayout`           | layout document and store, panel registry and ordering, layout views and actions                   | One layout document: the model and store hold it, the panel registry registers the kinds and items it draws, and the views and page actions render and change it. The parts share one persisted layout and one update path, so a second implementation would replace the whole plugin rather than one concern.                                                                                                                                                                                                                                                                                                                               |
| `plugins/secret-stores`        | secret stores and backends, secrets settings view                                                  | The secret store registry and its file, keychain and wincred backends share one secret-service lifecycle; the settings view edits that same registry. A new backend is a contribution behind the existing store interface, not a second concern in this package.                                                                                                                                                                                                                                                                                                                                                                             |
| `plugins/presence`             | presence store and reads, watching UI and follow mode                                              | The presence store records who is watching a thread; the watching chip and follow mode only draw and follow those records. One presence lifecycle with one store, past the line threshold on its views.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `plugins/server-clients`       | session store and history, clients panel and status items                                          | The server sessions, history and disconnect/revoke operations are one tracking store; the Clients panel, status chip and rename/revoke dialogs draw and act on those rows. One lifecycle behind one set of contracts.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `plugins/replay`               | replay recording and formats, web and tui players                                                  | Recording and the replay formats are one library surface; the web and TUI players read the same recording. The plugin is the surface wrappers over one replay contract, with no second recorder or format.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `plugins/cli-repl`             | interactive REPL loop and commands                                                                 | One interactive conversation loop: the line editor, mentions, thread picker and REPL commands are the input and commands of that one loop, so there is no seam to cut.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `plugins/branch-map`           | branch graph read, branch map panel                                                                | One read operation that joins four sources into branches with a state, and the panel that draws that one result (layout, navigation, find). The panel has no other data source and the read has no other view, so the size is the layout and navigation code of one picture, not a second concern.                                                                                                                                                                                                                                                                                                                                           |
| `plugins/instructions`         | instruction file discovery                                                                         | One walk that finds which AGENTS.md, CLAUDE.md and rule files apply, with the frontmatter, import and glob rules that decide it, and the two operations that answer from it. Past the line threshold by a few lines of the one discovery pass; no second lifecycle stands in it.                                                                                                                                                                                                                                                                                                                                                             |
| `plugins/usage`                | usage store, dashboard and panel, history import                                                   | Every number starts as one usage entry. More than half of the source is the panel and the thread meter that draw them; the store, the archive of old segments and the dashboard totals read the same table. The part that could swap already can: `UsageStore` is a service with a memory and a SQLite layer. The history import has one source (DSH), so an import interface waits for a second one.                                                                                                                                                                                                                                        |
| `plugins/code-viewer`          | file viewer, agent steering                                                                        | One viewer: the file tree, the code and the peek cards share one selection and one history. It reads files through the workspace plugin and symbols through code-intel, and hands a line comment to the annotations plugin, all by operation, so none of them lives here. Agent steering is the small registry of panels open now. The size is one 2,500-line component: a file to cut into parts, not a plugin to split.                                                                                                                                                                                                                    |
| `plugins/tracing`              | span exporters, operation analytics, run inspector                                                 | The exporter seam exists: `SpanExporter` has the SQLite store and the OTLP collector behind it, each optional. The analytics are hourly totals the store itself keeps, and the run inspector reads the store next to other plugins' operations. Without the store neither has anything to answer, and they switch off with it.                                                                                                                                                                                                                                                                                                               |
| `plugins/paired-servers`       | pairing, merged threads                                                                            | Pairing writes the record of a server, and everything else uses that record's one lazy connection: the merged thread lists, and the routes that send a `server:` thread id to the machine that owns it. A second plugin would have to share the socket and the record to do either half.                                                                                                                                                                                                                                                                                                                                                     |
| `plugins/backup`               | archive and restore, cleanup gate backup                                                           | One archive format, written and read by the same code: backup, the restore plan and the restore. The gate backup is the same backup run detached before a cleanup, with a record of who owns the attempt and when to retry; it has its own state file but no second kind of backup to run.                                                                                                                                                                                                                                                                                                                                                   |
| `plugins/guards`               | guard evaluation, guard authoring                                                                  | A guard is one stored spec: evaluation runs it, review and approval change its state, and compile writes one from a sentence and proves it on its fixtures. Ten small operations on that one record put it past the threshold. The model that compiles is already another plugin's operation.                                                                                                                                                                                                                                                                                                                                                |
| `plugins/comments`             | comment threads                                                                                    | One record, the comment with its anchor and replies, and the view that draws and edits it, which is almost half of the source. Mentions are handed to the inbox, so delivery is not here.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `plugins/multiplayer`          | sharing summary                                                                                    | It stores nothing: one page that shows who has access, read from the plugins that own links, invites, members, rules and tunnels, and revoked through their own operations. The size is that settings page and the decoding of five answers, any of which may be missing.                                                                                                                                                                                                                                                                                                                                                                    |
| `plugins/notreui`              | card language and rendering, card state and saved cards                                            | One card format: the parser, the check and the evaluator read the program, the component catalog draws it, and the store keeps the state, answer and pinned copies of those same cards. About three quarters of the source is the drawing (`ui/`), over one registry with one renderer. The component advice already asks its judge through `decide.ask`, so that choice is another plugin's.                                                                                                                                                                                                                                                |
| `plugins/share-links`          | share links                                                                                        | One link from creation to expiry: the store, the redacted page it serves and the HTTP mount that serves it. The page is a pure function of the thread and the mount is a few lines, so neither has a second implementation waiting.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `plugins/side-chat`            | side chats                                                                                         | One thread beside another: where the fork ends, its rules and its name on the server, and the bar and first line the page draws over the threads plugin's own view. Two older panels (web and TUI) are about a quarter of the source, and leave when answers are added to the thread from the new view.                                                                                                                                                                                                                                                                                                                                      |
| `plugins/projects`             | project summary read, Projects panel and overview                                                  | One bounded read joins the four sources each project's list and overview show; the panel and its Overview tab only lay out that answer and take their other tabs from other plugins' slots, so there is no second lifecycle waiting behind the line threshold.                                                                                                                                                                                                                                                                                                                                                                               |
| `plugins/approved-command`     | the ask a person answers by fingerprint, setting a machine up over ssh and the installer it prints | The ask owns the signed request, the one-use number and the waiting a second request meets, and it answers in the words the helper and the window both read. Preparing a machine writes exactly the files, names and version that ask expects, and removal undoes the same names, so a split would copy that one contract into two packages that must change together.                                                                                                                                                                                                                                                                       |
| `plugins/toolchain`            | Host tool discovery and upgrades                                                                   | The inventory and upgrade plan share executable lookup and version probes. Plugin setup consumes the inventory and owns its package installs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `plugins/cloud-sessions`       | provider cloud sessions                                                                            | The preview, the official CLI and the record share one session lifecycle. The account plugin supplies the lease and the runtime contracts supply the event reader. Splitting the lifecycle would put submission and recovery in different plugins.                                                                                                                                                                                                                                                                                                                                                                                           |
| `plugins/health`               | health rows and doctor checks, threads started from a row or a check                               | One report: a failing row or a doctor warning is read from the same store, and a thread started from it (health.startThread, health.threads) is made through threads.create's own rights and reads the same rows, so the two concerns share one lifecycle and one failure mode. The panel is the view of that report; no second adapter of the report store exists, and the start text is a small module of its own (start-thread-text.ts).                                                                                                                                                                                                  |
| `plugins/thread-notify`        | thread notices                                                                                     | One record, the subscription: the watcher that writes a notice, the typed data it carries, and the card and row that draw it share one lifecycle, and the row is about a quarter of the source with no second implementation.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `plugins/terminal`             | a supervised shell, running code in a live shell, opening a folder in the desktop app              | Every operation stands on one shell the processes supervisor owns, and on the reader that knows whether it is at a prompt: list, input, resize, follow and close are that process record, and Run in terminal picks among those shells, types into one and opens another when none is free. Open in <app> adds the person's own window on the thread's folder, which needs no shell of ours, but shares the same folder resolution and the same launcher package as host-open, not a second reader or supervisor. The app table is data. The part with a lifecycle of its own is the run engine, which is ^rwsd8kmp's split, not this one's. |
| `plugins/prompt-stash`         | saved prompts and prompt history                                                                   | Both lists give the message box a text to use again and hand it over the same way. The history keeps nothing: it is one bounded read of the message store and the popover that draws it, so a package of its own would hold no state and no second implementation.                                                                                                                                                                                                                                                                                                                                                                           |
| `plugins/shared-panels`        | shared panel values, their kinds and what the agent hears of them                                  | Every write, by a person, a page or an agent, goes through one path that checks the kind's limits and conditions inside the store's transaction, and the agent's notices are one read of that same store. The panels that use it (pages, boards, cards) live in their own plugins and declare kinds as data, so no part here has a second implementation.                                                                                                                                                                                                                                                                                    |
| `plugins/policies`             | permission policies and their store, Claude Code permission settings reader, Policies panel | One decision path over one store: configured, saved and Claude Code settings policies are read into the same rows, evaluated by the same deny-ask-allow match, and drawn and edited by one panel. Splitting the Claude reader out would still hand the same policy rows to the same panel and store. |
| `plugins/external-hooks`       | Claude Code and Codex hook file readers, hook handler approval and execution | Hooks are one record from the file they are read from to the command the matcher runs: the reader produces the handlers, the store pins their approval to their content, and the runner executes that same handler. Splitting the reader out would leave the runner depending on its exact parsed shape. |

### What to do next

1. Cut in ranking order, one split per revision, and only where the row says a second adapter exists: the interface is
   extracted around the two implementations that already live in the package, then the default one may stay in place.
2. A split that lands updates its row in `god-plugins.allow.json` (one concern fewer, the seam now a plugin of its own) and
   its line here in the same push; a plugin the split takes under both thresholds loses its row, and the check fails on a
   row that names one. A plugin that grows past a threshold without a row fails until it has one.
3. The interface goes in the plugin's `contracts` subpath so a third-party plugin can implement it, as `@notrecode/models`
   does per provider and `@notrecode/compute` does per machine: the seam a split creates is the seam a contribution fills.

## Plugin operations a library names (G16)

`node tooling/composition/guards.ts packages-no-plugin-operations` counts the plugin operation ids `packages/*/src` writes
as strings (generated tables apart) and freezes them per file: a library that calls `models.list` by name knows a domain
concept, so the caller passes the operation or the plugin contributes it. G2 judges the apps the same way, so a view that
moves from an app into a library keeps its count instead of losing it.

Plugins are not judged. Calling another plugin by id through the kernel is the coupling the architecture asks for: on
2026-12-23 there were 1,625 such ids in 314 files, most of them policy and preset tables. What a plugin may import of
another is G4's rule.

## Test fan-in (G15)

G15 (`tooling/fan-in/`, judged by `node tooling/composition/guards.ts fan-in` and `tooling/tree-rules/test/tree-rules.test.ts`)
counts, per module, the share of the unit test files whose static closure loads it: value imports and re-exports, plus a
literal `import('./x')`. A module above 37 % of the suite is a hub and is frozen in
`tooling/composition/test/fan-in.allow.json` with its count; a frozen hub may not grow past its count (scaled to the
suite, plus two points of drift), and a module off the list may not cross the line. The 37 % line sits in the first
sparse band above the 25 % plateau the generated loader tables put every builtin plugin module on. Why the literal
`import()` counts, with the measurements against Vitest's own dependency record: `verification/bench/fan-in/README.md`.

The line has a hysteresis band (`DECIDED`, lead, 2026-12-14): a module off the list becomes a hub only above 39 % of the
suite, and a frozen hub leaves the list only under 35 %. Without it, a frozen row went stale the moment its share touched
37 %, so a module resting on the line had its row deleted and was re-boarded by the next test file that loaded it: two
corrections for no change in the code (`packages/runtime-contracts/src/usage.ts` at 36.9 % and `plugins/leftovers/src/reason.ts`
were the pair that flapped). The band keeps the row as the memory of a module that sits on the line, and the guard moves
only when the module really leaves it. A module at 38 % neither boards nor drops, both at 40 % and 34 % fire:
`tooling/fan-in/test/fan-in.test.ts` proves the four edges.

## Neighbours (G18, G19)

Both read `tooling/composition/neighbours.ts`: who imports whom among `packages/*` and `plugins/*`, types included, with a
package's own code (`src/`, `ui/`) apart from its tests.

1. **G18, loops only a test closes.** The packages' own code has no cycle. Tests do: `runs`' tests load `threads`, whose code
   needs `runs`, so neither can be tested or moved out alone. Put the test in the package that already depends on the other,
   or give it a small helper.
2. **G19, plugins that need many others.** Past five, a plugin is hard to switch on alone. The frozen counts only shrink.

What makes a plugin a hub is not how many depend on it but what they load: 53 plugins read the `threads` contract and that
is fine, while a plugin that imports another's root loads all of it. G4 refuses that; a name others need belongs in the
target's `contracts`, or in a light subpath it lists in `notrecode.extends` (`runs/authoring`, `triggers/source`,
`federation/installation-identity`). The ranking of 2026-12-23 is in `verification/quality/dependencies-2026-12-23.md`.

## A plugin on its own (G20, G22)

Every test loads only what it needs, and a plugin can live in another repository (`DECIDED`, owner, 2026-12-23). No plugin
moves for real: the two guards (`apart.ts`) keep the move possible.

1. **G22, undeclared packages.** A plugin and its tests import only packages their own `package.json` declares, and `src/`
   loads no dev dependency. Before it, 69 of 145 plugins leaned on the repository root. Its list is empty and stays so.
2. **G20, paths out of the plugin.** No import, `new URL` or `path.join` of a plugin file or test reaches outside its
   plugin. Import the package by name, or keep the file in the plugin. The frozen list only shrinks.

## Hard-coded plugins (G21)

An app or a library that names a plugin by id breaks, or quietly loses a feature, when that plugin is off, renamed or moved to
another repository, and a third-party plugin can never join the list. The guard reads a key of `plugins.builtin`, a test of what
is on (`enabledPlugins.has('webmcp')`), a `plugin:` field, and a list in which every string is a plugin's id. It freezes one
row per file and id.

Let the plugin state the fact in its built-in entry, as `people`, `profiles` and `serves` do, and read the registry. Lists that
are a security decision (`approvalIssuers`, `contributionArrangers` in `packages/runtime/src/vocabulary.ts`) stay in the core on
purpose: a plugin may not grant itself the right to approve.
