# Time to first interaction

Run from the repository root, serially, on an otherwise comparable machine:

```sh
node verification/bench/tti/cli.ts
node verification/bench/tti/tui.ts
node apps/cli/build.ts --out-dir /tmp/notre-tti-build --no-binaries
node verification/bench/tti/web.ts /tmp/notre-tti-build/notre.mjs [runs=5] [desktop,phone-wifi,phone-4g]
```

Five samples per row; fresh isolated homes for terminal samples, source entry points (not the shipped bundle), warm OS caches. Web uses a built `notre serve --port 0`, a scripted-model scratch home, a seeded thread and fresh authenticated browser pages against one warm server. After the timed samples it records a separate Playwright trace in the scratch home, removed on teardown. The phone list includes opening Threads. CLI one-shot commands stop at first stdout; interactive commands wait for the REPL prompt on a PTY. TUI watches the end of the first synchronized paint and a queued key echoed by the application. These are wall times, including scheduling delays.

2026-11-29, Apple M4, macOS arm64, Node 24.11.1; load averages 42.60–45.59 during CLI, comparable contention for TUI, 8.28–8.82 during production web. Median (min–max), milliseconds:

| Surface                   | Median |      Range |
| ------------------------- | -----: | ---------: |
| `notre` prompt            |  12447 | 8638–13966 |
| `notre --help`            |   1727 |  1438–1907 |
| `notre threads list`      |  11072 | 8692–17223 |
| `notre chat` first stdout |   3592 |  3050–4011 |
| `notre repl` prompt       |   5892 |  5454–7005 |
| TUI first frame           |  13180 | 9699–14772 |
| TUI queued key accepted   |  13201 | 9712–14805 |
| Web desktop composer      |    255 |    254–280 |
| Web desktop thread list   |    250 |    246–264 |
| Web 390 px composer       |    255 |    255–266 |
| Web 390 px thread list    |    262 |    262–287 |

`notre chat` is a one-turn command, not the REPL; its first output is not evidence of an interactive chat prompt. The phone thread-list result includes opening the switcher. Contention and source-mode startup make these numbers unsuitable for comparison with the shipped-bundle budget in plans/03-harness.md.

## Built bundle against the source entry, before and after (2026-11-29)

The shipped bundle is what a person runs, and a source entry pays TypeScript loading on top of it. Measured on one host,
back to back, five fresh homes per row (`node verification/bench/tti/cli.ts <entry> 5`): AMD Ryzen 7 3800X, WSL2/ext4, Node 24.22.3,
load average 1.6–2.0, warm OS caches. `before` is `3478eeb7`, `after` is the two commits that follow it (a read
dispatches on the shipped command table instead of booting to write it; the REPL prompt is drawn before the boot
finishes). Medians, milliseconds:

| Entry                     | Workload                  | Before | After |
| ------------------------- | ------------------------- | -----: | ----: |
| `apps/cli/dist/notre.mjs` | `notre` prompt            |    762 |   360 |
|                           | `notre --help`            |    320 |   325 |
|                           | `notre threads list`      |   1065 |   491 |
|                           | `notre chat` first stdout |    300 |   300 |
|                           | `notre repl` prompt       |    759 |   339 |
| `apps/cli/src/main.ts`    | `notre` prompt            |   1999 |   915 |
|                           | `notre --help`            |    652 |   648 |
|                           | `notre threads list`      |   2281 |  2269 |
|                           | `notre chat` first stdout |    800 |   806 |
|                           | `notre repl` prompt       |   1963 |   904 |

`notre threads list` does not move from a source checkout, and cannot: narrowing a boot waits for `NOTRE_BUILD_ID`, because
there the shipped snapshot is the last build's and a plugin's own edit does not change it. The prompt rows move in both
entries, since the loop now draws before the runtime boots.

## TUI first frame, from the cache (2026-11-29)

`apps/tui/src/main.ts` — the `notrecode-tui` entry — used to load the loop, the view and the built-in screens before it
could draw anything, and then draw an empty sidebar until the kernel answered. It now paints its first frame from the
file the previous session left (`<home>/tui/first-frame.json`): one file read, one `Paint.frame` at the depth asked for,
and the loop's module graph loads behind it.

Measured back to back on one host, five fresh homes per row, `node apps/tui/bench/startup.ts 5`, sources, Apple M1 Pro,
macOS arm64, Node 24.21.0, load average 7–10. `before` is `c4762149`, `after` is the change that follows it. Median
(min–max), milliseconds:

| Sample                        |         Before |          After |
| ----------------------------- | -------------: | -------------: |
| first frame                   |  226 (192–362) |  178 (173–306) |
| kernel answered (`connected`) | 766 (710–1561) | 760 (697–1229) |

The rows are the point rather than the milliseconds: a frame carrying the thread list could not exist before `connected`,
and the first frame carries it now — 766 ms to 178 ms on this run. `verification/bench/tti/tui.ts` measures `notre tui` through the CLI,
which never enters this file (`apps/tui/src/cli/tui.ts` boots its own kernel first), so that path keeps its numbers
until `p5-tui-startup` lands.

Recorded first frame with three threads in the cache, 80×24, `--color none`, from a PTY (styled rows and blank lines
kept, ANSI dropped):

```
 notre tui  ○ connecting

 threads
   why the TUI draws twice
   q38 first frame
   the fleet report

 the threads this terminal drew last; the runtime is starting

```

The loop's own model still starts empty: `TuiModel.subscriptions` returns nothing until the connection is ready, so the
sidebar is empty again for the few hundred milliseconds between the painted frame and the kernel's answer, and the rows
return with the real snapshot when the kernel lists them. Seeding the loop from the same file means changing
`apps/tui/src/runtime.ts` and `apps/tui/src/app/model.ts`, which this change does not touch.

## CLI and TUI startup measured end to end (2026-11-30, before the O3 orders)

Every CLI and TUI row, five fresh homes each, from sources and from the bundle (`node apps/cli/build.ts --no-binaries`),
then CPU and heap profiles of the slow rows (`--cpu-prof --cpu-prof-interval 100`, `--heap-prof`, `NODE_V8_COVERAGE`,
`NOTRECODE_BOOT_TRACE=1`). Host: emi, AMD Ryzen 7 3800X, WSL2/ext4, Node 24.22.3, load 7–23. Medians, ms:

| Row                             | Sources | Bundle |
| ------------------------------- | ------: | -----: |
| `notre` prompt                  |   1 329 |    451 |
| `notre --help`                  |     770 |    410 |
| `notre threads list`            |   3 272 |    592 |
| `notre repl` prompt             |   1 254 |    464 |
| `notre --version`               |       — |     43 |
| `notre tui` first frame, `auto` |   7 595 |  2 123 |
| `notre tui` first frame, `off`  |   2 713 |  1 304 |
| `notrecode-tui` first frame     |     465 |    156 |

Where the time went, and the order that answered each cause (all thirteen landed):

1. Module compilation and, from sources, TypeScript stripping (678–1 180 ms self): an adapter for Node's compile cache
   (`packages/host/src/compile-cache.ts`, enabled in `apps/cli/src/main.ts` for every command but `--version`) and an ASCII-only bundle, which kept
   117 of 268 chunks out of UTF-16 (heapUsed 46 → 43 MB).
2. Root `--help` planned the flags of 413 operations it never prints (179 ms of 480, mostly a `Schema.Array` built per
   call in `plugins/mcp/src/schema-fields.ts`): root help plans no flag, and the per-call schemas are hoisted.
3. Bare `notre`, `notre repl` and `notre tui` ran the off-plugin guard, which loaded the runtime barrel and the 444 KiB built-in
   snapshot for a word no plugin owns: those commands skip the manifest and the lookup, and the REPL draws its prompt
   before the runtime is parsed.
4. `notre tui` drew only once a daemon attached or a kernel booted: it paints the cached first frame, runs its loop while the
   kernel boots, and the prompt draws before the shared server attaches.
5. Setups: the `plugin setup` rows were not own time (every setup starts at once; serialised own times are 0.2–11 ms), so
   the boot trace runs setups serially when tracing; `secret-tool` is found on first use, not by walking `PATH` twice at
   setup; a warm `migrate` reads the ledger once and opens no transaction.
6. `verification/bench/tti` runs the entry the way its shebang does, names the TUI rows' shared-server mode and stops their daemons.

What none of them moves: bootstrap plus the Effect core chunk is 180–230 ms before the CLI runs, and plugin resolution is
~400 ms of module evaluation on a full boot, so no booting command is under 200 ms on Node. The next lever is the thin
client in [plans/03-harness.md](../../../plans/03-harness.md#performance-budgets).

## `notre tui` and the prompt against the cold-start budget (2026-11-30)

The budget is a cold CLI start under 200 ms (`plans/03-harness.md#performance-budgets`); the TUI's first frame and first
key and the REPL prompt are held to it. Before is `main@origin` `599f19c6b`, after is branch `opus-tui-startup` at
`54e80693` (each commit carries its own numbers). What moved:

1. `notre tui` started its loop only once a runtime answered (a daemon spawned and attached, or a kernel booted in this
   process): the painted first frame ignored keys for 0.6–1.4 s. The loop now starts right after the paint on a
   connection that resolves later, and the boot starts once the loop has drawn (`runLocalTui` in
   `apps/cli/src/shared-server/thin-tui.ts`).
2. `cli.ts` imported `SharedRuntime` from `runtime.ts`, which made all of `@notrecode/runtime` (527 KB, `node:http`)
   eager for every command; the plugin API registration loaded the plugin host the same way.
3. `repl` and `tui` read the exposed manifest and ran the off-plugin lookup (the 450 KB built-in snapshot) before
   dispatch; bare `notre` built the whole command tree and an ICU collator.
4. Under `cli.sharedServer: auto` (the default) bare `notre` drew its prompt only once the shared server had spawned,
   booted the project and attached the terminal. The loop now draws first and attaches, or falls back to the in-process
   runtime, behind it (`runThinRepl`); what the attach prints lands above the line being edited.

Interleaved A/B on emi (AMD Ryzen 7 3800X, WSL2/ext4, Node 24.22.3), built bundles (`node apps/cli/build.ts
--no-binaries`), fresh home per sample, `NOTRECODE_SHARED_SERVER=off`, PTY for the prompt and the TUI (the key counts only
inside a synchronized paint, since before raw mode the pty echoes it itself). Medians, ms:

| Surface                  | Before | After |
| ------------------------ | -----: | ----: |
| `notre --help`           |    325 |   210 |
| `--help` pre-runtime row |    227 |   138 |
| bare `notre` prompt      |    330 |   205 |
| `notre repl` prompt      |    307 |   206 |
| `notre tui` first frame  |    300 |   176 |
| `notre tui` key drawn    |    830 |   355 |

Load 4.9–6.7, 7 samples per side, `599f19c6b` against `54e80693`. Bare `notre` under `cli.sharedServer: auto`, PTY until
`notre ›`, 5 samples per side, same session: fresh home (it starts the daemon) 1573 → 216 ms; a second terminal on a running
daemon 383 → 217 ms. An earlier run of `4700ee9c` at load 2.3–3.7 read `--help` 195 ms and the TUI frame 177 ms.

`node verification/bench/tti/tui.ts <entry> 5`, the same bundles back to back at load 8–15 (first frame / key accepted, ms):

| Mode, home   |   Before |   After |
| ------------ | -------: | ------: |
| off, fresh   | 371/1021 | 274/514 |
| off, cached  |  340/957 | 208/409 |
| auto, fresh  | 543/2234 | 192/276 |
| auto, cached | 550/3353 | 198/277 |

In `auto` the key no longer waits for the daemon at all (before: spawn, project boot and attach, ~1.7 s at low load).

Where that leaves the budget on this machine: the TUI's first frame (176 ms) is under 200 ms, `--help` sits at it
(195–210 ms by load), and the bare `notre` and `notre repl` prompts are 5–17 ms over (205–217 ms) in both shared-server
modes. What is left is compiling the eager chunks (~100–130 ms of `compileSourceTextModule`, the `effect` barrel is 700 KB
of them). Node's compile cache on the bundle measured `--help` 200 → 151, `notre repl` 219 → 172, `notre tui` frame 180 → 143
ms (primed once, 7 interleaved runs, load 6–9; the cache is 2–8 MB per installation, the first run ~15–25 ms slower). It
is `CANDIDATE` in `plans/20-build.md` (an M4 measurement found no gain), so it is not on by default here. Making the REPL
loop's own manifest and planner imports lazy changed nothing: the CLI's start already loads them.

## Interactive CLI recommendation

There is already a REPL (`notre repl`, or bare `notre` on a terminal), an optional TUI as the default interface, and setup prompts. `notre chat` sends a single turn rather than opening the REPL. Do not add a second interactive mode; improve discovery of the existing one. The smallest next step is to make help and onboarding explicitly point to `notre repl` and its `/help`, then test that guidance.

[Claude Code](https://code.claude.com/docs/en/interactive-mode) offers interactive slash commands; [Codex](https://developers.openai.com/codex/cli/slash-commands/) exposes workflow slash commands; [OpenCode](https://opencode.ai/docs/cli/tui/) has shell mode; [Gemini CLI](https://geminicli.com/docs/cli/cli-reference/) documents its REPL; [Aider](https://aider.chat/docs/usage/commands.html) offers in-chat commands; [gh](https://cli.github.com/manual/gh_help_environment) supports disabling interactive prompts. Adapt discoverability to the existing command table rather than copying a second registry.

## Profiling follow-up

A source-mode `node --cpu-prof` run of `threads list` showed time in file reads, module compilation and SQLite initialization; the CPU profile also contains idle time, so sample counts are not wall-time attribution. Nearest application frames in sampled stacks were `plugins/mcp/src/catalog.ts:84` (216 samples), `packages/runtime/src/builtin.ts:27` (31), and `apps/cli/src/command-aliases.ts:167` (30). These are inclusive stack attributions, not proof of exclusive cost or of the slowest TUI path. Work order: profile the TUI and a shipped bundle with symbolized stacks and a Playwright trace, then compare a safe change on the same workload. A separate TUI `--measure` CPU profile without a PTY ended at input EOF before connection; a repeat under a PTY exited successfully but still produced only a handful of application-frame samples. Neither can rank startup costs. One separate development-server Playwright trace recorded `goto` at 951 ms and `fill` at 422 ms; these are action durations, not independent render or source-level costs. No optimization is claimed here.

## Who builds the tool catalog on a cold `threads list` (2026-11-30)

The `catalog.ts:84` frame in the source-mode profile above is `jsonSchemaOf`, and the question it left open is who calls
it during a one-shot command that serves no MCP. Instrumenting that function on a scratch home answers it: 826 calls,
413 exposed operations twice (input and output), all of them inside one `tools.list`. The caller is not the MCP plugin's
setup — booting a kernel with it and invoking another operation describes no tool, and `tools.ids` selects without
describing (`plugins/mcp/test/catalog-lazy.test.ts` holds both) — but `apps/cli/src/exposed/manifest.ts` (`write`): the
command table the CLI caches per project is a `tools.list` with an `inputSchema` per operation, so the first run against
a home, or any run after the CLI build's signature changes, pays for the whole catalog before the command it was asked
for starts.

Two homes, the shipped bundle (`node apps/cli/build.ts --out-dir /tmp/notre-u11-build --no-binaries`, source commit
`b135b59e`), same command, `hyperfine` 20 runs each, warm OS caches; Apple M4, macOS arm64, Node 24.21.0, this machine,
one session, load average 9–17. Reproduce with
`hyperfine --warmup 1 --runs 20 --prepare 'rm -rf /tmp/notre-u11-cold' "sh -c 'NOTRECODE_HOME=/tmp/notre-u11-cold node /tmp/notre-u11-build/notre.mjs threads list'"`,
and the same command against one home prepared once for the cached row:

| `notre threads list`, bundle | Median |    Min–max |
| ---------------------------- | -----: | ---------: |
| fresh home (826 documents)   | 327 ms | 299–346 ms |
| home with a current cache    | 300 ms | 291–323 ms |

So the catalog costs about 27 ms of a 300 ms one-shot, and a `threads list` pays it once per home, not per run. The
sample counts are the other half of the picture: on the source entry the same cold run spent 109 of 1073 samples inside
stacks containing `jsonSchemaOf` (about 100 ms of CPU in a 1350 ms run), while `threads list` on a warm home spent none.
The earlier 216-sample figure is that inclusive attribution, not exclusive cost, and it is the CLI's manifest, not the
plugin: `plugins/mcp` already builds the catalog on the first `tools.list` or `tools.surface` call only, and `tools.ids`
(what a boot needs) selects without describing.

The remaining win is in `apps/cli/src/exposed/manifest.ts`, not here: the manifest is the only caller that needs every
schema at boot, and it needs only `inputSchema`, never `outputSchema`. Nothing in this change moved the numbers above.

## A `--remote-url` read against the local one (2026-11-30)

TRACKER S4 asks whether a thin client is as fast as the local one. It is not: a `--remote-url` read was the _slower_ of
the two, and the reason is not the network.

Measured on one host, one bundle (`node apps/cli/build.ts --no-binaries --no-web --out-dir …`), a scratch
`NOTRECODE_HOME` with one `secret:` token, a `notre serve --port 0` of the same build, and `hyperfine --warmup 3 --runs 20`
alternating the two commands (Apple M1 Pro, macOS arm64, Node 24.21.0). Wall time is only indicative at the load this
host carried; the instruction and resident-set columns are what the comparison rests on, both medians of the 20 runs:

| Command                             | Wall (load 17–22) | Instructions | Peak RSS |
| ----------------------------------- | ----------------: | -----------: | -------: |
| `notre threads list`                |  296 ms (289–330) |       3334 M |  125 MiB |
| `notre threads list --remote-url …` |  417 ms (402–446) |       4595 M |  160 MiB |

The remote read spends 38 % more instructions and 35 MiB more memory than the local one _and then_ sends one
`POST /invoke/threads.list`. The boot phase table (`NOTRECODE_BOOT_TRACE=1`, one run each) says where:

| Table row           | `threads list` | `--remote-url …` |
| ------------------- | -------------: | ---------------: |
| `plugin resolution` |        19.2 ms |          82.2 ms |
| `plugin setup` rows |              5 |               48 |
| `DB open/migrate`   |         4.1 ms |           4.2 ms |
| `total`             |       260.1 ms |         380.3 ms |

A local read is narrowed to the built-ins its query's manifest entry names (`exposed/narrow.ts`). The remote branch has
no entry to narrow from: `exposed/call.ts` runs it inside `withCoreRuntime`, whose only narrowing is `commandBuiltins`
(`exposed/command-boot.ts`), which reads a _hand-written_ command's row in the command table. A generated command has no
row there, so the derivation answers `None` — boot every entry — and the remote read resolves, sets up and registers all
48 core built-ins before it reads `server.host`, `server.port` and the token, which is all it needed.

The profile of the prototype fix (the same reads on the same host, load 93, so the wall column is useless and the other
two are not): the address and the token are resolved from `config.json` plus the secret store, with no runtime layer at
all, and the remote read drops to **3007 M instructions and 115 MiB** — cheaper than the local read, since it no longer
builds a plugin generation it would only throw away. `apps/cli/test/remote-boot.test.ts` holds the structural assertion
for it: the phase table a `--remote-url` read appends names no `plugin setup` row and no `DB open/migrate`.

## Toward 150 ms: the guard, the macOS title and the daemon read (2026-12-06)

Roadmap row 3 (`plans/work/README.md`). Bundles from `node apps/cli/build.ts --no-binaries --no-web --out-dir …`, one
warm home per host (each command run once before timing), `hyperfine -N --warmup 1 --runs 8` (Mac rows 10–15 runs);
wall medians and median retired instructions. Mac: Apple M4, macOS, Node 24.11.1, load 3.7–7.6 (the owner's working
machine; the table's Mac columns are one back-to-back run at load 4.1–4.3, `server status` before had a 362 ms outlier). builder-linux: AMD Ryzen 5 2600, CachyOS, Node 24.21.0, load 5–12. Before is `psynwwrn` (main), after is
`srsutvrk`.

Where the time went first: `NOTRECODE_BOOT_TRACE=1` put 260 ms of a 333 ms `threads list` in "command dispatch", and a
`registerHooks` load trace showed `notre help threads` loading 119 chunks against `notre --help`'s 20. The off-plugin guard
(`apps/cli/src/exposed/plugin-state.ts`) imported `@notrecode/runtime` to read `builtinPlugins`: one merged chunk of 21
plugins' built-in modules and about a hundred contracts and settings chunks behind it. `node --cpu-prof` also showed
11.6 ms in the entry's first function on macOS: the `process.title` setter (9.8–10.2 ms on its own, 0.1 ms on Linux).
Node's compile cache (`NODE_COMPILE_CACHE`) moved nothing measurable on the M4 bundle (same instructions, noise in wall).

| Command (bundle)      |      Mac before |       Mac after | builder-linux before | builder-linux after |
| --------------------- | --------------: | --------------: | -------------------: | ------------------: |
| `notre --version`     |    38 ms (306M) |    35 ms (283M) |         40 ms (131M) |        38 ms (133M) |
| `notre --help`        | 103 ms (1 004M) |    94 ms (981M) |      252 ms (1 133M) |     243 ms (1 134M) |
| `notre help threads`  | 143 ms (2 044M) |  89 ms (1 207M) |      454 ms (2 336M) |     292 ms (1 350M) |
| `notre server status` | 245 ms (1 901M) | 126 ms (1 075M) |      422 ms (2 162M) |     268 ms (1 221M) |
| `notre threads list`  | 193 ms (2 640M) | 181 ms (2 537M) |      704 ms (3 150M) |     658 ms (3 090M) |
| `notre config get`    | 210 ms (3 026M) | 190 ms (3 003M) |      814 ms (3 541M) |     764 ms (3 551M) |

Mac before → after per revision: the guard (`rnrxoywv`) took `help threads` 2 041 → 1 231 M instructions and 119 → 22
chunks, `server status` 1 876 → 1 087 M and 122 → 27 chunks; the deferred macOS title (`okmuwmyr`) took 9 ms more off
each (110 → 101, 102 → 93 ms back to back). Booting commands keep their cost: the runtime catalogue loads for the boot
itself, and Node's start plus the Effect core is about 1 000 M instructions before any command runs.

The daemon read (`cli.queriesViaDaemon`, on by default since 2026-12-06; `plans/03-harness.md` thin-client rows), one daemon of the
same bundle hosting the project, `NOTRECODE_SHARED_SERVER=off` (in-process) against the default:

| Query                |  Mac in-process |  Mac via daemon | builder-linux in-process | builder-linux via daemon |
| -------------------- | --------------: | --------------: | -----------------------: | -----------------------: |
| `notre threads list` |          2 662M |          1 535M |          609 ms (2 988M) |          369 ms (1 653M) |
| `notre runs list`    | 330 ms (3 737M) | 126 ms (1 472M) |          896 ms (4 247M) |          359 ms (1 616M) |
| `notre models list`  | 319 ms (4 217M) | 123 ms (1 456M) |        1 018 ms (4 806M) |          350 ms (1 594M) |

The Mac `threads list` wall times (244 → 201 ms) ran while the load climbed from 6.6 to 7.6, so only its instructions
are quoted. A daemon read loads 39 chunks (162 in-process): the HTTP call moved out of `remote.ts`, whose static
`@notrecode/runtime` import had put the catalogue back on that path (2 186 → 1 535 M for `threads list`).

## The served page to a usable composer, cold and warm, desktop and phones (2026-12-06)

Owner round 38: web time to first interaction under 1 s. `verification/bench/tti/web.ts` now measures what the owner means: a
built `notre serve --port 0` on a scratch home, the clock from navigation start to the first frame where the composer is
laid out and enabled (the page's own `requestAnimationFrame` probe; a Playwright fill then proves it took the text),
cold (a fresh browser profile: no HTTP cache, no service worker) and warm (that profile's next visit), with long tasks,
first contentful paint, DOMContentLoaded and the requests and bytes before the composer. Profiles: `desktop` (1280 px,
this machine), `phone-wifi` (390 px, 4× CPU, 20 ms RTT, 30 Mbit/s: a phone on the LAN notrecode serves) and `phone-4g`
(Lighthouse's mobile profile: 4× CPU, 150 ms, 1.6 Mbit/s). The old web rows waited for a `textbox` named Message,
which the composer stopped being when it became a combobox editor.

Apple M-series, macOS, Node 24.11.1, the owner's working machine at load 24–34; three interleaved rounds of two per
build (desktop: five rounds of four), medians in ms. Before is `be0e3087` (main), then `xvkrmqlk` (the session check on
the shell's socket), then `ypnpnnwu` (boot preloads):

| Profile    | Load | Before | Shell's socket | + preloads |
| ---------- | ---- | -----: | -------------: | ---------: |
| desktop    | cold |    360 |            312 |        288 |
| desktop    | warm |    349 |            329 |        302 |
| phone-wifi | cold |  1 400 |          1 371 |      1 277 |
| phone-wifi | warm |  1 229 |          1 231 |      1 047 |
| phone-4g   | cold |  6 036 |          5 010 |      4 906 |
| phone-4g   | warm |  3 073 |          1 987 |      1 961 |

Where the time was: on a kept session the page opened a throwaway WebSocket (a 30 kB `Welcome`, the 74 kB
`ui.contributions`) to prove the session before it opened the shell's own: a second handshake and 104 kB in front of
the composer, a second on 4G. A 4× CPU profile of a warm phone load showed the Effect vendor chunk (~250 ms) and the
browser's parse and style work (~300 ms) with no single hot function, and the cold load fetched the composer's chunks
in eight to ten `import()` waves. Not met yet: a 4× phone over Wi-Fi is ~1.0 s warm and ~1.3 s cold under this load,
and 4G cold is bandwidth-bound (410–480 kB gz before the composer). The next costs, in order, are in
`research/web-tti-cursors-2026-12-06.md`.
