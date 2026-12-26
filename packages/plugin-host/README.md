# @notrecode/plugin-host

Hot plugin loading for the kernel, with a safety net: every version is kept by content hash, a changed plugin that throws defects during probation is reverted on its own, and any earlier version can be served again, also after a restart. Replaces the retired `poc/hmr` spike; its claims live in this package's tests.

## What it provides

1. `makePluginHost(options)` watches several directories (`sources`, for example the installation's and the project's). Each `*.plugin.ts` file is one plugin module: its default export is a `definePlugin(...)` plugin, and an optional `check` export is an Effect run before the swap. `sourceTrust` gates a source: while it answers `false` (or fails), that directory is not read, hashed, watched or created; nothing about it loads.
2. Operations, contributed by the host's own `plugin-host` plugin, so agents, the CLI and the UI all get them:

   | Operation          | Kind         | What it does                                                                                                                                                                                                                                                                        |
   | ------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `plugins.history`  | query        | Every load attempt, with its status (`active`, `good`, `rejected`, `reverted`), reason, file hashes and refused contents.                                                                                                                                                           |
   | `plugins.revert`   | mutation     | `{ to, restoreFiles }` (both required). Serves an earlier entry again. Returns `Reverted` or `Kept`; fails with `RevertUnavailable` (unknown entry, not in memory and `restoreFiles: false` without `imports: 'closure'`, or a version recorded before its helper files were kept). |
   | `plugins.forget`   | mutation     | `{}`. Drops every entry that never served (status `rejected`) and the blobs only those used: a version a failed load left behind is not something anyone can revert to, and kept it keeps `doctor` red. Returns `{ forgotten, kept }`.                                              |
   | `plugins.outcomes` | subscription | `{ seq, outcome }` for every `Reloaded` / `Unchanged` / `Kept` / `Reverted`. Restarts on each generation and replays the recent ones: deduplicate by `seq`.                                                                                                                         |

3. The host handle: `reload` (load the files as they are now; never fails, a bad version is `Kept`), `watch` (reload on every change of a trusted source until interrupted), `refreshSources` (re-evaluate `sourceTrust` and reload, so a newly trusted source loads and a revoked one drops without recreating the host), `setSources` (replace the candidate list the runtime offers; pair it with `refreshSources`), `reconfigure({ base?, sources? })` (replace the base plugins and/or the candidate sources and serve the result in one swap: a file change loads like `reload`; with the same files the generation is rebuilt on the new base, strictly; a rejected result restores the previous base and sources and is `Kept` — how the plugin manager enables, disables and configures plugins live), `sources` (the trusted sources served now), `subscribe` (scoped, lossless outcome subscription; subscribe before acting), `history`, `defects` (count per `pluginId@version`).
4. Schemas: `ReloadOutcome` (`Reloaded` with the kernel's `GenerationInfo.changes` and the imported file keys, `Unchanged`, `Kept` with a reason, `Reverted`), `PluginEvent`, `HistoryEntry`, `EntryStatus`, and the `RevertUnavailable` error.

## Use

```ts
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { makePluginHost } from '@notrecode/plugin-host'
import { Effect, Layer } from 'effect'
import * as Digest from 'effect/crypto/Digest'

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([basePlugin])
  const host = yield* makePluginHost({
    kernel,
    base: [basePlugin],
    sources: [
      { name: 'installation', directory: '/home/me/.notrecode/plugins' },
      { name: 'project', directory: '/work/app/.notrecode/plugins' },
    ],
    // Wire this to the runtime's trust.status: the project source loads only after a human granted trust.
    sourceTrust: source => (source.name === 'project' ? Effect.succeed(false) : Effect.succeed(true)),
    historyDirectory: '/home/me/.notrecode/plugin-history',
    probation: { window: '2 minutes', maxDefects: 3 },
  })
  yield* host.reload
  yield* Effect.forkScoped(host.watch)
  // Later, after `trust.grant`: serve and watch the newly trusted project source in this same host.
  yield* host.refreshSources
})

Effect.runFork(Effect.scoped(program).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, Digest.layerWebCrypto))))
```

A plugin file:

```ts
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import { greet } from '../contracts.ts'

/** Optional: runs before the swap; a failure keeps the previous version serving. */
export const check = Effect.void

export default definePlugin({
  id: 'greeter',
  version: '1.0.0',
  setup: Effect.succeed([contribute(greet).impl({ name: 'custom', run: input => Effect.succeed(`hi ${input.name}`) })]),
})
```

## Design decisions

1. **Content-addressed history.** Each file content is stored once as `blobs/<sha256>`; each load attempt is an entry in `history.json` keyed by file (`<source>/<file name>` → hash), written with a temp file and a rename. One history covers all sources. Every history write happens under the host's reload lock.
2. **Plan identity follows content.** A loaded plugin's version is `<declared>+<hash12>`, so an edit that keeps the declared version still shows in `GenerationInfo.changes`, and a pin taken before the edit fails with `PlanDrift` once its generation is released.
3. **Per-file reload.** Modules are cached by `<file key>@<hash>`: a reload imports only files whose content is new to this process and reuses every other module (same instance, same module state). Each import uses a fresh URL; after importing, the file is hashed again, and a module is never cached under content it did not come from (`changed while loading` is `Kept`, and the next file event loads it). `imports: 'closure'` loads through Vite instead, found on first need (`loadVite`: next to this module, else in the checkout the bundle lies in); without one the host loads as `'file'` does and says why in `importsFallback`. Vite runs with `configFile: false`, so no `vite.config` beside a plugin takes part.
4. **Make-before-break, always.** Import, `check` (default timeout 10 s), duplicate-id check, then `kernel.reload`. The kernel commits a generation without a plugin whose setup failed; the host treats that as a failure and swaps back to the previous plugin set, so an edit never silently drops a plugin. Two files declaring the same plugin id are `Kept`; there is no precedence between sources.
5. **Per-plugin defect attribution.** Each hot plugin's contributions are wrapped (`admit` guard, `prepare`/`finalize` map, `around` wrap, `impl` run, `observe` tap), counting `Cause.hasDies` defects keyed by `id@version`. A defect travels outwards through every contribution, so it is claimed once, by the innermost one it passes; the `next`/`previous` a contribution forwards to is marked foreign, so a decorator is never blamed for a defect thrown by the impl it wraps, even an unmetered base impl. Typed failures never count.
6. **Probation is per plugin and event-driven.** Only plugins whose file changed in a reload are on probation (one fiber per plugin id in a `FiberMap`; a newer edit replaces it). The fiber wakes on a defect-count change or when the window closes, never polls. A condemned plugin alone goes back to the version it replaced (a newly added one is removed); plugins changed in the same reload keep their new version. The first load of a process is its baseline and is not on probation.
7. **Refused contents instead of reverted manifests.** A condemned version, and the on-disk edits a `plugins.revert { restoreFiles: false }` reverted away from, are recorded as `refused` on the entry they left. A reload keeps serving the current version of a file whose disk content is refused (reported as `Kept` until the file changes); `plugins.revert` can still serve it on purpose. Refusals survive restarts. A process that starts on refused files serves the version the last one did, from the history; one that does not load again stays out alone, with a warning. With `imports: 'file'` its text lies beside the plugin file, under a hidden name, while it is imported.
8. **Revert.** A version whose modules are in memory, or whose files on disk still match, reverts without touching disk. An entry that records no plugin file — the first boot of a fresh installation, which history lists with every other entry — is refused instead of served: restoring it would delete every plugin file the installation has, so the refusal names `plugins.history` and `plugins.remove` rather than writing that. Otherwise `restoreFiles: true` is required. Restoring is transactional: the current files are snapshotted, the target files written, and if import, `check`, setup or the generation fails, the previous files are written back and the outcome is `Kept`, so a directory never holds a version that did not load. Every failed attempt is a `rejected` entry. Under `imports: 'closure'` a version is its file and every helper it imports: the history keeps each helper's content once plus one list per import graph (nothing for a plugin without helpers), a version not on disk is imported from those blobs through a module graph of its own, and `restoreFiles: true` writes the helpers back too ([guide](../../docs/guide/hot-reload.md#multi-file-local-plugins), `test/shared-helper.test.ts`).
9. **A restart on the same files keeps its entry.** The first load of a process reuses the entry the previous process
   left `active` when the manifest is the same (one-shot CLI commands load plugins on every start), and settles it as
   `good` when the files changed, so exactly one entry is `active`.
10. **History reads take the reload lock,** so a caller never sees a swap whose entry is not written yet (a race found in the retired spike).
11. **The recovery operations stay reachable:** if the first load of a process fails, the host still swaps in its own plugin so `plugins.history` and `plugins.revert` work.
12. **Sources are trust-gated, fail closed.** `sourceTrust` is consulted before the history is created, before every reload and before a watcher starts; a rejection (or a failure) drops the source from the history's file list, so it is never read, hashed, watched or created. `setSources` replaces the candidates without I/O and `refreshSources` applies the trusted subset, then reloads; `watch` switches on a `SubscriptionRef` of active sources, so a newly trusted source gets its own `fs.watch` stream and a revoked one stops being watched — how a `trust.grant` in the runtime takes effect without a restart. A source that stops being trusted stops serving: its plugins leave the generation and a revert to an entry that needs its files is refused.
13. **`@notrecode/plugin-host/contracts`** exports the `plugins.history` / `plugins.revert` / `plugins.outcomes` contracts and `HistoryEntry` without the host itself; the web's Plugins panel imports it.
14. **Loaders for data-only plugin files.** `PluginHostOptions.loaders` (`ModuleLoader { export, load }`): a file exporting `loader.export` is turned into a plugin by that loader, then version-stamped with the file hash and defect-metered like every hot plugin, so it gets history, revert and probation. `@notrecode/language-host` registers `polyglot` (plugins in Python, Go, WASM, Lua…); the host itself knows no language. `Codec` (the JSON form values cross in) is exported for such loaders.

## Isolation: two trust tiers (gap P-1)

Why: a plugin manifest declared permissions and nothing enforced them; every installed plugin ran in-process with full access. Threat model (what this stops and what it does not, network included): [plans/08-security.md](../../plans/08-security.md) floor item 7.

1. **Tiers.** Base plugins (built-ins), user-authored `*.plugin.ts` files in trusted sources and installed plugins the user granted `trusted` run in-process. Every other installed plugin runs **isolated**: one `node --permission` child per plugin version, started by the proxy plugin's setup, kept by every later generation that holds the same version and stopped when the last of them closes. A generation starts a new child instead when the plugin's content, grant or settings changed, when the child crashed, and when its setup asked the host for a secret or an operation (the answer may have changed). State an isolated plugin keeps in memory therefore survives a reload of another plugin.
2. **How the host tells them apart.** The plugin manager writes each installed plugin's shim. A trusted shim re-exports the entry (in-process, as before). An isolated shim holds no plugin code: it exports `isolated = { id, version, entry, grant }` with the resolved grant. Importing it is harmless, and because the grant is part of the shim's content, a grant change is a new plugin version with history and revert.
3. **The bridge.** JSON lines on the child's stdin/stdout, every frame a Schema (`src/isolation/protocol.ts`), like the codemode sandbox. The child imports the entry, runs `setup` and answers `ready` with its operations and contribution metadata (name, phase, band, before/after, strength, overrides, scope, match). The host registers a proxy contribution for each; `admit`/`prepare`/`around`/`impl`/`finalize`/`observe` run in the child. `around`'s `next` and `impl`'s `previous` call back into the host.
4. **Capability-scoped kernel.** The child gets a `Kernel` whose `invoke` asks the host; the host refuses an operation the grant does not list with `OperationDenied` (hint: add it to `access.operations` in `notrecode.plugin.json`, then grant `operation:<id>`). `Secrets.resolve` works only for granted aliases, resolved host-side. `PluginControl.settingsOf` answers the plugin's own config only.
5. **Timeouts and attribution.** Every remote call has a timeout; a timeout, a crash or an undecodable reply is a defect of the plugin's owner (`id@version`), counted by the defect meter, so probation reverts it like an in-process defect. A crashed child fails its own calls; the kernel and the other plugins keep serving.
6. **Values.** Values cross in the operation's JSON-encoded form. The host encodes with the operation's codecs; the child decodes with the definitions it knows (its plugin's `operations`, plus an optional `contracts` export), and passes JSON through otherwise.
7. **What the child may read.** The runtime roots (by default the installation root holding `effect`, so the plugin can import the kernel and Effect; `isolation.runtimeRoots` narrows it), the plugin's content directory and its granted paths, all resolved to real paths (Node checks real paths; macOS temp directories sit behind `/var -> /private/var`). Writable paths are readable too. The child starts with an empty environment and a heap cap (`maxMemoryMb`, default 512). A symlink **inside** a granted path whose target is outside is followed: Node's permission model is a seatbelt, not a boundary against code that creates the link (probed by `test/isolation.system.test.ts`, plans/17 PI3).
8. **Why not `effect/rpc`.** Both sides call each other in the middle of one call (`next`, `invoke`, secrets, settings while a host call waits), and the codemode sandbox already speaks Schema-framed JSON lines; a hand-built protocol of four frames each way stays smaller than two RPC groups over one pipe.
9. **Stopping a child never holds a reload.** The kernel closes the previous generation inline in a swap; each child and its fibers live in their own scope, closed in the background when the generation closes (SIGTERM, up to a second, SIGKILL). A child whose host died exits too: its stdin ends.
10. **Wiring.** `PluginHostOptions.isolation`: `resolveSecret` and `settingsOf` (the runtime passes `Secrets.resolve` and the installed plugin's config), `callTimeout` (30 s), `readyTimeout` (15 s), `nodePath`, `runtimeRoots`, `maxMemoryMb`, `network`. A host without a `ChildProcessSpawner` refuses isolated shims with a load failure.
11. **Conditional contributions.** `whenLoaded` and `contributeEach` (what `exposeTools` and `contributeUi` return in first-party plugins) cannot cross the bridge as closures. The child runs each `select` against the operations it knows (its own and its `contracts` export) and declares one contribution per match, marked `conditional`; the host wraps that proxy in the kernel's `whenLoaded`, so the generation expands it and skips it when the target operation (mcp's `tools.exposed`, the layout's `ui.contributions`) is not loaded. An each that matches nothing the plugin knows fails the load with a hint to export its target in `contracts`. A cross-cutting `contributeEach` over operations of plugins the child does not know is therefore narrowed to the declared ones. Test: `test/isolation-conditional.system.test.ts` (both appear with their target loaded; the plugin still loads without it; both fail when the child refuses each-contributions).
12. **Network.** Node 24's permission model has no network switch, so a child whose grant lacks `net` runs under an OS command prefix that denies it: `denyNetworkWrapper` from `@notrecode/host` (shared with whoever needs it; codemode's `wrapper` option takes the same prefix), `/usr/bin/sandbox-exec -p '(version 1)(allow default)(deny network*)'` on macOS (a connect fails with `EPERM`; stdio pipes are inherited, so the bridge still works) and `unshare --user --map-root-user --net` on Linux (a new network namespace with a downed loopback). Granted `net`, the child runs unwrapped. It is **all-or-nothing**: neither tool can allow a list of host names (Seatbelt filters by IP and port, a namespace has no route out), and the manifest's `net` is a boolean. **Fails closed:** with no wrapper on this machine (another platform, a missing binary, a configured `denyWrapper` that does not exist) such a plugin is refused at load (`Kept`, reason and hint naming `--grant net`, `plugins.isolationNetwork.denyWrapper` and `allowUnenforced`). `isolation.network.denyWrapper` replaces the prefix; `isolation.network.allowUnenforced: true` runs them with the network anyway, logging a warning per child. The runtime reads both from the installation-only config key `plugins.isolationNetwork` (restart to apply). Linux's `unshare` is probed before it is trusted (`unshare … true`): where unprivileged user namespaces are restricted (Ubuntu 23.10+ AppArmor, the GitHub Actions runner) it exists and cannot run, so the host reports no wrapper with that reason instead of failing every child. Tests that must state that host's verdict set `NOTRECODE_TEST_NETWORK_SANDBOX=refused`, read where no `denyWrapper` is configured: the CI unit and system jobs set it only when `unshare --user --map-root-user --net true` fails there, so a laptop and Linux keep the real sandbox while the runner's verdict stays explicit.

### Bridge overhead

`node packages/plugin-host/bench/bridge.ts 2000` on an Apple M4 (Node 24.11.1), 2026-11-24:

| Call                                                       | µs per call |
| ---------------------------------------------------------- | ----------- |
| in-process base impl (`demo.born`)                         | 1           |
| isolated impl, one round trip (`bench.ping`)               | 122         |
| isolated impl + host `previous`, two round trips           | 190         |
| isolated impl reading a (denied) file                      | 162         |
| generation with one isolated plugin (spawn, import, setup) | 532 ms      |

About 0.1 ms per crossing: fine for tools and guards an agent calls a few times per turn, too much for a hot per-token path; a plugin on such a path is a candidate for `trusted`. A reload that leaves the plugin alone keeps its child.

`node packages/plugin-host/bench/bridge.ts 300` on an AMD Ryzen 7 5800X (Node 24.22.3), 2026-12-22, load average 56–63 on 16
threads, three interleaved pairs of 15 reloads that change only another plugin, one isolated plugin loaded:

| Reload of another plugin              | Median per run | Range        |
| ------------------------------------- | -------------- | ------------ |
| a child started per generation before | 1 040–1 228 ms | 737–2 041 ms |
| the child kept                        | 2.7–5.7 ms     | 1.3–50 ms    |

#### Rerun on the fleet's Linux box (plans/17 PI2)

The same command, seven runs on 2026-11-29 15:52–15:53 CET, on `AMD Ryzen 5 2600` (6 cores / 12 threads), Linux
6.18.65-1-cachyos-lts, Node 24.21.0; load average 12.7–16.3 at the start of each run on those 12 threads (three other
agents were compiling and running tests on the same box), so these are upper bounds and the range is the honest part.
Median, range, and the ratio to the in-process floor of the same box:

| Call                                                       | µs per call | Range      | × in-process |
| ---------------------------------------------------------- | ----------- | ---------- | ------------ |
| in-process base impl (`demo.born`)                         | 10          | 7–17       | 1×           |
| isolated impl, one round trip (`bench.ping`)               | 776         | 626–922    | 78×          |
| isolated impl + host `previous`, two round trips           | 950         | 904–1 200  | 95×          |
| isolated impl reading a (denied) file                      | 802         | 645–931    | 80×          |
| generation with one isolated plugin (spawn, import, setup) | 688 ms      | 610–783 ms |              |

1. **The shape reproduces, the absolute values do not.** One crossing is 0.6–0.9 ms here against 0.12 ms on the M4, but
   this box's own in-process floor is 7–17 µs against 1 µs, and relative to that floor the bridge is _cheaper_ here
   (78× against 122×): a pipe wake-up on a box running two other agents' test suites pays contention the way an
   in-process call does not. The conclusion of the M4 table stands — a crossing is sub-millisecond, a second round trip
   adds less than one (1.2×, since the two calls share a frame) — and the rule to keep is the relative one: anything a
   plugin runs per token belongs in-process or `trusted`.
2. **A generation still costs about half a second to a second** (610–783 ms for spawn, import and setup of one child),
   unchanged in kind from the M4's 532 ms, so the cost to avoid was the restart on every generation,
   which a kept child no longer pays, not the per-call bridge.
3. **The seven runs' transcript and the 100-generation reload measurement** are reproduced by
   `verification/bench/reload-rss.ts` (plans/17 LH4).

### Isolation tests

`pnpm exec vitest run --project system packages/plugin-host/test/isolation.system.test.ts` (one shared child, 10 tests, plus one child each for net granted and `allowUnenforced`): an isolated impl serves and reaches the host's `previous`; an isolated `around` wraps the host impl; its own operations register; reading a file outside the grant fails; a symlink inside the granted directory reads the file outside it (the seatbelt probe, plans/17 PI3); an ungranted operation is `OperationDenied` naming `capabilities.access.operations`; a secret resolves only by granted alias; a hanging call times out as the plugin's defect while the child keeps serving; a crashing child (`process.exit(3)`) is charged to the plugin and the kernel keeps serving; a plugin not granted `net` gets `EPERM` connecting to a loopback server the test starts, a granted one connects, a missing wrapper refuses the load with the hint, and `allowUnenforced` connects without one. Mutation check: running every child unwrapped fails the denial test (`expected 'connected'`). Mutation checks: granting `/` for reads, allowing every operation, or every secret each fails exactly the matching test. The grant flow end to end (install refused without grant, `$data` resolution, update re-ask, `trusted`) is `plugins/plugin-manager/test/grants.system.test.ts`; the CLI prompt is `apps/cli/test/plugin-grants.test.ts`, the web dialog `apps/web/test/plugin-grants.system.test.ts`.

### Open

1. **Network denial is all-or-nothing and proven on macOS only.** No per-host allow list (see Isolation 12); the Linux `unshare` path has no test on this machine (plans/17 PI5).
2. **Streaming contributions** (`impl`/`around` of stream and subscription operations) are refused when an isolated plugin loads, with a hint to grant `trusted`; `Kernel.stream` from the child is not carried. `contributeEach` covers only the operations the child knows (Isolation 11).
3. **Foreign operation definitions.** The child decodes only the operations it knows; a contract with non-JSON types (dates, bigints) owned by another plugin reaches it in encoded form unless the plugin exports it in `contracts`.
4. **A kept child does not see a package replaced under it.** Its content directory is immutable, but a dependency reinstalled in the plugin's `node_modules` at the same plugin version is read by the next child, not the running one: disable and enable the plugin to start it again.
5. **Isolated plugins defining operations** register them host-side with JSON contracts (`Schema.Json`), so `notre` flags, MCP schemas and the palette see untyped input for them.

## Relation to the CLI's last known good build

This package is the plugin-level fallback: one hot plugin file goes back to its previous version while the process keeps
running. When the CLI build itself cannot start, nothing here can run; the process-level fallback is `notre lkg` /
`notre-lkg`, a pinned, health-gated CLI build that uses the same home and therefore the same plugin history. How the two
compose: [apps/cli/README.md](../../apps/cli/README.md#last-known-good-build).

## Tests

`pnpm exec vitest run packages/plugin-host`: the in-process tests. `test/reload-atomic.test.ts` holds that no generation without a failing plugin is ever published. The watcher test re-applies its edit until an outcome arrives (skipping `Unchanged`), because `fs.watch` gives no ready signal; its ticker fixture is a live subscription (one element plus a never-ending tail), since the kernel completes a restart subscription whose stream ends. Mutation checks done while porting: removing the history lock, the version stamp, the transactional write-back, the module cache, the foreign marking, the claim deduplication, or restricting probation to changed plugins each makes at least one test fail. `test/trust.test.ts` covers an untrusted source never loading or watching, a grant loading and watching it live, a revoke dropping it, and a failing trust predicate counting as untrusted.

`pnpm exec vitest run --project system packages/plugin-host` runs the files that spawn a child process: the isolation ones (`test/isolation-retained.system.test.ts` holds which reloads keep a child and which start a new one), and `test/generation-collect.system.test.ts`. That child is the only process with `--expose-gc`: it boots a kernel and this host, hot-swaps one trusted in-process plugin 50 times while both stay live, and asks a `FinalizationRegistry` what became of the token each setup allocated (`test/fixtures/generation-collect`). It reports 49 of the 50 collected and only the serving generation's token retained; a named mutation that keeps a retired generation in the kernel's `retained` map makes the same child report all 50 retained, so the test measures a holder rather than the collector.

## Open

1. **Node never unloads ES modules, so a trusted in-process plugin version cannot be unloaded: nothing else about a retired generation survives.** The module record and everything its module scope holds stay for the life of the process — that is the language's spec, not a holder in NOTREcode — which is also what makes an in-process revert free. What a generation allocates for itself is released when it drains: each setup's state, its contributions and their scopes. `test/generation-collect.system.test.ts` proves it up to that limit with the kernel and the host still serving: 50 swaps, 49 collected, the serving one kept. The host's plugin-object cache (`key@identity`) is not a generation holder, because it keeps each version's module-derived plugin object (which the module record already keeps) and never its contributions. Measured cost: 474 KiB retained per reload of a file with a 256 KiB payload (`packages/language-host/bench/reload-rss.ts ts`). Plugins outside the process do not have this cost: an isolated child and a polyglot process, WASM module or Lua VM belong to their generation's scope and are released when it drains (29–144 KiB per reload, an isolated child 72 KiB, history bookkeeping included; `packages/language-host/README.md`; re-measured over 100 generations, isolated 33–34 KiB; `test/isolation.system.test.ts` "a reloaded isolated plugin" sees the retired child exit). Unloading trusted in-process modules would need each generation's hot modules in a worker terminated when the generation retires; that changes how contributions are called and stays open.
2. **An edit that does not fix an already failing plugin applies.** A reload is refused only for a failure it causes (a plugin that serves now, or one the change turns on), so a plugin that was already failing stays out with its error in the diagnostics and does not block other changes.
3. **Attribution limits.** A defect thrown by an unmetered (base) contribution that is reached through `Kernel.invoke` from inside a hot contribution, rather than through `next`, is charged to the calling hot plugin. Defects in a stream after its first element are charged when the stream fails, not per element. Contribution ids on failures (a kernel change) would make attribution exact.
4. **Source precedence.** Two sources defining the same plugin id are rejected; an override rule (project shadows installation) is undecided.
5. **Probation passing is not recorded.** An entry is `good` once superseded without condemnation; a separate "survived probation" mark and outcome could be added if a UI needs it.
6. **History is bounded by `historyLimit`** (default 200 entries; runtime config `plugins.historyLimit`). A commit past it drops the oldest entries except the active one and every entry that refuses content (a condemned version stays refused), then removes the blobs no kept entry references (`test/history-retention.test.ts`). An entry dropped this way can no longer be reverted to.

How each surface (web, TUI, MCP, REPL, `notre serve`, the shared daemon) follows a new generation, and the TUI's code
swap under `notre tui --hot`: [docs/guide/hot-reload.md](../../docs/guide/hot-reload.md).
