# composition

The CLI is meant to be a small composition host: it assembles plugins from a distribution manifest instead of importing
each plugin's package. This directory measures how far `apps/cli/src` is from that, and refuses the imports that make the
gap wider. The plan is `plans/work/composition-from-profiles.md` (§10.1 records what this directory
landed; the measured inventory is what `inventory.ts --markdown` prints).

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
declaration is for; the removals it justified are in the version control log of the composition plan
(`jj file show -r 5b3f4da4 plans/work/composition.md`, "Dependency classification").

Then it bundles `apps/cli/src/main.ts` exactly as `apps/cli/build.ts` does (same externals, same module split) and reports
the entry chunk, what the entry imports statically, and the whole release. The classification says what the source
imports; the bundle says what the binary ships. They differ on purpose: a dynamic import is one row of a loader table and
one lazy chunk.

## The boundary

`test/boundary.test.ts` fails when `apps/cli/src` imports a plugin's runtime code that `allow.json` does not review, and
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
      when it is slower or heavier than the noise band allows.

`packages/runtime/src/builtins.ts` declares the runtime's own entries and reads that profile; the entries a plugin
package carries (`./builtin`) come from the plugin index (`packages/runtime/src/distribution-entries.ts`): a source run
indexes the checkout's `plugins/` and imports each entry by file URL, and a release build embeds the default profile's
entry chunks (`apps/cli/build.ts`). Each entry boots after the entries it requires, otherwise in the record's order.

`packages/runtime/src/plugin-loaders.gen.ts` is the other half, and it is generated too (`node
tooling/composition/loaders.ts`, registered in `tooling/regen`): one row per plugin package the core loads, so a built-in
entry names the package it needs — `loadPlugin('@notrecode/threads')` — instead of writing the specifier itself. The
manifest decides what may appear, `regen --check` keeps the table current, and `test/boundary.test.ts` fails on a source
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

Run it on its own:

    pnpm exec vitest run --project unit --maxWorkers=2 tooling/composition/test/boundary.test.ts

The scan parses 121 CLI sources plus the workspace's plugin manifests, so the real-tree test sets its own budget.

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
   (`tooling/composition/test/god-plugins.test.ts` compares each row's plugin, concern count and verdict with `--markdown`).

Concern counts are the audit's judgement, not a second measurement: a concern counts when a different implementation could
plausibly replace it, which is why a 7,000-line plugin can hold four and a 1,000-line one exactly one. Ranking is by concern
count, then by size: the plugin whose one package would free the most parts, not the longest one.

### The ranking

Generated by `node tooling/composition/god-plugins.ts --markdown`; the test fails when a row's plugin, concern count or verdict disagrees with the sources. The line and operation counts are the snapshot the audit was written from: informative, never compared, so a landing that grows a ranked plugin leaves the test green.

| #   | plugin                         | source lines | operations | concerns | verdict |
| --- | ------------------------------ | ------------ | ---------- | -------- | ------- |
| 1   | `plugins/ai-accounts`          | 25902        | 59         | 4        | split   |
| 2   | `plugins/plugin-manager`       | 23079        | 45         | 4        | split   |
| 3   | `plugins/agent-loop`           | 17019        | 40         | 4        | split   |
| 4   | `plugins/runs`                 | 12786        | 36         | 4        | split   |
| 5   | `plugins/workstream`           | 11172        | 24         | 4        | split   |
| 6   | `plugins/tools-core`           | 9603         | 23         | 4        | keep    |
| 7   | `plugins/federation`           | 8887         | 44         | 4        | split   |
| 8   | `plugins/relay`                | 6234         | 9          | 4        | split   |
| 9   | `plugins/threads`              | 32720        | 38         | 3        | keep    |
| 10  | `plugins/workspace`            | 18490        | 47         | 3        | split   |
| 11  | `plugins/fleet`                | 12394        | 15         | 3        | keep    |
| 12  | `plugins/agent-runtimes`       | 11495        | 3          | 3        | keep    |
| 13  | `plugins/backlog`              | 10344        | 26         | 3        | split   |
| 14  | `plugins/observability`        | 10227        | 15         | 3        | keep    |
| 15  | `plugins/docklayout`           | 10187        | 9          | 3        | keep    |
| 16  | `plugins/config`               | 9534         | 23         | 3        | keep    |
| 17  | `plugins/artifacts`            | 7239         | 11         | 3        | keep    |
| 18  | `plugins/processes`            | 6785         | 19         | 3        | keep    |
| 19  | `plugins/inbox`                | 6522         | 21         | 3        | split   |
| 20  | `plugins/triggers`             | 6287         | 16         | 3        | keep    |
| 21  | `plugins/reviews`              | 5939         | 19         | 3        | keep    |
| 22  | `plugins/mcp`                  | 5893         | 22         | 3        | split   |
| 23  | `plugins/members`              | 5679         | 35         | 3        | keep    |
| 24  | `plugins/sessions`             | 5453         | 12         | 3        | keep    |
| 25  | `plugins/team`                 | 5110         | 22         | 3        | keep    |
| 26  | `plugins/portals`              | 5080         | 12         | 3        | keep    |
| 27  | `plugins/drop`                 | 4918         | 14         | 3        | keep    |
| 28  | `plugins/web-auth`             | 4907         | 14         | 3        | keep    |
| 29  | `plugins/code-intel`           | 4575         | 6          | 3        | keep    |
| 30  | `plugins/spaces`               | 4101         | 22         | 3        | keep    |
| 31  | `plugins/webmcp`               | 3442         | 5          | 3        | keep    |
| 32  | `plugins/compositions`         | 3115         | 12         | 3        | keep    |
| 33  | `plugins/goals`                | 2844         | 12         | 3        | keep    |
| 34  | `plugins/disk`                 | 2772         | 9          | 3        | keep    |
| 35  | `plugins/checkpoints`          | 2736         | 4          | 3        | keep    |
| 36  | `plugins/swarm`                | 2210         | 4          | 3        | keep    |
| 37  | `plugins/dsh-compat`           | 2068         | 5          | 3        | keep    |
| 38  | `plugins/assist`               | 2023         | 1          | 3        | keep    |
| 39  | `plugins/compute`              | 1990         | 12         | 3        | keep    |
| 40  | `plugins/participants`         | 1837         | 8          | 3        | keep    |
| 41  | `plugins/web-tools`            | 1761         | 4          | 3        | keep    |
| 42  | `plugins/integration-queue`    | 16138        | 16         | 2        | keep    |
| 43  | `plugins/themes`               | 11285        | 0          | 2        | keep    |
| 44  | `plugins/models`               | 7013         | 15         | 2        | keep    |
| 45  | `plugins/delegation`           | 5672         | 11         | 2        | keep    |
| 46  | `plugins/watchtower`           | 5538         | 6          | 2        | keep    |
| 47  | `plugins/leftovers`            | 4329         | 15         | 2        | keep    |
| 48  | `plugins/agents`               | 4040         | 6          | 2        | keep    |
| 49  | `plugins/chat-bridge`          | 4019         | 19         | 2        | keep    |
| 50  | `plugins/budgets`              | 4015         | 7          | 2        | keep    |
| 51  | `plugins/project-checks`       | 3970         | 6          | 2        | keep    |
| 52  | `plugins/branch-map`           | 3894         | 2          | 2        | keep    |
| 53  | `plugins/plans`                | 3471         | 12         | 2        | keep    |
| 54  | `plugins/drafts`               | 3365         | 11         | 2        | keep    |
| 55  | `plugins/secret-stores`        | 3132         | 0          | 2        | keep    |
| 56  | `plugins/memory`               | 3100         | 12         | 2        | keep    |
| 57  | `plugins/pools`                | 3067         | 16         | 2        | keep    |
| 58  | `plugins/self-improve`         | 3044         | 10         | 2        | keep    |
| 59  | `plugins/web-app`              | 2889         | 8          | 2        | keep    |
| 60  | `plugins/host-monitor`         | 2853         | 8          | 2        | keep    |
| 61  | `plugins/compute-microvm`      | 2676         | 2          | 2        | keep    |
| 62  | `plugins/invites`              | 2605         | 6          | 2        | keep    |
| 63  | `plugins/presence`             | 2575         | 7          | 2        | keep    |
| 64  | `plugins/server-clients`       | 2491         | 6          | 2        | keep    |
| 65  | `plugins/annotations`          | 2335         | 7          | 2        | keep    |
| 66  | `plugins/evals`                | 2296         | 6          | 2        | keep    |
| 67  | `plugins/secret-sharing`       | 2161         | 9          | 2        | keep    |
| 68  | `plugins/tweet-context`        | 2147         | 2          | 2        | keep    |
| 69  | `plugins/notification-routing` | 2065         | 6          | 2        | keep    |
| 70  | `plugins/agent-presets`        | 2010         | 8          | 2        | keep    |
| 71  | `plugins/best-of`              | 1909         | 6          | 2        | keep    |
| 72  | `plugins/replay`               | 1907         | 0          | 2        | keep    |
| 73  | `plugins/chat-discord`         | 1886         | 0          | 2        | keep    |
| 74  | `plugins/skills`               | 1855         | 6          | 2        | keep    |
| 75  | `plugins/agent-mail`           | 1849         | 4          | 2        | keep    |
| 76  | `plugins/inspect`              | 1788         | 2          | 2        | keep    |
| 77  | `plugins/agent-toolkit`        | 1622         | 1          | 2        | keep    |
| 78  | `plugins/agent-browser`        | 1430         | 9          | 2        | keep    |
| 79  | `plugins/codemode`             | 1994         | 2          | 1        | keep    |
| 80  | `plugins/cli-repl`             | 1700         | 0          | 1        | keep    |
| 81  | `plugins/whiteboard`           | 1642         | 8          | 1        | keep    |
| 82  | `plugins/task-collab`          | 1567         | 8          | 1        | keep    |
| 83  | `plugins/instructions`         | 1512         | 2          | 1        | keep    |

### Split candidates

Ten plugins hold a concern with a real second adapter today, or with a second lifecycle that already fails and tests apart.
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

### Kept, and why

The other 72 are past a threshold without holding a seam worth cutting: the interface the row names already exists inside
the plugin, its second implementation is configuration, or the parts share one lifecycle and one failure mode.

| plugin                         | concerns                                                                      | why it stays one plugin                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugins/watchtower`           | source catalog, extract and report                                            | One curated catalog of other projects and one reader that extracts their features from a checkout; the report is a projection of both. No second catalog or reader is plausible, so the size is data plus one pass over it.                                                                                                                                                                                                               |
| `plugins/config`               | settings registry, profiles, portable documents                               | A registry of every plugin's settings Schema, the profile that composes them, and the import/export of that profile. They share one document format and one decode path; splitting would put the Schema registry behind an interface nothing else implements.                                                                                                                                                                             |
| `plugins/code-intel`           | language server resolution, diagnostics, refactor and workspace edits         | Per-language servers are resolved from settings (`lsp/servers.ts`), so a new language is configuration, not a second adapter. Diagnostics and refactors are LSP requests over the same client.                                                                                                                                                                                                                                            |
| `plugins/fleet`                | coordinator, worker, planner                                                  | One protocol (`protocol.ts`) with the coordinator and the worker on its two ends; the worker is spawned by this package and speaks to nothing else. A different scheduler is a product decision no plugin asks for yet.                                                                                                                                                                                                                   |
| `plugins/spaces`               | space store, search, text operations                                          | Memory spaces are one store with a full-text index and the edits that write it; checkpoints already live in `@notrecode/checkpoints`.                                                                                                                                                                                                                                                                                                     |
| `plugins/triggers`             | sources, webhooks, pipeline                                                   | `sources/` already is the interface, with kernel, time and command implementations. The package is that registry plus one pipeline.                                                                                                                                                                                                                                                                                                       |
| `plugins/threads`              | thread store, search, lineage                                                 | One thread record with its index, migration set and lineage queries; search reads the same store.                                                                                                                                                                                                                                                                                                                                         |
| `plugins/portals`              | mux, gateway carrier, attach carrier                                          | `PortalBrowser` and `PortalClient` are the interface already: the `notre serve` gateway and `notre portals attach` are its two carriers, and both live here on purpose so a browser sees one behavior.                                                                                                                                                                                                                                    |
| `plugins/drop`                 | drop store, target resolution, sealing                                        | A file drop has one authorization path (the existing policies in `targets.ts`) and one sealed store; the target kinds are policies of `@notrecode/members`, not adapters of this plugin.                                                                                                                                                                                                                                                  |
| `plugins/members`              | roster, policy, access                                                        | Who is a member, what a member may do, and the audience a notification reaches: one record, one policy set, one resolver.                                                                                                                                                                                                                                                                                                                 |
| `plugins/sessions`             | file sources, formats, lanes                                                  | `SessionFormats` and `FileSource` are the interface, with a reader per harness tool (Claude Code, Codex, opencode, pi) already behind it; the lanes and planning are read over the union.                                                                                                                                                                                                                                                 |
| `plugins/web-auth`             | browser sign-in, sessions, access requests                                    | Login links, sessions, access requests and the sign-out timer are one lifecycle; it left web-app (now under both thresholds) so notrecode can run with no sign-in.                                                                                                                                                                                                                                                                        |
| `plugins/reviews`              | diff and changes, guards, scope                                               | A review is the diff of a thread plus the guards that read it; changes and scope are views over the same diff.                                                                                                                                                                                                                                                                                                                            |
| `plugins/team`                 | roster, repository key, comments and feed                                     | A team is its roster, the repository it maps to, and the feed its members read; visibility decides which of the three a caller sees.                                                                                                                                                                                                                                                                                                      |
| `plugins/models`               | provider registry, catalog                                                    | Each provider is its own operation (`models.provider.<id>`) registered like a third-party one, and an unknown provider already runs through `openai-compatible.ts`: the interface exists and six adapters implement it.                                                                                                                                                                                                                   |
| `plugins/processes`            | supervisor, protocol, logs                                                    | One supervisor with one protocol and the log files it writes; the attention queue is a projection of the same events.                                                                                                                                                                                                                                                                                                                     |
| `plugins/tools-core`           | filesystem tools, shell, patch, sandbox                                       | The tool registry is the interface and every tool here is one entry in it; a different filesystem or shell is a contribution, which plugins already make.                                                                                                                                                                                                                                                                                 |
| `plugins/observability`        | tracing, usage store, decisions                                               | `UsageStore` is the interface with a memory and a SQLite implementation (`usage-store-sql.ts`), and the tracer already exports through OTLP or the inspector: the seams are cut inside the plugin, so there is nothing left to move out.                                                                                                                                                                                                  |
| `plugins/artifacts`            | blob store, catalog, sources                                                  | `blob-store.ts` is the interface with a local source and an R2 store (`r2-store.ts`) implementing it; the catalog and attachments are handles over the same store.                                                                                                                                                                                                                                                                        |
| `plugins/agent-runtimes`       | protocols, process, turn                                                      | `protocols.ts` is the registry, with a Copilot, an opencode and a vibe implementation already behind it; the process and turn files are the one host all three share.                                                                                                                                                                                                                                                                     |
| `plugins/budgets`              | spend store, engine                                                           | A spend row per scope, the windows that read it and the engine that refuses past a cap: one number, one place.                                                                                                                                                                                                                                                                                                                            |
| `plugins/compute-microvm`      | image build, relay and scripts                                                | A micro-VM compute adapter: the image build and the relay process it boots by path are its two halves and neither is swappable without the other.                                                                                                                                                                                                                                                                                         |
| `plugins/goals`                | rules, source, store                                                          | A goal is a rule over a source, kept in one store; the run-kind and exposures are its registration.                                                                                                                                                                                                                                                                                                                                       |
| `plugins/assist`               | assist session, scopes, mcp surface                                           | A remote-assist session with the scopes it grants and the MCP surface it serves; the invite path writes the same session.                                                                                                                                                                                                                                                                                                                 |
| `plugins/pools`                | lease policy, store                                                           | A lease over a pool with the policy that grants it and the store that holds it; the peer file reads the same lease.                                                                                                                                                                                                                                                                                                                       |
| `plugins/checkpoints`          | capture, blobs, vcs backends                                                  | `git.ts` and `jj.ts` are two backends of one operation surface (`contracts.ts` shapes both), so the interface is already the plugin's boundary; capture, blobs and rewind are the one checkpoint.                                                                                                                                                                                                                                         |
| `plugins/dsh-compat`           | profile, package resolution, runner                                           | Compatibility with a DSH profile: read the profile, resolve its packages, run them through one runner. Splitting would leave a runner with nothing to run.                                                                                                                                                                                                                                                                                |
| `plugins/webmcp`               | bridge, driver, polyfill                                                      | One WebMCP bridge whose driver is the browser's own API or the polyfill: two implementations of one interface inside the plugin, already chosen at runtime.                                                                                                                                                                                                                                                                               |
| `plugins/integration-queue`    | queue store, notification                                                     | A queue of integration events and the notification that says one arrived; the exposures are its registration.                                                                                                                                                                                                                                                                                                                             |
| `plugins/compute`              | machine, compute adapters, shell                                              | `adapter.ts` is the interface and the adapters are already separate plugins (`compute-local`, `compute-ssh`, `compute-hetzner`, `compute-microvm`, `compute-boatdev`); what stays here is the machine record and the shell.                                                                                                                                                                                                               |
| `plugins/self-improve`         | signals, patterns                                                             | Friction signals recorded from operation traces and the patterns found across them: one store, one pass, one report.                                                                                                                                                                                                                                                                                                                      |
| `plugins/web-tools`            | search providers, fetch, html to markdown                                     | `defineSearchProvider`/`registerSearchProvider` are the interface with five built-in providers registered through them exactly as a third-party provider would; `web.search` knows none of them by name.                                                                                                                                                                                                                                  |
| `plugins/drafts`               | document, text diff                                                           | A draft is its document and the diff that edits it; the store keeps the revisions.                                                                                                                                                                                                                                                                                                                                                        |
| `plugins/agent-mail`           | mail store, notification                                                      | A mailbox per agent with the notification a message arrives: one record, one audience.                                                                                                                                                                                                                                                                                                                                                    |
| `plugins/leftovers`            | leftover sweep, ownership ledger                                              | Each kind is already behind the `leftovers.scan`/`leftovers.reap` seams its owning plugin contributes; the package is that preview and removal plus the ownership ledger, whose records carry the removal proof the same sweep checks.                                                                                                                                                                                                    |
| `plugins/delegation`           | subagent runs, their report                                                   | A coordinator's children are one record: starting them (agent.delegate), what each does now (delegation.activity, the composer stack's rows), the list (agent.children) and the report back read the same runs and threads; the panels are views of that one record, not a second backend.                                                                                                                                                |
| `plugins/invites`              | invite links, their view                                                      | The invite view moved in from apps/web (round 12, B1): it draws the same links the plugin mints and redeems, so the view and the store share one owner rather than a second backend.                                                                                                                                                                                                                                                      |
| `plugins/skills`               | skill store, their settings view                                              | The Skills settings view moved in from apps/web (round 12, B1): it lists and reads the same SKILL.md folders the operations serve; the view is not a separate concern.                                                                                                                                                                                                                                                                    |
| `plugins/memory`               | memory notes, their settings view                                             | The Memory settings view moved in from apps/web (round 12, B1): it searches and edits the same notes the operations store; the view is not a separate concern.                                                                                                                                                                                                                                                                            |
| `plugins/compositions`         | blocks, resolve, format                                                       | A composition is blocks resolved against settings and formatted for a target; one document, one resolver.                                                                                                                                                                                                                                                                                                                                 |
| `plugins/themes`               | theme catalog, theme decorations                                              | No operation and no runtime code beyond one UI contribution: the weight is the generated colour catalog (`catalog.gen.ts`) and the vendored Apache-2.0 scenes each decoration lazy-loads. A decoration is a chunk of the theme it paints, never a second backend.                                                                                                                                                                         |
| `plugins/task-collab`          | task collaboration                                                            | One concern: the task lifecycle shared by the peers of a thread, in one store. It is past the operation threshold, not past a seam.                                                                                                                                                                                                                                                                                                       |
| `plugins/plans`                | plan store, rules                                                             | A plan record, the rules that guard it and the run-kind that names it: one document type.                                                                                                                                                                                                                                                                                                                                                 |
| `plugins/participants`         | peer, defaults, store                                                         | Who takes part in a thread, the defaults a new thread gets, and the store that holds both.                                                                                                                                                                                                                                                                                                                                                |
| `plugins/agent-browser`        | driver, sidecar supervisor                                                    | One browser driver with the sidecar process that hosts it; the protocol file is the wire between the two halves of one concern.                                                                                                                                                                                                                                                                                                           |
| `plugins/agent-presets`        | preset catalog, thread binding and tool policy                                | A preset file and the thread that runs it: the catalog reads the files, the binding and the policy apply one to a turn, and the tools picker only edits that policy. Past the line threshold by its picker, not past a seam.                                                                                                                                                                                                              |
| `plugins/best-of`              | batch of attempts, evidence ranking                                           | Starting N attempts of one task and ranking them by the evidence each left: the ranking is a pure function over the batch's own runs and patches (`compare.ts`, `diffstat.ts`), with nothing to substitute behind it today. A second ordering would be a policy on the same evidence, not an adapter, so the seam arrives with the first policy, not before.                                                                              |
| `plugins/project-checks`       | declared checks and their run, test-report reading                            | Declared checks run in the workspace and their receipt is what a reviewer requires; the report reader that turns a check's output into failures, excerpts and diffs is the receipt's own format. Past the line threshold, not past a seam: a second reporter (Jest, `go test`) would make `report.ts` the interface, and today Vitest is the only one.                                                                                    |
| `plugins/agents`               | agent directory, directory view                                               | The agent definitions a person saves, enables and starts threads from, and the web directory that edits them: past the line threshold because the view (`ui/agents.ts`) is two thirds of it. The store is the only backend and the view reads nothing else.                                                                                                                                                                               |
| `plugins/annotations`          | draft annotations, selection layer and drafts view                            | Quoted passages with comments waiting for the next message: one draft store, and the selection layer, chip and panel that write and read it. Past the line threshold on its views, with one store and no second implementation of either half.                                                                                                                                                                                            |
| `plugins/tweet-context`        | x post reading, frame sampling                                                | Reading a public X post and sampling stills from a local animation share one ffmpeg runner and one image store; X is the only post source and ffmpeg the only sampler, so neither half has a second adapter to cut around.                                                                                                                                                                                                                |
| `plugins/host-monitor`         | host sampler and process attribution, host panel and status items             | One sampler reads this host (or a paired host or fleet worker) and attributes each process to its notrecode owner; the Host panel (`ui/host.ts`, about 40% of it) and the CPU, memory and disk status items only draw those samples. Past the line threshold on its views, with one sampler and no second implementation of it.                                                                                                           |
| `plugins/evals`                | eval runner and scorers, results store and view                               | An eval run executes task files through one runner, scores each answer (exact, script or a model judge, the variants of `options.ts`'s `Scorer` union) and stores the result the Evals view lists. A scorer is a variant of one union, not an adapter behind an interface, and there is one runner and one store.                                                                                                                         |
| `plugins/codemode`             | sandboxed code runs over the tool registry                                    | One concern: an agent's program runs in a sandbox child against the exposed tools. The sandbox runner (the child that holds `node:vm`), the declarations it is typed against and the journal are the three halves of that one run, and nothing else implements any of them.                                                                                                                                                               |
| `plugins/notification-routing` | routing rules and quiet hours, their settings screens                         | Per-kind channel rules and quiet hours in one preferences store, with the web Settings page (`ui/settings.ts`) and the TUI `/notification-rules` screen that edit it. Past the line threshold by those two views; the store is the only backend and the routes are data.                                                                                                                                                                  |
| `plugins/secret-sharing`       | sealed grants and their store, secrets view                                   | A grant seals one secret to one participant (drop's seal), the store keeps the grant and its state, and a run hands the secret over at call time; the Secrets view (`ui/secrets.ts`, over a third of it) lists and revokes the same grants. One grant lifecycle, with nothing to substitute behind it.                                                                                                                                    |
| `plugins/inspect`              | slot provenance, page inspector views                                         | Which plugin drew each region item and how to hide or reorder it (`provenance.ts` over `ui.contributions` and `web.regions`), and the in-page picker and panel that show it. The weight is the two views (`ui/inspector.ts`, `ui/inspect-panel.ts`); the provenance read is the only backend.                                                                                                                                             |
| `plugins/chat-discord`         | Discord REST and interactions, inbound transports (gateway, relay)            | The Discord half of chat-bridge's `ChatAdapter`: REST posting and slash-command interactions, and two inbound transports chosen by `chat-bridge.transport` (a Gateway socket, or the Cloudflare relay Worker). The second transport is configuration of the same adapter, already behind one switch, and no other platform lives here.                                                                                                    |
| `plugins/disk`                 | workspace and cache cost measurement, preview-first reclaim, low-space notice | One face, measured once: the walk and its store say what a thread workspace and a cache cost, the reclaim acts on that measurement through a preview a person confirms, and the low-space notice is the same read on a timer. The Storage and Leftovers views draw those results and own no lifecycle of their own, so a second implementation replaces the measurement or the reclaim behind the operations, not a part of this package. |

### What to do next

1. Cut in ranking order, one split per revision, and only where the row says a second adapter exists: the interface is
   extracted around the two implementations that already live in the package, then the default one may stay in place.
2. A split that lands updates its row in `god-plugins.allow.json` (one concern fewer, the seam now a plugin of its own) and
   its line here in the same push; a plugin the split takes under both thresholds loses its row, and the check fails on a
   row that names one. A plugin that grows past a threshold without a row fails until it has one.
3. The interface goes in the plugin's `contracts` subpath so a third-party plugin can implement it, as `@notrecode/models`
   does per provider and `@notrecode/compute` does per machine: the seam a split creates is the seam a contribution fills.

## Test fan-in (G15)

G15 (`tooling/fan-in/`, judged by `node tooling/composition/guards.ts fan-in` and `tooling/composition/test/fan-in.test.ts`)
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
