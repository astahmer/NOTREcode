---
work: plan
id: vrfspd01
workstream: rcjhw814
short: Checkspeed
audience: internal
---

# Verification speed: who solved it, and a gate that takes three minutes

Status: `CANDIDATE`, 2026-12-23. Research and calculation, but for §6, which is built and had one council round on its code.
Companions: [test-cost](test-cost.md) (gates per landing, slow files) and [landing-refusals](landing-refusals.md).

## 1. Answer

1. **Nobody gets there with a faster runner alone.** The best teams combine five things: never repeat a check whose inputs did
   not change, run cheap checks before the queue, keep the runner busy from the first second, share expensive setup, and keep a full
   run behind the gate for what selection misses.
2. **Our largest loss is waiting inside the test step.** In 167 sharded gates the first test started 82 s (p50) and 190 s (p90) after the
   step began. For half of the step (p50), no unit test run was going on.
3. **Free tests would not reach the target either.** Replayed over 196 gates, tests that cost nothing leave p95 at 224 s, because
   the time after the slowest step (reruns, push) is over 40 s in 45 of them.
4. **The design in §5 is calculated at p50 107 s and p95 178 s** on the 70 sharded gates whose logs and records could be joined, against 240 s and
   434 s as recorded. It needs every part, and it meets 180 s with 2 s to spare: treat it as a hypothesis to test.
5. We already own the hard parts: a signed per-file verdict cache keyed by observed inputs, selection by recorded imports and reads, and
   work sharing between hosts. What is missing is their use at the right moment.

How sure each figure is: _measured_ (our own records, or a number its authors measured), _calculated_ (replayed from records), _vendor_
(a claim by who sells it), _estimate_ (reasoned, no run). All sources were read on 2026-12-23.

## 2. Where a gate's time goes

_Measured_ from the gate records and logs of both hosts, 2026-12-21 to 12-23 (196 gates; logs back to 12-19). Load varied and was not controlled.

| Phase of the unit-test step (167 sharded gates) | p50 | p90 | What happens |
| --- | --- | --- | --- |
| Before the first test | 82 s | 190 s | selection, then the cache plan (own timer: 8 s p50 on m1, 17 s on cascade), beside five other busy steps; the rest is unattributed |
| Floor, before anything else may start | 22 s | 62 s | tree guards and the line's own tests, on one host |
| Floor end to first shard run | 13 s | 30 s | probing hosts, copying trees |
| Shard runs on the gating host | 89 s | 141 s | p50 8 Vitest starts in a row on the busiest host, each round ending on its longest file |
| Rest | 8 s | 33 s | remote tail, collecting, judging |

- The phases assume that the unit step starts with the system step: both start together in the script, only the system log has a clock.
- The verdict cache served files in 96 of 196 gates, about half of the selected files there. Their test step was 188 s against 200 s at p50:
  a hit saves little while the phases above stay. The two groups are different changes, so this is a hint, not a proof.
- 25 of the 45 gates with a long tail had a rerun on main, against 15 of the other 151.
- A gate is already not a full run: at p50 it defers 368 files (cascade) or 555 (m1) to the check on main after the push.

## 3. Who solved it, and what they do

### Skip what cannot have changed

| System | Mechanism | Measured effect | What goes wrong | Fit here |
| --- | --- | --- | --- | --- |
| [Bazel][bz] | hash of declared inputs, command and environment → stored result | none published on those pages | undeclared input = wrong hit; a file edited during a build can [poison the cache][bz] | copy the key rule; **skip** the migration |
| [BuildXL][bxl] | two lookups: known inputs give past sets of observed accesses (reads, probes, listings), then their hashes | not read | needs file-access tracing | **copy**: our traced reads and probed paths already are this |
| [Buck2][b2] | one graph; stops when a recomputed node is [unchanged][dice] | 2x Buck1 (_vendor_) | rules must declare everything | adapt "unchanged result stops the work" for generated files |
| [Go][go] | test binary hash → log of opened files and env → second hash; stores passes only | seconds to nothing on a hit | files outside the module and reads by child processes escape it ([report][gofalse]) | **copy** passes only; our system tests have the same child-process hole |
| [Nx][nx], [Turborepo][turbo] | task hash, local then remote cache | depends on hit rate | a root or lockfile change misses everything; package level is coarse | **skip**, our key is per file |
| [Blood][blood] | language knows each function's effects; index of which definitions reach which test; replays verdicts | one-line change in 3.6M lines checked in ~0.2 s (_vendor_, a check, not tests) | needs the language; its own benchmark parses the test count because exit codes are not enough | copy the idea: a comment edit runs 0 tests, and parity is a count |

### Run only what a change can break

| System | Mechanism | Measured effect | What goes wrong | Fit here |
| --- | --- | --- | --- | --- |
| [Google TAP][tap] | reverse dependencies, batched at milestones | only 1.23 % of targets ever found a breakage or a fix; targets more than 10 steps away found none | 84 % of pass-to-fail changes [involve a flake][gflaky] | adapt: nearest files first, distance as order and not as a cut |
| [Meta][meta] | model trained on past failures, on top of dependencies | a third of dependent tests run; >95 % of failures and >99.9 % of bad changes caught; half the cost | needs huge history, weekly retraining; flakes corrupt it | **skip**: too few real reds to train on |
| [Ekstazi][eks] | files each test touched, by checksum | 615 revisions: −32 % end to end, −54 % on long suites | non-code files are invisible | we have it, plus data reads |
| [Selection in CI][shi] | module, class and hybrid level | 935 builds: 76–80 % of full time; 39 missed failures, 38 flaky | config changes need the coarse level | **copy** hybrid: coarse fallback for config |
| [NameRTS][names] (2026) | names instead of files, Python | 69.9 % of files skipped, −46 % time; every affected test on 99.6 % of commits | the older file-level tool: 76.6 % | shows name-level can be safe; measure before building |
| [Datadog][dd] | skip a file if any past pass had the same covered and tracked files | no miss rate published | data-driven tests must be marked unskippable; the default branch runs all | we have it; copy the "never skip" mark |
| [Launchable][lau] | trained subset, observation mode first | 80 % less time (_vendor_) | probabilistic | **skip** the model, copy the shadow period |
| [Wallaby][wal], [Infinitest][inf] | affected tests while typing | no figures found | Wallaby is closed; Infinitest is JVM | copy the experience for agents |

### Start fast and stay busy

| System | Mechanism | Measured effect | What goes wrong | Fit here |
| --- | --- | --- | --- | --- |
| [Ramp CI][ramp] | Bun workers with module isolation, shards by recorded time, files kept under ~35 s, app built once per process, plain `TRUNCATE` 45 → 2 ms | 6 min → 1:50; 4,600 frontend tests 4:48 → 2:37 on 17 cores | a pre-release Bun; **the queue and main still run everything** | **copy** the shape, not the numbers |
| [Bun][bun] | `--parallel`, `--isolate=modules`, timings file | 2,000 tiny files: 0.75 s against Vitest 3.7 s, no isolation in either | `--changed` [missed symlinked files with exit 0][bunbug]; shared globals leak | edit loop only. Ours: 1.8x on 308 files, tests missing twice with exit 0 |
| [Vitest][vit] | transform cache, dependency record, `--no-isolate` | ours, tuned: one file 2.4 → 1.3 s, suite 1.0–1.2x | reads are not recorded; an uncalled dynamic import is missed | stays the judge at the gate |
| [nextest][next] | list, then one process per test | 1.4–3.4x `cargo test` on its nine projects | pays a process per test | **skip**: a Node boot costs more than most tests |
| [turbo-test][tt] | Rust + V8 with its own DOM | 5–12x jsdom (_vendor_) | not a complete Node | **skip**: `node:sqlite` is missing (our bench) |
| [Bazel workers][bzw] | keep the tool process alive | Java 2–4x | state leaks between requests | **adapt** with a fresh module graph per file |
| [Bazel dynamic][bzd] | run local and remote, take the first | not published there | pays twice | only for the last file of a gate |
| [Zig 0.17][zig] | incremental compiler, reworked build cache | not about tests | no test-result cache stated | nothing to take |

### Share or replace expensive setup

| System | Mechanism | Measured effect | What goes wrong | Fit here |
| --- | --- | --- | --- | --- |
| [Ramp e2e][rampe] | recorded and replayed HTTP | 3,500 e2e tests in ~5 min, ~0.1 % flakes; machine count not stated | recordings go stale | **copy** for provider replies |
| [Playwright][pw] | stories on your own dev server, one reused context | "a large speedup", no figure | its own bundler approach was given up; reused state must be reset | **copy** reuse. Ours: first page 62 s, the next ones 4 s |
| [Storybook][sb] | each story is a browser-mode test | none found | another bundler setup to keep | **skip**: our scenes do this without a browser |
| [Antithesis][ant] | deterministic machine, skips idle time, injects faults | none that compares | x86-64 containers, a paid service | **skip** at a gate |
| [TigerBeetle][tb] | whole cluster on one thread from a seed, fake clock, disk and network | a minute equals days of real testing (its words) | simulation misses the real binary; [Vortex][vor] tests that and found two bugs in four months | **adapt**: `TestClock` and memory layers for queue, lease and sync logic; keep a few process tests |

### Land many changes

| System | Mechanism | Measured effect | What goes wrong | Fit here |
| --- | --- | --- | --- | --- |
| [Uber 2019][sq], [2025][sq25] | builds the likely futures, skips independent changes; later lets small changes pass large ones | main green 52 % → always; 2025: −53 % CI use, −37 % p95 wait | needs spare machines | copy "small passes large"; **skip** speculation |
| [Shopify][shop] | batches of 8, tolerates 3 failures before removing | 25 % flakes → 0.39 % false removals | hides a real intermittent bug | **skip** tolerance: rerun the one file instead |
| [GitHub][gh], [Graphite][gra] | stacked builds, batches | Graphite: p95 −33 % (_vendor_) | one flake restarts what follows | have it |
| [Zuul][zuul] | stacked; window +1 on success, halved on failure | none given | a failing head wastes the rest | T2 in [test-cost](test-cost.md) |
| [Batch rule][batch] | batch size under 1 / failure rate | a heuristic, says its author | bigger batches lower throughput past a point | with half of first tries failing, batches stay at 1–2 until §4 no. 3 works |

**What they regret or warn about**: hidden inputs (Bazel, Go, Datadog), flakes read as signal (Google, Meta), leaking warm state (Bazel, Bun), and owning a bundler
only for tests (Playwright). **What the closest case does differently from us**: Ramp runs the whole suite in its queue. We cannot in 3 minutes on two hosts.

**Outside answers.** Three models got a neutral description without our design. All three proposed: record observed inputs, sample hits and rerun
them, longest file first, no trained selection, no Bazel migration. Two ideas were new: hash the paths a test looked for and did _not_ find
(we do), and start verifying a snapshot while the agent still edits, so that the queue finds the answer ready.

### Three repositories on our own stack (read 2026-12-24, nothing timed)

Effect 4.1.0, opencode and t3code run tests by package, affected files, shards and a per-file result cache, all of which are above. Two things were new:

| What they do | Where | For us | Status |
| --- | --- | --- | --- |
| A test belongs to one package and starts only the layers it provides; opencode even refuses a test run from its root | Effect's project per package, opencode's root `test` script | our tests started the whole distribution to check one plugin. They now name or record what they start (`onlyBuiltins`, `node --run test:boot`), and guards G17 and G20 keep a plugin's tests inside its declared packages | started |
| Tests inside one file run at the same time (`sequence.concurrent`), switched off only where they share a container | Effect's shared `vitest.config.ts` | helps files that mostly wait, such as `delegation.test.ts` (59.7 s recorded on m1). Tests that share a home, a port or a clock must stay in order, so it is per file, never the default | `CANDIDATE`, not measured |

## 4. The eight mechanisms, ranked for us

Seconds are per gate and overlap: do not add them. "Alone" is the replay over the 70 joined gates with only that change.

| # | Mechanism | From | Expected | Basis | Child |
| --- | --- | --- | --- | --- | --- |
| 1 | **First test within 15 s**: selection and cache plan computed when a line is queued, kept warm, corrected for the final tree; hosts probed and trees copied at the same time | Buck2, outside answers | gate p50 240 → 194 s, p95 434 → 331 s | _calculated_, alone | skip-done, dispatcher |
| 2 | **One pool, no floor phase and no rounds**: guards join the same queue, workers stay alive and pull one file at a time, longest first; no file over 20 s | Ramp, Bun, Bazel workers | with no. 1: p50 163 s, p95 300 s; warm workers then take 30–50 % of the shard phase | _calculated_; the 30–50 % is an _estimate_ | dispatcher, warm-runner, slow-files |
| 3 | **Red before the queue**: static checks and the 67 rule tests on the snapshot; the gate reuses the verdict | Google presubmit | up to 459 of 511 red refusals known earlier; 2.9 → about 2 gates per line | counted in [test-cost](test-cost.md); the 2 is its target | static-steps |
| 4 | **No rerun inside the critical path**: main's reds are known by input hash before the gate; a new red reruns alone, at once, beside the others | Nx flaky tasks, Zuul | alone p95 434 → 379 s; without it the −30 % row of §5 is p95 258 s, not 193 | _calculated_ | skip-done |
| 5 | **One verdict store for everybody**: agent, preflight, gate and main ask the same key; a check in flight is joined, not started twice | BuildXL, Go | half of the files served today; seconds appear only after nos. 1 and 2 | _measured_ share, _estimate_ effect | skip-done, fine-select, blood |
| 6 | **Built and booted once**: one bundle per input hash, one server and browser per worker, a copied seeded home, recorded provider replies | Ramp, Playwright | about 27 s off `bundle-smoke`; 3 points more gates under 180 s in the replay | [test-cost](test-cost.md) estimate; _calculated_ | browser-share, process-share |
| 7 | **Static steps reuse unchanged parts**: `regen`, `map`, `features` and typecheck units by declared inputs; a generator of `regen` by what its last green check read | Buck2, Turborepo | gate: 0 s alone; p95 204 → 193 s in the −30 % row of §5. `regen --check`: empty cache 150.7 → 62.1 s, nothing to do 14.4–17.0 → 4.1–5.0 s; its docs check, one boot instead of nine, 24.9–37.5 → 13.9–15.4 s (cascade, load 16–21). Recorded reads, whole check: a `tooling` file no generator reads 66.0 → 2.5 s, a plugin view 63.7 → 2.6 s, nothing to do 6.3 → 2.7 s, a plugin's server side 47.4 → 47.7 s (cascade, load 14–19). Replayed over 60 landings, recorded reads rerun the generators that boot the CLI 29–34 times instead of 51: the typical landing gains, p95 does not. One process for all three saves little beside that (16.4 or 26.9 s by order): not built | gate seconds _calculated_; `regen` times _measured_; reruns replayed | static-steps |
| 8 | **One admission controller per host**: tokens for CPU and memory, gate before agents | Bazel, outside answers | no seconds of its own; keeps nos. 1 and 2 true under load | _estimate_ | dispatcher |
| – | **Finer selection**: leave out a file that loads the changed module and reads no name that moved, and run formerly red files first; on in the gate (`LAND_RELATED`, `LAND_RED_BEFORE`) | NameRTS, Ekstazi | gate wall removed: median 0 s, 119 s in total over the newest 27 landings, 102 s of it from one shared-module edit; about 0.7 s more selection each. Possible later step: skip the names under 150 selected files (18 of the 27), which spares about 1 s and gives up 0.6 s in total. A cut by function saves 1–2 % more files and misses 5 of 20 caught faults; a cut by test keeps 99.7 % of the seconds: both rejected. The names missed 0 of 60 planted faults; former reds first: late reds 15 → 7 in 59 red gates | files and selection time _measured_ on m1; wall and order _calculated_ from records; branch `poc-fine-select` | fine-select |

Not in the list: a new runner as judge (1.0–1.8x on groups, tests lost without an error), trained selection, speculation, and a Bazel or Buck
migration. Turning browser tests into scenes makes the check after the push cheaper; it hardly moves a gate.

| Rejected | Status | Why |
| --- | --- | --- |
| A second run beside a system file that runs far past its recorded time, first pass wins | `REJECTED`, 2026-12-23 | Replayed over 324 gates with system files (12-21 to 12-23): at 4 times the record and at least 45 s it shortens 2 gates (84 s in all, _calculated_) and starts 18 reruns, 7 for nothing. The system step was the longest step in 16 of the 324 |
| A pre-check: a host verifies each pushed sha before its gate starts | `REJECTED`, 2026-12-23 | It needs 321 s (p50) beyond the pusher's own check, and on 12-23 a landed sha was first pushed 31 s (p50) before its gate, so 6–8 % would finish in time (124 landed gates of 12-22 and 12-23). An exact tree with its passes ready would save 57 s; the average landing saves 3–12 s, before the 4–16 s a gate loses if the pre-check keeps running beside it (all _calculated_). The slowdown behind that cost is _measured_ on two pairs only: 44.0 → 57.7 s for 81 files. Worth another look if shas are pushed five minutes before their gate as a rule |
| System tests keyed by what their child processes read, through a recorder loaded into Node children | `REJECTED`, 2026-12-23 | All 9 system files tried start `git`, which such a recorder cannot see (_measured_; the bar was 30 % of the files). Even with a complete record, 8 of the 9 would keep their pass over one move of main only 23–29 % of the time (146 moves, _calculated_) |
| Push first: the gate runs the near tests, the far ones run on main and a red reverts itself | `REJECTED`, 2026-12-23 | 4 of 32 red gates (12.5 %) had only far reds, against a bar of 5 % (_measured_ from the logs), so main would turn red too often. The near tests are also 74 % of the test seconds (4 gates), which leaves about 41 s to save at most (_calculated_) |
| A more even finish of the gate's hosts (part of the floor on the helpers, a smaller last batch for the gate host, or helpers taking its waiting files), and one folder lookup per tree in the cache runner | `REJECTED`, 2026-12-23 | If every host ended at the same moment, 8 replays would end 6–15 s earlier at the very most. A smaller last batch or helpers taking files saves 4.4 s on average there and 0.5 s over ten real gates, 2.3 s at most (all _calculated_ from logs). After the floor's last test, `run-unit.ts` compares each listed folder with every tracked name: 1.82 → 0.003 s for the 68 stored files of one floor, with the same answers (_measured_ on m1, 5 repeats, load 12; the bar was 3 s). Sharded files go through the cache runner since 12-23, so the lookup was measured again and is built: next table |
| Typecheck keyed by a package's emitted types instead of its sources | `REJECTED`, 2026-12-23 | At most 37.1 % of the package changes in 214 commits leave the types unchanged, and 6.7 % for certain (_measured_; the bar was 40 %). It saves 0 s at p50 while the tests are the longest step |
| Verdicts that survive an edit of types or comments only | `REJECTED`, 2026-12-23 | 20 of 428 sampled source edits (4.7 %) leave the code that runs unchanged (_measured_) |
| Passes shared between queued landings whose inputs do not meet | `REJECTED`, 2026-12-23 | One landing behind, 49 % of the files but 17 % of the test seconds keep their pass; four landings behind, 23 % and 2 % (the second pair _measured_ on 341 files on m1, the first _calculated_ with a model that agreed on all 341). Files keyed on the whole tree hold 76 % of a gate's test seconds (p50, 55 gates), and any change of main voids them |
| Agents' fleet unit runs read the passes gates stored | `REJECTED`, 2026-12-23 | Replayed over 273 stored fleet unit runs of both hosts (12-23, 04:48 to 11:25 UTC, _calculated_ with main's input map): an exact earlier gate pass covers 782 of 18,379 test seconds, 4.3 % (m1 10.3 %, cascade 1.5 %); the bar was 15 %. The map does not know 5,652 of those seconds, counted as no pass; without them the share is 6.1 %. Two files had a gate pass and an agent's red on the same inputs, both tests that hit their time limit under load, no sign of an input the key misses: `plugins/ui-kit/test/kit-reuse.test.ts` (10 s, m1) and `apps/cli/test/contract.test.ts` (six tests, 15 to 30 s, cascade). The other direction stays rejected: a gate serves no pass from code no gate has checked |
| A unit file that can load Vite on demand is keyed by its recorded inputs when its run did not load Vite, and the trace records the names of started commands | `REJECTED`, 2026-12-23 | Replayed over 239 gates (from 12-22, _calculated_, test seconds summed over workers): at most 5.1 s per gate with the passes stored today and 9.3 s with sharded passes stored too, over the 36 files not seen to start a process. The 39 that start one (4.0 and 8.1 s) would also need a recorder for child processes. The recorded inputs had mostly changed as well: of the missed seconds of all 75 files, 47 % name `pnpm-lock.yaml`, 42 % `builtin-operations.gen.ts`, 28 % the landing contracts, 25 % the file list of `plugins/` (they overlap). Not proven safe either: the addon check sees the worker, not the file, and a setting from outside the recorded inputs could decide whether Vite loads. Two files compared with the last landed gate over 91 landings (`contract`, `builtins`) gave 8.9 s per landed gate, the same order |
| `agents-md`, `tree-rules`, the kernel's `hash` and `exposure-groups` skip git-ignored files, so their passes can be stored | `REJECTED`, 2026-12-23 | Last recorded times on m1: 0.8, 10.2, 0.9 and 0.6 s. The last three read nearly every source file, so any code change runs them again anyway: 17 of the last 200 commits on main touch no source file |
| Leave out a test that only boots the plugins when a plugin changes and the test names neither the plugin nor its operations | `REJECTED`, 2026-12-23 | It would halve the surplus (5,391 → 2,532 s over 17 small edits, _calculated_) and drops the tests that catch 5 of 20 caught faults (_measured_). Limited to edits inside a function body it still loses one: `return undefined` in a plugin's `builtin.ts` runs at boot, and three such tests are what catches it (_measured_). It could apply to 25 of 250 commits at most |
| Cut the edge from the CLI's shared test boot to every command | `REJECTED`, 2026-12-23 | The boot runs `runCli`, which reaches every command by name, so the edge is real (read in the code, not measured) |
| Replace Vitest with Rstest, Bun or Node's own runner, to save transform time | `REJECTED`, 2026-12-23 | A transform that costs nothing would save 16 s (p50) and 42 s (p90) of a gate on m1 at most, 8 and 26 s on cascade, with the transform cache already on (_calculated_, 333 gates of 12-21 to 12-23, upper bound). 12 files, 3 alternating pairs, 79 of 79 tests on every side, load 16–41 (_measured_): wall p50 Vitest 26.0 s, Node with an adapter 19.5, Rstest 37.0, Bun 20.4; CPU 30.9, 31.1, 49.8, 17.8 s. All four turned a planted fault red. Bun lost tests with exit 0 twice in the 308-file run and Node ran 1523 of 1525. Moving also means porting `provide`/`inject`, the reporters, the browser tests and the cache keys |
| Replace Vite with Rspack for the full web build | `REJECTED`, 2026-12-23 | A page is built at most about 0.8 times per gate (_calculated_ from the page store, m1), and not in the logs. 3 alternating pairs on cascade (_measured_): with YumCSS 35.5 → 23.9 s (p50; pair by pair 2.9, 14.9 and 5.5 s less), without it 14.6 → 10.5 s. Not the same output: 7 % more JavaScript, 58 % more CSS, and without our narrowing, view manifest, preload and stylesheet hash, which a move must port. YumCSS is the larger cost on both, so finish that first |
| Replace Vite to make system tests faster | `REJECTED`, 2026-12-23 | Nearly all open a page that is already built. The nine files that compile theirs through a Vite server are named in 5 of 356 gate logs. All transforms cost 1.3–2.0 s per gate on average, 6.5 s at p90 (_calculated_ from the logs) |
| Replace Vite with Rspack for the edit loop (`serve --hot`) | `REJECTED`, 2026-12-23, retested with the memo ported | 20 alternating saves on a quiet cascade (load 4–7, _measured_, [PoC](../../poc/rspack-edit-loop/README.md)): p50 2.16 s on Vite, 1.23 s on Rspack, 0.91 s less in the median pair, under the bar of 1.0 s; p90 2.38 and 1.37 s. On a busy host (load 14–21) 4.4 and 2.7 s, 1.7 s less. The YumCSS rules are byte-identical after every save; the whole files differ in font hashes, quotes and blank lines. A switch must also port the page, view manifest, preloads, narrowed barrels and hot-swap chunks, and keeps two bundlers |
| Compile hot pure loops to WebAssembly with [jz](https://github.com/dy/jz) 1.0.3 | `REJECTED`, 2026-12-23 | Hashing 24 MB: Node 106–158 ms, jz 346–573 ms, because the text is copied in; the same loop on a loaded buffer was no faster, and compiling at start costs 1.8–2.1 s (_measured_, 9 sandboxed runs, no wrong answer). Its "about 2x V8" is a _vendor_ claim we did not see |

## 5. One design

**Rule: a verdict belongs to its inputs, not to a gate.** A gate collects verdicts and runs only the missing ones.

```text
agent edits ─► snapshot ─► affected files, nearest first ─► warm workers ─► verdict in seconds
                                      │                                         │
                                      ▼                                         ▼
line queued ─► rebase preview ─► plan (selection + hits) ─► run static, rule tests ─► signed verdict store
                                                                                       │
gate ─► final tree ─► correct the plan ─► run what is missing on both hosts ─► all present? push
                                                                                       │
main ─► all remaining files + sampled hits ─► new red: revert the line, plant the case in the audit
```

1. **Key.** Per test file: recorded modules, reads, listings, looked-for paths, toolchain, allowed environment. Only signed passes count. A file with
   an untraced child process or network has no key and always runs.
2. **Before the queue.** The plan is made on a preview rebase while the line waits. A static or rule red returns to the author without taking a lane.
3. **Budget of a gate**, against the clock:

   | From–to | Work |
   | --- | --- |
   | 0–15 s | final rebase, plan corrected from the preview, workers already warm |
   | 15–120 s | one queue over both hosts: missing unit files, few system files, static leftovers beside them |
   | 120–150 s | last files, lone rerun of a new red |
   | 150–180 s | compare counts, sign, push |

4. **What does not fit** is named in the verdict and runs on main first, as today. The gate never waits for it. The line's own tests and the direct
   importers of a changed file may never be deferred: if they do not fit, the gate takes longer and says so.
5. **Parity.** A gate is green only if planned files = passed + served, and each file reports as many tests as at its last pass or its source changed.
6. **Agents** use the same workers and the same store. Vitest stays the judge; a faster engine may answer first in the edit loop, marked provisional.

**Replay of the design**, cumulative, 70 sharded gates (_calculated_; heavier than average, 17 % of them are under 180 s today):

| Step | p50 | p90 | p95 | Under 180 s |
| --- | --- | --- | --- | --- |
| As recorded | 240 | 386 | 434 | 17 % |
| First test within 15 s | 194 | 281 | 331 | 40 % |
| + floor in the pool at half its time, first shard within 5 s | 163 | 235 | 300 | 61 % |
| + system step halved | 160 | 235 | 300 | 63 % |
| + at most 30 s after the slowest step | 152 | 198 | 205 | 77 % |
| + static steps halved | 150 | 196 | 205 | 79 % |
| + shard phase −30 % | 125 | 167 | 193 | 94 % |
| + shard phase −50 % instead | 107 | 145 | 178 | 96 % |
| The last row **without** the first change | 182 | 299 | 326 | 50 % |

The replay changes one phase and keeps the others. It ignores that work packed into fewer seconds competes for the same cores: this is its weakest point.

## 6. Outside the gate's clock

The gate times itself; a landing also pays before and after it. Six landings (3259–3264, 12-23) spent about 45 s each there: 17–25 s from queued to
running, 7–13 s copying the tree, about 10 s from the gate's end to main moving, 7–8 s more until the ledger said so, then up to 15 s until a waiter looked
(all _measured_ from logs). About ten questions to GitHub, 2.0–2.4 s each, 1.4 s of it opening the connection, were the largest part.

| Change | Status | Result |
| --- | --- | --- |
| Push first, read main only when the push fails | built, 2026-12-23 | with the shared connection, push 4.8 and 4.4 → 1.1 and 1.6 s (replay of the real commands, push as a dry run, this Mac, load 11–17) |
| One shared ssh connection for every git the launcher's queue starts | built, 2026-12-23 | one read 1.9 → 0.8–1.1 s. A killed master is replaced on the next read; a frozen network ended a read after 23 s (both planted) |
| Probe the lander while the drift check runs | built, 2026-12-23 | with the shared connection, the steps before a gate 11.9 and 10.6 → 7.5 and 7.4 s (same replay) |
| Waiters and the consumer look at the ledger's size each second; 15 s and 5 s polls stay as the fallback | built, 2026-12-23 | about 2 s sooner before a gate and 7 s per waiter after the verdict (_calculated_ means) |
| Reuse whole steps from a refused gate's record | `REJECTED`, 2026-12-23 | 13 of 17 replayed follow-ups would reuse nothing: the declared inputs of these steps are whole trees |
| Shorten static steps to shorten the gate | `REJECTED`, 2026-12-23 | a static step was the longest step in 1 of 63 gates (tests 56, system 6): it saves CPU, not time |

Together about 9 s per landing from the first three, 7 s of it before main moves (_calculated_ for a real landing; the replay is _measured_). **What is green in a
refused landing does run again**: line 3242 had one red step, `regen`, and its requeue 3243 ran all eight steps again and took 246 of 383 unit files from the
cache; 3255 → 3256, a one-file fix, ran about 140 unit files (340 s) and 30 system files (286 s) again. Open: passes made on another host than the one that asks, and
system files, which are never stored.

### An agent's own run on the fleet (2026-12-23)

The owner's bar: a fleet command feels like a local one, first output under 1 s, verdict within 1 s of a local run. Where the time went, _measured_ from
93 client logs and the hosts' own run records (cascade / m1 / eve-wsl, unit runs of one file, n = 98 / 68 / 33):

| Phase | p50 | p90 |
| --- | --- | --- |
| Snapshot of the working copy (git) | 1.1 s | 5.7 s |
| Asking the hosts | 0.67 s | 0.98 s |
| Sending the run | 0.51 s | 0.76 s |
| **Waiting in the host's queue** | **48 / 34 / 6 s** | **496 / 424 / 152 s** |
| Checkout and packages | 1.3 / 1.1 / 0.5 s | 5.8 / 2.2 / 1.8 s |
| Vitest start to the first file | 5.3 / 1.9 / 3.8 s | 11.5 / 4.2 / 9.4 s |
| The tests | 31 / 14 / 10 s | 110 / 39 / 32 s |

The calling side, _measured_ on the M4 at load 19 to 23 on 2026-12-24: the client's own start is 0.7 to 4 s (`t --help`, 16 runs), most of it
loading Effect's modules; Node's compile cache made it slower in 5 pairs (2.1 to 2.4 s against 1.6 to 2.6 s). A call on the kept ssh connection takes
170 to 204 ms, no more than a local `ssh -O check`, so what is left is starting `ssh` here; a round trip inside an open session takes 12 to 36 ms.
The bench read a new connection against the kept one as
348 / 120 ms on cascade, 389 / 120 ms on eve-wsl and 470 / 143 ms on m1 (median of 5). An earlier run of 7 that alternated the two while the Mac
was busier read 292 / 399, 415 / 299 and 645 / 526 ms, so the gain shrinks under load. One real `t` of two files: first line after 4.4 s, first test output after 11.2 s, verdict after 27.2 s, of which 14.4 s are the tests.
**The 1 s target is not met.** `verification/bench/fleet-command` measures both ends.

| Change | Status | Result |
| --- | --- | --- |
| A host says how long a run would wait there; the client compares those seconds instead of 20 s per queued run | built, 2026-12-23 | not measured yet |
| A run that still waits moves to a host that would start it at least 5 s sooner | built, 2026-12-23 | not measured yet |
| One shared ssh connection per host | built, 2026-12-23 | 0.2 to 0.3 s a call in the bench, less or none under heavier load |
| Output while the run runs; Ctrl-C at a terminal stops the hosts | built, 2026-12-23 | the first test line no longer waits for the end |
| `node --run t` uses the fleet where workers are configured | built, 2026-12-23 | not measured yet |
| Two waiting commands per workspace and host; a third is refused and told to become one run | built, 2026-12-24 (orchestrator's decision; the owner may veto) | not measured yet. Before: 348 waiting parts at 00:46, 32 of 39 workspaces over two on a host, 174 parts beyond it |
| A newer version of the same jj change replaces the older run that has not started; `--keep-older` keeps both | built, 2026-12-24 (same decision) | not measured yet |
| The landing workspace's runs go first and are not counted, marked by the untracked `.notrecode/landing-runs` | built, 2026-12-24 (same decision) | not measured yet |
| A stated order: landing runs and fixes of a red main (`--main-red`), then runs named urgent (`--urgent`), then the rest | built, 2026-12-24 (orchestrator's decision; the owner may veto) | not measured yet. It replaces sending a run under a new owner name, which stops working once many do it |
| A new owner name no longer goes first: an owner the host never served counts from when its run was sent, not from zero | built, 2026-12-24 (orchestrator's decision; the owner may veto) | not measured yet. Three runs sent under new names that night went ahead of runs already waiting. A new name still gets its own two waiting places |
| The version of `host.sh` on main serves every host's queue: an older workspace starts it instead of its own, and a process of another version gives way without losing a run | built, 2026-12-24 (orchestrator's decision; the owner may veto) | by hand on eve that night: 18 waiting and 3 running before and after |
| A run is green only when tests ran, its file list is there and each host gave an exit code; stopped, lost or emptied runs read as incomplete, and a change that needs no test says "nothing to run" | built, 2026-12-24 (orchestrator's order) | eve restarted at 05:08 that night and left 8 runs with an empty exit code or state. Four of them, stopped before, would have answered "Green: 0 files" from then until 05:12; nobody asked again in that time |
| A landing gate goes before fleet jobs (gt3m5hwz): runs and main-check's helper have the idle CPU weight in `fj.slice`, a gate is in `gate.slice`; beside a gate no new run starts, except one at a time under a 3 GB limit when the whole gate is in its slice, and one after each gate that ended; 10 minutes behind a gate sends a run to another allowed host; a red of time limits alone beside a gate says so | built, 2026-12-24 (orchestrator's decision; the owner may veto) | on cascade, one core shared for 4 s: a gate in its login session got 2.69 s beside an idle-weight job, a gate in its own slice 3.89 s and the job 0.08 s. No real gate measured yet: the median wait of a fleet job over an evening, and gate time with and without a job beside it, are still to be counted, against full `regen` runs on cascade of 160 s (night of 2026-12-24, nine runs) and 91 s (2026-12-22, fifteen) |
| After a restart of a host each lane is made anew by its next run, and empty refs of its repository go | built, 2026-12-24 (orchestrator's order after the eve crash) | on eve that night one lane held 209 empty files of one package, which its fingerprint still called installed. New lanes for all three took under 30 s with the packages in the host's store. Not covered: the store itself and results stored just before a crash |
| A run starts only in memory that is free for it: 3 GB for a typecheck, a preflight, a system or acceptance run, 900 MB a worker for unit files, and what a run of the last 60 s has not taken yet is kept for it | built, 2026-12-24 (orchestrator's decision; the owner may veto) | the hosts' own records: of 574 heavy runs that started on the three hosts, the least free memory was 3.5 GB (m1) and 4.3 GB (cascade), so 3 GB plus the 1.5 GB reserve holds back few of them |
| Beside a landing gate a typecheck may take 4,000 MB instead of 3,000 MB, and starts only when that and 1,500 MB for the gate are free; the runs behind it go on meanwhile. A run at its limit that reads 10,000 dropped file pages a second for 30 s is ended and says what it needs | built, 2026-12-25 (this thread's decision; the owner may veto) | Measured on cascade with one commit (fe2da41a8e6d), one checker, no swap: peak 3,088 MB at a limit of 4,000 MB (88 s, green); 3,000 MB green in 84 to 92 s with the limit hit 19 to 88 times; 2,950 MB green in 112 s with 837,154 pages read again, about 90,000 a second at the end; 2,900 and 2,800 MB killed by the kernel after 88 and 104 s. So a typecheck at its limit is killed or crawls. Not shown: that this crawl is what held five typechecks beside a gate until their 600 s in the night to 25 December. They peaked at 2.9 GB and used 270 to 380 s of processor time against 56 to 87 s, which fits, but none was reproduced |
| The time a queued typecheck waits for another typecheck of its host is no part of its 600 s; the wait ends after 1,200 s, two checks at their full limit, and names what it waited for | built, 2026-12-25 (the orchestrator agreed; the owner may veto) | cascade, 24 and 25 December: one of the six typechecks cut at 600 s had waited for the lock, and a green one took 436 s with such waits |
| Nothing starts on a host with under 10 GB of free disk, in the test queue and in the job runner; the refusal names the largest folders and their threads | built, 2026-12-24 (orchestrator's decision; the owner may veto) | cascade had 0 bytes free at 01:47 on 2026-12-24, while five full copies of a checkout ran |
| A checkout on a host is a worktree of one shared repository with hard-linked packages, and a thread's next one reuses it (`fjbin checkout`) | built, 2026-12-24 (same decision) | a full copy costs 2.6 GB; cascade runs ext4, which cannot clone files. The cost of a shared one is not measured yet |
| At most N heavy runs at a time on a host with the file `heavy-limit`; unit files still run beside them, no file is no limit | built, 2026-12-24 (orchestrator's decision; the owner may veto): 1 on eve until 2 is tried there | no limit on eve, 08:01 to 08:23 that day: up to 3 at once, 22 heavy runs started in 20 min against 27 in the hour before, median wait 347 s against 598 s, average run 135 s against 94 s (not the same tests), least available memory 7.1 GB, swap flat, no crash. Not kept: one run hit the 600 s limit, and `web-traffic-budget` was red in 3 of 3 runs, cause unknown |
| At most N workers for all queue runs and `fj` jobs of a host together, typechecks included, with the line `workers N` in its file `host-limits`; no file is no limit | built, 2026-12-25 (orchestrator's decision; the owner may veto): 2 on cascade and, since 21:36 that day, on m1, the owner's daily Mac (1 for two minutes before); back to 1 there if memory gets short with two workers and no gate | cascade reached 92 °C and a hardware error reset it at 07:34 that day. What the limit does to temperature and waiting is not measured yet. Landing gates are not counted. `fj` jobs count too, with `--workers`, else the `--maxWorkers` in the command, else a full place; a run or job that wants more than is left starts with what is left, from one worker up (b:g983). One day of that shared count, from 25 Dec 21:27: on cascade, 11:00 to 21:27 on 25 and 26 Dec (limit of 2 and no landing gates in both), reds from a time limit 8 of 521 finished runs → 4 of 569, too few to credit the count; middle load 1.9 → 3.4 with a run active 59 → 80 % of the time, nine tenths of readings under 6.5 → 5.2. Landed gates on m1, 24 hours before and after: middle 235 → 229 s (79 and 135 gates), longest 603 → 647 s. On Linux a job is also held to two cores per worker (`CPUQuota`; orchestrator's decision, 2026-12-26; the owner may veto), after two model servers with eight threads took cascade to 94 °C; runs of the queue are not |
| A host whose `host-limits` has a line `boot ID` starts nothing after a restart until somebody writes the new start id there | built, 2026-12-25 (orchestrator's decision; the owner may veto): for cascade, once this version serves there | cascade went down by itself at 07:34 on 2026-12-25 and its queue started runs again 20 s later, before anybody could look. A hold is a process and goes with the restart; the line is a file. An ordinary restart needs opening too. No system service and no setting of the machine; the job runner reads the same line later |
| A host is also closed outside the hours in a line `hours HH:MM HH:MM` of `host-limits`, and while a disk named in a line `free-disk MB PATH` has less free; what runs goes on, a line nobody can read closes it | built, 2026-12-26 (orchestrator's decision; the owner may veto): 08:00 to 20:00 and 20480 MB of `/mnt/c` for eve, once this version serves there | eve is a PC that is switched off, and its Linux disk grows on the Windows one, which the queue's own floor does not see. A script started by hand did both and ended with the PC. The hours of `notre fleet hours` do not fit: a sender then leaves the host out also while it is open. The disk check took 4 ms a look on eve |
| A test file that runs `jj` goes only to a host with the `jj` version of the machine that sends it; the versions are asked at each send, nobody keeps a list of hosts | built, 2026-12-26 (orchestrator's order; the owner may veto) | A regression test of jj stayed green on eve (0.47.1; the other three machines have 0.48.0) with the repair taken out. 416 of 4,660 test files name jj, themselves or in a test helper they load, and count; 1,877 reach it if product code is followed, too many to keep off a host. So a test that reaches jj only through product code is not caught. git differs too (eve 2.43.0) and is not compared: 18 git test files ended alike on both versions (^g7tv3rsn) |
| Under that limit a typecheck is counted apart from the browser, system and preflight runs: up to N of each side by side | built, 2026-12-24 (orchestrator's decision; the owner may veto); the limit for browser runs on eve stays 1 | _estimate_, a replay of the 203 heavy runs eve took in 4 h that day: p90 wait 340 s with one count, 119 s with two, 153 s if runs side by side take 1.4 times as long. Not measured live yet (^t4pk7wrd) |
| The wait a host reports leaves out runs its heavy limit holds back, because the queue passes those over: unit files then go to a host that starts them at once | built, 2026-12-24 (orchestrator's order: send unit runs where they start first) | 465 unit runs on eve over 6 h, the queue rebuilt from their own records: median error of the estimate 88 s before, 3 s after; more than 60 s too much 250 times before, 28 after. What it saves in waiting is not measured yet (^t4pk7wrd). Dividing the wait by the checkouts of a host gained nothing and is not kept |
| Vitest runs the test files of one environment together: the ones that failed last time first, then node, then happy-dom, the longest first inside each. A run that asks for a shuffle gets it | taken from pull request 140, 2026-12-26 (orchestrator: decide by measurement) | _measured_ on cascade with two workers, 80 light files (32 happy-dom, 48 node), in turns: 35.5, 43.7 and 42.9 s before, 23.2, 23.1 and 23.5 s after, the same 448 tests green. Nothing to gain with one worker, where Vitest groups by itself. Long files gain less: what is saved is a new worker per switch of environment, not test time |
| A host that stops answering keeps its part: it moves only once the host says that the part still waits, and the same files sent again are not started elsewhere without `--fresh` | built, 2026-12-24 (same decision) | eve refused logins from about 00:45 to 01:00 on 2026-12-24 while its runs went on |
| A host answers its status from one look at its runs, and grep skips the ended ones | built, 2026-12-24 | the status question on the host, median of 5 in turn: cascade 2.07 → 0.72 s, eve 1.58 → 0.50 s, m1 1.86 → 0.48 s. It was the largest phase before the queue in the bench that day (5.5 to 8.5 s for all hosts together). Half an hour later, with the change, 0.9 to 1.1 s and a first output after 2.7 to 3.0 s instead of 8.5 to 10.8 s; the change explains only part of that. The 1 s target is still open |
| Short runs first by seconds: up to 60 s goes before longer runs, and any run that waited 15 minutes (60 until 2026-12-25; the file `overtake-seconds` of a host says another number) goes before both, oldest first. The place beside long runs on a full host keeps its bound of 240 s | built, 2026-12-24 (orchestrator's decision; the owner may veto) | _calculated_, the runs of the last 12 h replayed in both orders, 2 places on cascade and 1 on m1: mean wait of runs up to 60 s 5.4 → 2.6 min (cascade, 357 runs) and 18.0 → 7.4 (m1, 475); runs over 60 s 6.3 → 7.7 (290) and 16.0 → 23.8 (132); the longest wait 97 → 69 and 179 → 74. The model leaves out gates and memory. It was wrong for long ones: the night after, runs over 60 s waited 44.7 min on cascade and 34.4 on m1, _measured_. Replayed 2026-12-25 with the places each host really had, over 2026-12-24 00:00 to 2026-12-25 07:34 in three periods: mean wait of runs over 60 s, old order / 60 / 15 minutes, cascade 21.5 / 28.2 / 20.8, 26.6 / 30.7 / 24.7, 24.4 / 45.3 / 30.0; m1 13.5 / 25.6 / 19.5, 23.4 / 28.8 / 23.2, 19.2 / 39.3 / 23.8. The replay gives last night as 45.3 and 39.3. Before, a run of at most 240 s gained nothing by waiting: one of 30 s had waited 108 min because its owner's other runs were served. _Measured_ over the day from 2026-12-25 21:27, runs over 60 s wait less than under the old order, so it stays (^wt15m4xk) |
| A run of another thread that waited 45 minutes goes once before the landing and urgent runs, the oldest first: while no other unranked run is going on, and before no landing or urgent run that was passed this way already. The limits of a host stay as they are, and the nightly run is left out | built, 2026-12-26 (orchestrator's order; the owner may veto) | _measured_ on cascade with `workers 2`, 2026-12-26 07:42:10 to 08:00:13: all 15 runs that started were landing runs; at the end eleven of other threads waited, the oldest for 59 minutes. The 15 minutes above count only among runs that are not landing runs. What it changes in the waits cannot be told apart: eve opened again and the queue changed within the same hours. The longest wait on cascade after it was still 80 minutes (^wt15m4xk) |
| The wait a host reports counts its waiting runs as sharing the N workers of `workers N`, whatever each asks for (one worker beside a gate), and beside a gate a run that `beside-gate` lets start waits for the run that is there, not 300 s for the gate as well | built, 2026-12-26 (orchestrator's order after the owner's words that day: runs go on steadily, not in bursts and pauses; the owner may veto) | _measured_, both hosts at 10:02:35 on 2026-12-26: cascade named 97 s with eleven runs waiting, the oldest for 80 minutes, because runs that asked for 4 to 6 workers were divided by that number and get 1 or 2; m1 named 627 s, 300 of it for the gate. So a waiting run stayed on cascade. On the recorded line the test reads 254 s before and 343 after, and 328 and 28 beside the gate. Most runs that morning named cascade alone and could not move at all; that order was lifted the same day. What the waits become is not measured yet |
| On a host with `beside-gate`, only a unit or system run recorded at under 5 minutes starts beside a landing gate. One with a file that host never timed counts as too long, a typecheck too, and none of them takes the turn after a gate while the file counts | built, 2026-12-26 (orchestrator's decision; the owner may veto); off since 2026-12-28: m1 never had the 30 calm minutes the trial asked for (`^m1seat4g`), and the switch goes (`^b8gx7tck`) | The trial of 2026-12-26 on m1, 104 minutes with 17 whole gates: minutes with a run waiting and none running 7 of 104 (92 of 148 before, but eve was open again too), the gates' files about 6 % slower, no gate ended for memory. It was stopped twice that day for memory, both times while `reading-kept.system.test.ts` (473 s recorded there) ran beside a gate. That this file is the cause is likely, not proven: it ran beside a gate three times and one of them passed, and for the stop of the day before no such run was found |
| A short run beside a long one that is next in line | built, 2026-12-28 (orchestrator's order), off until a host has the file `seat-behind-long` | the free seat for short runs was offered to the next run only, so a long one waiting past its bound, or a long landing run, kept short ones from it. The one in front now waits for one short run (240 s recorded) at most. What it changes in the waits is not measured yet |
| The client as one bundled file | `OPEN` | loading fell from about 0.8 s to 0.2 to 0.4 s, but that bundle ran the wrong entry (`import.meta.main`), so this is a hint, _estimate_ |
| One open ssh session per command instead of one `ssh` per call | `OPEN` | about 0.2 s per call after the first, three calls a run, _estimate_ |
| A warm Vitest per lane | `OPEN` | at most the 1.9 to 5.3 s start; state can leak between runs, so it needs a fresh module graph per file first |
| A faster snapshot | `OPEN` | 1.1 s p50, 5.7 s p90; `git add -A` over the whole tree is the likely part, _estimate_ |
| Elodie's M2 as a worker in its allowed hours | `OPEN` | waits for the roster's allowed hours; the client then leaves it out as it does a paused host |

### Hand-made checkouts and scratch folders on fleet hosts (b:3tts)

**DECIDED** (orchestrator, 2026-12-25, mail 852bbe4e). Record who owns each folder and when their work ends.
Show the list before removing anything. The existing holds on individual folders still apply.

A quiet checkout can hold commits that no branch keeps. A trial's owner may be ready to discard its
generated databases. Age and size alone cannot tell those cases apart.

**CANDIDATE** for `tooling/test-remote`. Extend the job runner and the shared disk report. Keep the queue's
`host.sh` pruning of completed test runs separate from permission to remove a hand-made folder.

1. Keep the thread on the first line of `.owner`, as `job-runner.sh` and `disk.sh` expect. Let the owner give
   an end time or name a run on that host. Keep the folder until that time passes or the named run is
   known to have ended, whichever the owner chose. A missing run record leaves the end unknown. Renew the record
   when a checkout is reused so an old end time cannot apply to the next job.
2. Preview the selected folders with path, owner, end, estimated space and the reason each can go or must
   stay. Reuse the size estimate from `disk_holders`. Its cached six largest entries cannot establish what
   is safe to remove. A missing owner or end, a running or waiting job, another process using the folder,
   or an incomplete inspection keeps it. Leave the shared repository, queue files and job records alone.
3. Require explicit approval for the exact paths in the preview. Recheck every condition immediately
   before removal. The checkout lock covers checkout reuse alone. If a job can still claim the folder
   during removal, keep it. Keep changed or replaced folders, links, unsaved edits, local-only
   history and any output whose recovery is uncertain. Include ignored files and nested repositories in
   that decision. Report what stayed and why, without opening sign-in files.
4. **DECIDED** (orchestrator, after a test host ran low on disk). A checkout made for one measurement or one
   gate loses its installed packages (`node_modules`) as soon as the run it names has ended, without the
   approval of step 3: they come back with an install and hold no work. The rest of the folder still
   follows steps 1 to 3. The packages of such checkouts are most of the space they take.
5. **DECIDED** (orchestrator). A host warns its watcher when it has less than 40 GB free, instead of 18 GB, so
   there is time to clear folders before runs refuse to start at 10 GB.

**Resume here** when implementation is cleared. Start with a preview on a scratch home in
`tooling/test-remote/test/job-runner-stub.sh` and register its checks in `job-runner.test.ts`.
Show that the preview changes nothing. Then let a job claim one
folder after preview, renew a second and leave an unpushed commit in a third. Only a fourth, explicitly
selected, expired and disposable folder may go. Repeating the request must leave a replacement at that
path untouched. No host change is part of this plan.

### What the cache runner adds to each batch (2026-12-24)

Every batch of a gate is a new cache run, and since `58365ef7` each one reads the checkout twice and stores its passes. The gap between two batches on m1
went from about 0.8 to 4.8 s in the one gate compared. _Measured_ on m1 with a real gate batch of 24 files, Vitest's own result replayed, old and new in turn.

| Change | Status | Result |
| --- | --- | --- |
| Folder digests are kept instead of computed again for each key; a listed folder is looked up instead of compared with every tracked name; only the batch's own files are read from the 3,721-file record; the git reads run side by side (index and status one after the other again since `8da98461e91e`, so the gain is a little smaller; not measured again); a tree that did not move keeps its listings | `DECIDED`, 2026-12-24 | runner's own work after start 3.35 → 1.42 s per batch (5 rounds, load 14–26), 4.29 → 1.87 s (6 rounds, load about 22); all 24 passes stored by both. The cache plan of 200 files 0.72 → 0.62 s (3 rounds). In 26 gates of that day m1 made one cached run in 22 and 4 to 7 in the other 4: about 2 s for most gates, 8 to 14 s for a split one (_calculated_; no whole gate was compared) |
| Skip the second read of the checkout | `REJECTED`, 2026-12-24 | It proves that a pass belongs to the bytes it was earned on |
| The cache runner takes a staged file's id from the index and hashes only what changed after staging. A helper's copy of a gate's tree has no commit, so git calls every file in it added, and the runner hashed all 16,807 again before and after each batch | `PREFERRED`, 2026-12-24 | _Measured_ on cascade, same tree, one small test file, old and new twice each: outside the tests a batch took 17.3 s, now 4.0 s or less (load 22 to 26; the first, cold, run left out). Same ids for every file. A fault planted after staging still fails its test. The gain on a whole gate is not measured. On main since 2026-12-24 as `8da98461e91e`, built on the same day by the thread on test selection; that version stays, because it reads the status before the index |
| A test that read or listed something git does not track keeps its pass, keyed by what the disk holds there. Two threads built it on the same day; the version on bookmark `l-cache-generated` stays, because it also sees a file deleted, or put back with its old time, during the run. Decided by the orchestrator (mail 9180ee0c), in place of its two earlier orders to refuse such a test: they guarded against a pass that hides a changed file, and a key that holds what is on disk at the path does that better than refusing. One differing result in the check ^vt6cmp4r switches the untracked part off again | `DECIDED`, 2026-12-25 | Measured on the withdrawn version (`n-grouping-2`), not on the one that stays: 27 such files on m1 (load 41–56), passes stored 6 → 27, second run 32.4 → 2.6 s. Over 79 gates of that day, reruns with the same tracked inputs were at most 1,554 test seconds summed over workers, in 30 gates, 239 s in the largest (_calculated_; changes on disk are not in the replay) |
| Keep the passes of tests that finished in a gate cut by its deadline | `REJECTED`, 2026-12-25 (orchestrator) | Two reasons. It saves nothing: of 1,160, 360 and 358 green tests in the cut gates 3923, 3924 and 3925 (m1), 53, 44 and 44 were chosen again in gate 3926, and 0, 2 and the same 2 of those passes were still valid, 0.1 s of 357 test seconds. This is an upper bound (tests that shared a process with an unfinished one are not subtracted), from a replay that agreed with the gate on 69 of 71 tests. And it is not safe: the unit tests of a gate are threads of one process and tests in a thread share loaded modules, so a finished test may have shared state with one that failed or was cut |
| Checks that read every tracked file run in each gate | `DECIDED`, 2026-12-25 (orchestrator) | 17 of them in gate 3926. Their result does depend on the whole tree, so this is not a fault |

Where a gate and an agent's unit run spend their time (_measured_ from their logs; seconds, p50 / p90):

| Step | m1 | cascade |
| --- | --- | --- |
| Gate: start to selection | 27 / 43 | 29 / 51 |
| Gate: plan, then shards start | 13 / 24 | 16 / 24 |
| Gate: shards, beside the early floor | 171 / 229 | 224 / 348 |
| Gate: the last steps and reds looked at again | 3 / 42 | 5 / 51 |
| Gate, whole (37 on 12-24; 23 on 12-23 and 12-24) | 225 / 299 | 286 / 440 |
| Unit run: waiting in the queue | 131 / 1,329 | 155 / 1,508 |
| Unit run: sync and install | 1.2 / 2.8 | 3.1 / 7.6 |
| Unit run: from sync to end (991 and 826 in 24 h) | 28 / 88 | 51 / 136 |

A row that joins steps adds their p50s and their p90s. Of Vitest's own time in gates 80 % (m1) and 70 % (cascade) is tests, 9 and 8 % transform, 7 and 12 % import, 2 and 6 % setup,
1 and 4 % environment. An agent's unit run waits longer than it runs.

## 7. Where to attack it

| Attack | Our answer today | What would prove us wrong |
| --- | --- | --- |
| Ramp runs everything in its queue; you trust selection | the gate already defers hundreds of files; the full run after the push stays the net | over a week, more than one real red per 100 landed lines first seen on main |
| A wrong hit is a silent green | passes only, signed, observed inputs, sampled reruns | one sampled hit out of 1,000 fails for a non-flaky reason: that kind of input goes back to "always run" |
| Warm workers leak state | fresh module graph per file; worker replaced after N files or on memory growth | any file whose result differs between a warm and a cold run |
| The time before the first test is only CPU contention, so planning earlier just moves it | not settled: only 8–17 s are attributed | time each part of that phase in ten gates; under 20 s saved, drop no. 1 |
| Two hosts cannot hold agents, planning and gates | admission tokens; planning replaces work the gate does anyway | first test later than 30 s when two gates and ten agents run (30 s alone: p95 220 s before faster shards) |
| Plans made on a preview go stale when main moves | correct only what the new commits touch | more than 30 % of a plan redone at p50 |
| Automatic revert hides a flake | revert only after the file fails twice on the new tree and passes on the old one | a correct line reverted more than once in 200 |
| p95 178 s has no margin | true; slow files and gates per line are the reserve | after no. 1 and no. 2, p95 still over 260 s |

**Safety before enforcing.** Two weeks of shadow beside today's gate, with at least these planted faults: an edited data file read by a child process; a file created where a
test expects none; a changed environment variable; a leaked global between two files; a test file that loads zero tests and exits 0; a generated table left
stale; a lockfile change. Each must turn red or force a run.

## 8. Order

1. Time the phases before the first test (a few log lines). It decides whether no. 1 holds, costs almost nothing and blocks nothing.
2. Nos. 1 and 4, in shadow. 3. No. 3, whose shadow is already planned as T4. 4. No. 2 with the 20 s file cap. 5. No. 5 in the edit loop. 6. Nos. 6 to 8.

## 9. Not checked

- No run was made for this plan; hosts, load and changes behind the recorded gates differ. Joined gates: 70 of 196, all sharded.
- What fills the unattributed part before the first test. Whether warm workers bring 30–50 % on our files.
- Pages that did not load: Uber's and Graphite's engineering blogs, Launchable's documentation, and a review of Google's TAP paper. The papers or other pages replaced most of them.
- Blood: its testing guide, benchmark description and the comments of its index were read, not the algorithm. BuildXL: only its lookup page.
- Whether Bun's symlink fix has shipped, and why two of our Bun runs lost tests.
- Infinitest and Storybook publish no measurements that we found.

## 10. Open work

- [ ] One real split run over m1 and cascade after the lost-helper commits land; so far only simulated hosts proved them. ^h7spk2rn
- [x] Land the new gate estimate (`f0a81dfacf7`) and the rule that a host under 10 GB free gets no share (`0eaffcef120`): both on main with seq 3612 ^h7est4mt
- [x] Install `job-runner.sh` and `disk.sh` from landed main on cascade, then m1, with no gate or shard running; keep a `.bak`. Done 2026-12-24 (20:29 and 20:33, from main 073943cb1287): a wait over ssh ends in the second its job ends, a cut one leaves nothing on the host, and 20 s of waiting on cascade start 8 processes, 49 before ^h7jrn6sd
- [x] Typed `ssh` from the Mac to cascade and m1 shares open connections (nixfiles 4a90e4d3: `assets/ssh/share.pl`, `modules/ssh.nix`). Live on the Mac since 2026-12-24 19:19:51; cascade and m1 get it with their next regular switch, not one of their own (the orchestrator agreed). Numbers below the list ^h7sshk4a
- [x] Count a day of ssh waits again, with the scripts of the first count (_measured_, all agents of the Mac; corrected on 2026-12-26, the first count had read one of the two session folders): 217.7 → 57.0 minutes per hour, 17.8 → 7.9 s per call, without the hours in which the Mac had no ssh. How much each cause gave is unknown. Numbers below the list ^w4trc7nt
- [x] Count `test:remote submit` and `test:remote ls` once more, a day after the faster commands (landed as `65bad96f420` and `ff6963f42b20`), over both session folders (_measured_ 2026-12-26): submit 10.4 → 9.1 s per call, ls 6.6 → 5.8 s. The hours fell much more because there were fewer calls, and none of it comes from those two commits. Numbers below the list. From ask 4qtrrfvy ^s6bmt4ns
- [ ] Why agents' `notre` calls take about 2 s at the median is unknown. In the 24 h to 2026-12-26 14:30 about 1,800 starts cost roughly 1.9 h more than 0.4 s each (_calculated_ from the calls that ran alone). The start of Node is not the cause at load 8 (numbers below). Next: read where the time of slow real calls went from traces already recorded; build nothing before ^s1wcmd7n
  Mac, 40 starts, _measured_, median of the repeats: `node -e 0` 0.05 s, `oxfmt --version` 0.08 s, `notre --help` 0.14 s in an empty home, nearly all of it processor time. Not measured: a command that opens the installation, and any start in a busy hour. Known parts: b7dgap3k (a command asks the running server only when both have the same build) and r3cfs6vb (repeated disk reads at a start).
- [x] Count agents' waits on purpose again (`sleep`, waiting loops, wait commands): 27.03 h in the 24 h from 2026-12-23 18:57, 2.41 h in the 24 h to 2026-12-26 17:01 (_measured_ by one rule, both session folders; 10.5 → 1.53 s per turn). At most 0.91 h of it gave no answer, 0.51 h of that on fleet jobs, so nothing is built (the orchestrator, 2026-12-26). The probable reason for the fall, not proven: a command goes to the background after 30 s ^wtprp5se
- [ ] Only if waits on fleet jobs grow again: the shell hook puts a foreground `test:remote wait` in the background by itself. At most 0.51 h a day now; whether the hook can change a command is not checked. No hook refuses waiting loops today: `endless-read-guard` refuses only a `read` from `/dev/zero` ^wtbgf14k
- [x] `ls` on a host goes through the kept runs once, not twice, in one process: median of 5, old and new in turn, 2026-12-26: cascade 0.60 → 0.28 s, m1 (a gate running) 1.34 → 0.70 s, eve 0.73 → 0.18 s. The look before a submit: m1 0.97 → 0.85 s, the others unchanged. The connection is no cost: an empty call takes 0.05 to 0.09 s. What stays in that look is many small processes ^w4kncep7
- [ ] eve-wsl has `fjbin` only as an old copy under `~/fleet/scratch/speed/poc-idea-fleet/`: install the landed `job-runner.sh` at `~/fleet/scratch/fjbin`, as on cascade and m1 (same request) ^h7fjem2d
- [ ] Fewer Vitest starts in a gate split over two hosts: 4 of 26 gates on m1 on 12-24, 06:25 to 10:47, made 4 to 7 starts with pauses of 3 to 9 s each (_measured_). The other 22 made one, so the gain is small. Compare `SHARD_ROUNDS` 2 and 1 on one commit first ^r4nd5kq2
- [x] cascade as a helper paused 23 to 25 s between two batches where m1 pauses 3 to 9 s (gates 20261224-103138 and -104717): about 13 s of it was the runner hashing the whole tree twice per batch ^c7gap3wx
- [x] After `8da98461e91e` (on main since 2026-12-24): `defaultRemoteRoundMs` stays at 12 s. On cascade everything between two Vitest runs of a helper but Vitest's own time took a median of 26.1 s before and 11.2 s after (12 pairs, 8.5 to 30.3; _measured_), and the ten gates after it had a median of 272 → 260 s, which is no reason to change it. The first two gates still took 13.6 to 27.2 s around Vitest, cause unknown ^w4rnd8gt
- [ ] The cache runner needs 0.6–1.1 s to start in each batch on m1: try a compile cache for its modules ^s8tep6mv
- [ ] The cache runner's time beyond Vitest: 11.4 s in cascade gate 20261224-083134 (67 files), 6.9 s on the same files in a scratch tree with `n-grouping-1` and the staged-file reader now on main (_measured_ once; other load, no map of main). Of that, storing the passes takes 3.1 s: `keepOne` works out each pass key three times. Under 3 % of a gate, so not worth a change alone. Compare gates after both landed, then close ^s9rest7x
- [ ] An agent's unit run waits 131 s (m1) or 155 s (cascade) at p50 and over 20 minutes at p90, and runs 28 or 51 s (_measured_, 1,817 runs in 24 h): order or share the waiting runs so that a short one is not behind long ones ^q7wat3tr
- [x] A test host also used for games: the graphics load of its empty desktop is 0 to 1 %, a game's 18 to 31 % (_measured_), so the limit is 10 % instead of 20 % ^pwvxty97
- [ ] A test host also used for games: check on it that controller input counts as input ^pw9a9wgs
- [x] A test host also used for games: a program started after the watcher is part of the graphics load (_measured_) ^pwrctpr5
- [x] A test host also used for games: its own graphics load counted as playing, because Windows gives it to the `vmwp.exe` that started `vmmemWSL`. Fixed and measured there: with 3 minutes of training at 100 percent all of it is left out and the answer stays `no`; before the fix, a job told `yes` was gone within 10 s ^pwn7xk2q
- [ ] A test host also used for games: remove the second service there that turns its `boot` line, once every checkout sends a `host.sh` that reads `quiet` ^pwg4tebr
- [ ] A test host also used for games: one whole run through its queue with the new `host.sh`, once it is open ^pwfj9zaj
- [x] A `landing` wake armed after its line was cancelled fired at once on that old verdict (seen twice on 2026-12-24). On main such a wait now follows the change by its commit into another line, and only when no line has it does it take the old verdict; since then a change in no line ends the wait with `unqueued` (read in `armLanding`, `plugins/triggers/src/sources/landing.ts`; not tried again) ^w7kcncd4
- [x] Measured the full cold fleet call for d8m4ky79 on eve twice per version. Mean 15.03 s to 12.94 s. [Phase timings](../../verification/bench/fleet-cross-host/README.md), runs 0dd1ab286caf0461 and 5026f4d7eb1c6d7d, 32 focused tests green in 5120db359d5f1e8d. ^fr7c2b9s
- [ ] `fleet.run`: a warm short command within 100 ms of local plus one round trip (ask m8tzce7y). The kept folder brings it from 40 s to 0.9 s on a loaded cascade without a network; left: before and after from the Mac over the real network on cascade and m1 (target of the owner: a repeated command under 2 s), and the listing of the workspace here, which is most of what remains ^h7frn8qd
- [ ] Bring the fleet workers on cascade, then m1, to main, so commands use the kept folder there; waits for the official Node 24.22.3 (fnm) on cascade, then a new window from the landing lead ^h7wnd2nm
  - Tried on cascade 2026-12-25 03:19: the worker could not join, twice, and went back to 3433e87e at 03:21. Without fnm's Node the launcher takes the Nix build of 24.22.3, which does not resolve the short name `m4-work` there (`ENOTFOUND` after 3.6 s; 24.11.1 takes 6 ms). The address and the full tailnet name both resolve.
  - The same Nix build resolves the name on m1, so only cascade needs the Node first.
- [ ] Once typechecks are counted apart on eve, compare the p90 wait of a few real hours there with the replay (340 s before, 119 to 153 s expected) and write it in the table ^t4pk7wrd
- [x] A run whose host got another worker name since it was sent (`cascade` and `cascade-x8664-alan` are both in use) is never moved and says nothing: find the host by its address, or say so (`settle`, `detached-main.ts`) Proof in detached-stub.sh renamed. ^k8nm3hst
- [x] A shard marker whose pid was reused by another process of the same user reads as a running gate and holds jobs back: compare the start time as well (`host.sh`, `job-runner.sh`) ^h7mrk5pd
- [x] `fj ls` shows a job whose process is gone as it was last written: on 2026-12-24 `014644-drain-static-31155` on cascade had an empty `rc` and no process, and still counted as a job. Show such a job as ended (`job-runner.sh`, `ls`), with a check in `job-runner-stub.sh` Proof in job-runner-stub.sh wait. ^d3adj8bs
- [x] `fjbin`: a restart of the host drops its waiting and running jobs and tells nobody (ask 5c7rjppd; read in the code, not tried). Both keep their last state for ever, `wait` never ends with a result, and a dropped waiting job holds back every later `--alone` run Proof in job-runner-stub.sh restart. ^h7jbrst3
  - Expected: a job that waited goes back in the queue with its own command and folder; a job that ran is not repeated, because it may have changed something, but reads "lost: the host restarted", and `wait` ends at once with a code of its own; a job whose process is gone counts for nobody. `test:remote` runs already go back in the queue once
  - Tests: one job waiting, one running, one `--alone` behind them
- [ ] One look of the fleet queue runs `ps -A` for each young run, two or three times (`spare_mb`, `host.sh`): about 0.1 s of processor time each on cascade (measured 2026-12-24 by the thread that made a look read the kept runs once). Read the processes once a look, and measure `drain` before and after ^p5spare2
- [x] A newer version of a change, sent to one host only, takes the place of the older one that waits on another host: `submit` asks every configured host for older versions, not only those the run may use. Found 2026-12-24, when older versions stayed in the other host's queue. Built 2026-12-24 ^q3pnh8st
- [x] Short runs first in the fleet queue (`next_run`, `host.sh`): short means up to 60 s (240 before), and any run that has waited 60 minutes goes before them, short or long, the oldest first; landing gates and urgent runs stay first. Built 2026-12-24 ^sh6rtf5t
- [x] A day after short runs go first on both hosts, compare the real waits by length with the day before. Done 2026-12-25: runs over 60 s waited 18 to 23 minutes longer on cascade and 13 to 20 on m1, so a run now goes ahead after 15 minutes, not 60 ^mw8sh4rt
- [x] A day of real waits with the 15 minutes, runs over 60 s of no rank: they stay. Mean cascade 11.2 min (265; old order, 24 Dec before 21:40: 24.4), m1 7.3 (131; 17.6); replay 20 to 30 and 19 to 24. Clean part, to 08:30, eve closed: 12.2 and 8.0; same hours two nights before 17.0 and 11.2, eve open. cascade had `workers 2`, m1 40 % less work that night. Later, eve and the 45-minute rule helped too ^wt15m4xk
- [x] A waiting run raised on its host (`host.sh raise`) lost that rank when its command moved it to another host: `put` in `detached-main.ts` sent the rank of the words it was started with. On 2026-12-24 both raised runs that moved from cascade to m1 waited there unmarked. `release` now answers the rank the run has there, and the move sends it ^r4nkm0v3
- [x] A waiting run goes back and forth between hosts: on 2026-12-24 a typecheck moved four times between m1 and cascade in its first 4 minutes and did not start. `freerHost` (`detached.ts`) moves a run for 5 s of estimated gain (`worthMoving`) while each queue was estimated at about 1,740 s. The gain now has to be in proportion to the wait. Proof in detached.test.ts on eve (80e024b93487c3c4): four moves before, none after with alternating estimates. ^m5vb8ckf
- [x] Combined handover for d3adj8bs, h7jbrst3, k8nm3hst and m5vb8ckf passed on eve with the cold fleet changes at 71680386a8e0. Run 1f09f9ba71c006e6 and 125 tests in 7ab8c514db4dbd4e. ^fj7hr3w9
- [ ] Find what keeps the third place of the fleet queue empty on cascade: on 2026-12-24, 16:20 to 16:50, outside gates, three runs ran for 590 of 1,180 s while others waited. Memory was not used up (lowest 4,837 MB free), so the trial of a fourth place is dropped. Read the reasons from the waits note once it is on main. Also run the files that failed on a time limit (5 of 11 red runs) on a quiet host, to see whether load makes them red ^k3rdp1ce
- [ ] A fourth place in the fleet queue that only short unit runs take. On cascade, 2026-12-28, 21:32 to 22:19, three heavy runs at once ended 66 browser and preflight runs an hour instead of 44, but took all three places: the median wait of unit runs rose from 0.4 to 19.9 min, of typecheck and handover runs from 0.6 to 19.8. No heat closing, lowest free memory 4,496 MB. Undone. Starts again once the cache and notice repairs are live ^qf4seat7
- [ ] The fleet queue does not say on whose word a run is urgent: any thread can send `--urgent` or call `raise`, and the run keeps an empty file `urgent` only. Found 2026-12-24: one thread's run was urgent and nobody who hands it out knew why. Record who raised it, when and on whose word, show it in `ls` and `status`, and refuse `--urgent` without that word. ^n6whs7rd
- [ ] A preflight cut by the queue's limit of 600 s says nothing about the steps that were already done: `tooling/preflight/main.ts` prints its eight steps only after all have ended. Seen on 2026-12-24 (a4473f8bc100f62e ended with 124 and no step line). Print each step's line when it ends, and list the steps still open when the run is stopped. Then measure how long whole-tree runs take beside other runs, and give them a longer limit only if that shows a need ^pf6cs3tp
- [x] Give one waiting run its turn beside each gate of a split batch on m1 (6 stretches, 110 min on 2026-12-24 without one). Replaced 2026-12-25, not built: the file `beside-gate` lets one test run go on beside any gate there, so a gate number in the lock is not needed ^1dw4tr5n
- [x] Compare 20 gates on m1 with one short run beside them (the 5-minute rule). Never started, trial over 2026-12-28: it needs 30 minutes of normal memory pressure, and from 2026-12-27 19:43 to 01:43, nobody at the Mac, the longest such stretch was 10 minutes (766 of about 2,100 readings above normal, 31 gates). m1 has no memory to spare beside a gate ^m1seat4g
- [ ] Take the switch `beside-gate` out of `tooling/test-remote/host.sh`, with `brief_seconds`, `seat_mb`, `seat_fresh`, the waits it adds to `ls` and their tests: its trial on m1 ended 2026-12-28 and no host has the file. First check that `beside_gate` keeps its answer for cascade, which fences a gate. Until then the code is there and off ^b8gx7tck
- [x] Limits for free space on the Windows disk under WSL and for a closing time are lines of `host-limits` (`free-disk MB PATH`, `hours HH:MM HH:MM`), read by the test queue and the job runner; `eve-guard.sh`, started by hand, did it before. Fleet hours do not help: a sender skips every host that has them (tooling/test-remote/worker.ts). Proof: the part `opening` of `detached-gate.test.ts` and `closed` of `job-runner.test.ts` ^emg7dsk4
- [ ] A client that waits with `run`, `unit`, `handover` or `preflight` reads the list of hosts once, at its start: a host added later gets none of its waiting runs, only those of `wait` clients (every 5 minutes). Seen 2026-12-26, five of about 15 waiting runs on cascade. Read the list again at each look ^rdh5st3k
- [x] The git version of a host does not matter so far: 18 test files that run git (11 unit, 7 system; clone, push, rebase, cherry-pick, worktree, `merge-tree`, `apply`) ended alike on eve (2.43.0) and cascade (2.56.1) at one version, 2026-12-29: 107 tests, 105 green, the same 2 red on both (^c4hk9wzr). Files that also run jj were left out. So git stays out of the list in `tooling/test-remote/tools.ts` ^g7tv3rsn
- [x] Two tests of `tooling/cache/test/run-unit.system.test.ts` were red on both Linux hosts (2026-12-29): four files kept no pass, "it used read /usr/bin/ldd, outside the checkout". Traced: rolldown reads it, and a worker rightly carries that outside read to later files. The machine key stays as it is; the test runs the bundler apart. Proof: 1b579700516 ^c4hk9wzr
- [ ] On 2026-12-28, with the memory change of eve, ask the owner about jj 0.48.0 there (it has 0.47.1 in `/usr/local/bin`; nothing is installed before that). Steps: download the official static Linux release, compare its checksum, put that one file in `~/.cache/notrecode/test-remote/bin`, and put this folder first in the PATH line of `host.sh`. Way back: delete the file; `/usr/local/bin/jj` stays as it is ^j8vem048
- [ ] The test queue can refuse a run that decides a landing on a host that must not (eve, orchestrator's order): a line `no-deciding` in `host-limits`, asked before the send, as for jj. The rank `landing` alone cannot tell: the lead's early checks have it too and may run there (90 runs with that rank on 2026-12-26, 14 red), so a deciding run needs a mark of its own from the lander. Build only after the lead has said which runs those were ^m6dch4nz
- [ ] Beside a landing gate on m1 only unit and system runs start; preflight, handover and typecheck runs wait for the time between two gates (seen 2026-12-26, no change ordered). Before changing it, measure what a typecheck beside a gate costs in memory: m1 is the owner's daily Mac and swaps ^m1hvy7gt
- [x] In 4 of 119 kept gates on m1 (2026-12-24) the test step ran twice, 829 s in total: a harmless warning of `codex-app-server.test.ts` read as a kill by the host, so any red repeated the step. Fixed by 3e6e293a275d (on main 2026-12-24 18:33): the warning is in the logs of 119 gates since, none of them was called out of memory ^y9fq2qde
- [ ] A job that starts just before a landing gate goes on beside it: on 2026-12-24 four ran beside gate 3578 on cascade for its first 2.5 minutes. Measure what that costs the gate first, then let the queue start nothing long while a gate is about to begin (`host.sh`, `job-runner.sh`) ^g8nst4rt
- [x] Two wrong skips of the pass cache are repaired (order d919aff1). A test that read or listed outside the checkout keeps no pass; one that only asked about a path there is keyed by the answer. LANG, LANGUAGE and LC_* are in the key. Count on m1, 500 files: 4 of 423 passes lost (1 %), against 17 % if every outside path were refused. Proof: untracked-passes and run-unit system tests, red before. Not known: whether a test of ours was ever skipped wrongly ^wrskp7xd
- [x] Served tree guards counted: 29 gates on m1, 25 to 26 Dec, median 16 of 71; render-parity 1, thin-import-graph 0, entry-chunk 0 gates (mail 8b5b24c3). 17 were never served. In all 6 gates after 1752af3bba92, 16 of them started a child process or loaded a native module, whose reads nobody records, so they keep no pass by design. The last, `packages/kernel/test/hash.test.ts`, reads every source file, so any source change reruns it ^h7grd6pk
- [x] In the first ten real gates with passes keyed by the content of untracked paths, run the served files with such a path again and compare; one difference would have switched that part off (mails 9180ee0c, 1b78eca5). Proof: 26 reruns on m1 (gates 3911 to 3921, 3923 and 3926), 0 differences, the last five in the jobs `193412-cmp3` and `193424-cmp3`, 2026-12-25 ^vt6cmp4r
- [x] A test that starts a child kept its pass when an untracked file the child reads changed. Decided by the orchestrator, 2026-12-25: no pass is stored where reads cannot be seen, for child processes, worker threads and native modules alike, since a wrong pass costs more than the 1,367 of 6,455 test seconds (192 gates, m1) and 1,442 of 6,050 (149, cascade) such passes saved. Proof: the nine unseen cases of `tooling/cache/test/untracked-passes.system.test.ts` ^ch7dn4rd
- [x] Extra test time per gate since tests with unseen reads keep no pass, m1, 26 to 27 Dec, 209 gates (_calculated_, an upper estimate): mean 23.8 s, median 0.1, worst 366. Selected tests cost 9.3 s, against 10 s in the replay; the tree guards, which the replay left out, cost 14.5 s. Pushed gates 9.1 s, refused or withdrawn 48.5 s. Seconds are summed over workers; waiting time was not measured. No gate ran on cascade ^pr4dnv7k
- [x] Most tests of a gate kept no pass since landing 3911 (3921, m1: 210 of 224): system tests wrote `apps/web/dist` beside the first part, and a comment naming `import.meta.glob` made 199 files readers of every folder. Fixed in 13178238b5d6 and d46e275cfd56. Proof: gate 3926 on m1 stored 111 of 142. Of its 27 notes 25 name another test's temporary folder; 189f962d repairs that as `z4hmw8qe` (not urgent for speed: 6 of the 25 were chosen again in gate 3927) ^wb5dst7n
- [ ] `detached.test.ts` took 96.9 s in gate 3925 (m1): a gate leaves this file out at 90 s, so a green gate is no check of it. `l-speed-detached-split-2` (two more parts out) was red on m1: five 60 s limits. `l-speed-detached-turns-2` (454e3a30b4e2) shortens only `detached-queue.test.ts`: one run on m1, green, 94.9 s beside two other jobs, 62.9 s in gate 3925, so no gain shown. Neither is handed over; nothing new is started (orchestrator, 2026-12-25) ^dsp5kt8n
- [ ] Agents' own unit runs (`t`, `test:remote`) read stored passes. Not now (orchestrator, 2026-12-25): it saves 0.18 of 11.7 h, and none of the 65 reds after a pass is one a gate would have served. If built: the gates' host, Node, packages and env in the key; key from the run's own tree; own changed tests always run; never signed, no gate reads them; output "from a stored pass" with its age, a flag runs all; both-ways tests never served. Starts again if repeats grow ^agr7dp4k
- [x] A test that listed a tracked folder kept its pass when an ignored file appeared in it, and a pass was stored when a folder or link above a read file was replaced during the run. Repaired by 189f962d in 1cfbdc495115; cases `tracked-folder`, `swapped`, `retargeted`, `held` and `came` failed on 383668d02e71 or were added after, all green on 67fb34156740 (cascade, 2026-12-25 08:15, exit 0) ^tr5fd8nm
  - It still refuses a path rewritten during the run, and the system tests rewrote `apps/web/sandbox/dist` while the guards ran: the viewer's build has to write nothing (own line)
- [ ] Try the longest tree guards on the helper: they are not in the shard queue, and the helper starts only after about 62 s. Not measured; `shard-plan.ts` belongs to the guards line until it lands (mail 641df23e) ^h7hqp8nd
- [ ] Measure what the hand-back of a slow landing saves: gate and waiting time of the first ten lines handed back, against the same day's gates that stayed on the slower machine. ^hb5tm3sv

### The landing gate: what is open (2026-12-28)

- [ ] Queue notices (`main_check_leads`, refused, red and held lines) go out through the `notre` command with the queue itself as the sender. The deferred-system and main-check warnings print a command that works and changes one `landq.conf` key, shows the change and keeps every other line and comment. Tests: a notice on a scratch server; a conf with unknown keys (ask y77chphw, mail d92a7397) ^nt6cfk2w
- [x] A gate verdict names the unit files it left out and says how many nobody runs, not "main-check owns them". Proof: step 1 of [land-rebuild](land-rebuild.md), as built ^ntrn5w7k
- [x] `LANDQ_STACK_LINES` reaches both `stackable` and the real lane launch (ask y77chphw, mail 84c2ddac). Lane 2 starts on main at zero and when two lines exceed a limit of one. At two it uses lane 1's staged commit. Proof in `plugins/integration-queue/test/lane-stack.test.ts`, fleet run 276902c1989fb86f. ^wr8stk5t
- [ ] Measure from gate logs what a round on a helper host costs outside its tests, and set `defaultRemoteRoundMs` (12 s, `tooling/land-shard/shard-unit.ts`) to it. Waits: one host lands now. Starts when a second one helps again (ask y77chphw, mail 7eef01c9) ^hrp5m8wd
- [x] A refusal names the folder or process a test run left behind, and blames only what that run started. Proof: 916c0c67cb93 ^wn4kd7rs
- [ ] When main moved by a merge on GitHub and not by the queue, the ledger row of the batch that is gated again and the status say so, with the pull request number. On 2026-12-24 (e4ac091b5065) both said "the other lane pushed first". With the next change that touches the ledger or the status text, not a line of its own (ask y77chphw, mail 784bcd8e) ^ghm7rg3p
- [ ] Passes of a run that is cut in the middle: a file keeps its pass only if it reported its end after teardown, all its tests passed, no unhandled error came before the cut and no unfinished file shared its process; unknown stores nothing. Waits: a gate's unit files are threads of one process, so today nothing would be stored. Built: a file that skips itself counts as ended (474a2cf1d9f1). Not built: 40 s for storing (ask y77chphw, mail 1e126cbb) ^ct4dwn7k
- [ ] A lone host runs a rest longer than 300 s in 2 or 3 complete rounds instead of one (`aloneMs` in `tooling/land-shard/shard-plan.ts`), so a cut loses the passes of one round only. Each extra start costs about 12 s (assumed: measure it first) (ask y77chphw, mail f76b3874) ^rnd3kw7p
- [ ] The longest unit files start first in a gate (`detached.test.ts` 58–140 s, `job-runner.test.ts`, render-parity 35–45 s). First measure the time between the last test and the end of the step (10–16 s on cascade). After `^dtc6stb3` (ask y77chphw, mail dcea0f95) ^fw6grst3
- [ ] `detached.test.ts` gets short without losing a claim: the decisions in `order`, `places`, `limit` and `memory` (82 s of its parts on cascade) are asked of the functions of `host.sh` as `turns` does, and one real run per decision's way in stays. The checks before and after are listed side by side, a planted fault per moved check is still caught. After fleet checks resume, verify limit and memory in detached-queue.test.ts (ask y77chphw, mail 35c3f07b) ^dtc6stb3
  - `order` previously drained two pairs. Now `next_run` checks the zero bound on the waiting pair and a real drain checks overtaking. `places` previously drained two pairs. Now `next_run` checks the order of two long runs and a real drain checks nightly priority. Ignoring the bound and reversing the sort broke exactly the two moved checks in fleet run 0c5315ea73391241.
  - `limit` previously submitted both waiting runs. Now the join target is submitted and the other place uses a waiting folder. Rejection, joining, another owner and routing to a second host still use the client. Check that counting two different requests as one breaks the refusal.
  - `memory` previously started three status commands. Now unit and typecheck ask the host functions over one queue snapshot. The browser status and all actual runs stay. Check that counting the blocked browser run ahead of either free project fails. Neither fault nor the focused file has run for this part.
- [ ] `packages/kernel/test/hash.test.ts` failed once, at 10.6 s, in a measuring run on a loaded cascade (2026-12-25, load 23); beside other work it took 5.0 s and passed. A time limit is likely, not proven: the log kept no reason. The next red gets its message read first (ask y77chphw, mail 35c3f07b) ^hsh4t7mk
- [ ] `run-root-removal.system.test.ts` can reach its 60 s limit when a gate starts beside it, on main too (cascade, 2026-12-24): find what it waits on, then make it faster or give it its own limit with the reason (ask y77chphw) ^rr5tmv8d
- [ ] The second gate after a lost push runs only what the first one passed and has no valid pass now, every file both pushes reach, the guards and all steps; it names the first gate's leftovers and does not try them again. Yes in principle, last in line: only with main-check running and `^ct4dwn7k` live and measured, then a replay of 3734 and 3736 without a push. Dropped if a second gate is under 6 minutes by then (ask y77chphw, mail c8674a62) ^rg2sm4wt
- [ ] The line that lets likely-red files lead the rest (`late_to_rest`, 144422f753cd) showed no gain over ten m1 gates (median 200 s before, 224 s after). With the next change to that part of `land-git.sh`: take it out if the code gets simpler (ask y77chphw, mail 5c51f9f2) ^tkb4mv2n
- [ ] One comparison on a scratch checkout, no push: 4 against 2 system workers, two rounds each in alternating order, with no gate or urgent run there; the reasons of every red are kept. Dropped unless the whole gate gets 30 s shorter. The guards end later the longer the gate's own system step runs (numbers below). Starts after narrow boots (ask y77chphw, mail 837a0803) ^grd6cs3w
- [ ] `test:remote` reruns once a file that hit a time limit while its run overlapped a landing gate's first part, and says so. Decided by the orchestrator (conditions below). Starts after narrow boots (ask y77chphw, mail f7ebb469) ^gst4wm7k
  - A failed assertion stays red. One rerun, never two. The last line reads "passed on the second try, after a time limit beside a landing gate" with the file names, both results are kept, and it never reads as a plain green.
  - Each case is counted per file; a file that needs it three times in 7 days goes on a list for its owner. A rerun that would wait more than 5 minutes does not wait: the run ends red with the reason and the command for that file.
  - Landing gates and host settings stay as they are. After two days: reruns, how many turned green, minutes spent; it goes out again when fewer than half turn green.

**Numbers behind these items.** Measured on the 39 green gates from 2026-12-24 19:52 to 2026-12-25 01:00 (m1 25, cascade 14), from the `phases.tsv` and `steps.tsv` each gate keeps. Both hosts landed then; the gates have changed since.

| Part of a gate                     | m1, average | cascade, average |
| ---------------------------------- | ----------- | ---------------- |
| Guards, from the start of the gate | 86 s        | 147 s            |
| Other unit tests, after the guards | 158 s       | 206 s            |
| Second run of red tests            | 17 s        | 4 s              |
| Other steps after the last test    | 5 s         | 2 s              |
| Final work                         | 2 s         | 0 s              |
| Whole gate                         | 268 s       | 358 s            |

1. Choosing and planning the files takes 48 s on m1 and 65 s on cascade while the guards run, so it added nothing.
2. The guards end later the longer the gate's own system step runs, which starts up to 4 more workers: on cascade 124 s for a step of 30 to 90 s (21 gates), 167 s for 90 to 200 s (33) and 238 s above (8); on m1 75, 104 and 98 s. This is a correlation: a busy host makes both long.
3. The guards are work, not waiting for one file. Six files of `apps/cli/test` take 43 % of all guard seconds, `render-parity-runs` and `render-parity-triggers` alone 20 %. 6 workers instead of 4 gained nothing (83 against 74 s, one round each).
4. Unit runs of `test:remote` beside a gate's first part showed a time limit in 30 of 112 runs on cascade and 20 of 79 on m1; with no gate there, in 42 of 473 and 28 of 704. Part of it is that long runs overlap a gate more easily.
5. `detached.test.ts` starts short shell processes: one question to the host is 150 to 600 shell commands, so its time follows the load of the host. Fixed waits are small (2.3 s in `memory`).

### Numbers behind the ssh items (2026-12-25)

- **h7sshk4a.** Typed `ssh` from the Mac to cascade and m1 shares open connections (nixfiles 4a90e4d3: `assets/ssh/share.pl`, `modules/ssh.nix`). Live on the Mac since 2026-12-24 19:19:51. In turn with the old config, 20 commands each: cascade 0.22 to 0.15 s, m1 0.33 to 0.29 s; `test:remote ls` is unchanged, and the first five gates took a median of 4m54s, 5m10s before. The gain is about 4 minutes a day (calculated), so cascade and m1 get it with their next regular switch, not one of their own (the orchestrator agreed; way back in the nixfiles `AGENTS.md`)
- **w4trc7nt.** Count a day of ssh waits again (_measured_, all agents of the Mac). Corrected on 2026-12-26: the first count had read one of the two folders that hold sessions and gave 27.10 h → 9.97 h; these numbers read both, with the same windows and rules. All remote commands: 17,597 calls and 87.08 h in the 24 h ending 2026-12-24 18:57, 8,998 and 19.23 h in the 24 h from 2026-12-24 20:35. Calls that use `ssh` itself: 8,502 and 27.96 h → 3,363 and 5.04 h; per call 11.8 → 5.4 s. Without the hours in which the Mac had no ssh (2026-12-25 12:55 to 17:04), all remote commands: 217.7 → 57.0 minutes per hour, 17.8 → 7.9 s per call. A few very long calls make up much of the first day: 19 calls over 10 minutes hold 19.09 of its 87.08 h, two of them 13.54 h. Most of the fall is not shown to be the gain of the job runner or the shared connections: against the last 8.9 h before them, and without calls over 10 minutes, it is about 124 → 53 minutes per hour and 10.2 → 7.3 s per call (_calculated_), on a holiday, with eve closed. One reason for the earlier fall showed itself: until about 03:00 on 2026-12-24 a call that went to the background had held its agent for up to 10 minutes, since then mostly for 30 s. How much each cause gave is unknown
- **s6bmt4ns.** Count submit and ls once more (_measured_, all agents of the Mac, both session folders). Before: the 24 h from 2026-12-24 20:35; after: the 24 h from 2026-12-25 21:20. `test:remote submit`: 1,781 calls, 5.13 h, 10.4 s each → 571 calls, 1.44 h, 9.1 s each (median 6.4 → 6.5 s, over 60 s 8 → 0). `test:remote ls`: 1,755 calls, 3.20 h, 6.6 s each → 783 calls, 1.27 h, 5.8 s each (median 4.4 → 3.9 s, over 60 s 6 → 0). Without the hours in which the Mac had no ssh: submit 15.3 → 3.6 minutes per hour, ls 9.6 → 3.2. About 95 % of that fall is fewer calls (_calculated_: the later number of calls at the earlier time per call); all Bash calls fell too, 1,624 → 1,119 per hour. `65bad96f420` cannot be a cause: it speeds up `notre fleet`, `notre compute` and `notre tests run`, not the `test:remote` script, and `ff6963f42b20` is text. Agents ran those `notre` commands in 7 calls before and 4 after, too few to show a gain. All remote commands: 8,998 calls, 19.23 h → 4,152 calls, 7.02 h. Other changes to `test:remote` landed in the later window, so the small gain per call has no single known cause

[bz]: https://bazel.build/remote/caching
[bzw]: https://bazel.build/remote/persistent
[bzd]: https://bazel.build/remote/dynamic
[bxl]: https://github.com/microsoft/BuildXL/blob/main/Documentation/Wiki/Advanced-Features/Two-Phase-Cache-Lookup.md
[b2]: https://buck2.build/docs/about/why/
[dice]: https://buck2.build/docs/insights_and_knowledge/modern_dice/
[go]: https://pkg.go.dev/cmd/go
[gofalse]: https://github.com/mas-bandwidth/schema/pull/4963
[nx]: https://nx.dev/docs/concepts/how-caching-works
[turbo]: https://turborepo.com/docs/crafting-your-repository/caching
[blood]: https://github.com/anomalyco/blood
[tap]: https://research.google.com/pubs/archive/45861.pdf
[gflaky]: https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html
[meta]: https://arxiv.org/abs/1810.05286
[eks]: http://users.ece.utexas.edu/~gligoric/papers/GligoricETAL15Ekstazi.pdf
[shi]: https://mir.cs.illinois.edu/~marinov/publications/ShiETAL19RTSinCI.pdf
[names]: https://arxiv.org/abs/2605.25356
[dd]: https://docs.datadoghq.com/tests/test_impact_analysis/how_it_works/
[lau]: https://www.launchableinc.com/predictive-test-selection/
[wal]: https://wallabyjs.com/docs/
[inf]: https://infinitest.github.io/
[ramp]: https://glass.ramp.com/news/how-we-made-our-ci-3x-faster
[rampe]: https://newsletter.pragmaticengineer.com/p/inside-ramps-ai-transformation
[bun]: https://bun.com/docs/test/parallel
[bunbug]: https://github.com/oven-sh/bun/pull/46583
[vit]: https://vitest.dev/guide/improving-performance
[next]: https://nexte.st/docs/benchmarks/
[tt]: https://github.com/miaskiewicz/turbo-test
[zig]: https://ziglang.org/download/0.17.0/release-notes.html
[pw]: https://playwright.dev/docs/test-components
[sb]: https://storybook.js.org/docs/writing-tests/integrations/vitest-addon
[ant]: https://antithesis.com/docs/environment/the_antithesis_environment/
[tb]: https://github.com/tigerbeetle/tigerbeetle/blob/main/docs/internals/vopr.md
[vor]: https://tigerbeetle.com/blog/2025-02-13-a-descent-into-the-vortex/
[sq]: https://www.masoud.io/docs/eurosys19.pdf
[sq25]: https://arxiv.org/abs/2501.03440
[shop]: https://shopify.engineering/successfully-merging-work-1000-developers
[gh]: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
[gra]: https://graphite.com/docs/merge-queue-optimizations
[zuul]: https://zuul-ci.org/docs/zuul/latest/gating.html
[batch]: https://blog.theopnv.com/posts/2026/08/merge-queues/
- [ ] A landing gate on cascade rarely meets the 3 minutes: on 2026-12-24 its 76 gates had a p50 of 306 s, 4 were under 180 s and 44 were cut at the 300 s deadline; m1's 115 gates had 203 s, 43 and 11. With 60 packages or more to check the typecheck's p50 was 100 to 145 s against 35 to 47 s. Few jobs beside it did not help the p50. Next: A/B/A with 2 and 4 checkers and vitest workers there, as the host swaps ^c4gte3mx
- [x] A typecheck in the queue that waits for another typecheck on the same host does not spend its own 600 s on that wait; the wait has a limit of 1,200 s, and the run's log names what it waited for ^t7kck4wt
- [ ] After the 4,000 MB limit is live on cascade: count over a day the typechecks beside a gate that are cut at 600 s, ended for memory or ended for crawling (seven of 16 in the night before), the minutes they wait for free memory, and whether gates get slower. A cut at 600 s that still comes means the crawl was not its cause ^m4bsd7gt
- [x] Real gates before and after the faster keeping of a batch's passes (23359a7c2c16, on main 2026-12-25 03:01), seconds of the runner beyond Vitest, p50 per batch of 60 to 99, 100 to 199 and 200 or more files: m1 7.8, 10.1, 17.6 → 5.3, 7.8, 17.2 (134 and 86 batches); cascade 11.4, 16.4, 22.4 → 11.4, 10.1, 10.6 (39 and 34, only 2 of 200 or more) ^p7ss3kep
- [ ] No lint rule refuses a forgotten `.only` in a test: three fleet runs went red for it in the 24 h to 2026-12-25 09:00, 0.01 worker hours together. Such a change cannot land, because fleet runs set `CI=1` and Vitest then refuses it. oxlint has `vitest/no-focused-tests`; turn it on with the next change to the lint rules ^n0f0cvs7
- [ ] The test repository of a host's queue has thousands of packs, because they merge only when nothing runs. One index over all (`git multi-pack-index write`, may run beside others; 2026-12-25, on copies) takes 0.4 s on cascade, 0.6 on m1; a look for a missing object then takes 12 to 25 ms, not 50 to 250, other calls gain less. By estimate a second per run, under 3 %: not built alone. Add it to `repack` with the next change of `host.sh`, written also when a gate runs ^pk7merge
- [ ] The queue's gate log loses the gates of the second landing host: after each landing it copies that host's whole `gates.jsonl` over its own (`afterRecord`, `landing-host-steps.ts`). 0 of 146 cascade gates since 2026-12-24 are in it, 171 of 188 of m1; time estimates and reports miss them, `flakes.txt` and `known-reds.txt` go the same way (read in the code). Waits: one host lands now. Starts when a second one lands again: join by row ^gt8hstrw
- [x] Count whether files with a stored pass still run again in the gates of m1 (ask 9j9t5wv3). Five pushed gates since landing 3913, 2026-12-25: a middle 48 files and 92 recorded seconds of one worker per gate ran again after a green run that was not kept (upper limit). 33 s of it are tree guards, which `fix(cache): the tests of the built CLI build the web UI in a folder of their own` ends; 48 s stay, about 20 s of gate time by estimate ^r9pt27fw
- [ ] Two causes still lose green passes in a gate, about 48 s of one worker per gate on m1 (2026-12-25): temporary plugin files of a test (`greet.plugin.ts`, `ledger.ts` under the system's temp folder) count as inputs, 5 to 111 files per gate; and `apps/web/dist` still changes during a gate (168 of 321 passes in landing 3920), probably system tests that run `apps/cli/build.ts` without `--web-dir`, not proven. Waits: under 30 s of gate time. Starts when the count grows ^t3mpdst8
- [x] The after-push list keeps every left-out system file and at most the 300 closest unit files; the cut unit files are named skipped, never queued, run or counted green, and main-check keeps their names per sha. Proof: tooling/land-queue/test/system-deferred.test.ts ^cp3hn7wk
  - Case 9e in `tooling/land-queue/test/system-plan-cut.test.ts` compared every queued and skipped name after a repeat reused the system step. Passed in fleet run 276902c1989fb86f.
- [x] Run plugins/plugin-manager/test/checkout-update.system.test.ts for bda0c95fa8f2. All 19 passed on cascade in 3ba57438a5e519fd (orchestrator d58a953d) ^ck27jjem
- [x] No test loop is left on G18's list, of 35: a plugin's tests no longer import a package whose own code needs that plugin, and the guard refuses a new one. The last, `agent-loop` through `config`, ended when `skills` began to call `vcs.log`, `vcs.show` and `vcs.diff` by id. Proof: `tooling/composition/test/test-loops.allow.json`, `plugins/skills/test/history.system.test.ts` ^p4rtw7k2
  - `kernel → storage` is gone: the test database lives in `packages/storage/test/database.ts` (`@notrecode/storage-test/database`); the web app's tests take it from `@notrecode/web-testing/database`.
  - Most loops came from `packages/runtime` importing plugins, not from the tests.
- [x] `KeyIdentities` moves from `federation` to `runtime-contracts`, so the plugin manager needs no federation code (the core still carries it through relay's plugin module, until the relay line below). Proof: `plugins/federation/test/identities.test.ts` and `tooling/composition/test/core-split.test.ts` ^k3yd7gwn
- [x] The runtime reads plugin routes from the plugin index and the embedded chunks; `http-mounts.gen.ts` is gone. The same 7 routes, and a dropped one is red: `packages/runtime/test/distribution-mounts.test.ts` (source), `tooling/composition/test/distribution-entries.test.ts` (bundle) ^m7nts4rx
- [x] The runtime loads no `relay` or `comments` code to start: the relay's carrier and portal contracts are in `runtime-contracts`, the mention writer is declared by `comments`' entry, and `relay/peer` stays a lazy import. Proof: `packages/runtime/test/minimal-boot-closure.test.ts`, `tooling/composition/test/core-split.test.ts`, `packages/runtime/test/notification-mention-writers.test.ts` ^r2cmt5vz
- [x] The plugin manager applies a pack's triggers without importing `triggers`: the shape is `runtime-contracts/trigger-spec`, the operations are called by id, so their guards still see a pack. `triggers → config` leaves the test loops. Proof: `plugins/plugin-manager/test/packs.test.ts`, `tooling/composition/test/test-loops.allow.json` ^t8pck3dq
- [x] The tests of `evals`, `inspect` and `swarm` start only the built-ins each uses: `plugins/evals/test/evals-session.ts` and `plugins/swarm/test/harness.ts` name theirs, `plugins/inspect/test/provenance.test.ts` already did ^s3tb8m5q
  - The whole app on purpose: `evals-panel.system.test.ts` and `inspect.system.test.ts` open the served web app, `swarm-channels.system.test.ts` the real command line.
  - Passed on m1: the two swarm files in 5b88ebbce60e969d, the two evals files in 0bbf582c0e9f41ec. With usage recording broken on purpose, the swarm status case fails (3faab8a973cc36e3).
- [ ] Shrink G20's list (44 left on 2026-12-31, of 86): plugin files that still reach outside their plugin by path ^g2zr6x9d
  - A unit test that starts the CLI keeps the written path to `apps/cli/src/main.ts` for now: the test picker finds it by that text, and through `@notrecode/cli-testing/checkout` an edit of `main.ts` would no longer pick it (`plugins/leftovers/test/daemon-owner.test.ts`).
- [ ] Pack `goals` and `activity` and run their tests outside the repository again once the recorded boots of the test-boot line are on main, and drop the hand-written plugin lists a record then covers ^w8pc5n3h
  - Resume here (2026-12-31): the two last loop changes are `l-three-test-loops` and `l-last-test-loop`; once they are handed over, start with this item, whose condition is met.
- [ ] The `detached*.test.ts` stub runs (`tooling/test-remote/test/detached-stub.sh`) leave files in the root of the checkout they run from: `a/` (a fifo), `b/`, `bin/`, `w/`, `answers/`, `gate/`, `gate-ends`, `functions.sh`, `looks`, `taken`, `vitest.mjs`, `_tmp_*`; jj then records them in the working change (seen 2026-12-30 in the default workspace, removed by hand from the #206 stack). Give the stub a scratch folder of its own that its cleanup removes; waits for whoever next edits `detached-stub.sh` ^vj3rk7nq
