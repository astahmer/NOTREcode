# Verification speed: who solved it, and a gate that takes three minutes

Status: `CANDIDATE`, 2026-12-23. Research and calculation only: nothing is built and no council has scored it.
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
| 7 | **Static steps reuse unchanged parts**: `regen`, `map`, `features` and typecheck units by declared inputs | Buck2, Turborepo | 0 s alone; p95 204 → 193 s in the −30 % row of §5 | _calculated_ | static-steps |
| 8 | **One admission controller per host**: tokens for CPU and memory, gate before agents | Bazel, outside answers | no seconds of its own; keeps nos. 1 and 2 true under load | _estimate_ | dispatcher |
| – | **Finer selection**: leave out a file that loads the changed module and reads no name that moved, and run formerly red files first; on in the gate (`LAND_RELATED`, `LAND_RED_BEFORE`) | NameRTS, Ekstazi | gate wall removed: median 0 s, 119 s in total over the newest 27 landings, 102 s of it from one shared-module edit; about 0.7 s more selection each. Possible later step: skip the names under 150 selected files (18 of the 27), which spares about 1 s and gives up 0.6 s in total. A cut by function saves 1–2 % more files and misses 5 of 20 caught faults; a cut by test keeps 99.7 % of the seconds: both rejected. The names missed 0 of 60 planted faults; former reds first: late reds 15 → 7 in 59 red gates | files and selection time _measured_ on m1; wall and order _calculated_ from records; branch `poc-fine-select` | fine-select |

Not in the list: a new runner as judge (1.0–1.8x on groups, tests lost without an error), trained selection, speculation, and a Bazel or Buck
migration. Turning browser tests into scenes makes the check after the push cheaper; it hardly moves a gate.

| Rejected | Status | Why |
| --- | --- | --- |
| A second run beside a system file that runs far past its recorded time, first pass wins | `REJECTED`, 2026-12-23 | Replayed over 324 gates with system files (12-21 to 12-23): at 4 times the record and at least 45 s it shortens 2 gates (84 s in all, _calculated_) and starts 18 reruns, 7 for nothing. The system step was the longest step in 16 of the 324 |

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

## 6. Where to attack it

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

## 7. Order

1. Time the phases before the first test (a few log lines). It decides whether no. 1 holds, costs almost nothing and blocks nothing.
2. Nos. 1 and 4, in shadow. 3. No. 3, whose shadow is already planned as T4. 4. No. 2 with the 20 s file cap. 5. No. 5 in the edit loop. 6. Nos. 6 to 8.

## 8. Not checked

- No run was made for this plan; hosts, load and changes behind the recorded gates differ. Joined gates: 70 of 196, all sharded.
- What fills the unattributed part before the first test. Whether warm workers bring 30–50 % on our files.
- Pages that did not load: Uber's and Graphite's engineering blogs, Launchable's documentation, and a review of Google's TAP paper. The papers or other pages replaced most of them.
- Blood: its testing guide, benchmark description and the comments of its index were read, not the algorithm. BuildXL: only its lookup page.
- Whether Bun's symlink fix has shipped, and why two of our Bun runs lost tests.
- Infinitest and Storybook publish no measurements that we found.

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
