/**
 * Every `node:*` import in the repository, each at an adapter with no Effect equivalent. Adding a line here is a review
 * decision: prefer an Effect platform service.
 */
export const adapters: ReadonlyArray<string> = [
  // The probe the heap-cap test writes stands in for the web watch child and prints the heap limit V8 gave it: a plain
  // child script with no Effect runtime, and no Effect service reads V8's heap statistics.
  "apps/cli/test/hot-web-heap.test.ts: from 'node:v8",
  // The rollback proof's preload: a CJS file the test writes and every `notre serve` of the scratch home loads, which kills
  // the successor once the lock or the record names it. `require('fs')` is that child's import, not this file's.
  "apps/cli/test/serve-takeover.system.test.ts: require('fs",
  // The stand-in for the web build the test writes into its scratch checkout: a plain child script that writes a page in
  // milliseconds. The imports are that child's, not this file's.
  "apps/cli/test/web-updates.system.test.ts: from 'node:child_process",
  "apps/cli/test/web-updates.system.test.ts: from 'node:fs",
  // The conformance test's `bare.ts` fixture: this string *is* the plugin source the rule has to reject, so the bare
  // specifier is the subject of the test, not an import this process makes.
  "packages/conformance/test/plugin-checks.test.ts: import('child_process",
  // `enableCompileCache`: the runtime's own V8 compile cache is a Node built-in, and no Effect service compiles a module.
  "packages/host/src/compile-cache.ts: from 'node:module",
  // The same adapter lists and prunes the cache directories of earlier builds, before the first chunk loads: no Effect
  // service runs that early in a CLI start.
  "packages/host/src/compile-cache.ts: from 'node:fs",
  // `FileStamp`: Effect's `FileSystem.Info` has no ctime and keeps mtime in milliseconds; a content memo needs both in nanoseconds.
  "packages/host/src/file-stamp.ts: from 'node:fs",
  "packages/host/src/file-stamp.ts: from 'node:fs/promises",
  // `capHeapGrowth`: V8's heap flags of a running process; no Effect service reaches the engine's heap policy.
  "packages/host/src/heap-growth.ts: from 'node:v8",
  // Its test's child prints V8's flag tag, the one value that says which flags are on.
  "packages/host/test/fixtures/heap-growth-child.ts: from 'node:v8",
  // `Host.networkAddresses`, `Host.totalMemory`, `Host.freeMemory`, `Host.cpuTimes` and `Host.loadAverage`: no Effect service lists the machine's interfaces, memory or CPU counters; a wildcard bind is reachable at each of them.
  "packages/host/src/os-node.ts: from 'node:os",
  // `titleProcess`: Linux keeps a process's `comm` in `/proc/self/comm`, the only name a system monitor reads, and no Effect service writes a kernel file.
  "packages/host/src/process-name.ts: from 'node:fs",
  // `SourceRevision`: a module load hook is Node's own loader API and answers synchronously, before any Effect runtime loads,
  // and so must the git read and the hash behind it. Effect's process, digest and file services all answer later.
  "packages/host/src/source-revision.ts: from 'node:child_process",
  "packages/host/src/source-revision.ts: from 'node:crypto",
  "packages/host/src/source-revision.ts: from 'node:fs",
  "packages/host/src/source-revision.ts: from 'node:module",
  "packages/host/src/source-revision.ts: from 'node:url",
  // The minimal boot-closure probe registers a module load hook before it imports anything, to list every file a solo
  // boot evaluates: a module load hook is Node's own loader API, and no Effect service observes which modules load.
  "packages/runtime/test/boot-closure-probe.ts: from 'node:module",
  // The same module load hook under the SDK's in-process client, to list what a client without the agent loop evaluates.
  "packages/sdk/test/local-closure-probe.ts: from 'node:module",
  // The growth guard counts the rows every plugin's statements return and multiplies a home's tables: the driver's own
  // prototype is the one place all of them pass, and no Effect service sees them.
  "packages/sdk/test/fixtures-read-cost.ts: from 'node:sqlite",
  // Cold segments are zstd files: the Web `CompressionStream` has no zstd format and no Effect service compresses.
  "packages/storage/src/zstd-node.ts: from 'node:zlib",
  // The database's log is copied on a thread of its own: no Effect service starts a worker from text, and the thread loads
  // nothing but Node's own SQLite.
  "packages/storage/src/log-copier.ts: from 'node:worker_threads",
  "packages/storage/src/log-copier.ts: require('node:sqlite",
  "packages/storage/src/log-copier.ts: require('node:url",
  "packages/storage/src/log-copier.ts: require('node:worker_threads",
  // `freeDiskBytes`: what is free beside the database, which backups and the search index's fill check; no `statfs` in Effect.
  "packages/storage/src/free-disk.ts: import('node:fs/promises",
  // `NodeHttpServer.make` needs the `node:http` server factory; every Node HTTP server binds through `makeNodeHttpServer`.
  "packages/transport/src/node-server.ts: from 'node:http",
  // The warm-session system test writes a heap snapshot of its own process to prove a running turn keeps no spool: no
  // Effect platform service takes one.
  "plugins/agent-runtimes/test/claude-live.system.test.ts: from 'node:v8",
  // The fake `claude` a test spawns replays a recorded capture of the real CLI: a plain child script with no Effect
  // runtime in its process, which reads its capture file and nothing else.
  "plugins/agent-runtimes/test/fixtures/claude-live/fake-claude.mjs: from 'node:fs",
  // The fake `agy` leaves a command running in a process group of its own, as the real one does after its answer, with no
  // Effect runtime in its process.
  "plugins/agent-runtimes/test/fixtures/fake-antigravity.mjs: from 'node:child_process",
  // The fake warm `claude` (shaped after those captures) answers any number of turns: it records its starts and waits on
  // a gate file a test writes, with no Effect runtime in its process. It starts one silent tool the way claude does.
  "plugins/agent-runtimes/test/fixtures/fake-claude-warm.mjs: from 'node:child_process",
  "plugins/agent-runtimes/test/fixtures/fake-claude-warm.mjs: from 'node:fs",
  // The fake `opencode serve` a message joins a running turn through: an HTTP server in a plain child script.
  "plugins/agent-runtimes/test/fixtures/fake-opencode.mjs: from 'node:http",
  // The fake CLIs read the file their prompt names, as the real ones do with a message too long for a command line, with
  // no Effect runtime in their process.
  "plugins/agent-runtimes/test/fixtures/prompt-file.mjs: from 'node:fs",
  // The fake subscription CLIs append one line per start to a test's spawn log, with no Effect runtime in their process.
  "plugins/ai-accounts/test/fixtures/fake-cli.mjs: from 'node:fs",
  // The fake login CLI the cancel test writes spawns a helper and records both pids: the imports are that child's, the
  // process group a cancelled login must kill, not this file's.
  "plugins/ai-accounts/test/interactive-login-cancel.test.ts: from 'node:child_process",
  "plugins/ai-accounts/test/interactive-login-cancel.test.ts: from 'node:fs",
  // The archive's gzip level: the Web `CompressionStream` ignores `level` in Node (measured: the same bytes at 1, 6 and 9),
  // and no Effect service compresses. Loaded lazily, so a host with no zlib keeps the Web encoder and its default.
  "plugins/backup/src/compression.ts: import('node:zlib",
  // DevTools' files are copied out of Chromium into the home the first time somebody opens them. The sidecar that owns the
  // browser is a plain child with no Effect runtime, and loads this only then.
  "plugins/agent-browser/src/sidecar.ts: import('node:fs/promises",
  // The same child hands the page's pictures to the Chromium that makes a video of them, as bytes on a port of this machine.
  "plugins/agent-browser/src/encoder-feed.ts: import('node:http",
  // It writes the small extension that films a tab into that browser's profile, and asks whether this account may open a
  // graphics card, before the browser starts.
  "plugins/agent-browser/src/tab-video.ts: import('node:fs/promises",
  "plugins/agent-browser/src/graphics.ts: import('node:fs/promises",
  // The fake `browse` answers what the real one printed, from the page a test writes, and records what it was asked: a plain
  // child script with no Effect runtime in its process.
  "plugins/browser-use/test/fixtures/fake-browse.mjs: from 'node:fs",
  // The disk scan's child reads folders synchronously: one Effect per file costs several times the read, and Effect's
  // `FileSystem` has no synchronous call. Only that child loads it.
  "plugins/disk/src/folder-sync.ts: from 'node:fs",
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
  // The worker's `-e` program counts the entries of the workspace it runs in: `require("fs")` is the child's import.
  'plugins/fleet/test/exec.test.ts: require("fs',
  // The unwritable-directory test's `-e` program holds its run open until the test writes the release file, which it polls
  // for: `require("fs")` is the child's import, not this file's.
  'plugins/fleet/test/exec.test.ts: require("fs',
  // A Windows worker's free disk: Windows has no `df`, and Effect's `FileSystem` has no `statfs`.
  "plugins/fleet/src/host-reading.ts: import('node:fs/promises",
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
  // The worker portal's dev server is a plain Node program the worker's supervisor runs, with no Effect runtime in its
  // process: `require('node:http')` is the child's import, not this file's.
  "plugins/portals/test/worker-portal.system.test.ts: require('node:http",
  // The watch test's waiter children exit when a flag file appears, with no Effect runtime in their process:
  // `existsSync` is the child's import, not this file's.
  "plugins/processes/test/processes-watch.system.test.ts: from 'node:fs",
  // The reclaim step's free-space check before it rewrites pages: `statfs` again, which Effect's `FileSystem` lacks.
  "plugins/runs/src/free-space-node.ts: from 'node:fs/promises",
  // The key holder sends to https only, and Effect's HTTP server has no TLS listener: its test service is a real one.
  "plugins/secret-sharing/test/fixtures/test-service.ts: from 'node:https",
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
  // The native-cores bench times plain functions against native binaries, in a hand-run script with no Effect runtime in
  // the process.
  "poc/native-cores/bench.mjs: from 'node:child_process",
  "poc/native-cores/bench.mjs: from 'node:fs",
  "poc/native-cores/bench.mjs: from 'node:module",
  "poc/native-cores/bench.mjs: from 'node:path",
  "poc/native-cores/bench.mjs: from 'node:url",
  // The table of every way a test can take a tracked file (copied, linked, moved, opened, streamed, sent to a child or a
  // worker) calls Node's own functions, because those are what the recorder wraps: the imports are those of the test file
  // and the child scripts it writes in a scratch checkout, not this file's.
  'tooling/cache/test/run-unit.system.test.ts: from "node:fs',
  'tooling/cache/test/run-unit.system.test.ts: require("node:worker_threads',
  'tooling/cache/test/run-unit.system.test.ts: require("node:fs',
  "tooling/cache/test/run-unit.system.test.ts: from 'node:child_process",
  "tooling/cache/test/run-unit.system.test.ts: from 'node:fs",
  "tooling/cache/test/run-unit.system.test.ts: from 'node:fs/promises",
  "tooling/cache/test/run-unit.system.test.ts: from 'node:module",
  "tooling/cache/test/run-unit.system.test.ts: from 'node:os",
  "tooling/cache/test/run-unit.system.test.ts: from 'node:path",
  "tooling/cache/test/run-unit.system.test.ts: from 'node:url",
  "tooling/cache/test/run-unit.system.test.ts: from 'node:util",
  "tooling/cache/test/run-unit.system.test.ts: from 'node:worker_threads",
  // The Rspack edit-loop PoC times two bundlers' watchers over IPC, in hand-run scripts with no Effect runtime: worker
  // processes, `/proc`, and the synchronous file writes the clock starts on.
  "poc/rspack-edit-loop/alternate.mjs: from 'node:child_process",
  "poc/rspack-edit-loop/alternate.mjs: from 'node:crypto",
  "poc/rspack-edit-loop/alternate.mjs: from 'node:fs",
  "poc/rspack-edit-loop/alternate.mjs: from 'node:os",
  "poc/rspack-edit-loop/alternate.mjs: from 'node:path",
  "poc/rspack-edit-loop/worker.mjs: from 'node:fs",
  "poc/rspack-edit-loop/worker.mjs: from 'node:path",
  "poc/rspack-edit-loop/worker.mjs: from 'node:url",
  "poc/rspack-edit-loop/yumcss-rspack.mjs: from 'node:fs",
  "poc/rspack-edit-loop/yumcss-rspack.mjs: from 'node:path",
  // The planted case of a worker nothing records: `require("fs")` is the import of the worker the scratch test starts.
  'tooling/cache/test/untracked-passes.system.test.ts: require("fs',
  // The boot-set probe registers Node's module load hook to list which bundle files one command loads: Node's own loader
  // API, which no Effect service observes, in a process `boot-set.system.test.ts` spawns.
  "tooling/composition/test/boot-set-probe.ts: from 'node:module",
  // The coverage recorder of main-check's recording run asks V8's inspector for each file's precise coverage and reads the
  // modules it loaded to map it: Node's own profiler, in the test worker, which no Effect service observes.
  "tooling/vitest/trace-coverage.ts: from 'node:fs",
  "tooling/vitest/trace-coverage.ts: from 'node:inspector",
  "tooling/vitest/trace-coverage.ts: from 'node:module",
  // A tool run in the test's own process prints into a string: Node's `Console` over that stream formats values, groups and
  // tables as the started tool does, and Effect has no such formatter.
  "tooling/vitest/run-program.ts: from 'node:console",
  // The recorder `regen --check` preloads into a generator's check wraps the Node fs module, the child-process and worker
  // constructors and the module loader, to key the check on what it really read; no Effect service can observe them.
  "tooling/gate-cache/record-reads.ts: from 'node:fs",
  "tooling/gate-cache/record-reads.ts: from 'node:module",
  "tooling/gate-cache/record-reads.ts: from 'node:child_process",
  "tooling/gate-cache/record-reads.ts: from 'node:worker_threads",
  // The recorder's test writes the small check it records, a plain child script that reads, lists and spawns through Node
  // itself, and a second one that starts a program nobody watches: the imports are those children's, not this file's.
  "tooling/gate-cache/test/recorded.test.ts: from 'node:child_process",
  "tooling/gate-cache/test/recorded.test.ts: from 'node:child_process",
  "tooling/gate-cache/test/recorded.test.ts: from 'node:fs",
  "tooling/gate-cache/test/recorded.test.ts: from 'node:fs/promises",
  // The read tracer of main-check's recording run wraps the Node fs module itself, which no Effect service can observe,
  // and republishes the wrapped functions to ESM importers through `syncBuiltinESMExports`.
  "tooling/vitest/trace-reads.ts: from 'node:fs",
  "tooling/vitest/trace-reads.ts: from 'node:module",
  // The same tracer marks a file that starts a child or a worker thread over this checkout: it wraps both constructors and
  // calls neither, and their reads are the ones no trace in this process can see.
  "tooling/vitest/trace-reads.ts: from 'node:child_process",
  "tooling/vitest/trace-reads.ts: from 'node:worker_threads",
  // main's full run waits for a landing gate between two test files: the wait blocks the test worker before the next file
  // is imported, which no Effect service can do (they are async, and a previous file's fake timers would hold them).
  "tooling/vitest/yield-to-gate.ts: from 'node:fs",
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
  // The page socket's own test: it has to read the WebSocket wire the page writes — the handshake's accept key and each
  // frame, masked, in order — because the question is what bytes leave the socket. Effect's `ws` server hides frames.
  "packages/web-testing/test/page-socket-cut.test.ts: from 'node:crypto",
  "packages/web-testing/test/page-socket-cut.test.ts: from 'node:http",
  "packages/web-testing/test/page-socket-cut.test.ts: from 'node:net",
  // The Device Cockpit helper guard is a child script the plugin writes into its installed agent tool: its own code
  // imports Node's crypto and fs, with no Effect runtime in that process.
  "plugins/device-cockpit/src/server/agent-ios-helper-guard.ts: from 'node:crypto",
  "plugins/device-cockpit/src/server/agent-ios-helper-guard.ts: from 'node:fs",
  // The Device Cockpit launcher is another child script written for the agent tool, spawning the installed program and
  // checking its local files.
  "plugins/device-cockpit/src/server/agent-launcher-script.ts: from 'node:child_process",
  "plugins/device-cockpit/src/server/agent-launcher-script.ts: from 'node:fs",
  "plugins/device-cockpit/src/server/agent-launcher-script.ts: from 'node:net",
  // The Device Cockpit tests' one synchronous adapter covers fixture setup, generated child scripts and module
  // constants, where Effect's promise-based platform services cannot answer.
  "plugins/device-cockpit/test/support/node-sync.ts: from 'node:fs",
  "plugins/device-cockpit/test/support/node-sync.ts: from 'node:fs/promises",
  "plugins/device-cockpit/test/support/node-sync.ts: from 'node:child_process",
  "plugins/device-cockpit/test/support/node-sync.ts: from 'node:path",
  "plugins/device-cockpit/test/support/node-sync.ts: from 'node:os",
  "plugins/device-cockpit/test/support/node-sync.ts: from 'node:url",
  "plugins/device-cockpit/test/support/node-sync.ts: from 'node:crypto",
  // The Device Cockpit fake hubs and platform tests write child scripts: the imports belong to the programs those
  // tests spawn, not to this repository's process.
  "plugins/device-cockpit/test/server/android-command-runner.system.test.ts: require('node:child_process",
  "plugins/device-cockpit/test/server/android-command-runner.system.test.ts: require('node:fs",
  "plugins/device-cockpit/test/server/android-sdk.system.test.ts: require('node:fs",
  "plugins/device-cockpit/test/server/android-sdk.system.test.ts: require('node:fs",
  "plugins/device-cockpit/test/server/android-sdk.system.test.ts: require('node:fs",
  "plugins/device-cockpit/test/server/device-flow.system.test.ts: from 'node:http",
  "plugins/device-cockpit/test/server/device-flow.system.test.ts: from 'node:fs",
  "plugins/device-cockpit/test/server/device-flow.system.test.ts: from 'node:path",
  "plugins/device-cockpit/test/server/device-flow.system.test.ts: from 'node:url",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:http",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:fs",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:child_process",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:url",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:path",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:fs",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:http",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:http",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:fs",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:fs",
  "plugins/device-cockpit/test/server/device-hub-real.system.test.ts: from 'node:fs",
  "plugins/device-cockpit/test/server/device-platform-android.system.test.ts: require('node:fs",
  "plugins/device-cockpit/test/server/device-platform-android.system.test.ts: require('node:path",
  "plugins/device-cockpit/test/server/device-platform-ios.system.test.ts: require('node:fs",
  "plugins/device-cockpit/test/server/device-platform-ios.system.test.ts: require('node:path",
  // The fake agent program the platform tests spawn: it writes its daemon registration and reads its log, with no
  // Effect runtime in that process.
  "plugins/device-cockpit/test/support/fixtures/fake-agent-device.mjs: from 'node:fs",
  "plugins/device-cockpit/test/support/fixtures/fake-agent-device.mjs: from 'node:path",
]

/**
 * Every source file that reads the Node `process` global. `@notrecode/host` (`Host`) covers what Effect has no service
 * for; everything else is `Stdio`, `Config` or `effect/process`. Tests and the child scripts they spawn may use it.
 */
export const processReaders: ReadonlyArray<string> = [
  // `SourcePin.start`: before any Effect runtime loads, a checkout made whole again starts the same process in place (`process.execve`).
  'packages/host/src/source-revision.ts',
  // `capHeapGrowth` runs before any Effect runtime and skips Bun, whose engine has no V8 flags.
  'packages/host/src/heap-growth.ts',
  // The Host adapter itself.
  'packages/host/src/node.ts',
  // The name every process notrecode starts gives itself: `process.title` and, on Linux, `/proc/self/comm`.
  'packages/host/src/process-name.ts',
  // The key holder compares who owns its folder with the user it runs as: neither Effect nor the Host adapter names that user.
  'plugins/secret-sharing/src/holder/state.ts',
  // The CLI entry answers `notre --version` from argv before it loads any chunk or Effect runtime (warm start).
  'apps/cli/src/main.ts',
  // The systemd unit handoff moves `NOTIFY_SOCKET` in this process's own environment before any Effect runtime exists.
  'apps/cli/src/serve-unit.ts',
  // A hot successor takes `NOTRECODE_HOT_SINCE` out of its own environment, so no child it starts inherits it: Effect reads
  // the environment (`Config`) but has no way to delete from it.
  'apps/cli/src/serve-successor.ts',
  // The release build spawns the web UI build with the interpreter running it, before any Effect runtime owns that path.
  'apps/cli/web-assets.ts',
  // The web build pins `NODE_ENV=production` around Vite, which decides `isProduction` from that variable and not from
  // `mode`; a test runner's `NODE_ENV=test` would otherwise build a bundle (and a budget) nobody downloads.
  'apps/web/src/build.ts',
  // The size report names the zlib that measured it (`process.versions.zlib`): two versions differ by some 500 B on the
  // same build, and no Effect service or Host adapter tells it.
  'apps/web/src/bundle-size.ts',
  // A test worker's dev server serves one session after another: each session's environment becomes the process's own, which
  // the children it starts inherit, and Effect reads the environment (`Config`) but has no way to set it. It also reports
  // its resident memory, so the worker replaces a server that grew.
  'apps/web/src/dev-sessions.ts',
  // The supervisor daemon runs itself only when started as `node daemon.ts` (a source checkout); a compiled binary
  // imports it through `notre __supervisor` instead, before any Effect runtime exists.
  'plugins/processes/src/supervisor/daemon.ts',
  // The agent runtimes' keeper runs itself the same way when started as `node keeper-main.ts` from a checkout.
  'plugins/agent-runtimes/src/keeper/keeper-main.ts',
  // The backup plugin's child entry points (gate backup, full archive check, database copy) are that same shape: each runs itself when
  // started as `node backup-main.ts` / `check-archive-main.ts`, names its pid and working copies from `process`, and a
  // bundle re-enters them as `notre __backup` / `notre __check-archive`.
  'plugins/backup/src/backup-main.ts',
  'plugins/backup/src/check-archive-main.ts',
  'plugins/backup/src/database-copy-main.ts',
  // The search child of `fs.grep`, the same shape: it runs itself as `node grep-main.ts`, a bundle as `notre __grep`.
  'plugins/tools-core/src/grep-main.ts',
  // The disk scan's child, the same shape: `node walk-main.ts`, a bundle as `notre __disk-walk`.
  'plugins/disk/src/walk-main.ts',
  // The server's long database reads, the same shape: `node database-reader-main.ts`, a bundle as `notre __database-reader`.
  'packages/runtime/src/database-reader-main.ts',
  // The codemode sandbox child talks to its parent over the raw process channel, before any Effect runtime exists.
  'plugins/codemode/src/sandbox-runner.ts',
  // The disk plugin reads the home it measures (`NOTRECODE_HOME`, then `HOME`) and the platform that says whether the volume
  // can share bytes between copies. Both are read once while the plugin sets itself up: `Config` needs a provider every
  // embedder and this plugin's own tests would have to carry, and no Effect service knows the platform.
  'plugins/disk/src/plugin.ts',
  // The agent-browser sidecar child reads its profile directory from argv and talks over stdin/stdout, before any Effect
  // runtime exists; the supervisor that spawns it is a normal Effect service.
  'plugins/agent-browser/src/sidecar.ts',
  // The leak globalSetup points TMPDIR at this run's own temporary root in vitest's main process, before any worker or
  // child exists to inherit it: Effect reads the environment (`Config`) but has no way to set it.
  'tooling/test-leaks/global.ts',
  // The heavy-work queue is asked before a check starts, by a plain script: it reads and sets the slot token in its own
  // environment, which the children it starts inherit, and leaves with the queue's exit code when it gets no slot.
  'tooling/heavy-queue/admit.ts',
  'tooling/typecheck/main.ts',
  // The x64 fallback check hands `node -p process.arch` to the x64 child it spawns: the arch it prints is the child's,
  // and this source reads no `process` global of its own.
  'verification/src/checks/assist-x64.ts',
  // A hand-run bus bench takes its event count and `--json` from `argv`, before any Effect runtime exists; every layer it
  // measures runs through Effect services.
  'packages/events-bus/bench/append-breakdown.ts',
  // The follow bench takes its follower count and window from `argv` and reads its own CPU time: the process it measures
  // is the one it lives in, and the supervisor it drives runs in a child this number never covers.
  'plugins/processes/bench/follow.ts',
  // Astro loads its config itself, outside any Effect runtime: the site URL and output directory come from the build's environment.
  'docs/site/astro.config.mjs',
  // The read recorder takes its folder and its id from the variables its parent process set, before any Effect runtime.
  'tooling/gate-cache/record-reads.ts',
  // The read trace compares the variables a test hands a child with the worker's own, to tell whether one names this
  // checkout; it runs as a Vitest setup file, outside any Effect runtime.
  'tooling/vitest/trace-reads.ts',
  // Tests run a tool's program in the test worker as its own start would run: the environment a start inherits, and the
  // exit code a program sets for its process, which is the worker's and is put back after each run.
  'tooling/vitest/run-program.ts',
  // The system tests' Node children inherit the worker's environment: a setup file names the shared V8 compile cache there
  // before a test starts one, and the global setup reads a caller's own `NODE_COMPILE_CACHE`; neither runs inside an Effect runtime.
  'tooling/vitest/compile-cache.ts',
  'tooling/vitest/compile-cache-global.ts',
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
  // The thread-reads bench takes its thread size from `argv`; the store it measures is a scratch SQLite file.
  'verification/bench/thread-reads/reads.ts',
  // The media-reads bench: the same, for the reading behind the Media panel.
  'verification/bench/media-reads/reads.ts',
  // The rail bench takes its thread size from `argv`; the store it measures runs in memory through Effect services.
  'verification/bench/rail-turns/turns.ts',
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
  'poc/native-cores/bench.mjs',
  // Two bundler watchers driven over IPC, and the arguments of a hand-run script.
  'poc/rspack-edit-loop/alternate.mjs',
  'poc/rspack-edit-loop/worker.mjs',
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
  // A Vitest setup file, loaded in the test worker before any Effect runs: it reads the lock folder from its environment
  // and asks with signal 0 whether the gate's pid lives, synchronously (its `node:fs` entry above says why).
  'tooling/vitest/yield-to-gate.ts',
  // A measured CLI child prints its own resident memory as it exits, from the hook this bench gives it on its command line:
  // no Effect runtime of ours lives in that child, and Linux carries the parent's peak into `resourceUsage().maxRSS`.
  'verification/bench/slim-distribution/measure.ts',
  // `test:remote -- wait` hands its own process to hold.pl (`process.execve`), which Effect has no way to do.
  'tooling/test-remote/main.ts',
  // Started again by hold.pl: when the client itself does not load, no Effect runtime is there to set the exit code.
  'tooling/test-remote/again.ts',
  // The Device Cockpit helper guard is text written into a child script: the child reads `process.env` and its own
  // argv, with no Effect runtime in that process.
  'plugins/device-cockpit/src/server/agent-ios-helper-guard.ts',
  // The Device Cockpit launcher is another child script text: the child reads `process.env`, `process.argv` and its own
  // pid, with no Effect runtime in that process.
  'plugins/device-cockpit/src/server/agent-launcher-script.ts',
]

/**
 * The host adapters: `@notrecode/host` carries what Effect has no service for, and these files are its whole surface.
 * Each is named here with what it gives, so the lists above cannot grow undocumented; Effect rule 5 of
 * [AGENTS.md](../../AGENTS.md) sends its reader here.
 */
export const hostAdapters: ReadonlyArray<string> = [
  // `enableCompileCache`: the runtime's own V8 compile cache, and the listing and pruning of earlier builds' cache
  // directories, which no Effect service reaches before the first chunk of a CLI start.
  'packages/host/src/compile-cache.ts',
  // `FileStamp`: a file's change stamp (ctime and mtime in nanoseconds), which Effect's file info lacks. A
  // browser or worker provides `FileStamps.layerNone`.
  'packages/host/src/file-stamp.ts',
  // `capHeapGrowth`: V8's heap flags of a running process.
  'packages/host/src/heap-growth.ts',
  // The Host adapter itself: the process global, read through `globalThis`.
  'packages/host/src/node.ts',
  // `Host.networkAddresses`, `Host.totalMemory`, `Host.freeMemory`, `Host.cpuTimes`, `Host.loadAverage` and
  // `Host.niceness`: the machine's interfaces, memory and CPU counters, and a process's priority (`#os` outside a Worker).
  'packages/host/src/os-node.ts',
  // `titleProcess`: a process's own name, written to `/proc/self/comm` on Linux.
  'packages/host/src/process-name.ts',
  // `pinModules`: the module load hook that keeps a process on the revision it started from. Node asks it synchronously,
  // before any Effect runtime loads.
  'packages/host/src/source-revision.ts',
]

/**
 * Plugin library code that reaches `@effect/platform-node` today. Frozen: the audit moves these behind an entry module,
 * and this list only stops new ones. A plugin's `src/` runs on every host (golden rule 6), so platform-node belongs in
 * the `*-main.ts`, `platform.ts` or `node.ts` module that owns the layers, never in the plugin's core.
 */
export const platformNodeReaders: ReadonlyArray<string> = [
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
export const ptyAdapters: ReadonlyArray<string> = ["plugins/processes/src/supervisor/pty.ts: import('@lydell/node-pty"]
