# @notrecode/codemode

Code mode: instead of N separate tool calls, the model writes one short TypeScript program against a typed API of the operations it may call, and the program runs in a sandbox that calls back into the kernel. Every call is an ordinary operation call as the same participant, so guards, approvals, read receipts and usage attribution apply exactly as for a direct tool call. Off by default: an agent opts in per `toolMode`.

## Background

| Source                                                                                                                                                                                      | What it does                                                                                                                                                                                                                                                                                                                                                                   | What we took                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Cloudflare, "Code Mode"](https://blog.cloudflare.com/code-mode/) and the Agents SDK `@cloudflare/codemode` ([API](https://developers.cloudflare.com/agents/tools/codemode/api-reference/)) | Converts MCP/tool schemas to a TypeScript API; the model writes code that runs in a Worker isolate with no outbound network (`globalOutbound: null`) and reaches tools only through bindings. Results: `completed` / `paused` (approval) / `error`, with an execution log; an approved run resumes by **replay**: recorded calls return their result, the paused one executes. | The typed-API idea, one tool (`codemode.run`) plus on-demand types (`codemode.api`), the pause-on-approval and replay-journal design, "issue calls through the API only".                |
| [Anthropic, "Code execution with MCP"](https://www.anthropic.com/engineering/code-execution-with-mcp)                                                                                       | Present tools as code (one file per tool, one directory per server); the model loads only what it needs, filters data in the sandbox and logs only what it wants the model to see; warns that this needs a real sandbox, resource limits and monitoring.                                                                                                                       | One namespace per operation prefix, "return only what you need" in the prompt, bounded logs/results, the honest cost of sandboxing.                                                      |
| opencode `packages/codemode` (`~/.references/opencode`)                                                                                                                                     | A pure interpreter for a JavaScript subset (no isolation needed because only implemented features run), Effect Schema tools, `tool.before/after` hooks, `maxToolCalls`, `maxOutputBytes`, `timeoutMs`, a `toolCalls` log in every result.                                                                                                                                      | The result shape (`ok`, `value`, `logs`, `truncated`, `calls`), the limits, errors as catchable values. We chose real JavaScript in a process instead of an interpreter (see decisions). |
| t3code (`~/.references/t3code`)                                                                                                                                                             | No code mode of its own; it drives OpenCode, which has one.                                                                                                                                                                                                                                                                                                                    | —                                                                                                                                                                                        |

## What it provides

| Export                                           | What                                                                                                                                                                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `codemodePlugin(settings?, { nodePath? })`       | Plugin `codemode@0.1.0`: defines and implements `codemode.run` and `codemode.api`. Setup needs `SqlClient` (replay journal), `ChildProcessSpawner` and `Path`.                                               |
| `codemodeToolModePlugin(settings?)`              | Plugin `codemode-tool-mode`: the agent-loop integration, an `around` on `models.invoke` (band `outermost`, agent participants). Load it next to models and agent-loop.                                       |
| `CodemodeSettings`, `ToolMode`, `CodemodeLimits` | Config Schemas: `{ toolMode?, agents?: { [agentId]: 'tools' \| 'codemode' \| 'both' \| 'hybrid' }, limits?, wrapper?, prestart?, backend?: 'process' \| 'psychoscript' \| 'quickjs', journalRetentionMs? }`. |
| `codeRun`, `codeApi`, `codemodeOperations`       | Operation contracts (also `@notrecode/codemode/contracts`), with `CodeRunInput/Output`, `ProgramError`, `ProgramCall`, `CodeApiInput/Output`, `SandboxUnavailable`.                                          |
| `declarationsFor(operations)`                    | The TypeScript declarations of `api` for a set of operations (used by both operations and the prompt).                                                                                                       |
| `codemodePrompt(declarations)`                   | The system-prompt section the tool mode appends.                                                                                                                                                             |

### Operations

| Id             | Kind     | What                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codemode.run` | mutation | `{ code, timeoutMs? }` → `{ ok, value, error: { name, message, line, tag } \| null, logs, truncated, calls: [{ operationId, ok, replayed }] }`. Program failures (syntax, uncaught `OperationError`, `Timeout`, `OutputLimit`, `SandboxCrashed`) are results the model can read; `SandboxUnavailable` (node missing) is the typed error; a call that needs approval fails `codemode.run` with `ApprovalRequired`. |
| `codemode.api` | query    | `{ operations? }` → `{ declarations, operations, skipped }`: the `.d.ts` of the caller's API, so a prompt or a human can read it.                                                                                                                                                                                                                                                                                 |

## Use

```ts
import { codemodePlugin, codemodeToolModePlugin } from '@notrecode/codemode'

const settings = { agents: { coder: 'codemode' } } // others stay 'tools'
const plugins = [codemodePlugin(settings), codemodeToolModePlugin(settings)]

// agent-loop: give the agent codemode.run in its allowlist
agentLoopPlugin({
  agents: [{ id: 'coder', model: 'deepseek/deepseek-chat', tools: ['fs.read', 'fs.write', 'fs.edit', 'fs.glob', 'fs.grep', 'shell.run', 'codemode.run'] }],
})
```

The model then sees one tool, `codemode_run`, and a system-prompt section with the declarations of every other tool it was allowed:

```ts
declare namespace Operations {
  namespace fs {
    type ReadInput = { path: string; offset?: number; limit?: number }
    type ReadOutput = { path: string; content: string; startLine: number; endLine: number; totalLines: number; note: string | null }
    interface Api {
      /** Reads a text file as numbered lines … */
      read(input: ReadInput): Promise<ReadOutput>
    }
  }
}
declare const api: { readonly fs: Operations.fs.Api /* … */ }
```

and answers with a program body:

```ts
const files = await api.fs.glob({ pattern: 'orders/*.json' })
const reads = await Promise.all(files.paths.map(path => api.fs.read({ path })))
return reads.length
```

## Design decisions

1. **Typed API from operation schemas.** `declarationsFor` turns each operation's encoded input/output JSON Schema (`Schema.toJsonSchemaDocument`) into TypeScript: one namespace per id prefix (`fs.read` → `api.fs.read`), `$defs` as named aliases (recursion works), descriptions as JSDoc, non-identifier names quoted, reserved namespace names suffixed (`delete_`). Streams are skipped with a reason. A test compiles the output with tsrs and proves a misuse fails to compile.
2. **Real JavaScript in a separate process, not an interpreter.** opencode interprets a JS subset, which is safe by construction but means maintaining a language. We run the program in V8 with full JavaScript, isolated in layers: a fresh `node` process per program (`--permission` with read access to the runner file only, no writes, child processes, workers, addons or WASI; `--disallow-code-generation-from-strings`; `--max-old-space-size`; an empty environment), and inside it a fresh V8 context (`vm.createContext`, code generation off) holding only the JS built-ins plus `api`, `console` and `OperationError`, created from source inside the context. The only bridge is a string-only function: `{t:'call'}` lines on stdout, `{t:'reply'}` lines on stdin. TypeScript is stripped in the child (`stripTypeScriptTypes`), so untrusted source is never parsed by the host. `sandbox-runner.ts` is the repository's second `node:*` adapter (V8 contexts and type stripping have no Effect equivalent); nothing imports it, which a test checks.
3. **The parent is the boundary.** Every message from the child is decoded with Effect Schema, logs included: each `{t:'log'}` line is kept as it arrives, so a killed child's logs are not lost; a call outside the program's allowlist is refused (`NotAllowed`), the call count is capped (`CallLimit`), bytes from the child are capped (`OutputLimit`, kill), the wall time is capped (`Timeout`, kill via the scope), and the process is killed when `codemode.run` ends or is interrupted. A forged message can only do what `api` can.
4. **Same participant, same guards.** Calls go through `kernel.invokeEncoded` under the caller's `CurrentInvocation`: an agent's program runs as `agent:<id>` with `onBehalfOf`, scope and pin inherited. For agent participants the API is the agent's tools (`agent.tools` with `catalog: true`: offered, loaded and its deferred catalog; `agents.get` → `tools[].available` with an older agent-loop), never code mode itself. Only the offered tools are declared in the prompt (and by `codemode.api` without `operations`): declaring the whole `full` catalog would be ~89k tokens ([plugins/mcp](../mcp/README.md#tool-surface-what-a-clients-context-pays)). When the agent defers tools the prompt says to find the rest with `api.tools.search`, read them with `api.tools.describe` and call `api.<namespace>.<name>`, like Cloudflare's search + execute and pi's `inlineBudget`.
5. **Approvals park like a tool call, and resume by replay.** A call that returns `ApprovalRequired` stops the program, writes a journal (completed calls + the asking call) keyed by participant, correlation id (the turn's run id) and source, and fails `codemode.run` with `ApprovalRequired` (`reason` names the inner operation). agent-loop parks the turn exactly as for a direct tool call. After `runs.approve` the turn re-runs `codemode.run` under a grant for `codemode.run`; the runner sees the grant, answers recorded calls from the journal (matched by operation and exact input, each once, so `Promise.all` order does not matter) and runs the pending call under its own grant for that exact input, as the agent. The journal is deleted when the program completes and pruned after `journalRetentionMs`.
6. **Results are data.** Program errors, timeouts and limits are `ok: false` results with a name, message and program line, so the model can fix its program; uncaught operation errors carry the operation's own tag and hint (`FileNotFound: … Use …`).
7. **Tool modes are a contribution, not an agent-loop change.** `codemodeToolModePlugin` rewrites the `models.invoke` request of agent participants: `tools` drops `codemode_run`/`codemode_api`, `codemode` keeps only `codemode_run` and appends the declarations of the other offered tools, `both` keeps everything and appends them, `hybrid` keeps everything and appends only a short note (more than 5 independent reads or queries → one `codemode_run`; `fs_read` is `api.fs.read` with the same input; only reads and queries are batched, never edit files inside `codemode_run`) and the same two sentences on `codemode_run`'s description. Hybrid leaves the declarations out because they were what made code mode cost more in the evals, and each tool's schema in the request already is its `api` input. It is idempotent (a fallback re-entering `models.invoke` is not rewritten twice) and caches declarations per operation set and kernel generation. An agent without `codemode.run` in its allowlist is never changed.
8. **Off by default.** `toolMode` defaults to `tools`. Code mode spends a process per program and changes what the model sees; turn it on per agent after the evals (`verification/evals/`) show it pays off for that model. `searchInside` (also off) sends only the names of the offered tools, and the program finds the rest with `search`: [comparison.md](comparison.md) has the numbers and why it stays off.
9. **A pre-started child, still one program per process.** `codemode.prestart` keeps one sandbox child started and idle, so the next program skips the process start: cold launches are all Node's boot ([verification/bench/codemode-spawn](../../verification/bench/codemode-spawn/README.md)). The warm child is claimed by exactly one program and never reused; a replacement starts in the background, so programs stay as isolated as with a cold spawn (this is what Open 4 below objected to, and what this does not do). The slot lives in the plugin's setup scope: unloading, reloading or disposing the plugin kills an unclaimed child, and a SIGKILL of the parent closes the child's stdin, which exits it (the runner's `spawn-ready` row relies on that). A dead idle child is skipped and the program spawns cold, with no retry loop. The setting is off by default: the bench below shows a program starting ≈10× faster (≈100–125 ms saved) for one idle process of ≈35–41 MB, but the eval of real tasks below shows no gain in passes, cost or time at the turn level, where a turn takes 30–160 s; `verification/bench/codemode-prestart/README.md` owns the numbers, not a test. The `sandbox run` span carries `codemode.prestarted`, and each refill is a `sandbox prestart` span (pid only), so `notre traces` shows what a program used. A pool larger than one, or speculative pre-starting, is deferred ([plans/31](../../plans/31-deferred.md)).
10. **Three backends, one contract.** `codemode.backend` picks what runs a program inside the sandbox child: `process` (the default: a fresh V8 context, TypeScript types stripped) or `psychoscript` ([anomalyco/psychoscript](https://github.com/anomalyco/psychoscript), MIT, pinned exact), a confined interpreter that reaches nothing but the host functions it is given. psychoscript runs **inside the same `node --permission` child**, never in the server process: the child gets read access to the psychoscript and acorn packages as well as its runner, imports the interpreter when it starts (so a pre-started child has paid for it), and keeps the heap cap and the process boundary. The program sees the same `api`, `console` and `OperationError`: a prelude written in the interpreter's own JavaScript builds them over two host functions (`__call`, `__log`) on the same `{t:'call'}`/`{t:'log'}`/`{t:'done'}` lines, so `sandbox.ts`, the allowlist, call cap, journal, limits and approvals are one implementation for both. The model writes plain JavaScript on this backend (the tool-mode prompt says so; the declarations stay TypeScript as a reference); a type annotation is a `SyntaxError` with its line. Each run is a fresh interpreter in a fresh child, so no state carries between programs. The child imports psychoscript and runs one throwaway program at start, so the backend is meant to run with `codemode.prestart` on: a pre-started program then takes ≈20–29 ms against ≈350–850 ms cold on a loaded M4 ([verification/bench/codemode-prestart](../../verification/bench/codemode-prestart/README.md)). Network: psychoscript has none to reach; `wrapper` still applies to the child as configured, and nothing is refused by default.

11. **QuickJS, a third backend.** `codemode.backend: quickjs` runs the program in QuickJS compiled to WebAssembly ([quickjs-emscripten](https://github.com/justjake/quickjs-emscripten), MIT, `quickjs-emscripten-core` and the `@jitl/quickjs-wasmfile-release-sync` variant, pinned exact; no native build), inside the same `node --permission` child with read access to those packages only. It shares psychoscript's prelude, envelope and line mapping in `sandbox-runner.ts`, so the outcome contract is one implementation; only JSON strings cross between QuickJS and the child (`__callJson`, `__logLine`). It takes TypeScript like `process` (types stripped in the child first, lines kept). Its WebAssembly heap is capped at `maxMemoryMb`. Two differences from psychoscript: Emscripten reads `process` to find its `.wasm`, so the child loads QuickJS before it deletes the host globals (the program runs inside WebAssembly and reaches none of them), and QuickJS needs its eval intrinsic to compile the program, so the prelude replaces `eval`, `Function` and the function constructors with a thrower (code generation inside QuickJS could reach only QuickJS anyway).

## Threat model

What the sandbox is for: running model-written code that is careless or prompt-injected, so it can do no more than the agent could do with direct tool calls.

Holds:

1. No file, process, worker, addon, WASI or inspector access from the child (Node permission model), even after a V8-context escape.
2. No module loading and no code generation: `import()` has no host callback in the context, static `import` is a syntax error inside the wrapper, `eval`/`Function` throw in both realms, so reaching a host-realm `Function` through `api.x.constructor` gives nothing to run.
3. No secrets: the child gets an empty environment; credentials stay `secret:` references resolved by the parent's operations.
4. Bounded resources: wall time, heap, call count, log/result/transfer bytes. Each log line is a `{t:'log'}` message streamed to the parent as it is written and capped at `maxLogBytes`, so a program stopped at the time limit still returns what it logged before it; log bytes count toward `maxTransferBytes` like everything else on stdout.
5. Every effect goes through the kernel as the caller, with guards and approvals.

Does not hold (be honest):

1. **Network.** Node 24's permission model has no network switch (`--allow-net` arrived in Node 25). Inside the context there is no `fetch`, socket or module loader, and the runner deletes `process`, `fetch`, `WebSocket` and friends from the host realm too, so reaching the network needs a V8-context escape that also finds a host object leading to a socket. `vm` is not a security boundary by Node's own documentation. For hostile code, set `wrapper` to an OS sandbox: `['sandbox-exec', '-p', '(version 1)(allow default)(deny network*)']` on macOS, `['unshare', '-rn']` (or bubblewrap) on Linux, or run notrecode where the network is already denied.
2. CPU and memory of the host machine are shared: limits bound one program, not a flood of `codemode.run` calls (agent `maxSteps` bounds those).
3. Side effects of the inner operations are as safe as those operations: code mode makes many calls cheap, so an agent in `full-auto` can do more per step than before.
4. A program that interleaves an approval-needing call with concurrent calls may see those concurrent calls interrupted when it parks; they are re-run on resume if they had not completed.

## Measured (AMD Ryzen 7 3800X, 16 threads, WSL2 Linux 6.18.58.1, Node 24.22.3; commit `4634eaf0`; a shared box, so read the load average with the numbers)

`node plugins/codemode/bench/spawn.ts 20`: 20 cold launches per row, median and p95 of spawn → done, milliseconds. A
launch spawns one `node --permission … sandbox-runner.ts` child (`src/sandbox.ts`); the spawn-ready row spawns the same
command line and closes stdin without a program, so it is Node's boot plus loading the runner with no program at all, and
the program's own run is the launch minus that.

| Row                                             | run 1 (load 11.24) | run 2 (load 14.89) |
| ----------------------------------------------- | ------------------ | ------------------ |
| spawn-ready (spawn, then exit, no program)      | 186 ms / 242       | 159 ms / 342       |
| launch of an empty program                      | 175 ms / 247       | 162 ms / 261       |
| launch of a program making one `api` call       | 199 ms / 250       | 173 ms / 269       |
| launch of a program busy-looping 100 ms         | 292 ms / 351       | 262 ms / 381       |
| the empty program alone (launch − its own boot) | −10 ms / 39        | −2 ms / 64         |

1. **The child's boot is the launch.** A program's own run does not rise above the noise at this resolution (paired
   median −10 and −2 ms over 20 launches), and one operation call does not either: the round trip is a few hundred
   microseconds against 160–190 ms of boot. A 100 ms busy loop does move the launch by 104 and 117 ms, so the split is
   real and a program cost that was there would show.
2. **The number is the machine, not the plugin.** A third run at load 5.38 (the quietest of the day) measured 132 ms
   spawn-ready and 134 ms for the empty program. Open 4's "~100–150 ms on an M-series laptop" is the same thing on a
   quieter machine; no number here is a universal constant.
3. **A warm pool is the only lever**: nothing above the ~160 ms is the program, so cutting cold-launch latency means
   reusing a child (Open 4), not a faster sandbox protocol.

## Pre-started sandbox: with and without (2026-12-05)

`node verification/bench/codemode-prestart/main.ts --backend <b> --workload <w> --runs 50 --warmup 3 --gap-ms 1000`: 50 programs per
row, `execute` → outcome, median (p95) in milliseconds. `trivial` is `return 1`; `agent` is one program making ten
sequential `files.read` calls. `cold` is `prestart: false`; `on` is the default, with a 1 s gap standing in for the
model's turn; `burst` is programs back to back, so the refill is still booting. Mac: Apple M4, 24 GB, macOS 27.2,
Node 24.11.1, load ≈7. Linux: cachyos, 12 cores, 15 GB, Node 24.21.0, load ≈5–6.

| host  | backend      | workload | cold          | on          | burst         |
| ----- | ------------ | -------- | ------------- | ----------- | ------------- |
| Mac   | process      | trivial  | 109.8 (229.2) | 6.7 (21.2)  | 44.9 (98.2)   |
| Mac   | process      | agent    | 108.1 (153.2) | 10.5 (20.2) | 22.4 (103.7)  |
| Mac   | psychoscript | trivial  | 205.6 (338.9) | 9.9 (19.9)  | 57.6 (199.2)  |
| Mac   | psychoscript | agent    | 155.5 (233.8) | 17.6 (26.4) | 113.8 (221.3) |
| Linux | process      | trivial  | 133.6 (143.1) | 10.3 (17.5) | 47.4 (132.1)  |
| Linux | process      | agent    | 138.1 (153.9) | 13.5 (16.4) | 35.1 (133.1)  |
| Linux | psychoscript | trivial  | 300.7 (315.5) | 18.4 (21.8) | 47.3 (317.5)  |
| Linux | psychoscript | agent    | 308.2 (317.3) | 23.2 (28.8) | 68.9 (311.5)  |

The idle child, the whole cost of `on` while code mode is loaded (no CPU while it waits):

| host  | backend      | idle memory                               |
| ----- | ------------ | ----------------------------------------- |
| Mac   | process      | 41 MB footprint (80.5 MB RSS)             |
| Mac   | psychoscript | 60–62 MB footprint (66–105 MB RSS)        |
| Linux | process      | 52 MB PSS, 33 MB private (109–112 MB RSS) |
| Linux | psychoscript | 71 MB PSS, 51 MB private (123–131 MB RSS) |

1. **A program starts ≈10× faster, and a turn does not notice.** An agent program of ten calls saves ≈98 ms on the
   Mac and ≈125 ms on Linux (process backend medians), and the p95 drops from 150–230 ms to ≈20 ms. The price is one
   idle process of ≈40 MB (Mac footprint) or ≈33 MB private on Linux. Against a model turn of 30–160 s that saving is
   under 1 %, and the eval below could not tell `codemode-warm` from `codemode-cold`, so the setting stays off.
2. **psychoscript gains most** (≈140–285 ms per program) and stays opt-in as a backend; with it the idle child costs
   ≈20 MB more.
3. **A burst still pays the cold start** at p95: the slot holds one child. A larger pool stays deferred
   ([plans/31](../../plans/31-deferred.md)).

## Does code mode help an agent finish tasks? (eval 2026-12-05)

Five tasks in [`.notrecode/evals/`](../../.notrecode/evals): four that take many tool calls (`rename-across-files`: rename a
function in 14 files; `orders-summary`: sum 12 order files into a JSON report; `todo-report`: list the TODO comments of
11 files; `license-headers`: add a header to 12 files) and a one-file control (`fix-pagination`). Each runs under four
configurations, twice, on DeepSeek 4.1 Flash (`opencode-go/deepseek-v4.1-flash`, account `opencode-go-work` by
reference), native agent loop, every run in its own scratch home (eval `mxanpegj-iyzo`, `notre evals results`):

1. `tools`: code mode off (today's default).
2. `codemode-cold`: `plugins: ["codemode"]`, `codemode.toolMode: codemode`, `prestart: false`.
3. `codemode-warm`: the same with `prestart: true`.
4. `psycho-warm`: the same with `backend: psychoscript`.

Budget printed first: estimate 379 200 µ$, accepted exactly; 25 000 µ$ hard cap per run, so at most 1 $ for the 40
runs. Spent: **223 990 µ$** cash. Tool calls are the model's own (a `codemode.run` program's calls count as one). Time is
the whole run, about 10 s of it setup.

| Config        | Pass  | Score | Cost (µ$) | Time, sum (median per run) | Tool calls | Input tokens |
| ------------- | ----- | ----- | --------- | -------------------------- | ---------- | ------------ |
| tools         | 10/10 | 1.00  | 39 822    | 414 s (40 s)               | 121        | 1.13 M       |
| codemode-cold | 10/10 | 1.00  | 54 181    | 670 s (52 s)               | 78         | 1.81 M       |
| codemode-warm | 10/10 | 1.00  | 63 504    | 788 s (56 s)               | 116        | 2.59 M       |
| psycho-warm   | 10/10 | 1.00  | 66 483    | 869 s (81 s)               | 107        | 2.56 M       |

Per task, mean of two runs: cost, time, tool calls.

| Task                | tools             | codemode-cold     | codemode-warm       | psycho-warm        |
| ------------------- | ----------------- | ----------------- | ------------------- | ------------------ |
| rename-across-files | 5 256, 53 s, 28.0 | 7 844, 90 s, 11.5 | 8 140, 92 s, 21.5   | 8 728, 132 s, 14.0 |
| orders-summary      | 4 999, 44 s, 13.0 | 5 654, 51 s, 7.0  | 4 477, 37 s, 4.0    | 6 804, 75 s, 7.5   |
| todo-report         | 3 576, 35 s, 7.0  | 4 300, 49 s, 5.0  | 4 950, 57 s, 6.5    | 3 226, 41 s, 5.0   |
| license-headers     | 2 988, 46 s, 6.0  | 6 669, 97 s, 10.5 | 11 200, 163 s, 19.5 | 9 492, 125 s, 18.5 |
| fix-pagination      | 3 093, 29 s, 6.5  | 2 623, 48 s, 5.0  | 2 986, 45 s, 6.5    | 4 990, 61 s, 8.5   |

1. **On these tasks code mode does not pay on Flash.** Every configuration passed every run, so it did not make the
   agent succeed more; it cost 36–67 % more and took 62–110 % longer. It cut the model's tool calls only on
   `codemode-cold` (78 against 121), and each step carries the typed API in its prompt, so input tokens rose 60–130 %.
   Flash with plain tools already finishes these tasks in a few shell calls (`sed` over all files at once).
2. **The warm sandbox is invisible at this scale.** `codemode-warm` against `codemode-cold` differs by model variance
   (116 against 78 calls), not by the ≈0.1 s a program saves. So `codemode.prestart` stays off, and code mode stays an
   opt-in plugin with `toolMode: tools` by default.
3. **Two runs per cell**: one task's swing (license-headers 6.0 → 19.5 calls) is larger than any config effect on it,
   so read the totals, not single cells. What this does not test: a weaker tool set (no shell), a model that makes many
   small calls, or tasks where one program replaces dozens of reads; those are where code mode is meant to win.

### Without a shell (2026-12-05, second eval)

The same comparison with `shell.*` denied (an agent preset `no-shell`, `tools: { deny: ["shell.*"] }`, set in each
run's home), so an edit is one `fs.edit` per file and a read one `fs.read`, unless a program batches them. Tasks:
`team-credits` (new: 48 small JSON files to read and total) and `license-headers` (12 files to edit). Two repeats.

| Task            | Config        | Pass                | Cost (µ$, mean) | Time (mean) | Tool calls (mean) |
| --------------- | ------------- | ------------------- | --------------- | ----------- | ----------------- |
| team-credits    | tools         | 2/2                 | 5 900           | 46 s        | 31.5              |
| team-credits    | codemode-cold | 2/2                 | 2 947           | 31 s        | 4.0               |
| team-credits    | codemode-warm | 2/2                 | 3 147           | 29 s        | 4.0               |
| license-headers | tools         | 2/2                 | 4 953           | 44 s        | 32.5              |
| license-headers | codemode-cold | 2/2                 | 7 569           | 96 s        | 21.0              |
| license-headers | codemode-warm | 0/2, budget-stopped | 9 355           | 122 s       | 18.5              |

1. **Many reads: code mode pays.** One program reads the 48 files and totals them: half the cost, an eighth of the
   tool calls, a third less time, same passes.
2. **Many edits: it does not.** Programs still edit file by file and the model retries them; cost rose 50–90 % and time
   doubled. The two `codemode-warm` license runs left every file correct (score 1) and were stopped by the run budget's
   pre-call reservation (prompt at list price plus 4 096 output tokens, ≈5 k µ$), not by the agent.
3. **Warm against cold: no difference again.** The pre-started child stays off.
4. Decision unchanged: code mode stays opt-in, and `codemode.agents` is the switch for a read-heavy agent with no shell.

Budget printed first each time: 107 100 µ$ then 34 200 µ$ (15 000 µ$ cap per run). A first attempt (four tasks, four
configurations, 9 375 µ$ cap) was stopped and discarded: the cap sat below the budget guard's pre-call reservation, so
runs were refused mid-turn (80 598 µ$ spent). One attempt also aborted on cleaning a run's scratch home (`ENOTEMPTY`,
a supervisor log still written) after its eight rows were stored. Spent in all: **148 338 µ$**.

### Hybrid: tools plus `codemode_run` for batches (2026-12-05, third eval)

`hybrid` keeps the agent's tools, adds `codemode_run` and one short note (in the prompt and on `codemode_run`'s description):
more than 5 independent reads or queries go in one program, edits and a few reads stay tool calls; no typed API. The
other option, switching to code mode when a turn's plan shows many reads, was not built: a turn has no plan before its
first model call, and the note costs one paragraph instead of a second model call. Six tasks (the five above and
`team-credits`), shell denied (`agent-presets.presets` + `agent-presets.preset: no-shell` in each run's home, where code
mode and tools differ), three configurations, two repeats, DeepSeek 4.1 Flash on `opencode-go-work` (DSH key by
`secret:` reference). Eval `mxas4cda-c0qa`. Budget printed first: estimate 317 700 µ$, accepted exactly, 11 000 µ$
hard cap per run (396 000 µ$ worst case). Spent **134 403 µ$**. Time is the whole run with setup, on a loaded Mac.

| Config   | Pass  | Score | Cost (µ$) | Time, sum (median per run) | Tool calls | Input tokens |
| -------- | ----- | ----- | --------- | -------------------------- | ---------- | ------------ |
| tools    | 12/12 | 1.00  | 39 411    | 809 s (61 s)               | 207        | 0.92 M       |
| codemode | 12/12 | 1.00  | 48 326    | 875 s (72 s)               | 95         | 1.46 M       |
| hybrid   | 12/12 | 1.00  | 46 666    | 1 026 s (89 s)             | 132        | 1.08 M       |

Per task, mean of two runs: cost, time, tool calls.

| Task                | tools             | codemode           | hybrid             |
| ------------------- | ----------------- | ------------------ | ------------------ |
| team-credits        | 4 274, 36 s, 9.0  | 3 296, 35 s, 4.0   | 3 510, 48 s, 5.5   |
| orders-summary      | 3 656, 75 s, 19.0 | 3 311, 59 s, 4.0   | 3 195, 95 s, 5.5   |
| rename-across-files | 4 447, 74 s, 35.0 | 6 473, 108 s, 17.0 | 4 408, 120 s, 22.0 |
| license-headers     | 3 805, 47 s, 27.0 | 5 656, 67 s, 11.5  | 6 129, 98 s, 18.0  |
| todo-report         | 1 589, 115 s, 6.5 | 3 643, 94 s, 6.0   | 3 680, 84 s, 6.5   |
| fix-pagination      | 1 936, 58 s, 7.0  | 1 785, 75 s, 5.0   | 2 413, 67 s, 8.5   |

1. **Hybrid does not match the best of both.** On the read tasks it is as cheap as code mode (`team-credits`,
   `orders-summary`: 13–18 % under tools) and on `rename-across-files` as cheap as tools, but on edits and small tasks it
   pays code mode's price (`license-headers` +61 %, `todo-report` +132 % over tools): Flash uses `codemode_run` once it is
   offered, note or not. In total it costs 18 % more than tools and 3 % less than code mode.
2. **Leaving the typed API out works**: hybrid reads 26 % fewer input tokens than code mode for a similar number of
   programs. That is the part of code mode's overhead the declarations caused.
3. **Decision**: `toolMode` stays `tools` by default. `hybrid` is the setting to pick for an agent that is mostly reads
   with no shell; `codemode` has no task here where it beats `hybrid` by more than noise.

### Hybrid with a stricter note (2026-12-05, fourth eval)

The third eval lost on edits because Flash wrote them inside `codemode_run`. The note and `codemode_run`'s description now add:
only batch independent reads or queries in `codemode_run`, never edit files inside it. Same six tasks (task hashes identical
to `mxas4cda-c0qa`), `shell.*` denied the same way, Flash, two repeats, `hybrid` only: the `tools` and `codemode`
columns are reused from `mxas4cda-c0qa`, whose hashes, model and preset match. This run used the `opencode-go-work`
account (key by `secret:` reference), the third eval `opencode-go-work`. One `evals run` per task (evals
`mxay7z01-p5d8`, `mxay9bqc-3m6b`, `mxayak0d-89m7`, `mxaybxbz-9g5s`, `mxaye7j9-ss3t`, `mxayg8ka-tz2w`), estimate
printed first for each (105 900 µ$ in all, 11 000 µ$ cap per run), stopping before the spend could pass 80 000 µ$.
Spent **36 993 µ$**. Time is not comparable with the reused columns (another session, another machine load).

| Config             | Pass  | Score | Cost (µ$) | Tool calls | Input tokens |
| ------------------ | ----- | ----- | --------- | ---------- | ------------ |
| tools (reused)     | 12/12 | 1.00  | 39 411    | 207        | 0.92 M       |
| codemode (reused)  | 12/12 | 1.00  | 48 326    | 95         | 1.46 M       |
| hybrid, first note | 12/12 | 1.00  | 46 666    | 132        | 1.08 M       |
| hybrid, strict     | 12/12 | 1.00  | 36 993    | 118        | 0.97 M       |

Per task, mean of two runs: cost (µ$), tool calls.

| Task                | tools       | codemode    | hybrid, first note | hybrid, strict |
| ------------------- | ----------- | ----------- | ------------------ | -------------- |
| team-credits        | 4 274, 9.0  | 3 296, 4.0  | 3 510, 5.5         | 4 322, 9.5     |
| orders-summary      | 3 656, 19.0 | 3 311, 4.0  | 3 195, 5.5         | 2 517, 5.5     |
| rename-across-files | 4 447, 35.0 | 6 473, 17.0 | 4 408, 22.0        | 2 904, 11.0    |
| license-headers     | 3 805, 27.0 | 5 656, 11.5 | 6 129, 18.0        | 3 814, 18.5    |
| todo-report         | 1 589, 6.5  | 3 643, 6.0  | 3 680, 6.5         | 2 579, 7.0     |
| fix-pagination      | 1 936, 7.0  | 1 785, 5.0  | 2 413, 8.5         | 2 362, 7.5     |

1. **The edit gap is closed.** `license-headers` costs what tools cost (3 814 against 3 805, was +61 %) and
   `rename-across-files` is the cheapest of all four columns. In total strict hybrid costs 6 % less than tools and 23 %
   less than code mode, with every run passing; 6 % is inside the noise we set (≈10 %), so it matches tools, not beats
   them.
2. **It matches the best of both in total, not on every task.** The sum of the cheaper of tools and code mode per task
   is 18 233 µ$ (per-run means); strict hybrid's is 18 498, 1.5 % apart. Per task it still loses on `todo-report`
   (+62 % over tools, 11 files to read for a short list) and no longer takes code mode's saving on `team-credits` (9.5
   calls, near tools): the stricter wording made Flash batch less.
3. **Proposal**: make `hybrid` codemode's default `toolMode`, so enabling the plugin offers `codemode_run` next to the
   tools; code mode itself stays an opt-in plugin. Recorded as a candidate for the owner in plans/09 and §13, not
   switched here.

### Is psychoscript the weak part? Three backends on the read task (2026-12-05)

The owner asked whether psychoscript's implementation is what makes code mode slow. `team-credits` (48 reads, no
shell), `toolMode: codemode`, `prestart: true`, the three backends, two repeats, Flash. Eval `mxau5muf-bgcr`;
estimate 55 800 µ$ printed first and accepted, 11 000 µ$ cap per run; spent **17 529 µ$**.

| Backend      | Pass | Cost (µ$, mean) | Time (mean) | Tool calls (mean) |
| ------------ | ---- | --------------- | ----------- | ----------------- |
| process      | 2/2  | 2 941           | 69 s        | 2.5               |
| psychoscript | 2/2  | 2 381           | 65 s        | 4.0               |
| quickjs      | 2/2  | 3 443           | 71 s        | 4.5               |

Program start, `node verification/bench/codemode-prestart/main.ts --backend <b> --workload trivial --runs 20 --warmup 2 --gap-ms
500`, median (p95) ms, Apple M4, Node 24.11.1, the three rows back to back at load ≈15–19 (busier than the table above):

| Backend      | cold          | prestarted  | back-to-back | idle child footprint |
| ------------ | ------------- | ----------- | ------------ | -------------------- |
| process      | 149.7 (248.6) | 8.8 (22.9)  | 24.1 (130.1) | 40 MB                |
| psychoscript | 183.6 (634.8) | 12.1 (18.0) | 24.3 (272.5) | 60 MB                |
| quickjs      | 222.6 (576.5) | 14.4 (31.4) | 35.6 (174.8) | 56 MB                |

1. **No backend is the weak part.** Every run passed, and the cost and time differences between backends are smaller
   than the model's own variance (one quickjs run made 6 calls, the other 3). A pre-started program starts in 9–15 ms
   on every backend, against a 60–70 s turn.
2. **What costs is the model's turn**: the typed API in the prompt and the extra steps (the hybrid eval above), not
   the sandbox. `process` stays the default backend; `quickjs` is opt-in, for a program that should run in a real
   language interpreter with TypeScript accepted, and psychoscript for its confinement by construction.

## Tests

`pnpm exec vitest run plugins/codemode` (unit + system):

1. `sandbox.system.test.ts`: no `process`/`require`/`fetch`/`Buffer`/timers, `import()` and `eval`/`Function` blocked, the host `Function` reached through `api.x.constructor` blocked, `api` frozen; a static-import breakout is a `SyntaxError`; `while (true) {}` killed at the time limit; a program that hung after logging keeps those logs (`Timeout` with the lines it wrote); log and result caps; a program calling two operations through the typed API and catching a typed operation error; an uncaught error's tag; Ask → park (`ApprovalRequired` on `codemode.run`, earlier call ran once, asked call not run) → approved re-run replays the earlier call, runs the asked one as the agent → a completed program leaves no journal.
2. `declarations.system.test.ts`: the generated `.d.ts` for tools-core plus fixtures compiles with tsrs; a program passing a wrong field fails with `'file' does not exist in type 'ReadInput'`.
3. `agent-loop.system.test.ts`: an agent in `codemode` gets only `codemode_run` and the API of its allowlist in the prompt; its program parks on `fs.write` (approval mode `ask`), `runs.approve` resumes it, the reads come from the journal (`replayed: true`), the file is written and the model receives the value.
4. `tool-mode.test.ts`: `tools` hides code mode, `both` offers the tools plus `codemode_run` with the API, `hybrid` offers the tools plus `codemode_run` with the batching note (edits stay tool calls) and no API, an agent without `codemode.run` is untouched.
5. `declarations.test.ts`: namespaces, unions, nulls, tuples, records, quoted keys, recursive `$ref`, reserved words, comment escaping; `codemode.api` filtering; the runner is never imported.
6. `wrapper.system.test.ts`: a `wrapper` prefix receives the real `node --permission … sandbox-runner` command line and the program still runs; a wrapper that cannot start fails with `SandboxUnavailable` and its recovery hint. Whether the OS sandbox denies the network is `pnpm run verify:periodic --only codemode/network-isolation` (macOS `sandbox-exec`).
7. `prestart.system.test.ts`: with `prestart` on, an idle child waits before the first program and a new one replaces it after a claim; the plugin starts no child by default, and with `prestart` on keeps one warm and kills it on unload; off, it starts nothing; pre-started programs share no state; a killed idle child is skipped and the program still runs; closing the owner scope (a sandbox scope, and the kernel setup scope through `makePrestart`) kills the idle child; an idle child exits when its parent's pipe closes (pins the runner behaviour the SIGKILL case relies on).
8. `backends.system.test.ts`: the same plain-JavaScript cases against `process`, `psychoscript` and `quickjs` (no process, network, timers or code generation; a static import is a `SyntaxError`; a runaway program stops at the time limit with its earlier logs; a thrown error keeps its name, message and line; log and result caps; calls, `Promise.all` and a caught `OperationError`; an uncaught one keeps its tag; approval parking and replay; no state between pre-started programs), and the one difference: a type annotation is stripped by `process` and `quickjs` and a `SyntaxError` on its line for `psychoscript`.

## Open

1. **Default agent**: agent-loop's default allowlist gains `codemode.run` when this plugin is loaded; the tool mode (`tools` by default) still decides whether the model sees it.
2. **A cleaner seam**: an agent's program API now comes from `agent.tools` (always-loaded tools plus the deferred tools a search in the thread found), so a program can call what `tools.search` found. Tool modes still rewrite `models.invoke` requests, so `agent.context` shows the un-rewritten prompt.
3. **One approval per program run in agent-loop**: agent-loop asks once per tool call and reports "still not allowed after approval" if the re-run asks again. A program with two approval-needing calls gets the first approved, then the model sees that error and can run the program again (the journal replays both completed calls). A loop that re-asks within one tool call would need an agent-loop change. Proven by `test/agent-loop.system.test.ts` (plans/17 E4).
4. **Process per program.** A program starts in ≈90 ms median on an M1 Pro (spawn → first output, 40 launches, every
   sample in 88–93 ms: [`verification/bench/codemode-spawn/README.md`](../../verification/bench/codemode-spawn/README.md)) and in 132–186 ms on the
   Linux box in Measured, with the program's own run inside that. `codemode.prestart` (off by default) keeps one child warm so a program
   skips that start; the child is still used by exactly one program and never reused, so isolation between programs is
   unchanged. [`verification/bench/codemode-prestart/README.md`](../../verification/bench/codemode-prestart/README.md) has the before/after medians
   (table below) and the idle child's memory
   (plans/17 E2). A pool larger than one is deferred until a bench shows concurrent programs
   waiting on it ([plans/31](../../plans/31-deferred.md)).
5. **Network isolation** needs an OS sandbox on Node 24 (see the threat model); on Node 25+ the runner should add `--permission` network denial when available.
6. **Progressive disclosure**: the whole API goes into the prompt. For large registries a `search`/`describe` pair (Cloudflare) or per-namespace loading (Anthropic) would keep the prompt small.
7. **Code mode as MCP/CLI channel**: `codemode.run` is an ordinary operation, so whichever channel exposes operations exposes it; no per-channel work was done here.
