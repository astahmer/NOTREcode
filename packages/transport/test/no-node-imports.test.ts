import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Every `node:*` import in the repository, each at an adapter with no Effect equivalent. Adding a line here is a review
 * decision: prefer an Effect platform service.
 */
const adapters = [
  // The probe the heap-cap test writes stands in for the web watch child and prints the heap limit V8 gave it: a plain
  // child script with no Effect runtime, and no Effect service reads V8's heap statistics.
  "apps/cli/test/hot-web-heap.test.ts: from 'node:v8",
  // The rollback proof's preload: a CJS file the test writes and every `notre serve` of the scratch home loads, which kills
  // the successor once the lock or the record names it. `require('fs')` is that child's import, not this file's.
  "apps/cli/test/serve-takeover.system.test.ts: require('fs",
  // The conformance test's `bare.ts` fixture: this string *is* the plugin source the rule has to reject, so the bare
  // specifier is the subject of the test, not an import this process makes.
  "packages/conformance/test/plugin-checks.test.ts: import('child_process",
  // `enableCompileCache`: the runtime's own V8 compile cache is a Node built-in, and no Effect service compiles a module.
  "packages/host/src/compile-cache.ts: from 'node:module",
  // The same adapter lists and prunes the cache directories of earlier builds, before the first chunk loads: no Effect
  // service runs that early in a CLI start.
  "packages/host/src/compile-cache.ts: from 'node:fs",
  // `FileStamp`: Effect's `FileSystem.Info` has no ctime and keeps mtime in milliseconds; a content memo needs both in nanoseconds.
  "packages/host/src/file-stamp.ts: from 'node:fs/promises",
  // `Host.networkAddresses` and `Host.totalMemory`: no Effect service lists the machine's interfaces or its physical memory; a wildcard bind is reachable at each of them.
  "packages/host/src/node.ts: from 'node:os",
  // `titleProcess`: Linux keeps a process's `comm` in `/proc/self/comm`, the only name a system monitor reads, and no Effect service writes a kernel file.
  "packages/host/src/process-name.ts: from 'node:fs",
  // Cold segments are zstd files: the Web `CompressionStream` has no zstd format and no Effect service compresses.
  "packages/storage/src/cold-segments.ts: from 'node:zlib",
  // `NodeHttpServer.make` needs the `node:http` server factory; every Node HTTP server binds through `makeNodeHttpServer`.
  "packages/transport/src/node-server.ts: from 'node:http",
  // The warm-session system test writes a heap snapshot of its own process to prove a running turn keeps no spool: no
  // Effect platform service takes one.
  "plugins/agent-runtimes/test/claude-live.system.test.ts: from 'node:v8",
  // The fake `claude` a test spawns replays a recorded capture of the real CLI: a plain child script with no Effect
  // runtime in its process, which reads its capture file and nothing else.
  "plugins/agent-runtimes/test/fixtures/claude-live/fake-claude.mjs: from 'node:fs",
  // The fake warm `claude` (shaped after those captures) answers any number of turns: it records its starts and waits on
  // a gate file a test writes, with no Effect runtime in its process.
  "plugins/agent-runtimes/test/fixtures/fake-claude-warm.mjs: from 'node:fs",
  "plugins/agent-runtimes/test/fixtures/fake-claude-warm.mjs: from 'node:path",
  // The fake subscription CLIs append one line per start to a test's spawn log, with no Effect runtime in their process.
  "plugins/ai-accounts/test/fixtures/fake-cli.mjs: from 'node:fs",
  // The fake login CLI the cancel test writes spawns a helper and records both pids: the imports are that child's, the
  // process group a cancelled login must kill, not this file's.
  "plugins/ai-accounts/test/interactive-login-cancel.test.ts: from 'node:child_process",
  "plugins/ai-accounts/test/interactive-login-cancel.test.ts: from 'node:fs",
  // The backup gate's free-space check: `statfs` reports a volume's free bytes, and Effect's `FileSystem` has no such call.
  "plugins/backup/src/backup.ts: import('node:fs/promises",
  // The fake language server the pool test writes logs each start and stop: the import is that child's, not the test's.
  "plugins/code-intel/test/server-pool.system.test.ts: from 'node:fs",
  // The codemode sandbox child: TypeScript stripping and V8 contexts exist only as Node built-ins.
  "plugins/codemode/src/sandbox-runner.ts: from 'node:module",
  "plugins/codemode/src/sandbox-runner.ts: from 'node:vm",
  // The same two escapes, run against both codemode.run backends (process and psychoscript).
  "plugins/codemode/test/backends.system.test.ts: import('fs",
  "plugins/codemode/test/backends.system.test.ts: from 'net",
  // The sandbox system test's two escapes: a child program's dynamic `import('fs')` and its static `import net from
  // 'net'`, each handed to the wrapper as the thing it must refuse.
  "plugins/codemode/test/sandbox.system.test.ts: import('fs",
  "plugins/codemode/test/sandbox.system.test.ts: from 'net",
  // The confinement probe: the `require('net')` / `require('fs')` lines are the program whose OS policy is measured
  // (dsh-compat, run twice: once under the prefix and once without it).
  "plugins/dsh-compat/test/policy-linux.system.test.ts: require('net",
  "plugins/dsh-compat/test/policy-linux.system.test.ts: require('fs",
  "plugins/dsh-compat/test/policy-linux.system.test.ts: require('net",
  "plugins/dsh-compat/test/policy-linux.system.test.ts: require('fs",
  // The worker's `-e` program counts the entries of the workspace it runs in: `require("fs")` is the child's import.
  'plugins/fleet/test/exec.test.ts: require("fs',
  // The setup test's two `-e` programs write and read `node_modules/.ready` in the snapshot, because an installed
  // dependency is what a setup program exists to produce; `require('fs')` is the child's import, not this file's.
  "plugins/fleet/test/exec.test.ts: require('fs",
  "plugins/fleet/test/exec.test.ts: require('fs",
  // The collect test's `-e` program writes the report and an ordinary file into its run directory: the files it writes
  // are what the collect list reads back, so `require('fs')` is the child's import, not this file's.
  "plugins/fleet/test/exec.test.ts: require('fs",
  // The stream-isolation turn writes `a.txt` and reads it back in its own copy of the snapshot, held open until the test
  // releases it: `require('fs')` is the child's import, not this file's.
  "plugins/fleet/test/stream-isolation.test.ts: require('fs",
  // The lane-2 auto-deploy test's stand-in for deploy-lander.ts: the launcher runs it as `node <deployLander>`, so it is a
  // Node script that keeps per-host sha files; `fs` and `path` are the child's imports, not this file's.
  "plugins/integration-queue/test/fleet-launcher.test.ts: from 'node:fs",
  "plugins/integration-queue/test/fleet-launcher.test.ts: from 'node:path",
  // The watch test's waiter children exit when a flag file appears, with no Effect runtime in their process:
  // `existsSync` is the child's import, not this file's.
  "plugins/processes/test/processes-watch.system.test.ts: from 'node:fs",
  // The reclaim step's free-space check before it rewrites pages: `statfs` again, which Effect's `FileSystem` lacks.
  "plugins/runs/src/database-vacuum.ts: import('node:fs/promises",
  // The keychain-write test's stand-in for `/usr/bin/security` is a node program the backend spawns: it keeps items in
  // a JSON file beside itself, so `require('node:fs')` and `require('node:path')` are the child's imports, not this file's.
  "plugins/secret-stores/test/keychain-write.test.ts: require('node:fs",
  "plugins/secret-stores/test/keychain-write.test.ts: require('node:path",
  // The Claude live-capture PoC records the real CLI against a loopback HTTP model, in a hand-run script with no Effect
  // runtime: the captures it writes are the fixtures under plugins/agent-runtimes/test/fixtures/claude-live.
  "poc/claude-live-capture/capture.mjs: from 'node:http",
  "poc/claude-live-capture/capture.mjs: from 'node:child_process",
  "poc/claude-live-capture/capture.mjs: from 'node:fs",
  "poc/claude-live-capture/capture.mjs: from 'node:path",
  "poc/claude-live-capture/capture.mjs: from 'node:crypto",
  // The forge benchmark measures the runtime itself, in a hand-run script with no Effect runtime in the process: GNU time
  // and `/proc` for the paired benchmark.
  "poc/forge-bench/bench.mjs: from 'node:child_process",
  "poc/forge-bench/bench.mjs: from 'node:fs",
  "poc/forge-bench/bench.mjs: from 'node:os",
  "poc/forge-bench/bench.mjs: from 'node:path",
  // Reads the `.cpuprofile` a run leaves behind: this process is the subject, and the profile is the measurement.
  "poc/forge-bench/profile-summary.mjs: from 'node:fs",
  // The boot-set probe registers Node's module load hook to list which bundle files one command loads: Node's own loader
  // API, which no Effect service observes, in a process `boot-set.system.test.ts` spawns.
  "tooling/composition/test/boot-set-probe.ts: from 'node:module",
  // The coverage recorder of main-check's recording run asks V8's inspector for each file's precise coverage and reads the
  // modules it loaded to map it: Node's own profiler, in the test worker, which no Effect service observes.
  "tooling/vitest/trace-coverage.ts: from 'node:fs",
  "tooling/vitest/trace-coverage.ts: from 'node:inspector",
  "tooling/vitest/trace-coverage.ts: from 'node:module",
  // The read tracer of main-check's recording run wraps the Node fs module itself, which no Effect service can observe,
  // and republishes the wrapped functions to ESM importers through `syncBuiltinESMExports`.
  "tooling/vitest/trace-reads.ts: from 'node:fs",
  "tooling/vitest/trace-reads.ts: from 'node:module",
  // The hard bench task set's starting programs: each `fixtures/<task>/test/*.test.js` is the workspace content the eval
  // hands to the agent under test, which edits it, and the task's `node --test` scorer runs it in a child process. The
  // imports are that child's, not this repository's — task data, the same escape as the codemode fixtures below. The
  // files are listed one by one so a new bench task adds its own line instead of widening the rule.
  ...[
    'verification/bench/evals/hard-tasks/fixtures/hard-cache/test/cache.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-csv/test/csv.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-delegate-review/test/money.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-delegate-review/test/parse.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-delegate-review/test/queue.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-multi-bug/test/a.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-multi-bug/test/b.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-multi-bug/test/c.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-multi-bug/test/d.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-multi-bug/test/shared.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-plan-then-build/test/piece.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-plan-then-build/test/window.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-rank-ties/test/rank.test.js',
    'verification/bench/evals/hard-tasks/fixtures/hard-tz-dst/test/day.test.js',
  ].flatMap(file => [`${file}: from 'node:assert/strict`, `${file}: from 'node:test`]),
  // The hand-run carry bench undoes each commit with `git apply -R` on a scratch copy, synchronously between replays.
  "verification/bench/test-select/carry.ts: from 'node:child_process",
]

/**
 * Every source file that reads the Node `process` global. `@notrecode/host` (`Host`) covers what Effect has no service
 * for; everything else is `Stdio`, `Config` or `effect/process`. Tests and the child scripts they spawn may use it.
 */
const processReaders = [
  // The Host adapter itself.
  'packages/host/src/node.ts',
  // The name every process notrecode starts gives itself: `process.title` and, on Linux, `/proc/self/comm`.
  'packages/host/src/process-name.ts',
  // The CLI entry answers `notre --version` from argv before it loads any chunk or Effect runtime (warm start).
  'apps/cli/src/main.ts',
  // The systemd unit handoff moves `NOTIFY_SOCKET` in this process's own environment before any Effect runtime exists.
  'apps/cli/src/serve-unit.ts',
  // The release build spawns the web UI build with the interpreter running it, before any Effect runtime owns that path.
  'apps/cli/web-assets.ts',
  // The web build pins `NODE_ENV=production` around Vite, which decides `isProduction` from that variable and not from
  // `mode`; a test runner's `NODE_ENV=test` would otherwise build a bundle (and a budget) nobody downloads.
  'apps/web/src/build.ts',
  // The supervisor daemon runs itself only when started as `node daemon.ts` (a source checkout); a compiled binary
  // imports it through `notre __supervisor` instead, before any Effect runtime exists.
  'plugins/processes/src/supervisor/daemon.ts',
  // The agent runtimes' keeper runs itself the same way when started as `node keeper-main.ts` from a checkout.
  'plugins/agent-runtimes/src/keeper/keeper-main.ts',
  // The codemode sandbox child talks to its parent over the raw process channel, before any Effect runtime exists.
  'plugins/codemode/src/sandbox-runner.ts',
  // The disk plugin reads the home it measures (`NOTRECODE_HOME`, then `HOME`) and the platform that says whether the volume
  // can share bytes between copies. Both are read once while the plugin sets itself up: `Config` needs a provider every
  // embedder and this plugin's own tests would have to carry, and no Effect service knows the platform.
  'plugins/disk/src/plugin.ts',
  // The agent-browser sidecar child reads its profile directory from argv and talks over stdin/stdout, before any Effect
  // runtime exists; the supervisor that spawns it is a normal Effect service.
  'plugins/agent-browser/src/sidecar.ts',
  // The DSH compatibility child: reads its spec path from argv and exits after `--describe`, before any Effect runtime exists.
  'plugins/dsh-compat/src/runner.ts',
  // The leak globalSetup points TMPDIR at this run's own temporary root in vitest's main process, before any worker or
  // child exists to inherit it: Effect reads the environment (`Config`) but has no way to set it.
  'tooling/test-leaks/global.ts',
  // `tooling/test-remote/worker.sh` spawns this child once per shard to build the argv vitest runs under, before any Effect
  // runtime exists: it reads the found tool paths from argv, prints the words NUL-separated and the shard report's note on stderr.
  'tooling/test-remote/worker.ts',
  // `worker.sh` pipes the unpacked pnpm workspace state through this child once per shard, before any Effect runtime
  // exists: it reads the checkout root from argv, the state from stdin, and writes the re-rooted state to stdout.
  'tooling/test-remote/workspace-state.ts',
  // `node tooling/land-queue/static-diff-main.ts` is the gate's M3 static decision, run by path from the gated tree: its argv
  // names the step, the base and the state folder, and Effect has no service that reads a process's own arguments.
  'tooling/land-queue/static-diff-main.ts',
  // `node tooling/land-queue/deploy-lander.ts` is the queue consumer's lander deploy, run by path: its argv names the mode,
  // its temporary file is named by its pid, and it sets its exit code for the consumer that waits on it.
  'tooling/land-queue/deploy-lander.ts',
  // The x64 fallback check hands `node -p process.arch` to the x64 child it spawns: the arch it prints is the child's,
  // and this source reads no `process` global of its own.
  'verification/src/checks/assist-x64.ts',
  // A hand-run bus bench takes its event count and `--json` from `argv`, before any Effect runtime exists; every layer it
  // measures runs through Effect services.
  'plugins/events-bus/bench/append-breakdown.ts',
  // The follow bench takes its follower count and window from `argv` and reads its own CPU time: the process it measures
  // is the one it lives in, and the supervisor it drives runs in a child this number never covers.
  'plugins/processes/bench/follow.ts',
  // Astro loads its config itself, outside any Effect runtime: the site URL and output directory come from the build's environment.
  'docs/site/astro.config.mjs',
  // The test config hands the acceptance run's bundle stamp to its `globalSetup`, which runs in the config's own process
  // (a worker's `env` never reaches it); no Effect runtime exists when the config is evaluated.
  'vitest.config.ts',
  // The memory-growth bench reads its own heap after a forced GC: the runtime under test lives in this process.
  // The psychoscript bench hands its child a script string that reads the module path and program from argv and
  // writes the result to stdout; that child runs plain Node before any Effect runtime, by design of the comparison.
  'verification/bench/psychoscript-codemode/main.ts',
  'verification/bench/memory/growth.ts',
  // Spawns its own `--once` child with the running node (execPath), reads PATH for jj/git and names the host platform.
  'verification/bench/workspace-create/run.ts',
  // Hand-run bench scripts spawn the dev server with the interpreter that runs them; no Effect runtime owns that path.
  'verification/bench/perf-budgets-2026-11-25/thread-switch.ts',
  'verification/bench/perf-budgets-2026-11-25/hmr-surfaces.ts',
  'verification/bench/perf-budgets-2026-11-25/hmr.ts',
  'verification/bench/perf-budgets-2026-11-25/rss.ts',
  // The --hot bench: its arguments and the Node binary it starts `notre serve` with.
  'verification/bench/hmr/serve-hot.ts',
  // The traced-answer sizer bench takes its sizes from `argv` and weighs each call with `process.memoryUsage()`.
  'verification/bench/json-size/run.ts',
  // The interactive-under-load bench takes its serve URL, window and thread from `argv` and the serve's token from the
  // environment; it only talks to that serve through the SDK.
  'verification/bench/interactive-under-load/main.ts',
  // The thread-open bench takes its seed size and page from `argv`; it runs through the SDK's own Effect services.
  'verification/bench/thread-open/open.ts',
  // The theme frames bench takes its URL, window and profile from `argv` and asks the GPU on the host's platform; it only
  // drives Playwright and reads a Chromium trace.
  'verification/bench/theme-frames/frames.ts',
  // The carry bench takes its record, window and `--apply` index from `argv` and prints its table to stdout.
  'verification/bench/test-select/carry.ts',
  // The payload bench reads its own `argv`, spawns one child per candidate with the interpreter that runs it, and samples
  // its own peak RSS: the process it measures is the one it lives in, which Effect does not model.
  'verification/bench/payload/node.ts',
  'verification/bench/payload/measure.ts',
  // Hand-run bench scripts read their own `argv`, and the two that measure bookkeeping also read the heap the runtime
  // under test lives in, after a forced GC (`node --expose-gc`).
  'verification/bench/perf-hunt/attention-ledger.ts',
  'verification/bench/perf-hunt/code-declarations.ts',
  'verification/bench/perf-hunt/decisions-write.ts',
  'verification/bench/perf-hunt/preset-catalog.ts',
  'verification/bench/perf-hunt/reload-defect-map.ts',
  'verification/bench/perf-hunt/prompt-estimate.ts',
  'verification/bench/perf-hunt/surface-estimate.ts',
  'verification/bench/perf-hunt/tool-schemas.ts',
  'verification/bench/recompute/accounts-refresh.ts',
  'verification/bench/recompute/catalog-sort.ts',
  'verification/bench/recompute/config-get.ts',
  'verification/bench/recompute/config-resolve.ts',
  'verification/bench/recompute/editors-detect.ts',
  'verification/bench/recompute/markdown-parse.ts',
  'verification/bench/recompute/plugins-list.ts',
  'verification/bench/recompute/trust-status.ts',
  'verification/bench/recompute/workspace-changes.ts',
  // The frame bench reads its own heap after a forced GC (`node --expose-gc`), because the heap a frame keeps is what it
  // measures: the runtime under test lives in this process.
  'verification/bench/tui-frame/frame.ts',
  // The page bench spawns the web dev entry with the interpreter that runs it and sets the exit code for a failing run;
  // the page and the timeline it drives run through Effect services and Playwright.
  'verification/bench/web-open/open.ts',
  // The TUI timeline bench takes its message count from `argv`; the timeline it measures is the TUI's own plain function.
  'verification/bench/perf-hunt/tui-timeline.ts',
  // The test-select replay reads its `--from`/`--to` flags from `argv` and sets the exit code when a planted bug slips
  // through; the selector it replays runs through Effect services.
  'verification/bench/test-select/replay.ts',
  // The one-shot bench takes its bundle and run count from `argv` and records its own pid as the starting server's in
  // `served.json`: this process is the "server" whose write lock the commands it times must not wait on.
  'verification/bench/one-shot-behind-writer/main.ts',
  // The Claude live-capture harness reads its scenario from argv and hands its environment to the CLI it records.
  'poc/claude-live-capture/capture.mjs',
  // The forge benchmark: a hand-run harness that reads its spec path. The process is the thing it measures.
  'poc/forge-bench/bench.mjs',
  'poc/forge-bench/profile-summary.mjs',
  // The schema-compiler comparison: each worker reads its own `argv` (which variant to measure) and its own heap after a
  // forced GC. It measures this process, so the process global is its subject, not a service it forgot to use.
  'verification/bench/schema-compilers/async-path.ts',
  'verification/bench/schema-compilers/csp.ts',
  'verification/bench/schema-compilers/measure.ts',
  'verification/bench/schema-compilers/run.ts',
  'verification/bench/schema-compilers/worker.ts',
  'verification/bench/schema-compilers/zod-worker.ts',
  // The web frame bench spawns `notre` with this Node's own `execPath` and sets the exit code for a failed run: the
  // process it runs in is what it starts from, not a service it forgot to use.
  'verification/bench/web-frame/frame.ts',
  // The disk walk runs over real roots in its own process, outside any Effect runtime: it takes its roots and file ceiling
  // from the environment and sets the exit code for a failed measurement.
  'verification/bench/disk-walk/measure.ts',
  // The web-traffic judge takes its scenario and summary path from `argv` and exits 1 on a red row; the judge it runs is
  // `TrafficBudget` through Effect services.
  'verification/bench/web-traffic/judge.ts',
  // The ledger-mirror bench takes the ledger copy and its run count from `argv`, as `node … run.ts <ledger> --runs 3`;
  // the import it measures is `makeLedgerMirror` through Effect services.
  'verification/bench/ledger-mirror/run.ts',
]

/**
 * The host adapters: `@notrecode/host` carries what Effect has no service for, and [AGENTS.md](../../../AGENTS.md) names
 * each one so the allowlist above cannot grow undocumented.
 */
const hostAdapters = [
  // `enableCompileCache`: the runtime's own V8 compile cache, and the build directories it prunes.
  'packages/host/src/compile-cache.ts',
  // `FileStamp`: a file's change stamp (ctime and mtime in nanoseconds), which Effect's file info lacks.
  'packages/host/src/file-stamp.ts',
  // `Host.networkAddresses` and `Host.totalMemory`: the machine's interfaces and its physical memory.
  'packages/host/src/node.ts',
  // `titleProcess`: a process's own name, written to `/proc/self/comm` on Linux.
  'packages/host/src/process-name.ts',
]

/**
 * Plugin library code that reaches `@effect/platform-node` today. Frozen: the audit moves these behind an entry module,
 * and this list only stops new ones. A plugin's `src/` runs on every host (golden rule 6), so platform-node belongs in
 * the `*-main.ts`, `platform.ts` or `node.ts` module that owns the layers, never in the plugin's core.
 */
const platformNodeReaders = [
  // The LAN carrier's `NodeSocketServer`/`NodeSocket` transport; it should be supplied by the plugin's entry module.
  "plugins/carrier-lan/src/carrier.ts: from '@effect/platform-node/NodeSocketServer",
  "plugins/carrier-lan/src/carrier.ts: from '@effect/platform-node/NodeSocket",
  // The fleet's `NodeCrypto` default: a runtime service built where the plugin is composed, not at its entry module.
  "plugins/fleet/src/plugin.ts: from '@effect/platform-node/NodeCrypto",
  // The portals plugin's `NodeSocket` client, built inline in the plugin instead of its `node.ts`.
  "plugins/portals/src/plugin.ts: from '@effect/platform-node/NodeSocket",
  // The movable scratch dir's `NodeSocket`, likewise inline.
  "plugins/processes/src/movable-scratch.ts: from '@effect/platform-node/NodeSocket",
  // The supervisor daemon: a process entry module that has not taken a `-main.ts` name yet.
  "plugins/processes/src/supervisor/daemon.ts: from '@effect/platform-node/NodeRuntime",
  "plugins/processes/src/supervisor/daemon.ts: from '@effect/platform-node/NodeServices",
  // A type-only `HttpAgentOptions`: the pinning options of the Node HTTP client leak into a plugin's own source.
  "plugins/web-tools/src/pinned-lookup.ts: from '@effect/platform-node/NodeHttpClient",
]

/**
 * Every import of a native pseudo-terminal binding. A pty has no Effect service (`effect/process` spawns pipes, never a
 * terminal), so the processes supervisor reaches the prebuilt `@lydell/node-pty` (darwin and linux binaries, no build
 * step) through one adapter, loaded only when a terminal starts; nothing else in the repository may load it.
 */
const ptyAdapters = ["plugins/processes/src/supervisor/pty.ts: import('@lydell/node-pty"]

const ptySpecifier = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`](?:@lydell\/)?node-pty(?=["'`])/gu

const sourceFile = /\.(?:[cm]?[jt]s|tsx)$/u
// Static imports and re-exports, dynamic `import()` and `require()`, also inside template strings that become child scripts.
const nodeSpecifier =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`](?:node:[\w/]+|(?:assert|async_hooks|buffer|child_process|cluster|crypto|dgram|dns|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|querystring|readline|stream|string_decoder|timers|tls|tty|url|util|v8|vm|worker_threads|zlib)(?:\/[\w]+)?(?=["'`]))/gu
// `globalThis.process`, or a bare `process.` member only the Node global has (a child-process handle also has `pid`, `kill`, `stdout`, `exitCode`…).
const processGlobal =
  /\bglobalThis\s*\.\s*process\b|(?<![\w$.])process\s*\.\s*(?:env|argv|execPath|execArgv|platform|arch|versions?|cwd|chdir|exit\b|ppid|on|once|off|addListener|removeListener|listeners|emitWarning|nextTick|hrtime|memoryUsage|uptime|umask|title)\b/u
// The same shapes, for `@effect/platform-node`: static imports and re-exports, dynamic `import()` and `require()`.
const platformNodeSpecifier = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]@effect\/platform-node(?:\/[\w]+)?(?=["'`])/gu
// `worker-main.ts`, `platform.ts`, `node.ts`: the module a plugin composes its Node layers in.
const entryModule = /(?:^|\/)(?:[^/]+-main|platform|node)\.tsx?$/u
// A plugin's library code: `plugins/<plugin>/src/**`, minus those entry modules and the tests beside them.
const pluginLibrarySource = (file: string) => /^plugins\/[^/]+\/src\//u.test(file) && sourceFile.test(file) && !testFile.test(file) && !entryModule.test(file)
// Test files, test helpers (the test kits `packages/web-testing` and `packages/cli-testing` among them) and the fixture
// scripts tests spawn.
const testFile = /(?:^|\/)(?:test|tests|__tests__|fixtures)\/|^packages\/(?:web|cli)-testing\/|\.(?:test|spec)\.[cm]?[jt]sx?$/u

const workspaceSources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
  const files = (yield* fs.glob(['**/*', '!**/node_modules', '!**/dist', '!tooling/antislop', '!poc/*/.venv'], { root })).filter(file => sourceFile.test(file))

  assert.isAbove(files.length, 100, 'the scan reached the workspace sources')
  const read = (file: string) => fs.readFileString(path.join(root, file))
  return { files, read }
})

describe('node:* imports', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('appear only at the listed adapters', () =>
      Effect.gen(function* () {
        const sources = yield* workspaceSources
        const found = yield* Effect.forEach(
          // This file names the allowed imports itself.
          sources.files.filter(file => file !== 'packages/transport/test/no-node-imports.test.ts'),
          file => Effect.map(sources.read(file), text => Array.from(text.matchAll(nodeSpecifier), match => `${file}: ${match[0]}`)),
          { concurrency: 32 },
        )
        assert.deepStrictEqual(found.flat(), adapters)
      }),
    )

    it.effect('a native pty binding loads only at the supervisor pty adapter', () =>
      Effect.gen(function* () {
        const sources = yield* workspaceSources
        const found = yield* Effect.forEach(
          // This file names the allowed imports itself.
          sources.files.filter(file => file !== 'packages/transport/test/no-node-imports.test.ts'),
          file => Effect.map(sources.read(file), text => Array.from(text.matchAll(ptySpecifier), match => `${file}: ${match[0]}`)),
          { concurrency: 32 },
        )
        assert.deepStrictEqual(found.flat(), ptyAdapters)
      }),
    )

    it.effect('plugin library code reaches @effect/platform-node only at the frozen list', () =>
      Effect.gen(function* () {
        const sources = yield* workspaceSources
        const found = yield* Effect.forEach(
          // This file names the allowed imports itself.
          sources.files.filter(file => file !== 'packages/transport/test/no-node-imports.test.ts' && pluginLibrarySource(file)),
          file => Effect.map(sources.read(file), text => Array.from(text.matchAll(platformNodeSpecifier), match => `${file}: ${match[0]}`)),
          { concurrency: 32 },
        )
        assert.deepStrictEqual(found.flat(), platformNodeReaders)
      }),
    )

    it.effect('the host adapters the allowlist carries are named in AGENTS.md', () =>
      Effect.gen(function* () {
        const sources = yield* workspaceSources
        const agents = yield* sources.read('AGENTS.md')
        const start = agents.indexOf('## Effect')
        const end = agents.indexOf('## Toolchain')
        assert.isAbove(start, 0, 'AGENTS.md has an Effect section')
        assert.isAbove(end, start, 'the Effect section ends at the Toolchain section')
        const effect = agents.slice(start, end)
        const listed = [
          ...new Set([...adapters, ...processReaders].map(entry => entry.split(':')[0] ?? entry).filter(file => file.startsWith('packages/host/src/'))),
        ]
        assert.deepStrictEqual(listed, hostAdapters, 'every host adapter in the allowlist is in `hostAdapters`')
        assert.deepStrictEqual(
          hostAdapters.filter(adapter => !effect.includes(adapter)),
          [],
          'AGENTS.md Effect rule 5 names every host adapter, so the allowlist cannot grow undocumented',
        )
      }),
    )

    it('the platform-node pattern sees an import, a dynamic import and a require', () => {
      const flagged = [
        "import * as NodeSocket from '@effect/platform-node/NodeSocket'",
        "import type { HttpAgentOptions } from '@effect/platform-node/NodeHttpClient'",
        "const socket = await import('@effect/platform-node/NodeSocketServer')",
        'const runtime = require("@effect/platform-node/NodeRuntime")',
      ]
      const allowed = [
        "// Defaults to `@effect/platform-node`'s WebSocket server.",
        "import * as Host from '@notrecode/host'",
        "import { NodeSocket } from './node.ts'",
      ]
      assert.deepStrictEqual(
        flagged.filter(text => text.match(platformNodeSpecifier) === null),
        [],
      )
      assert.deepStrictEqual(
        allowed.filter(text => text.match(platformNodeSpecifier) !== null),
        [],
      )
    })

    it.effect('the process global is read only at the listed files', () =>
      Effect.gen(function* () {
        const sources = yield* workspaceSources
        const found = yield* Effect.forEach(
          sources.files.filter(file => !testFile.test(file)),
          file => Effect.map(sources.read(file), text => (processGlobal.test(text) ? [file] : [])),
          { concurrency: 32 },
        )
        assert.deepStrictEqual(found.flat().sort(), [...processReaders].sort())
      }),
    )

    it('the process pattern tells the global from a child-process handle', () => {
      const flagged = [
        'globalThis.process.env',
        'process.argv.slice(2)',
        'process.exit(1)',
        'globalThis.process.exitCode = 1',
        "process.on('SIGINT', f)",
        'process.cwd()',
      ]
      const allowed = [
        'handle.process.kill()',
        'process.kill({ killSignal })',
        'process.stdin',
        'process.pid ?? null',
        'record.process.status',
        'process.exitCode.pipe(f)',
      ]
      assert.deepStrictEqual(
        flagged.filter(text => !processGlobal.test(text)),
        [],
      )
      assert.deepStrictEqual(
        allowed.filter(text => processGlobal.test(text)),
        [],
      )
    })

    it('the import pattern sees a bare built-in, not only a `node:` name', () => {
      const flagged = [`node -p 'require("os").arch()'`, "import { readFileSync } from 'fs'", "const vm = require('vm')", "await import('node:path')"]
      const allowed = ["import { readFile } from './fs.ts'", 'process.arch', "from '@notrecode/host'"]
      assert.deepStrictEqual(
        flagged.filter(text => text.match(nodeSpecifier) === null),
        [],
      )
      assert.deepStrictEqual(
        allowed.filter(text => text.match(nodeSpecifier) !== null),
        [],
      )
    })
  })
})
