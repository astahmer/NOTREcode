---
work: plan
id: tstcst01
workstream: rcjhw814
short: Testcost
audience: internal
---

# Test and gate cost: fewer gates per landing, not half the tests

Status: `PREFERRED`, 2026-12-22. The orchestrator's decision after a council, the owner may veto. Planned and measured only: no product code changed and no test was deleted.

Owner's ask: "do we have too many tests? could we get rid of 50% of them? […] seems like our biggest bottlenecks rly
isnt the work itself; its the constant recurrent verifications happening on each landing."

## 1. Verdict

1. No 50 % cut. Of the 300 slowest files, one can be deleted outright and 19 fold into another. The 2,209 files under a second cost 376 s together.
2. The owner is right about the recurring checks: the fleet runs 2.9 gates for each landed line.
3. Of the refusals with a red check, nine in ten show a static check or a source-rule test red. Those cost seconds and can run before the queue; behaviour and process tests were the first new red in about one in ten.
4. Stop the other wasted gates (pairs that fail together, halves gated again from scratch), then make 93 slow files cheaper.
5. Checks move after the push last, one file at a time, once main stays green and the automatic revert is live.

## 2. Measured

All numbers come from the queue's own ledger, gate records and gate logs, read only. "Recorded" seconds were taken
under load. No test was run for this plan.

| Question                      | Answer                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Gates per landed line         | 912 gates for about 315 lines, 12-20 to 12-22: 2.9                                                                     |
| Lane minutes per landed line  | 11.2 (2,445 min, 218 lines, 12-21 12:35 to 12-22 16:30); 12.1 for 12-15 to 12-20                                       |
| Where those lane minutes went | whole batch pushed 22 %, part of it pushed 33 %, only refusals 16 %, refused and requeued 10 %, requeued or host 18 %  |
| One gate                      | p50 3 min 30, p90 5 min 18 (185 records; red batch gates never write one)                                              |
| What a gate waits on          | tests in 114 of 126 green gates and system in 11. If tests cost nothing a gate would save 107 s (p90 164) |
| Enqueue to pushed             | p50 / p90 42 / 389 min for the week; daily p50 5 to 18 on quiet days, 258, 131 and 79 on 12-20, 12-21 and 12-22        |
| First attempts that pass      | 50 % of 1,261 submissions; median repair after a refusal 1 h 44                                                        |

**How often do e2e tests run?** There are 838 system files. Two of them run on almost every gate: `bundle-smoke` ran 981 times in a week
and `bundle-pty` 1,069. Together they are 62 % of all system-test seconds at the gate. Only 251 of the 838 ran at a gate in that week. A file over 120 s goes to
the main-system run after the push unless the line changes it.

**Where unit time goes.** The 200 slowest files hold 64 % of it. Tree guards are 27 %.

**Batching loses on bad days.** Lines tried for the first time:

| Lines in the batch | Gates | Passed |
| ------------------ | ----- | ------ |
| 1                  | 155   | 53 %   |
| 2                  | 154   | 40 %   |
| 3                  | 41    | 29 %   |
| 4                  | 66    | 27 %   |

A pair that fails costs three gates, so pairs pay only when more than half of them pass. Over three days pairs used 340
gates where single lines would have used 308. On 12-22 they passed 71 % and saved 15 of 70. Of 170 red pairs whose two
halves could both be followed, both lines were bad in 81.

**A failed half is gated for nothing new.** When a pair is red and the first half passes, the second stacked on the first is
the tree that just failed. In 59 such cases the second was refused 50 times and passed 9.

**Reds left on main are paid by every line.** `rail-icons` and `cli-output-inventory` failed in 171 gates each on 12-21,
`vocabulary` in 97 on 12-20. Nearly all were rerun and excused: the ledger names
`cli-output-inventory` in 4 refusals and the other two in none.

## 3. What must block, what may wait

**What refused.** 735 refusals, 12-15 to 12-22: 158 merge conflicts, 511 with a red check, 66 for something else (a push that
could not fetch, a gate over its budget, a host).

| Reds of the 511                          | Refusals | Could a cheap check before the queue have said it?                |
| ---------------------------------------- | -------- | ----------------------------------------------------------------- |
| Static checks only                       | 160      | yes                                                               |
| Static checks and tests                  | 216      | yes, though the tests may have been red on their own              |
| Tests only, first new red a source rule  | 83       | yes: 82 of them by one of the 67 rule tests that take under 20 s  |
| Tests only, first new red a behaviour    | 26       | no                                                                |
| System tests only                        | 25       | no: 10 of them are `bundle-smoke`                                 |
| A test red with no file named            | 1        | unknown                                                           |

A source rule is a file listed in `tree-guards.ts` (no `node:` import, no plugin import from an app, no native title…). In 17 of the
83 more than one test was new red, so a behaviour test may hide behind the first.

**Were they real?** For each refusal the refused patch was compared with the patch the same line landed next. 200 of the 511 can be
compared cleanly (the line landed alone and its refused revision is still in the repository).

| Reds                   | Compared | Same patch landed: a false or passing red | Only generated files or docs changed | Only tests changed | Product or tooling source changed |
| ---------------------- | -------- | ----------------------------------------- | ------------------------------------ | ------------------ | --------------------------------- |
| Static checks only     | 67       | 5                                         | 1                                    | 9                  | 52                                |
| Static and tests       | 76       | 10                                        | 1                                    | 5                  | 60                                |
| Tests or system only   | 57       | 2                                         | 9                                    | 14                 | 32                                |
| **All**                | **200**  | **17 (8.5 %)**                              | 11                                   | 28                 | 144 (72 %)                        |

So at least 8.5 % of refusals asked nothing of the line, and at most 72 % found a fault in its source: a line may also have changed for
another reason before it landed.

**Against the cost.** Minutes are step time over about 235 gates of the last 24 h. Steps overlap, and the windows differ: compare rows,
do not divide.

| Check               | Minutes in 24 h | Refusals naming it | Only red | Decision                                                         |
| ------------------- | --------------- | ------------------ | -------- | ---------------------------------------------------------------- |
| Merge conflict      | ~0              | 158                | 158      | blocks, at enqueue (S4b exists)                                  |
| Lint                | 143             | 229                | 61       | blocks, before the queue                                         |
| Typecheck           | 294             | 93                 | 19       | blocks, before the queue                                         |
| Format              | 16              | 114                | 0        | blocks, before the queue                                         |
| Regen, map, feature | 455             | 73, 66, 78         | 3, 3, 24 | blocks; stale files are repaired, not refused                    |
| Unit tests          | 848             | 309                | 107      | rule tests block before the queue; affected files block at the gate |
| System tests        | 496             | 78                 | 25       | blocks: bundle smoke and the line's own files                    |
| Security, data loss | in unit         | not separable      |          | always blocks, whatever its cost                                 |

Of the 139 refusals that count their reds, all had at least one new one; 91 also carried a red already on main. Reds on main cost
reruns, not refusals.

May run after the push: the full unit project, the other system files, and the 10 files in the verdict list. That already happens for what
the gate defers; what is missing is acting on it. The post-merge revert (X1) only logs, and it recorded no revert.

## 4. Repeated work

| Repeat                                              | Measured                                              | Reuse                                                                                                        |
| --------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Second half after a red pair                        | 59 gates in 3 days, 50 with the known answer          | safe: same tree hash, rerun the red step first; green means a full gate (T3)                                 |
| Green half gated again because main moved           | 53 rows since 12-15, 26 of them its own sibling       | stage the second half on the first, so its sibling never moves main under it; full gate on the combined tree |
| The same whole tree gated twice                     | 3 of 38 repeated groups                               | not worth a cache of whole gates                                                                             |
| Typecheck, lint, format, regen                      | signed cache exists                                   | keep; its key is the complete input                                                                          |
| `map` and `features`                                | 165 min in 24 h, never cached                         | same signed cache, once their inputs are declared                                                            |
| The queue plugin's pass key                         | hashes the commit, so a rebase loses it               | hash the tree                                                                                                |
| Production bundle                                   | built by each smoke and pty run                       | one build per input hash, read-only (T5)                                                                     |
| Child, orchestrator and gate check one line         | 1,028 of 1,063 enqueues had no fresh preflight proof  | the proof is for one exact merged tree, so any landing makes it stale: enforcing it as is would loop         |

A result is reused only when its complete inputs are identical, toolchain and environment included. Browser and
process tests seldom qualify.

## 5. The 300 slowest files

| Verdict             | Unit files | Seconds       | System files | Seconds        |
| ------------------- | ---------- | ------------- | ------------ | -------------- |
| Delete              | 1          | 19 → 0        | 0            |                |
| Merge               | 6          | 125 → 21      | 13           | 1,475 → 175    |
| Make fast           | 51         | 2,400 → 1,456 | 42           | 5,353 → 3,652  |
| Run after the push  | 3          | 401 → 0       | 7            | 1,402 → 0      |
| Keep                | 139        | 4,286         | 38           | 3,363 → 3,403  |
| **Total**           | **200**    | 7,232 → 5,764 | **100**      | 11,594 → 7,230 |

These are test seconds, not waiting time: files run in parallel, and the unit step fills whatever budget it has. Making
files cheaper therefore first buys more checks per gate, and a shorter gate only after T7. About 100 s of the merged
system seconds move into a target and are not in the table.

Every file has a reason with its line in [test-cost-verdicts](test-cost-verdicts.md). Readers proposed each verdict and the
lead corrected those that did not hold: one boot for `scope-table` (an exhausted wide budget would refuse the other
rows), 6 s for `serve-install`, 15 s for `bundle-smoke` (a gate still builds once), and `render-parity` after the push (every
renderer change moves a baseline, so main would go red each time). `tunnel` also stays: it proves that a public tunnel is
killed with its server. `served-boot` stays too: it was the only red of a refusal whose session code then changed. The after-seconds are estimates from counted
boots and builds; a merge moves some cost into its target.

Patterns behind most of the savings: one booted server or browser shared by the cases of a file, seeding through the
page's own operations instead of a CLI boot each, one shared bundle, and remote parity compared with the recorded
baseline instead of a second local boot.

## 6. Target

| Measure                                       | Now       | Target                                 |
| --------------------------------------------- | --------- | -------------------------------------- |
| Gates per landed line                         | 2.9       | 2.0                                    |
| Lane minutes per landed line                  | 11.2      | 7                                      |
| Gate median / p90                             | 3.5 / 5.3 | 2.5 / 4 min                            |
| First enqueue to landed, median | 88 min over the week | 15 min on a day without a backlog |
| Enqueue to pushed p90, and any day with a backlog | 389 min | not set: needs an arrival and wait model |

The council first saw 1.5 gates and 6 minutes and judged them hopes, not results. At today's 53 % pass rate single lines
need 1.9 gates each, so 2.0 needs the waste gone and 1.5 needs far fewer static refusals first.

## 7. Slices, in order

T1, T3, T5, T6 and T4's shadow can start at the same time. Savings are per landed line and overlap, so they do not add up.

| #   | Slice                                                                                                                                                                                                                                              | Saving                                                                                   | Risk and its guard                                                                                                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | Main green: a test red on main that a second gate has to excuse gets an owner or a quarantine entry the same day. Start with the always-red system files in the verdicts                                                                            | upper bound: 171 min of reruns in 24 h, flakes included; no refusal was caused by them alone                               | quarantine hides a real defect; the 14-day limit already fails the unit suite                                                                             |
| T2  | Batch by odds: pair lines only while more than half of recent pairs pass, else gate each alone                                                                                                                                                      | measured by replay: 32 gates in 3 days (10 %)                                            | on good days pairs win, so the rule reads the recent rate and never switches batching off                                                                 |
| T3  | Second half after a green first half: stage it on the first, rerun the red step first, refuse only if it fails again, else run the full gate                                                                                                       | estimated: up to 0.5 lane min, less the reruns                                           | the 9 of 59 that passed: never refuse on the old result. Tree hash must match. The message says "fails together with X"                                    |
| T4  | Static checks, the 67 quick source-rule tests and stale files at enqueue, on a host outside the lanes. Stale files are repaired. Two days in shadow; enforced only if it saves more than it costs. The gate reuses its result by input key                                          | estimated: 1 to 2 lane min; static-only and mixed red gates are 17 % of gate minutes. Up to 459 of 511 red refusals would be known before the queue     | costs about 86 s of host time per submission (p90 141) plus the rule tests (212 recorded s before splitting), and may cost more in total than it saves. Authors may use it as a free linter: limit resubmissions |
| T5  | One production bundle per input hash for `bundle-smoke`, `bundle-pty` and served tests                                                                                                                                                            | estimated: about 27 s off the `bundle-smoke` median and 10 s off `bundle-pty`; the gate itself gains only when system is slowest | a bad key gives a false green: hash toolchain and environment, mount read-only                                                                            |
| T6  | The verdict list, largest gate seconds first: fast, merge, delete                                                                                                                                                                                  | estimated: 15,200 test seconds a week at the gate (`bundle-smoke`'s 30,000 are T5's)                                                                      | a fold drops a claim: each change names the claims it moved                                                                                               |
| T7  | Shorten the wall limit of the unit step once T6 is measured, without losing coverage. Not `LAND_TEST_BUDGET`: that was `REJECTED` in [landing-refusals](landing-refusals.md) T3                                                                      | bounded: 107 s per gate if tests cost nothing                                            | more files wait for main; watch escaped reds for a week before and after                                                                                  |
| T8  | After the push, one file at a time: only when its history shows no unique catch, main was green for a week, X1 reverts for real and one revert drill passed                                                                                         | estimated: 6,000 test seconds a week at the gate                                                                                | main turns red; the file returns to the gate at the first escape                                                                                          |

**What would prove a slice wrong.** T2: replay next week's batches; under 5 % saved, drop it. T3: under 10 % of red pairs reach the
case, drop it. T4: the shadow costs more host minutes than the gates it would have prevented, drop it.

## 8. Council and references

Three rounds, three providers (GPT Astra, Claude Opus, DeepSeek Flash). Round 1 was neutral and unscored; medians were
7.5 for round 2 and 8 for round 3.

- **Changed by the council:** no shortcut on a tree combined from two halves, the bundle before broad reuse, the static check
  only after a shadow, lower targets, files moved after the push one by one.
- **Added by the lead after round 3, not seen by the council:** the source-rule tests in T4, and its shadow starting at once.
- **Changed by measuring what the seats asked for:** batch by odds became T2, and the static check moved from first to fourth.
- **Disagreement, budget:** Opus tied a lower test limit to a green main. Astra and Flash would lower it as soon as files are faster.
  Taken: after T6, if coverage does not drop.
- **Disagreement, static check:** Astra compares host minutes, Opus says a spare host makes it nearly free and judges false refusals
  and delay. Taken: record both in the shadow.
- **Disagreement, author results:** Astra accepts trusted ones, Opus only from sandboxed runners, Flash only for the same tree. Taken:
  never in place of the gate.

| System              | What it does                                                                                                         | Here                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [Zuul][zuul]        | tests changes stacked on the ones ahead; retests without the failed one; halves its window on failure, adds 1 on success | adopt the window that follows results (T2) and the stacking (T3)                 |
| [Chromium CQ][cq]   | reruns failing shards without the patch, ignores reds that also fail there; expensive tests run after the push by default | already have the first; adopt the second late (T8)                              |
| [GitHub queue][gh]  | removes a failing change and rebuilds the rest                                                                       | have it as the split                                                            |
| [Bazel cache][bz]   | the key covers inputs, command and environment; suggests that only CI writes                                         | adopt for every reuse                                                           |
| [SafeRevert][sr]    | automatic revert with a 0.5 % bad-revert rate finds 56 % of culprits                                                  | T8 needs main watched by a person too                                           |
| [SubmitQueue][sq]   | predicts which builds are likely and which changes are independent                                                   | not now: two lanes leave nothing to speculate with                              |

[zuul]: https://zuul-ci.org/docs/zuul/latest/gating.html
[cq]: https://chromium.googlesource.com/chromium/src/+/main/docs/infra/cq.md
[gh]: https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
[bz]: https://bazel.build/remote/caching
[sr]: https://hackthology.com/saferevert-when-can-breaking-changes-be-automatically-reverted.html
[sq]: https://dl.acm.org/doi/pdf/10.1145/3302424.3303970

## 9. Unverified

- Every after-seconds figure, and the share of `bundle-smoke` that is the build.
- Whether the always-red system files fail on main or only on the gate hosts.
- Savings of T3, T4 and T5; whether T1 to T4 together reach the target.
- `claude-live.system` (2,228 lines) was read in outline and helpers only, and `chrome-steady` and `order-handoff` have a few unread
  lines. All three are "keep", so nothing is lost if that is wrong.
- 311 of the 511 red refusals could not be compared cleanly: landed in a batch, never landed under that name, or no revision left.
- Whether the 67 rule tests run outside a gate at their recorded cost, and what else hid behind the first red they raised.
- `serve-takeover` was red once at a gate while main was not (refusal 2953); whether the line was at fault is unknown, so T8 moves it last.
- SubmitQueue's results: only a search summary was read, not the paper.

## Open work

These come from the owner's question of 2026-12-23, "why are our tests slow? how can we improve it further?".

- [x] Make the four landing-gate tests faster (`tooling/land-queue/test`: triage-beside, early-triage, floor-early, derived-preflight). Lines landed on 2026-12-23 had already done it: 446 recorded seconds became 88 of 8,364 on 2026-12-24, and the four take 12.2 s together on emi-wsl with four workers. Nothing more was changed ^mpfyxse7
- [x] Run the lander commands of `tooling/land-queue/test/lint-scope-stub.sh` in the test's own process, as the four above do (`warm-lander.sh`): 29.2 and 25.8 s before, 9.3 and 5.9 s after, old and new in turn on m1 on 2026-12-24; its 20 checks and a real start of the planner are kept ^w4kq8tzn
- [x] Close the review points left on running a tool in the test's own process (`tooling/vitest/run-program.ts`): each program has an exit code of its own, also under `runCoded`, so any number run side by side; a served command keeps its time limit and ends with 124; temporary folders, file URLs, inherited input and output and printed values are those of a real start ^b03q72tm
- [ ] Merge the storage migrations into one starting schema, while no user has a home to migrate: a first start in a new home runs 227 to 230 of them, about 0.5 s (967 ms against 458 ms in a used home, plain Node on emi-wsl on 2026-12-24; SQLite is 327 ms of it in 2,876 calls, `ALTER` 178 ms). Every test that starts the CLI in a new home pays it too ^tr7qdvsg
- [x] Keep every case of `apps/web/test/scene-captures.system.test.ts` under 40 s on a busy host ^scnwa1k7
  - One case opened all 287 scenes and took 52 to 118 s, and a second walk took the pictures of the phone scenes again. Since 2026-12-24 four cases share the 220 desktop scenes, three share the 67 phone scenes and check their box in the same walk, and the last case compares the opened scenes with the declared ones and the phone pictures with each other.
  - One page at a time: two desktop pages side by side took 58 s once, and once Chromium crashed there with signal 11 on emi-wsl (one of two runs, cause unknown).
  - What the cases share (the scene files of every plugin, the bundled viewer, one Chromium) is made before them and not inside the first case. That preparation keeps the 120 s limit it had inside a case: it took over 60 s once on cachyos, which was swapping.
  - Measured 2026-12-24, slowest case: 21.5 s on cachyos at load 20 to 25, 12.7 s on emi-wsl, 4.4 s on m1 at load 50 to 65. Before: up to 118 s for the one case.
- [x] The other panels that asked for their list before they read their address, as the UI kit did: a row pressed as the list appeared could be undone by the address read that followed. Commands start in the order they are listed, so 20 panels now list the address read first, and the tree rule `url-state` refuses the other order ^pane7rdr
- [ ] Delete the scratch folder `~/fleet/scratch/speed/l-scene-rest` on emi-wsl, left by the browser-test work (thread cfaed66c): ssh timed out at every try up to 2026-12-25 and the host is not to be woken for it. Do it when emi is next on, after checking that no process runs in the folder ^em7scr4t

## Red on a busy host: what is left (2026-12-24)

From the owner's ask at the top of this plan. Each file was red once on emi (load about 14) and green once on cachyos
(load about 20), on the same tree. How often they fail was not measured.

- [ ] Two `plugins/agent-loop` screen tests wait for the state they check: `timeline-notices.test.ts` takes its 80x24 frame before the status bar shows the pair lease, and `questions-instances.effect.test.ts` accepts any row in the pinned panel while it still lists every thread; both causes are read from the code, so reproduce each red first ^cakwa863
- [ ] `packages/runtime/test/notification-kinds-registered.test.ts` stays under its 10 s limit on a busy host: two of its cases ran out of time while the first load of the plugin entries was still going ^pzv6mxrr

## Measurements still to take

Each needs a quiet fleet host. The first two serve the owner's ask at the top of this file; the orchestrator asked for the third.

- [ ] Measure what one `runCliIn` start costs in `doctor`, `command-aliases`, `artifacts`, `models-cli` and `packs` (`apps/cli/test`): a saving there has to come from the shared helper in `packages/cli-testing`, not from single files ^c7rnstrt
- [ ] Time `agent-mail.test.ts` and `budgets.test.ts` again: their recorded 22.6 s and 9.6 s may be older than their recorded plugin sets (23 December) ^bt5tmgx2
- [ ] Measure how long a person waits for the first screen of the TUI on the built CLI; over 1 s, name the largest part ^tqfrst8w

Two of the 24 terminal files picked for a start with only the needed plugins keep the full start, because their claim needs it:
`apps/tui/test/generations.test.ts` watches and loads plugin files, and `apps/tui/test/screen-decisions-marked.test.ts` covers
every plugin's operations.

## Browser files that could still share one session

Put off on 2026-12-24 by the orchestrator: a place on the fleet costs more than these files give back.

- [ ] Give the browser files in the table below one shared session each (`SessionLayer`, a project made once), when the fleet is calm or when the file is edited anyway. Every case and claim stays ^brw5ses7

Since `dda45f77056b` a test worker keeps one dev server process, one built page and one browser, so another session in the same
file costs about 0.4 s of server time (`apps/web/src/dev-sessions.ts`) plus its scratch repository. The savings are estimates
from that, not measured.

| File                                                    | Cases, sessions | Recorded on cachyos              | Expected saving |
| ------------------------------------------------------- | --------------- | -------------------------------- | --------------- |
| `plugins/reviews/test/review-panel.system.test.ts`      | 3, 3            | 258.7 s, under its old path      | 2 to 6 s        |
| `apps/web/test/review-hunk-reveal.system.test.ts`       | 2, 2            | 176.2 s                          | 1 to 3 s        |
| `apps/web/test/islands.system.test.ts`                  | 4, 4            | none                             | 2 to 6 s        |
| `plugins/workstream/test/work-menus.system.test.ts`     | 2, 2            | none                             | 1 to 3 s        |

The first case of `islands` needs its own Vite server and keeps it. Nothing is left to share in `top-bar-chips`, `chrome-radii`,
`vcs-history-panel`, `thread-browser-panel`, `guest-join`, `remove-guest` and `viewer-invite` (one session each), nor in
`scroll-columns` and `here-now` (shared already). `backlog-open`, `drop-send-sheet` and `workstream-width` start no dev server:
each serves the scene viewer once. `prompt-range` took 17 s at most as a whole file.

## Resume here

Nothing is built. Start T1, T3, T5 and T4's shadow; run T2's replay on the next week of batches before switching it on.

## Follow-ups from the slow-test round of 2026-12-24

From the owner's question of 2026-12-23, "why are our tests slow? how can we improve it further?". One line per piece of work that waits.

- [x] Boot only the needed plugins in three more slow files. `plugins/reviews/test/review-empty-patch.test.ts` does (`l-review-small-boot`: tests 12.0 s to 2.0 s). `plugins/agent-loop/test/tool-search.test.ts` stays on the full start: it would save 1.1 s, and its first case searches the whole shipped catalog. The first case of `apps/tui/test/screen-plugins.test.ts` stays too: the full plugin list is its claim ^t7sm4wbx
- [ ] Decide what to do with the size report after ten calm main-check runs, with the count of wrongly named files ^sz3rp9tk
- [ ] Before and after gate times for Vitest forks from a quiet host. The switch stays off until then ^fk5gt2nq
- [ ] Read the load and the times of the first real gate that uses three workers on the emi host, then correct its speed in the host table ^em8wk6dv
- [ ] Let a landing gate keep its compiled test modules when the lockfile changes, as the fleet's test lanes do (`module_cache` in `tooling/test-remote/host.sh`). Each gate checkout has one Vitest folder, which Vitest empties at another lockfile. `LANDER_VITEST_CACHE_DIR` was meant for this, but nothing reads the `LAND_VITEST_CACHE_DIR` it sets: use it or delete it. First count how often a gate meets another lockfile and what it loses ^gt5mc8vw
