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
| Before the first test | 82 s | 190 s | selection, then the cache plan (own timer: 8 s p50 on m1, 17 s on cachyos), beside five other busy steps; the rest is unattributed |
| Floor, before anything else may start | 22 s | 62 s | tree guards and the line's own tests, on one host |
| Floor end to first shard run | 13 s | 30 s | probing hosts, copying trees |
| Shard runs on the gating host | 89 s | 141 s | p50 8 Vitest starts in a row on the busiest host, each round ending on its longest file |
| Rest | 8 s | 33 s | remote tail, collecting, judging |

- The phases assume that the unit step starts with the system step: both start together in the script, only the system log has a clock.
- The verdict cache served files in 96 of 196 gates, about half of the selected files there. Their test step was 188 s against 200 s at p50:
  a hit saves little while the phases above stay. The two groups are different changes, so this is a hint, not a proof.
- 25 of the 45 gates with a long tail had a rerun on main, against 15 of the other 151.
- A gate is already not a full run: at p50 it defers 368 files (cachyos) or 555 (m1) to the check on main after the push.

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
| 7 | **Static steps reuse unchanged parts**: `regen`, `map`, `features` and typecheck units by declared inputs; a generator of `regen` by what its last green check read | Buck2, Turborepo | gate: 0 s alone; p95 204 → 193 s in the −30 % row of §5. `regen --check`: empty cache 150.7 → 62.1 s, nothing to do 14.4–17.0 → 4.1–5.0 s; its docs check, one boot instead of nine, 24.9–37.5 → 13.9–15.4 s (cachyos, load 16–21). Recorded reads, whole check: a `tooling` file no generator reads 66.0 → 2.5 s, a plugin view 63.7 → 2.6 s, nothing to do 6.3 → 2.7 s, a plugin's server side 47.4 → 47.7 s (cachyos, load 14–19). Replayed over 60 landings, recorded reads rerun the generators that boot the CLI 29–34 times instead of 51: the typical landing gains, p95 does not. One process for all three saves little beside that (16.4 or 26.9 s by order): not built | gate seconds _calculated_; `regen` times _measured_; reruns replayed | static-steps |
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
| Agents' fleet unit runs read the passes gates stored | `REJECTED`, 2026-12-23 | Replayed over 273 stored fleet unit runs of both hosts (12-23, 04:48 to 11:25 UTC, _calculated_ with main's input map): an exact earlier gate pass covers 782 of 18,379 test seconds, 4.3 % (m1 10.3 %, cachyos 1.5 %); the bar was 15 %. The map does not know 5,652 of those seconds, counted as no pass; without them the share is 6.1 %. Two files had a gate pass and an agent's red on the same inputs, both tests that hit their time limit under load, no sign of an input the key misses: `plugins/ui-kit/test/kit-reuse.test.ts` (10 s, m1) and `apps/cli/test/contract.test.ts` (six tests, 15 to 30 s, cachyos). The other direction stays rejected: a gate serves no pass from code no gate has checked |
| A unit file that can load Vite on demand is keyed by its recorded inputs when its run did not load Vite, and the trace records the names of started commands | `REJECTED`, 2026-12-23 | Replayed over 239 gates (from 12-22, _calculated_, test seconds summed over workers): at most 5.1 s per gate with the passes stored today and 9.3 s with sharded passes stored too, over the 36 files not seen to start a process. The 39 that start one (4.0 and 8.1 s) would also need a recorder for child processes. The recorded inputs had mostly changed as well: of the missed seconds of all 75 files, 47 % name `pnpm-lock.yaml`, 42 % `builtin-operations.gen.ts`, 28 % the landing contracts, 25 % the file list of `plugins/` (they overlap). Not proven safe either: the addon check sees the worker, not the file, and a setting from outside the recorded inputs could decide whether Vite loads. Two files compared with the last landed gate over 91 landings (`contract`, `builtins`) gave 8.9 s per landed gate, the same order |
| `agents-md`, `tree-rules`, the kernel's `hash` and `exposure-groups` skip git-ignored files, so their passes can be stored | `REJECTED`, 2026-12-23 | Last recorded times on m1: 0.8, 10.2, 0.9 and 0.6 s. The last three read nearly every source file, so any code change runs them again anyway: 17 of the last 200 commits on main touch no source file |
| Leave out a test that only boots the plugins when a plugin changes and the test names neither the plugin nor its operations | `REJECTED`, 2026-12-23 | It would halve the surplus (5,391 → 2,532 s over 17 small edits, _calculated_) and drops the tests that catch 5 of 20 caught faults (_measured_). Limited to edits inside a function body it still loses one: `return undefined` in a plugin's `builtin.ts` runs at boot, and three such tests are what catches it (_measured_). It could apply to 25 of 250 commits at most |
| Cut the edge from the CLI's shared test boot to every command | `REJECTED`, 2026-12-23 | The boot runs `runCli`, which reaches every command by name, so the edge is real (read in the code, not measured) |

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
93 client logs and the hosts' own run records (cachyos / m1 / emi-wsl, unit runs of one file, n = 98 / 68 / 33):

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
348 / 120 ms on cachyos, 389 / 120 ms on emi-wsl and 470 / 143 ms on m1 (median of 5). An earlier run of 7 that alternated the two while the Mac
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
| The version of `host.sh` on main serves every host's queue: an older workspace starts it instead of its own, and a process of another version gives way without losing a run | built, 2026-12-24 (orchestrator's decision; the owner may veto) | by hand on emi that night: 18 waiting and 3 running before and after |
| A run is green only when tests ran, its file list is there and each host gave an exit code; stopped, lost or emptied runs read as incomplete, and a change that needs no test says "nothing to run" | built, 2026-12-24 (orchestrator's order) | emi restarted at 05:08 that night and left 8 runs with an empty exit code or state. Four of them, stopped before, would have answered "Green: 0 files" from then until 05:12; nobody asked again in that time |
| A landing gate goes before fleet jobs (gt3m5hwz): runs and main-check's helper have the idle CPU weight in `fj.slice`, a gate is in `gate.slice`; beside a gate no new run starts, except one at a time under a 3 GB limit when the whole gate is in its slice, and one after each gate that ended; 10 minutes behind a gate sends a run to another allowed host; a red of time limits alone beside a gate says so | built, 2026-12-24 (orchestrator's decision; the owner may veto) | on cachyos, one core shared for 4 s: a gate in its login session got 2.69 s beside an idle-weight job, a gate in its own slice 3.89 s and the job 0.08 s. No real gate measured yet: the median wait of a fleet job over an evening, and gate time with and without a job beside it, are still to be counted, against full `regen` runs on cachyos of 160 s (night of 2026-12-24, nine runs) and 91 s (2026-12-22, fifteen) |
| After a restart of a host each lane is made anew by its next run, and empty refs of its repository go | built, 2026-12-24 (orchestrator's order after the emi crash) | on emi that night one lane held 209 empty files of one package, which its fingerprint still called installed. New lanes for all three took under 30 s with the packages in the host's store. Not covered: the store itself and results stored just before a crash |
| A run starts only in memory that is free for it: 3 GB for a typecheck, a preflight, a system or acceptance run, 900 MB a worker for unit files, and what a run of the last 60 s has not taken yet is kept for it | built, 2026-12-24 (orchestrator's decision; the owner may veto) | the hosts' own records: of 574 heavy runs that started on the three hosts, the least free memory was 3.5 GB (m1) and 4.3 GB (cachyos), so 3 GB plus the 1.5 GB reserve holds back few of them |
| Beside a landing gate a typecheck may take 4,000 MB instead of 3,000 MB, and starts only when that and 1,500 MB for the gate are free; the runs behind it go on meanwhile. A run at its limit that reads 10,000 dropped file pages a second for 30 s is ended and says what it needs | built, 2026-12-25 (this thread's decision; the owner may veto) | Measured on cachyos with one commit (fe2da41a8e6d), one checker, no swap: peak 3,088 MB at a limit of 4,000 MB (88 s, green); 3,000 MB green in 84 to 92 s with the limit hit 19 to 88 times; 2,950 MB green in 112 s with 837,154 pages read again, about 90,000 a second at the end; 2,900 and 2,800 MB killed by the kernel after 88 and 104 s. So a typecheck at its limit is killed or crawls. Not shown: that this crawl is what held five typechecks beside a gate until their 600 s in the night to 25 December. They peaked at 2.9 GB and used 270 to 380 s of processor time against 56 to 87 s, which fits, but none was reproduced |
| The time a queued typecheck waits for another typecheck of its host is no part of its 600 s; the wait ends after 1,200 s, two checks at their full limit, and names what it waited for | built, 2026-12-25 (the orchestrator agreed; the owner may veto) | cachyos, 24 and 25 December: one of the six typechecks cut at 600 s had waited for the lock, and a green one took 436 s with such waits |
| Nothing starts on a host with under 10 GB of free disk, in the test queue and in the job runner; the refusal names the largest folders and their threads | built, 2026-12-24 (orchestrator's decision; the owner may veto) | cachyos had 0 bytes free at 01:47 on 2026-12-24, while five full copies of a checkout ran |
| A checkout on a host is a worktree of one shared repository with hard-linked packages, and a thread's next one reuses it (`fjbin checkout`) | built, 2026-12-24 (same decision) | a full copy costs 2.6 GB; cachyos runs ext4, which cannot clone files. The cost of a shared one is not measured yet |
| At most N heavy runs at a time on a host with the file `heavy-limit`; unit files still run beside them, no file is no limit | built, 2026-12-24 (orchestrator's decision; the owner may veto): 1 on emi until 2 is tried there | no limit on emi, 08:01 to 08:23 that day: up to 3 at once, 22 heavy runs started in 20 min against 27 in the hour before, median wait 347 s against 598 s, average run 135 s against 94 s (not the same tests), least available memory 7.1 GB, swap flat, no crash. Not kept: one run hit the 600 s limit, and `web-traffic-budget` was red in 3 of 3 runs, cause unknown |
| Under that limit a typecheck is counted apart from the browser, system and preflight runs: up to N of each side by side | built, 2026-12-24 (orchestrator's decision; the owner may veto); the limit for browser runs on emi stays 1 | _estimate_, a replay of the 203 heavy runs emi took in 4 h that day: p90 wait 340 s with one count, 119 s with two, 153 s if runs side by side take 1.4 times as long. Not measured live yet (^t4pk7wrd) |
| The wait a host reports leaves out runs its heavy limit holds back, because the queue passes those over: unit files then go to a host that starts them at once | built, 2026-12-24 (orchestrator's order: send unit runs where they start first) | 465 unit runs on emi over 6 h, the queue rebuilt from their own records: median error of the estimate 88 s before, 3 s after; more than 60 s too much 250 times before, 28 after. What it saves in waiting is not measured yet (^t4pk7wrd). Dividing the wait by the checkouts of a host gained nothing and is not kept |
| A host that stops answering keeps its part: it moves only once the host says that the part still waits, and the same files sent again are not started elsewhere without `--fresh` | built, 2026-12-24 (same decision) | emi refused logins from about 00:45 to 01:00 on 2026-12-24 while its runs went on |
| A host answers its status from one look at its runs, and grep skips the ended ones | built, 2026-12-24 | the status question on the host, median of 5 in turn: cachyos 2.07 → 0.72 s, emi 1.58 → 0.50 s, m1 1.86 → 0.48 s. It was the largest phase before the queue in the bench that day (5.5 to 8.5 s for all hosts together). Half an hour later, with the change, 0.9 to 1.1 s and a first output after 2.7 to 3.0 s instead of 8.5 to 10.8 s; the change explains only part of that. The 1 s target is still open |
| Short runs first by seconds: up to 60 s goes before longer runs, and any run that waited 60 minutes goes before both, oldest first. The place beside long runs on a full host keeps its bound of 240 s | built, 2026-12-24 (orchestrator's decision; the owner may veto) | _calculated_, the runs of the last 12 h replayed in both orders, 2 places on cachyos and 1 on m1: mean wait of runs up to 60 s 5.4 → 2.6 min (cachyos, 357 runs) and 18.0 → 7.4 (m1, 475); runs over 60 s 6.3 → 7.7 (290) and 16.0 → 23.8 (132); the longest wait 97 → 69 and 179 → 74. The model leaves out gates and memory. Before, a run of at most 240 s gained nothing by waiting: one of 30 s had waited 108 min because its owner's other runs were served |
| A short run beside a long one that is next in line | `OPEN` | the free seat for short runs is offered to the next run only, so a long one waiting past its bound, or a long landing run, keeps short ones from it |
| The client as one bundled file | `OPEN` | loading fell from about 0.8 s to 0.2 to 0.4 s, but that bundle ran the wrong entry (`import.meta.main`), so this is a hint, _estimate_ |
| One open ssh session per command instead of one `ssh` per call | `OPEN` | about 0.2 s per call after the first, three calls a run, _estimate_ |
| A warm Vitest per lane | `OPEN` | at most the 1.9 to 5.3 s start; state can leak between runs, so it needs a fresh module graph per file first |
| A faster snapshot | `OPEN` | 1.1 s p50, 5.7 s p90; `git add -A` over the whole tree is the likely part, _estimate_ |
| Emilie's M2 as a worker in its allowed hours | `OPEN` | waits for the roster's allowed hours; the client then leaves it out as it does a paused host |

### What the cache runner adds to each batch (2026-12-24)

Every batch of a gate is a new cache run, and since `58365ef7` each one reads the checkout twice and stores its passes. The gap between two batches on m1
went from about 0.8 to 4.8 s in the one gate compared. _Measured_ on m1 with a real gate batch of 24 files, Vitest's own result replayed, old and new in turn.

| Change | Status | Result |
| --- | --- | --- |
| Folder digests are kept instead of computed again for each key; a listed folder is looked up instead of compared with every tracked name; only the batch's own files are read from the 3,721-file record; the git reads run side by side (index and status one after the other again since `8da98461e91e`, so the gain is a little smaller; not measured again); a tree that did not move keeps its listings | `DECIDED`, 2026-12-24 | runner's own work after start 3.35 → 1.42 s per batch (5 rounds, load 14–26), 4.29 → 1.87 s (6 rounds, load about 22); all 24 passes stored by both. The cache plan of 200 files 0.72 → 0.62 s (3 rounds). In 26 gates of that day m1 made one cached run in 22 and 4 to 7 in the other 4: about 2 s for most gates, 8 to 14 s for a split one (_calculated_; no whole gate was compared) |
| Skip the second read of the checkout | `REJECTED`, 2026-12-24 | It proves that a pass belongs to the bytes it was earned on |
| The cache runner takes a staged file's id from the index and hashes only what changed after staging. A helper's copy of a gate's tree has no commit, so git calls every file in it added, and the runner hashed all 16,807 again before and after each batch | `PREFERRED`, 2026-12-24 | _Measured_ on cachyos, same tree, one small test file, old and new twice each: outside the tests a batch took 17.3 s, now 4.0 s or less (load 22 to 26; the first, cold, run left out). Same ids for every file. A fault planted after staging still fails its test. The gain on a whole gate is not measured. On main since 2026-12-24 as `8da98461e91e`, built on the same day by the thread on test selection; that version stays, because it reads the status before the index |
| A test that read or listed something git does not track keeps its pass, keyed by what the disk holds there. Two threads built it on the same day; the version on bookmark `l-cache-generated` stays, because it also sees a file deleted, or put back with its old time, during the run | `PREFERRED`, 2026-12-24 | Measured on the withdrawn version (`n-grouping-2`), not on the one that stays: 27 such files on m1 (load 41–56), passes stored 6 → 27, second run 32.4 → 2.6 s. Over 79 gates of that day, reruns with the same tracked inputs were at most 1,554 test seconds summed over workers, in 30 gates, 239 s in the largest (_calculated_; changes on disk are not in the replay) |

Where a gate and an agent's unit run spend their time (_measured_ from their logs; seconds, p50 / p90):

| Step | m1 | cachyos |
| --- | --- | --- |
| Gate: start to selection | 27 / 43 | 29 / 51 |
| Gate: plan, then shards start | 13 / 24 | 16 / 24 |
| Gate: shards, beside the early floor | 171 / 229 | 224 / 348 |
| Gate: the last steps and reds looked at again | 3 / 42 | 5 / 51 |
| Gate, whole (37 on 12-24; 23 on 12-23 and 12-24) | 225 / 299 | 286 / 440 |
| Unit run: waiting in the queue | 131 / 1,329 | 155 / 1,508 |
| Unit run: sync and install | 1.2 / 2.8 | 3.1 / 7.6 |
| Unit run: from sync to end (991 and 826 in 24 h) | 28 / 88 | 51 / 136 |

A row that joins steps adds their p50s and their p90s. Of Vitest's own time in gates 80 % (m1) and 70 % (cachyos) is tests, 9 and 8 % transform, 7 and 12 % import, 2 and 6 % setup,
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

- [ ] One real split run over m1 and cachyos after the lost-helper commits land; so far only simulated hosts proved them. ^h7spk2rn
- [x] Land the new gate estimate (`f0a81dfacf7`) and the rule that a host under 10 GB free gets no share (`0eaffcef120`): both on main with seq 3612 ^h7est4mt
- [ ] Install `job-runner.sh` and `disk.sh` from landed main on cachyos, by the queue keeper in the shared pause of the landing lead, before the Node update and the restart: keep the old file, compare checksums and the job list, follow one job from start to end. m1 has both since 2026-12-24 11:22, one small job green; a real test job and a job beside a gate are not tried there yet ^h7jrn6sd
- [ ] Typed `ssh` to cachyos and m1 shares open connections (nixfiles a864e289: `assets/ssh/share.pl`, `modules/ssh.nix`; on nixfiles main, the owner said yes to applying it): apply it on the Mac, then cachyos, then m1, and compare `test:remote` and a landing gate before and after. From the owner's request of 2026-12-24 to fix the waits, not captured as an ask yet ^h7sshk4a
- [ ] emi-wsl has `fjbin` only as an old copy under `~/fleet/scratch/speed/poc-idea-fleet/`: install the landed `job-runner.sh` at `~/fleet/scratch/fjbin`, as on cachyos and m1 (same request) ^h7fjem2d
- [ ] Fewer Vitest starts in a gate split over two hosts: 4 of 26 gates on m1 on 12-24, 06:25 to 10:47, made 4 to 7 starts with pauses of 3 to 9 s each (_measured_). The other 22 made one, so the gain is small. Compare `SHARD_ROUNDS` 2 and 1 on one commit first ^r4nd5kq2
- [x] cachyos as a helper paused 23 to 25 s between two batches where m1 pauses 3 to 9 s (gates 20261224-103138 and -104717): about 13 s of it was the runner hashing the whole tree twice per batch ^c7gap3wx
- [x] After `8da98461e91e` (on main since 2026-12-24): `defaultRemoteRoundMs` stays at 12 s. On cachyos everything between two Vitest runs of a helper but Vitest's own time took a median of 26.1 s before and 11.2 s after (12 pairs, 8.5 to 30.3; _measured_), and the ten gates after it had a median of 272 → 260 s, which is no reason to change it. The first two gates still took 13.6 to 27.2 s around Vitest, cause unknown ^w4rnd8gt
- [ ] The cache runner needs 0.6–1.1 s to start in each batch on m1: try a compile cache for its modules ^s8tep6mv
- [ ] The cache runner's time beyond Vitest: 11.4 s in cachyos gate 20261224-083134 (67 files), 6.9 s on the same files in a scratch tree with `n-grouping-1` and the staged-file reader now on main (_measured_ once; other load, no map of main). Of that, storing the passes takes 3.1 s: `keepOne` works out each pass key three times. Under 3 % of a gate, so not worth a change alone. Compare gates after both landed, then close ^s9rest7x
- [ ] An agent's unit run waits 131 s (m1) or 155 s (cachyos) at p50 and over 20 minutes at p90, and runs 28 or 51 s (_measured_, 1,817 runs in 24 h): order or share the waiting runs so that a short one is not behind long ones ^q7wat3tr
- [x] A `landing` wake armed after its line was cancelled fired at once on that old verdict (seen twice on 2026-12-24). On main such a wait now follows the change by its commit into another line, and only when no line has it does it take the old verdict; since then a change in no line ends the wait with `unqueued` (read in `armLanding`, `plugins/triggers/src/sources/landing.ts`; not tried again) ^w7kcncd4
- [ ] `fleet.run`: a warm short command within 100 ms of local plus one round trip (ask m8tzce7y). The owner's target, a repeated command under 2 s, is met on both hosts over the real network; the 100 ms are not. Left: the snapshot of the workspace on the Mac, 100 to 196 ms per command on m1's five, of which the listing is 31 to 80 ms ^h7frn8qd
  - Before, one command per host, on 3433e87e: 15.5 s on cachyos, 12.0 s on m1 (_measured_ 2026-12-25). After, on fb76131f95b6, the median of five repeats: 0.21 s on cachyos (0.13 to 0.48 s, load 7 to 8) and 0.29 s on m1 (0.21 to 0.35 s, load 21 to 22; a landing gate had started before the fifth).
  - On m1 the total less the command itself is 168 to 300 ms, median 182 ms, with a round trip of 8 to 27 ms.
  - One small test file, first and second: 2.5 and 3.1 s on cachyos, 6.6 and 3.2 s on m1 (an earlier one there passed the client's 60 s, so 6.6 s is not a cold start). Typecheck of `packages/host`: 2.4 and 2.3 s on cachyos, 8.5 and 3.5 s on m1; the second one only finds that no input changed.
  - The first command after a worker restart copies the whole workspace: 8.9 s on cachyos, more than 3 minutes on m1 at load 20 to 29. The packages then need an install in that folder: 2.2 s on cachyos, about 8 minutes on m1 after two tries that were cut, nearly all of it in `linkat`. With `--package-import-method=clone` the whole install takes 13 to 15 s on m1, with links 24 to 417 s (_measured_ in ^cw8dfr3m).
  - Two commands at once on one host make a second full copy, so the first one after a restart goes alone.
  - The rest of the snapshot, timed apart in a script of its own on the Mac (17,348 files, load 4 to 6, median of 15, three runs, _measured_ 2026-12-25): one `lstat` per file 32 to 77 ms; sorting, the JSON of the list, its hash and the maps together 5 to 12 ms. The live server takes longer for the same work, 69 to 129 ms; why is not measured.
  - So the next gain is to ask fewer files. A file watcher could name the changed ones, but its events come late: a command sent right after an edit could run on the old file. It needs a way to know that all events have arrived, and a full look when it does not know. Nobody has tried it.
- [x] Bring the fleet workers on cachyos, then m1, to main, so commands use the kept folder there ^h7wnd2nm
  - Tried on cachyos 2026-12-25 03:19: the worker could not join, twice, and went back to 3433e87e at 03:21. Without fnm's Node the launcher takes the Nix build of 24.22.3, which does not resolve the short name `m4-work` there (`ENOTFOUND` after 3.6 s; 24.11.1 takes 6 ms). The address and the full tailnet name both resolve.
  - The same Nix build resolves the name on m1, so only cachyos needs the Node first.
  - The official Node 24.22.3 is on cachyos since 2026-12-25 03:23 and resolves the name (23 ms, _measured_ once).
  - Both run fb76131f95b6 since 2026-12-25, cachyos 08:21 and m1 08:49. On each, through the worker: a short command, `packages/host/test/file-stamp.test.ts` 1 of 1 and the typecheck of `packages/host` green, and the worker still joined after 10 minutes.
- [ ] A fleet worker must not lose its place because the Mac's short name does not resolve: use the full tailnet name, and check the name before the old worker is given up; both workers are on main, so it can start ^h7nmr4sv
  - Asked by the orchestrator on 2026-12-25 after the failed update on cachyos.
  - The address is `notreFleetWorker.coordinator` in the owner's nixfiles (`hosts/cachyos`, `hosts/macbook`). A kept join credential is refused for any other address (`plugins/fleet/src/worker-join-credential.ts`), so the new name needs a new enrolment on each host in the same step.
  - The check runs with the Node the new version will use. When the name does not resolve, the old worker stays and the message names the step that repairs it, such as `fnm install <version>`.
- [ ] The first `notre` command after a new server build took 6.5 s on the Mac (one call, 2026-12-25 10:20, passed on by the orchestrator), of which the server recorded 0.33 s. Find the rest: time the first and the second command after the next build, with the start trace on ^h7fcmd6s
  - Not the compile cache, as far as cachyos shows: the bundle of fb76131f95b6 on a scratch home, three rounds each at load 4 (_measured_ 2026-12-25), `help threads` 767 to 798 ms with an empty cache and 538 to 597 ms with a filled one, `ops list --json` 652 to 692 and 438 to 456 ms. So it costs about 0.2 s there.
  - Not covered by that: the Mac itself, files of the new build read from disk for the first time, and the wait to connect to the server.
- [ ] Once typechecks are counted apart on emi, compare the p90 wait of a few real hours there with the replay (340 s before, 119 to 153 s expected) and write it in the table ^t4pk7wrd
- [ ] A run whose host got another worker name since it was sent (`cachyos` and `cachyos-x8664-alex` are both in use) is never moved and says nothing: find the host by its address, or say so (`settle`, `detached-main.ts`) ^k8nm3hst
- [x] A shard marker whose pid was reused by another process of the same user reads as a running gate and holds jobs back: compare the start time as well (`host.sh`, `job-runner.sh`) ^h7mrk5pd
- [ ] `fj ls` shows a job whose process is gone as it was last written: on 2026-12-24 `014644-drain-static-31155` on cachyos had an empty `rc` and no process, and still counted as a job. Show such a job as ended (`job-runner.sh`, `ls`), with a check in `job-runner-stub.sh` ^d3adj8bs
- [ ] `fjbin`: a restart of the host drops its waiting and running jobs and tells nobody (ask 5c7rjppd; read in the code, not tried). Both keep their last state for ever, `wait` never ends with a result, and a dropped waiting job holds back every later `--alone` run ^h7jbrst3
  - Expected: a job that waited goes back in the queue with its own command and folder; a job that ran is not repeated, because it may have changed something, but reads "lost: the host restarted", and `wait` ends at once with a code of its own; a job whose process is gone counts for nobody. `test:remote` runs already go back in the queue once
  - Tests: one job waiting, one running, one `--alone` behind them
- [ ] One look of the fleet queue runs `ps -A` for each young run, two or three times (`spare_mb`, `host.sh`): about 0.1 s of processor time each on cachyos (measured 2026-12-24 by the thread that made a look read the kept runs once). Read the processes once a look, and measure `drain` before and after ^p5spare2
- [x] A newer version of a change, sent to one host only, takes the place of the older one that waits on another host: `submit` asks every configured host for older versions, not only those the run may use. Found 2026-12-24, when older versions stayed in the other host's queue. Built 2026-12-24 ^q3pnh8st
- [x] Short runs first in the fleet queue (`next_run`, `host.sh`): short means up to 60 s (240 before), and any run that has waited 60 minutes goes before them, short or long, the oldest first; landing gates and urgent runs stay first. Built 2026-12-24 ^sh6rtf5t
- [ ] A day after short runs go first on both hosts, compare the real waits by length with the day before; set it back if runs over 60 s wait more than 15 minutes longer on a host ^mw8sh4rt
- [x] A waiting run raised on its host (`host.sh raise`) lost that rank when its command moved it to another host: `put` in `detached-main.ts` sent the rank of the words it was started with. On 2026-12-24 both raised runs that moved from cachyos to m1 waited there unmarked. `release` now answers the rank the run has there, and the move sends it ^r4nkm0v3
- [ ] A waiting run goes back and forth between hosts: on 2026-12-24 a typecheck moved four times between m1 and cachyos in its first 4 minutes and did not start. `freerHost` (`detached.ts`) moves a run for 5 s of estimated gain (`worthMoving`) while each queue was estimated at about 1,740 s, so noise may be enough (a guess, cost not measured). Count moves per run first, then ask for a gain in proportion to the wait ^m5vb8ckf
- [ ] Find what keeps the third place of the fleet queue empty on cachyos: on 2026-12-24, 16:20 to 16:50, outside gates, three runs ran for 590 of 1,180 s while others waited. Memory was not used up (lowest 4,837 MB free), so the trial of a fourth place is dropped. Read the reasons from the waits note once it is on main. Also run the files that failed on a time limit (5 of 11 red runs) on a quiet host, to see whether load makes them red ^k3rdp1ce
- [ ] The fleet queue does not say on whose word a run is urgent: any thread can send `--urgent` or call `raise`, and the run keeps an empty file `urgent` only. Found 2026-12-24: one thread's run was urgent and nobody who hands it out knew why. Record who raised it, when and on whose word, show it in `ls` and `status`, and refuse `--urgent` without that word. ^n6whs7rd
- [ ] A preflight cut by the queue's limit of 600 s says nothing about the steps that were already done: `tooling/preflight/main.ts` prints its eight steps only after all have ended. Seen on 2026-12-24 (a4473f8bc100f62e ended with 124 and no step line). Print each step's line when it ends, and list the steps still open when the run is stopped. Then measure how long whole-tree runs take beside other runs, and give them a longer limit only if that shows a need ^pf6cs3tp
- [ ] Give one waiting run its turn beside each gate of a split batch on m1. `drain` (`host.sh`) gives it only when the lock's process id changes, and `land-git.sh` splits a failed batch in one process: 6 stretches, 110 min on 2026-12-24, 09:50 to 17:35. Write a gate number into the lock, compare it too. After the waits note is on main; tell the landing lead first. Test: one run per gate, never two. Compare run waits and gate minutes for a day before and after ^1dw4tr5n
- [ ] In 4 of 119 kept gates on m1 (2026-12-24) the test step's records begin 149 to 265 s after the gate did, 829 s in total. Three had the same red browser file, `claude-command-makes-way.system.test.ts`. The step may have run twice (`host_retry`, `land-git.sh`: a guess, the kept logs do not say so). Keep the first run's records and log why a step is repeated, then decide ^y9fq2qde
- [ ] A job that starts just before a landing gate goes on beside it: on 2026-12-24 four ran beside gate 3578 on cachyos for its first 2.5 minutes. Measure what that costs the gate first, then let the queue start nothing long while a gate is about to begin (`host.sh`, `job-runner.sh`) ^g8nst4rt
- [ ] About 15 tree guards never get a stored pass (76 of 76 gates on 2026-12-24): they list or read a path git does not track. Once `l-cache-generated` (12accf38ab5b, puts what is on disk there into the key) is on main, count the served guards against the calculation over 69 landed gates: render-parity 16, thin-import-graph 48, entry-chunk 38 (mail 641df23e) ^h7grd6pk
  - It still refuses a path rewritten during the run, and the system tests rewrote `apps/web/sandbox/dist` while the guards ran: the viewer's build has to write nothing (own line)
  - With the cache change on main (gate 3911, 2026-12-25) most still get none, now with "an input changed while it ran": 19 of 71 guards served and 27 not stored in gate 3912, 15 and 22 in 3913; 0 to 35 served in the 12 gates before (_measured_ on m1). The next three runs served 34, 35 and 48 and stored none for 22, 23 and 19; the last two are the same line run twice.
  - Cause: the gate's own system test bundle-smoke rebuilds `apps/web/dist` beside the guards, and many of them list the folders above it. The repair (6b2d931c9edc: it builds elsewhere, and the note names the changed path) waits for main; then count again. Four guards list no such folder and are not explained: operation-namespaces, render-parity-runs, no-barrel, rule-paths.
- [ ] Try the longest tree guards on the helper: they are not in the shard queue, and the helper starts only after about 62 s. Not measured; `shard-plan.ts` belongs to the guards line until it lands (mail 641df23e) ^h7hqp8nd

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
- [ ] A landing gate on cachyos rarely meets the 3 minutes: on 2026-12-24 its 76 gates had a p50 of 306 s, 4 were under 180 s and 44 were cut at the 300 s deadline; m1's 115 gates had 203 s, 43 and 11. With 60 packages or more to check the typecheck's p50 was 100 to 145 s against 35 to 47 s. Few jobs beside it did not help the p50. Next: A/B/A with 2 and 4 checkers and vitest workers there, as the host swaps ^c4gte3mx
- [x] A typecheck in the queue that waits for another typecheck on the same host does not spend its own 600 s on that wait; the wait has a limit of 1,200 s, and the run's log names what it waited for ^t7kck4wt
- [ ] After the 4,000 MB limit is live on cachyos: count over a day the typechecks beside a gate that are cut at 600 s, ended for memory or ended for crawling (seven of 16 in the night before), the minutes they wait for free memory, and whether gates get slower. A cut at 600 s that still comes means the crawl was not its cause ^m4bsd7gt
- [ ] Compare real gates before and after the faster keeping of a batch's passes (23359a7c2c16, on main 2026-12-25 03:01). Before, seconds of the runner beyond Vitest, p50 per batch of 60 to 99, 100 to 199 and 200 or more files: m1 8.8, 9.7, 15.4; cachyos 12.2, 15.1, 21.7. It waits for about 20 batches per host after the change; the noon report of 2026-12-25 starts it ^p7ss3kep
- [ ] The test repository of a host's queue merges its packs only when nothing runs there, which a busy host rarely sees: 1,659 packs on cachyos and 2,513 on m1 on 2026-12-25 (2,204 on m1 some hours before). A git call for an object it lacks takes 54 ms and 136 to 272 ms there; what one pack would take is not measured. Waits for `^p7ss3kep`; starts with that measurement on a copy ^pk7merge
