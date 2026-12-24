# Kernel and plugins

## Everything is a plugin (`MUST`, T:2044)

Every application capability is a replaceable plugin: agent loop, sessions, memory, multiplayer, durability, storage, VCS isolation, scheduling, remote execution, networking, security policy, model providers, automations, CLI, TUI, web frontend (T:2046: durability, multiplayer, VCS isolation, the Foldkit frontend "and even maybe the CLI"). First-party plugins use the same public API as third-party ones. Plugins contribute operation contracts, contributions (see [01-operations.md](01-operations.md)), triggers, conditions, policies, UI and integrations.

Plugin-level rules (assistant proposal T:2136, `PREFERRED`):

1. A feature introduces no mandatory infrastructure merely by being installed.
2. Losing an optional plugin degrades gracefully; unrelated features keep working.
3. Plugins depend on contracts, never on another plugin's internals.
4. A plugin lockfile reproduces an exact composition on another machine.

Lesson from dshfiles: 28 plugins vendor native source to change behavior (`fork-policy.json`). Seams must be fine enough that forking is never the extension mechanism.

## Minimal kernel

Test (T:2132): remove every application plugin and what remains is a generic composition runtime that does not know what an agent is.

One known exception, in wording only: the kernel's recovery text (`packages/kernel/src/hints.ts`) names a few operation ids a plugin defines (`runs.approve`, `approvals.setMode`, `tools.list`, `plugins.list`, `plugins.enable`) as the next step after a refusal. The kernel imports none of those plugins and dispatches nothing to them; with them removed the hint names an operation that is not there. Moving that text behind a contribution the plugins fill is open.

Kernel candidates (`OPEN`, to be justified by the architecture agent):

1. Contract registry (operation definitions, Schema-typed, versioned).
2. Plugin graph: dependency resolution, scopes, lifecycle, generations.
3. Operation resolution and invocation (plan compiler, explain).
4. Scope chain and participant context carried on every call.
5. Bootstrap loader for the first plugins.

Everything else — discovery, further loaders, config formats, HMR strategies, storage — is a plugin where bootstrap allows. The bootstrap loader itself cannot be replaced at runtime; say so rather than pretend.

Cordis ideas worth keeping (T:1215–1240): plugin fibers/effect scopes, reactive service injection, isolation namespaces. Known Cordis gaps to fix: no ordering beyond `prepend`, untyped dispatch, teardown-before-replace reload (see [sources/research-hook-composition.md](sources/research-hook-composition.md)). Mapping of Cordis concepts to Effect: T:645–667.

## Plugin execution modes (`PREFERRED`)

One contract, several placements (T:785–792): `inline` (same fiber), `worker` (thread), `process`, `wasm`, `remote`. A plugin manifest declares runtime, reload strategy, durability needs, resources, placement and requested capabilities (sketch T:796–819, T:1244–1273). No mandatory process or container per plugin (T:1968). **Status:** `inline`, `process` (isolated `node --permission` children, and stdio plugins through [language-host](../packages/language-host/README.md)) `wasm` (Extism, main thread or worker) and Lua scripts (wasmoon, `packages/language-host/src/lua.ts`) are implemented; `worker` (a thread for TypeScript plugins) and `remote` have no loader. The manifest exists (`packages/runtime/src/manifest.ts`, installed with `plugins.install`).

## Dynamic lifecycle and generation HMR (`MUST`)

Atomic, generation-based reload (T:829–869), make-before-break:

1. Detect change.
2. Build generation N+1 in a fresh scope.
3. Validate: dependency resolution, operation resolution errors, conformance smoke checks.
4. Atomically swap.
5. Drain N: in-flight unary calls finish on their captured plan; subscriptions `keep` or `restart`; durable runs keep their pinned plan, guards re-evaluated live. N's own repeating background work stops when N+1 is live, because a pinned run can hold N open for hours: a setup repeats a pass with `repeatWhileCurrent` (`DECIDED`, 2026-12-24); orchestrator's decision, the owner may veto). A pass that started always finishes: only the wait between two passes ends early, so a delete or a send is never cut in the middle, which closing a background scope would do. The tree rule `setup-loops` refuses any other endless loop in a plugin's server code unless `tooling/tree-rules/setup-loop-verdict.ts` lists it with why it must go on.
6. Dispose N. If N+1 fails, N stays live.

A plugin whose setup fails is excluded with a diagnostic; the rest of the generation commits. Ordering is declarative, so reloading one plugin never re-runs or reorders others (unlike opencode's prefix teardown).

HMR is a `MUST` for both frontend and server plugin code (user, 2026-11-23): a change must apply without losing UI state, dropping connections or interrupting runs. HMR must just work; when a version really misbehaves, recovery is automatic or one call away (user, 2026-11-23): every plugin version is kept by content hash, a version that throws defects during a probation window is reverted to the last good one, and `plugins.history` / `plugins.revert` restore any earlier version, also after a restart (`MUST`; proven in [`packages/plugin-host`](../packages/plugin-host/README.md)). Local plugin HMR target: < 500 ms ([03-harness.md](03-harness.md#performance-budgets)).

## Languages

| Path                     | Status                               | Notes                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Effect-native TypeScript | `DECIDED`                            | Expose Effect directly — "that will force everyone to use and make better software" (T:2479). Pin Effect 4.x.                                                                                                                                                                                                          |
| Promise API              | `OPEN`                               | Fallback only, "IF we make it (keep in mind)".                                                                                                                                                                                                                                                                         |
| WASM                     | `PREFERRED` (T:2054 "could be nice") | Evaluate the Component Model/WIT and Extism before inventing an ABI. WASM does not automatically mean "any language works": each needs a toolchain to the ABI. **Implemented with Extism** (no WASI; JSON hello and payloads; grant-checked `notrecode_invoke`): [language-host](../packages/language-host/README.md). |
| Lua                      | `PREFERRED`                          | Lightweight scripts and hooks. **Implemented with wasmoon** (no `io`/`os`/`package`/`debug`, memory and CPU caps): [language-host](../packages/language-host/README.md).                                                                                                                                               |
| Language-neutral remote  | `MUST`                               | Contracts are Effect Schema, so they serialize to any process, machine or language.                                                                                                                                                                                                                                    |
| State machines           | `DECIDED`                            | XState v6 (beta accepted) for lifecycles and actors on server and client; Effect owns effects, resources and concurrency.                                                                                                                                                                                              |
| CLI packaging            | `CANDIDATE`                          | Measure Node + bundle + compile cache, Bun compile, scriptc, Porffor and Perry; keep what meets the startup budget with Effect intact.                                                                                                                                                                                 |
| Go / Rust                | `PREFERRED` constraint               | Only for measured bottlenecks (Rust via napi, optional Go worker daemon). Runtime: Node first, Bun benchmarked.                                                                                                                                                                                                        |

## Compatibility (`DECIDED`)

1. Best-effort DSH/Cordis compatibility, conformance tests, and a migration skill for what does not work directly (T:2056). Ours need not be 100 % equivalent (T:1111).
2. Mechanism `DECIDED` (user, 2026-11-25): an adapter that embeds real Cordis where needed, built as [plugins/dsh-compat](../plugins/dsh-compat/README.md). Frontend `CANDIDATE`: React compatibility islands for existing DSH UI plugins (T:254–262). Long term the DSH plugins that matter are also ported as native notrecode plugins (`PREFERRED`, user 2026-11-25); compat stays as the on-ramp for the rest. Ranking and progress: [22-dsh-ports.md](22-dsh-ports.md) (first batch: policies, references, agent-plan).
3. Other ecosystems `CANDIDATE`: opencode plugins, MCP, ACP.
4. Never compromise the kernel to imitate every legacy semantic.

## Frontend

1. Effect UI (`DECIDED`, user 2026-11-26; replaced Foldkit, which left the repository on 2026-11-30, see [30-effect-ui.md](30-effect-ui.md)). The frontend is a plugin. Views and UI contributions are Effect UI components (a `Module` body answers `{ component, events }`; one plugin UI API version).
2. DSH frontend reuse (`PREFERRED`, T:943–999): selectively vendor with pinned upstream commit, provenance, patch series and a sync command; keep framework runtime singletons (Cordis, React for islands) as dependencies to preserve runtime identity. Per-package table T:210–224.
3. Desktop: PWA first, optional system WebView, no Electron (`PREFERRED`).

## Code organization (`OPEN`)

Left to the implementation agent after the audit (T:2475). Group by plugin/capability, colocate contracts, implementation and tests. No `interfaces/` silo (the user objected to that folder in the assistant's proposed tree, T:2220–2268). DDD/hexagonal only where a boundary justifies it.
