# @notrecode/language-host

Plugins written in any language become regular notrecode plugins: their operations are typed from the JSON Schemas they
declare and exposed on every channel (agent tool, MCP, generated `notre` command, palette), their calls are validated by the
kernel, and they run confined to what the user granted. Three transports share one protocol document:

| Kind    | Runs as                                                                   | Kernel callbacks                                           | Confinement                                                                                                                                                   |
| ------- | ------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stdio` | a process speaking JSON lines (any language: Python, Go, Rust, …)         | `call` frame → `reply`, as the calling participant         | OS sandbox: macOS `sandbox-exec` (network, writes, forks); Linux bubblewrap (network, writes; forks unenforced), else unshare --net (network only); empty env |
| `wasm`  | an [Extism](https://extism.org) module (`@extism/extism`), no WASI        | `extism:host/user` `notrecode_invoke`, grant-checked       | none needed: the module sees no file, clock, env or socket; memory capped (`maxPages`)                                                                        |
| `lua`   | a script in [wasmoon](https://github.com/ceifa/wasmoon) (Lua 5.4 in WASM) | `notrecode.invoke(ctx, id, input)` (awaits in a coroutine) | no `io`, `os`, `package`, `debug`, `load`, `dofile`; memory cap; CPU time per call                                                                            |

Ported from `poc/interop` (stdio host, JSON Schema contracts, three validators); the frames and grant checks follow the
isolation bridge in `packages/plugin-host/src/isolation`.

## Protocol 1

The **hello** document (`src/protocol.ts` `Hello`) is the same for every kind: written as the first stdout line
(`{"t":"hello",…}`), output by the WASM `hello` export, or returned by the Lua script.

```json
{
  "protocol": 1,
  "plugin": { "id": "text-tools", "version": "1.0.0" },
  "operations": [
    {
      "id": "text.wordcount",
      "kind": "query",
      "description": "Counts the words and characters of a text.",
      "input": { "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] },
      "output": { "type": "object", "properties": { "words": { "type": "integer" } }, "required": ["words"] },
      "error": { "type": "object", "properties": { "_tag": { "enum": ["EmptyText"] }, "hint": { "type": "string" } } },
      "expose": { "title": "Count words", "readOnly": true }
    }
  ],
  "contributions": [{ "name": "count", "operation": "text.wordcount", "phase": "impl" }]
}
```

1. **Operations** are JSON Schema draft 2020-12 documents. The host rebuilds an Effect Schema from each
   (`SchemaRepresentation.fromJsonSchemaDocument`), so the kernel validates input before the plugin sees it and output
   before a caller does. `expose` is a tool (`title`, `readOnly`, `destructive`) or `{ "internal": "<reason>" }`; an
   operation without it is unclassified, which the conformance suite reports.
2. **Contributions** serve their own or any other plugin's operation: `admit`, `prepare`, `impl`, `finalize`, `observe`,
   with `band`, `before`, `after`, `strength`, `overrides`. The payload is the operation input (`admit`, `prepare`,
   `impl`), `{ input, output }` (`finalize`) or the observe event. `admit` answers a verdict (`{"_tag":"Allow"}`, …).
3. **Stdio frames.** Host → plugin: `invoke {id, contribution, payload, invocation}`, `reply {id, ok | error}`,
   `cancel {id}`. Plugin → host: `hello`, `result {id, value}`, `error {id, error}` (the operation's typed error, encoded),
   `fault {id, message, hint?}` (a bug, with a recovery hint), `call {id, run, operation, input}` (a kernel callback
   during invoke `run`), `log {level, message}`. EOF on stdin is the shutdown signal.
4. **WASM ABI.** Exports `hello` and one function per contribution, named like it: payload JSON in, result JSON out. An
   Extism error (`error_set`) of `{"error": …}` is a typed failure; any other text is a fault.
5. **Lua.** The script returns the hello table; each contribution holds `run = function(payload, ctx)`, returning the
   result or `nil, error`; `error(...)` is a fault. An empty table reaches the host as `{}`: when the contract rejects a
   value, the host retries with empty objects read as lists.

Values cross in the operation's canonical JSON form (`Schema.toCodecJson`, the same as `invokeEncoded`). A value the
contract rejects, a crash, a timeout or a fault is a **defect of the plugin** (`LanguagePluginFault` with a hint), which
the plugin host's defect meter charges to `id@version` like any hot plugin, so probation reverts it.

## Use

Installed plugins: a manifest with `kind` (`stdio`, `wasm` or `lua`; default `typescript`) and, for `stdio`, `command`:

```json
{ "id": "text-tools", "version": "1.0.0", "kind": "stdio", "entry": "text_tools.py", "command": ["python3", "text_tools.py"] }
```

`notre plugins install <dir> --grant …` writes a data-only shim (`export const polyglot = { id, version, kind, root, entry,
grant }`); the runtime passes `makeLanguageHost().loader` to the plugin host (`PluginHostOptions.loaders`), so the plugin
gets history, revert and probation. Without a grant it runs with nothing; `trusted` grants everything. In code:

```ts
const languages = yield * makeLanguageHost({ callTimeout: '30 seconds' })
const kernel = yield * makeKernel([languages.plugin({ id: 'lua-tags', version: '1.0.0', kind: 'lua', root, entry: ['tags.lua'], grant })])
```

`contractManifest(operations)` (ported from `poc/interop`, cheap subpath `@notrecode/language-host/manifest`) is the other direction: kernel operations as JSON Schema documents with a fingerprint (the compatibility key), what a plugin author reads to implement or call one; an entry fed back as a hello operation validates like its Effect Schema (`test/manifest.test.ts`). The runtime serves it as the exposed query **`operations.contracts`** (`{ ids? }`, all live operations by default, polyglot ones included), so it is an agent tool, an MCP tool, `notre operations contracts --ids …` ([recorded](../../apps/cli/artifacts/operations-contracts.txt)) and a client operation over the transport.

`describe(spec)` returns the plugin with its operations known up front (one transient start), for tools that read
`plugin.operations` before loading it (the conformance suite).

## Examples (`examples/`)

| Directory | Plugin                                                                                            | Operations                                                                    |
| --------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `python/` | `text-tools`, with the 150-line stdlib SDK `notrecode_plugin.py`                                  | `text.wordcount` (admit + impl + typed error), `text.greet` (kernel callback) |
| `go/`     | `hash-tools`, standard library only (`go build -o hash-tools .`)                                  | `hash.sha256`                                                                 |
| `wasm/`   | `wasm-text`, hand-written WebAssembly text (`text.wat` → `text.wasm` with `build.ts`, wabt in JS) | `text.shout`, `wasm.whoami` (callback)                                        |
| `lua/`    | `lua-tags`                                                                                        | `tags.normalize`, `tags.owner` (callback)                                     |

## Design decisions

1. **Adopt Extism and wasmoon** (plans/02 §Languages, the interop README's recommendation): bytes-in/bytes-out maps 1:1
   onto the JSON protocol, and both run on Node, Bun, workerd and browsers. Both load lazily (`import()` on the first
   WASM or Lua plugin), so a host that never runs one pays nothing at startup.
2. **One hello, three transports.** A plugin author writes the same document whatever the language; `bind.ts` builds
   the contributions once, transports only move JSON.
3. **Operations from JSON Schema, patterns not applied host-side.** A regular expression from plugin data could block
   the host's event loop; the plugin validates its own side. Exported schemas therefore lose `pattern`.
4. **WASM on the main thread by default.** 44 µs per call vs 308 µs in a worker (below). A kernel callback must answer
   synchronously there; an asynchronous one gets a reply naming `wasm.thread: "worker"`, where callbacks may wait.
   Calls to one module are serialized: Extism resets its memory per call.
5. **Stdio confinement fails closed on the network** (as isolated plugins do): a plugin not granted `net` runs only
   where the OS takes the network away — macOS, or on Linux bubblewrap (which also takes writes outside the grant) or
   `unshare --net` without it. Forks are enforced on macOS only, and a warning names what is not. `allowUnenforced` (from
   `plugins.isolationNetwork`) runs such a plugin on a host with no sandbox.
6. **Each generation owns its process or VM** in a scope closed in the background when the generation closes, so a
   reload is make-before-break and a retired plugin's memory is released (K14 for polyglot plugins, measured below).

## Measured (Apple M4, Node 24.11.1, Python 3.13.5, Go 1.27.3; load average 25–28, so treat as upper bounds)

`node packages/language-host/bench/per-call.ts 2000` (sequential `invokeEncoded`, 200-call warm-up):

| Call                                      | µs per call | second run (load 32) |
| ----------------------------------------- | ----------- | -------------------- |
| in-process TypeScript impl                | 17          | 7                    |
| stdio Python impl                         | 480         | 242                  |
| stdio Go impl                             | 152         | 100                  |
| WASM, main thread                         | 44          | 36                   |
| WASM, main thread + one kernel callback   | 75          | 76                   |
| Lua                                       | 173         | 128                  |
| Lua + one kernel callback                 | 279         | 127                  |
| WASM, worker thread                       | 308         | 209                  |
| WASM, worker thread + one kernel callback | 3 499       | 1 678                |

On an idle machine the interop PoC measured ~2 µs native and ~50–80 µs for Python stdio; the ratios above (WASM ≈ 3×
native, Go stdio ≈ 9×, Python stdio ≈ 28×) are the comparable part. Fine for tools, guards and hooks an agent calls a few
times per turn; a hot inner loop belongs in-process.

### Rerun on the fleet's Linux box (AMD Ryzen 7 3800X, 16 threads, WSL2 Linux 6.18.58.1, Node 24.22.3, Python 3.12.3; commit `4634eaf0`)

`node packages/language-host/bench/per-call.ts 2000`, three runs at load average 14.1, 14.5 and 14.9 (the box is shared
with other work, so this is **not** the idle machine plans/17 LH3 asks for: treat the numbers as upper bounds and the
dispersion as the honest part). Median of the three runs, the range across them, and the ratio to in-process:

| Call                                      | µs per call | Range        | × in-process |
| ----------------------------------------- | ----------- | ------------ | ------------ |
| in-process TypeScript impl                | 29          | 21–41        | 1×           |
| WASM, main thread                         | 142         | 89–237       | 5×           |
| WASM, main thread + one kernel callback   | 199         | 142–216      | 7×           |
| Lua                                       | 361         | 355–457      | 12×          |
| Lua + one kernel callback                 | 520         | 487–541      | 18×          |
| WASM, worker thread                       | 1 192       | 792–1 262    | 41×          |
| stdio Python impl                         | 1 341       | 1 009–1 389  | 46×          |
| WASM, worker thread + one kernel callback | 7 280       | 5 411–10 018 | 252×         |

1. **The ordering is what reproduces**: in-process ≪ WASM main thread < Lua < stdio Python ≈ WASM worker ≪ a WASM worker
   callback. The ratios are not portable — Python stdio is 28× on the M4 and 46× here, WASM 3× against 5× — because a
   syscall-bound path (stdio) and a thread wake-up (worker) pay for a loaded WSL2 box more than an in-process call does.
2. **A WASM worker callback is the one outlier** at 5.4–10.0 ms: an Atomics round trip per callback, on this box far
   worse than the M4's 1.7–3.5 ms, and the row to keep off a callback-heavy plugin (Open 5).
3. **No Go row**: the box has no `go` on `PATH` and no `GO_BINARY`, so plans/17 LH2 is unchanged by this run.

`node --expose-gc packages/language-host/bench/reload-rss.ts <kind> 100`: 100 reloads, each a new plugin version with a
256 KiB payload, heap + external memory after GC:

| Kind                | Retained per reload | Why                                                      |
| ------------------- | ------------------- | -------------------------------------------------------- |
| hot TypeScript file | 474 KiB             | Node never unloads an ES module (plugin-host Open 1)     |
| isolated TypeScript | 72 KiB (30 reloads) | Node child per plugin version, stopped on drain          |
| Lua                 | 144 KiB             | VM closed; wasmoon keeps part of each instance (open)    |
| stdio (Python)      | 42 KiB              | process stopped on drain; host keeps history bookkeeping |
| WASM                | 29 KiB              | module closed on drain                                   |

`test/loader.system.test.ts` proves the process of a retired generation is stopped after a reload; `packages/plugin-host/test/isolation.system.test.ts` ("a reloaded isolated plugin") proves the same for an isolated child. RSS over 30 reloads: isolated 181 → 115 MB, hot TypeScript file 181 → 218 MB.

## Tests

`pnpm exec vitest run packages/language-host` (unit: Lua 5, WASM 4) and `pnpm exec vitest run --project system
packages/language-host apps/cli/test/polyglot-plugins.system.test.ts`:

1. `lua.test.ts`: typed operations, empty-list repair, InvalidInput before Lua runs; callbacks granted vs `OperationDenied`
   with the grant hint; no `io`/`os`/`require`/`dofile`; a spinning handler is stopped by the call timeout and the
   plugin keeps serving; a bad script leaves the plugin out with its reason.
2. `wasm.test.ts`: `text.wasm` matches `text.wat`; typed + exposed operations; callback granted vs refused; worker mode
   waits on asynchronous callbacks.
3. `stdio.system.test.ts` (Python; Go when `GO_BINARY` or a usual install path has `go`): typed calls, typed error with
   hint, Python `admit` denial, contract violation as a defect, kernel callback, concurrent calls, **OS confinement**
   (granted write ok; write outside, connect to a loopback server and spawn denied), crash → defect, kernel keeps
   serving, reload starts a new process. Mutation check: an `(allow default)`-only profile fails the confinement test.
4. `loader.system.test.ts`: the plugin host loads stdio, WASM and Lua plugins from data-only `polyglot` files; a reload
   serves a new process and the retired one stops.
5. `conformance.system.test.ts`: `runConformance` passes on the Lua, WASM and Python examples. Mutation check: removing
   one `expose` fails `exposure-classified`.
6. `apps/cli/test/polyglot-plugins.system.test.ts`: `notre plugins install` of the three examples from their manifests,
   `notre ops run …` on each, the generated `notre tags normalize --tags …` command, and the typed error with its hint.
   Recorded output: `apps/cli/artifacts/polyglot-*.txt`.

## Open

1. **`around` and streaming** contributions are not carried (an `around`'s `next` would cross back mid-call; streams need
   notification frames). Isolated TypeScript plugins have the same limit.
2. **Secrets and settings** callbacks are not carried yet; the grant's `secrets` is recorded but no callback resolves one.
3. **Linux confinement** is bubblewrap: network and writes outside the grant; forks stay unenforced, and without a bwrap binary `unshare --net` takes the network only.
4. **Lua retains ~144 KiB per reload** (wasmoon); a long-lived host reloading a Lua plugin thousands of times would grow.
5. **WASM worker callbacks cost ~3.5 ms** (Atomics round trip per callback); keep callback-heavy WASM on the main thread.
6. **Go and other compiled examples** are built by the user (`go build`); the manifest points at the binary.
