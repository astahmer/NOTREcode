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
the gate defers. The post-merge revert (X1) only logged, recorded no revert, and is removed since 2026-12-31.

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

- [x] Make the four landing-gate tests faster (`tooling/land-queue/test`: triage-beside, early-triage, floor-early, derived-preflight). Lines landed on 2026-12-23 had already done it: 446 recorded seconds became 88 of 8,364 on 2026-12-24, and the four take 12.2 s together on eve-wsl with four workers. Nothing more was changed ^mpfyxse7
- [x] Run the lander commands of `tooling/land-queue/test/lint-scope-stub.sh` in the test's own process, as the four above do (`warm-lander.sh`): 29.2 and 25.8 s before, 9.3 and 5.9 s after, old and new in turn on m1 on 2026-12-24; its 20 checks and a real start of the planner are kept ^w4kq8tzn
- [x] Close the review points left on running a tool in the test's own process (`tooling/vitest/run-program.ts`): each program has an exit code of its own, also under `runCoded`, so any number run side by side; a served command keeps its time limit and ends with 124; temporary folders, file URLs, inherited input and output and printed values are those of a real start ^b03q72tm
- [ ] Merge the storage migrations into one starting schema, while no user has a home to migrate: a first start in a new home runs 227 to 230 of them, about 0.5 s (967 ms against 458 ms in a used home, plain Node on eve-wsl on 2026-12-24; SQLite is 327 ms of it in 2,876 calls, `ALTER` 178 ms). Every test that starts the CLI in a new home pays it too ^tr7qdvsg
- [x] Keep every case of `apps/web/test/scene-captures.system.test.ts` under 40 s on a busy host ^scnwa1k7
  - One case opened all 287 scenes and took 52 to 118 s, and a second walk took the pictures of the phone scenes again. Since 2026-12-24 four cases share the 220 desktop scenes, three share the 67 phone scenes and check their box in the same walk, and the last case compares the opened scenes with the declared ones and the phone pictures with each other.
  - One page at a time: two desktop pages side by side took 58 s once, and once Chromium crashed there with signal 11 on eve-wsl (one of two runs, cause unknown).
  - What the cases share (the scene files of every plugin, the bundled viewer, one Chromium) is made before them and not inside the first case. That preparation keeps the 120 s limit it had inside a case: it took over 60 s once on cascade, which was swapping.
  - Measured 2026-12-24, slowest case: 21.5 s on cascade at load 20 to 25, 12.7 s on eve-wsl, 4.4 s on m1 at load 50 to 65. Before: up to 118 s for the one case.
- [x] The other panels that asked for their list before they read their address, as the UI kit did: a row pressed as the list appeared could be undone by the address read that followed. Commands start in the order they are listed, so 20 panels now list the address read first, and the tree rule `url-state` refuses the other order ^pane7rdr

## Red on a busy host: what is left (2026-12-24)

From the owner's ask at the top of this plan. Each file was red once on eve (load about 14) and green once on cascade
(load about 20), on the same tree. How often they fail was not measured.

- [ ] Two `plugins/agent-loop` screen tests wait for the state they check: `timeline-notices.test.ts` takes its 80x24 frame before the status bar shows the pair lease, and `questions-instances.effect.test.ts` accepts any row in the pinned panel while it still lists every thread; both causes are read from the code, so reproduce each red first ^cakwa863
- [ ] `packages/runtime/test/notification-kinds-registered.test.ts` stays under its 10 s limit on a busy host: two of its cases ran out of time while the first load of the plugin entries was still going ^pzv6mxrr

## Measurements still to take

Each needs a quiet fleet host. The first two serve the owner's ask at the top of this file; the orchestrator asked for the third.

- [ ] Measure what one `runCliIn` start costs in `doctor`, `command-aliases`, `artifacts`, `models-cli` and `packs` (`apps/cli/test`): a saving there has to come from the shared helper in `packages/cli-testing`, not from single files ^c7rnstrt
- [ ] Time `agent-mail.test.ts` and `budgets.test.ts` again: their recorded 22.6 s and 9.6 s may be older than their recorded plugin sets (23 December) ^bt5tmgx2
- [ ] Split `plugins/threads/src/follow-contracts.ts`: nearly half of the unit test files load it and the fan-in rule leaves no room for more, so any change that adds a server test file can turn it red. Not started ^fc7hbs3k
- [ ] Measure how long a person waits for the first screen of the TUI on the built CLI; over 1 s, name the largest part ^tqfrst8w

Two of the 24 terminal files picked for a start with only the needed plugins keep the full start, because their claim needs it:
`apps/tui/test/generations.test.ts` watches and loads plugin files, and `apps/tui/test/screen-decisions-marked.test.ts` covers
every plugin's operations.

## Browser files that could still share one session

Put off on 2026-12-24 by the orchestrator: a place on the fleet costs more than these files give back.

- [ ] Give the browser files in the table below one shared session each (`SessionLayer`, a project made once), when the fleet is calm or when the file is edited anyway. Every case and claim stays ^brw5ses7

**Resume here (31 December).** Review panel, hunk reveal and work menus now each share a project and dev session across their cases. When browser checks resume, run these three files and check isolation in both case orders. The counts below describe the earlier setup. Keep the islands cases separate pending a way to preserve the Vite startup, custom home and empty Settings state.

Since `dda45f77056b` a test worker keeps one dev server process, one built page and one browser, so another session in the same
file costs about 0.4 s of server time (`apps/web/src/dev-sessions.ts`) plus its scratch repository. The savings are estimates
from that, not measured.

| File                                                    | Cases, sessions | Recorded on cascade              | Expected saving |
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
- [ ] Read the load and the times of the first real gate that uses three workers on the eve host, then correct its speed in the host table ^em8wk6dv
- [x] Decide whether a landing gate keeps its compiled test modules when the lockfile changes, as the fleet's test lanes do (`module_cache` in `tooling/test-remote/host.sh`). Counted first, and not built: from 2026-12-16 to 2026-12-24 one of the last four lockfiles came back in 5 of 188 gates on cascade and 42 of 479 on m1. Another lockfile costs a gate at most about 10 s (calculated from Vitest's compile share), so four folders would save under 1 s per gate on average ^gt5mc8vw
- [ ] Delete the setting `LANDER_VITEST_CACHE_DIR`: `land-git.sh` turns it into `LAND_VITEST_CACHE_DIR`, which nothing reads (also in `tooling/land-queue/setup-lander.ts` and three test files). Tell the landing lead first, it touches the lander ^dv7cachx

- [x] Wait for project search focus before Escape in the backlog board browser test. The trigger received all four presses on m1 (d3c48acc824bd0c5). backlog.system.test.ts passed on m1 (8366d1d25c07d473). ^bkpkfcs1
- [x] Let a landing gate run `apps/cli/test/bundle-ascii.test.ts` when a source it bundles changes. Rolldown reads those sources itself, so neither the imports nor the recorded reads show them. Three gates on 2026-12-27 changed the one bundled file that was red and none picked the test or named it as left out; main stayed red from 2026-12-25. It now runs in every gate, listed under "Builds" in `tree-guards.ts` (167 ms on eve) ^bn6ascgt

## Open work from the December 7 list

- [ ] A gate that does not repeat a red browser file alone keeps `system.toolong` and the seconds left in its log folder; later, price repeats by times measured alone, not by the slowest crowded run. Agreed with the landing lead (mail cae326f5); `LAND_TRIAGE_MAX` stays 180. Seen in 4456, 4458 and 4459: about 605 s of unit tests left no time to repeat. Waits for the next change of the gate's repeat code. ^tgp4rs8k
- [ ] **PARTIAL** tsrs memory: RSS per tsrs on the M4, newer tsrs, shared cache, project references — queue D (owner 00:00) — one typecheck per machine `6b2c918cac`; RSS per tsrs, newer tsrs, a shared cache and project references are still open ^1dn8wv7m
- [ ] **PARTIAL** Narrower test-select rules (bench proof, 0 false-safe) — queue C / helper r51-lander — reads lockfiles, manifests and captures `6ae84def51`, `43a3f6f662`, `bfc8ec8f95`; the false-safe bench proof (`d905f03ff02c`) is not on main ^p4wyedkc
- [ ] **PARTIAL** Landing gates stop filling their budget with tests no change reaches (refill): the switch is in (`test_refill` in `landq.conf`, off by default). Left: over the first 20 gates after it, count the reds main-check finds in cut tests that refill would have run (`deferred.refill` in each gate's `select.json`), and tell the orchestrator of any — ask00016; numbers and conditions in `plans/09-decisions.md` ^g4rfw7kd
- [ ] **NOT STARTED** Judge again whether the changed packages take turns in a gate's budget, on the 20 gates counted after refill is off — ask00016; the commit waits on the bookmark `keep/select-package-turns`. Replay, 144 refused gates of 19 to 21 December, red files run within 900 s of 289 / gates with a red caught: main 263 / 129, the selection line without turns 269 / 136, with turns 267 / 136. Ten cut reds of the night of 24 December: 7 in time without turns, 8 with ^t2kqz8mw
- [ ] **NOT STARTED** After the selection stack is live: compare ten real gates with the replay, and measure from real pushes the minutes until a red is known (median 47 before) — ask00016 ^h6mtz3qx
- [ ] **PARTIAL** The gate's `regen` and `map` steps are keyed on what they really read; tests that read bundles keep the whole-tree key (orchestrator, 2026-12-24) — ask00016; `regen` already was (four checks at once measured no faster, 91 s against 66 s), and `map` keeps its operation list until a file that read changes. The two `system` tests of nearly every gate build the bundle, so they stay as they are. Left: seconds off real gates ^x3dq9fkc
- [ ] `tooling/test-remote/test/detached.test.ts` goes red on a loaded m1 without a fault: at load 37 to 58 `seat` and `order` were cut at 60 s, and `newer` was red once at load 65 (cause not read); main-check saw `order` and `moves` red first and green alone (2026-12-24) — ask00016. `workers` was cut at 30 s three times on m1 (last 2026-12-25) and is two parts since. Left: make its parts start fewer processes, not raise the limit ^p4wz7hdn
- [ ] **NOT STARTED** Pick tests by what they really ran instead of what they import (parked, orchestrator, 2026-12-24) — ask00016. Measured on 76 recorded direct tests of three gates: 48 ran changed code, 28 only loaded it. So at most 37 % could be left out, and none with today's comparison, which counts a changed import list as run by every loader. Needs a rule for code that runs while loading, first ^d7wq2rfk
- [ ] The selection misses a test that names a `.ts` program in one module and starts it through a helper in another: only `.sh` and `.py` names are followed that far (`namedMark` in `plugins/project-checks/src`, 2026-12-24) — ask00016. Left: follow them with a planted case, and count what it adds to a gate ^m4xk8bzn
- [ ] A change to the toolchain (Node pin, vitest.config.ts) can break any test, so the cut by time leaves thousands unnamed by risk (seq 3570: 363 run, 2,973 left out). Give such a gate a fixed core: guards, tests that start Node, real processes or the bundle, and one test per package; then one repair run of the rest on a free fleet host, in pieces, never beside a gate, its reds back to the author. Ask 8f27b613. ^c7tn4wpd
- [ ] Run a tree guard only when a path it read, probed or listed changed. Calculated over 100 past changes: 752 guard picks instead of 6,594, 42 s instead of 190 s recorded per landing, modules it imports not counted. Needs recordings marked complete: the map has none for the 66 guards (2026-12-24), so first let gates write them. No complete recording means the guard runs. Ask 38b85374. ^w5kd9rmt
- [ ] Land the rule that runs the tests of an operation a change starts or stops contributing to (bookmark `l-joined-operations`), once the narrow test boots are on main, as it reads their tables. Before that: the other selector tests, the typecheck, and a replay of 028eaecdad6f that shows both doctor tests picked as direct. ^j8xm4rcd
- [ ] A changed or new setting runs the tests that compare a recorded CLI output listing every setting. `runs.goesFirst` (dbf7db9f90b0) left `apps/cli/test/remote-b1.test.ts` red on main: it was picked, then left out for the time budget, as its only link was the built-ins. First measure how many changes touch a setting and what those tests cost. ^v6hq3twn
- [ ] A gate that splits its files over hosts runs the ones an earlier gate failed on right after the direct tests. `SHARD_FIRST` (tooling/land-queue/land-git.sh) names only the direct ones, so the order `--red-before` gives is lost there: e52c0c20565b had picked `plugins/runs/test/runs-storage.test.ts`, its clock cut it at 302 s, and main turned red. First replay that no direct test is cut for it. ^m4tq9zbe
- [ ] **NOT STARTED** The next wrong picks of the selector: weigh each shared module by how often real landings change it, not only by the 100 scenarios — ask00016; `migrate.ts` measured 2026-12-24: loading it on demand takes an edit of it from 1,112 to 395 recorded s, but it changed too rarely on main to be worth a split; dropped ^n8vbk5wj
- [ ] **NOT STARTED** A test is still recorded with modules only an earlier test of the same worker loaded — ask00016; with only the modules a test ran kept, 41,979 of 260,508 listed modules over 160 tests were not in the isolated recording of the same test (two different commits compared, so an estimate); first measure how many gate seconds they cost, and never compare a recording from before thread 67daf87e's test grouping with one from after it ^r5jcw8ye
- [ ] **NOT STARTED** Wipe ignored generated directories between lines — queue C; no plan row (§4) — land-git wipes only Vitest’s dependency map before a run (`tooling/land-queue/land-git.sh:524`); no general wipe between lines ^hmgzw102
- [ ] The check that every scene has a committed picture runs in each gate that changes a `ui/scenes.ts` or a scene picture. It needs no browser, but sits in `apps/web/test/scene-captures.system.test.ts`, which a gate skips as too slow (179 s, cap 120 s). Move the three cases without a browser to a unit file the selector picks for these paths. Proof: 8becacf1afa5 is red with it (`leftovers-cleanup-card` had no picture). Waits for the narrow test boots — mail 0c171c45 ^s7cnpq4k
- [ ] The browser half of `scene-captures.system.test.ts` opens only the scenes of the changed plugins in a gate (`NOTRECODE_SCENE_PLUGINS`) and is priced by them; first measure one plugin's time. A change to the viewer or the shared UI still needs all scenes: named as not run. Proof: 8becacf1afa5 opens only the leftovers scenes and is red on error, panel, empty and panel-phone. After the item above — mails 0c171c45, 18c9b8fd ^s8brw5nh
- [ ] A file leaves the "failed an earlier gate" list after 10 green runs in gates of that host; today only the 7-day clean-up of gate folders removes it. Replayed over 516 m1 and 259 cascade gates (2026-12-25): its seconds per gate fall from 97 to 10 and from 51 to 15; 40 of 224 and 3 of 60 repeated reds came after leaving, which then only lose their first place. Waits for the rule itself on main — mail 47a13094 ^g6tkv2xe
- [ ] **NOT STARTED** A system test that a landing itself edits runs before the push, or the refusal says why not. Landing up to `e0655357ff2d` edited `plugins/threads/test/reading-kept.system.test.ts` (`2df7c80bc389`); its gate left it out: 508 s recorded, 320 s alone, limit 300 s. On cascade 7 of 31 time-limit reds in the 24 h to 26 Dec 21:27 are this file (day before: 3), cause unknown. Likely way: split it (now worth more) or run only edited cases. Owner's rule, mail 82e56a3c; after scene checks ^y4mdk7wq
- [ ] See three selection rules land (handed over 2026-12-25 as `12165f2359f8`, with its two parents `l-main-in-src` and `l-manifest-extends`): 25 real gates replayed, no direct test lost, every lost link read and false. Then count what they save on real gates. Owner's ask mgsv33b0 ^q7mw3dkx
- [ ] The next selection repairs are on main (landing 3945, 2026-12-25): a sentence or another note's name is no reader, the gates' path lists beside the runner, the text between two strings and the small words that join values are no moved strings, and what the runner's setup loads links no test. Left: count what they save on real gates, 3946 is the first. Owner's ask mgsv33b0 ^q8nx4emy
- [ ] **NOT STARTED** What still leaves tests out after eleven repairs (27 gates, 12,560 left-out picks): 8,828 hang only on a loaded changed file, 1,689 on a recorded read, 1,812 on a changed name. The read recorder is ready (poc/land-reads, on main as e0cf84f02083; Linux only, twice the run time). Starts after the shadow rule in land-rebuild.md, which waits for the cache repair wrskp7xd (thread a01e41c2). First rerun its planted changes, then record; it skips nothing. Owner ask mgsv33b0 ^p3tn7xwe
- [ ] **SCENARIO 13** A new check inside a contribution that already exists links no test: `serverCheck` in `plugins/doctor/src/plugin.ts` (landing b43f0e77635d) turned `apps/cli/test/doctor.test.ts` red on main. The gate knew the file and cut it for time. With the recorded boots of narrow boots it is still cut; the first doctor red (028eaecdad6f) is then picked. Starts when the orchestrator asks for the next scenario ^n5vw3hqd
- [ ] A manifest change that only adds an export counts as a change of that export's file, not of the whole package: in 3947 one new export in `plugins/leftovers/package.json` picked 555 tests. Recorded, not started; the orchestrator starts it ^e5tp8wdn
- [ ] **`plugins/threads/src/contracts.ts` REACHES TOO MANY TESTS.** Changed alone it relates 593. Way 1, running the tests that use no changed name after the direct ones, is not built (orchestrator, 2026-12-26): on gate 3940 it saves 0 s, all 379 remain. Left, only when someone asks: fork, import and export get their own contract file; `portable.ts` (570 of the 593 load it) is split by operation ^w7tcr3ch
- [ ] An earlier test's own scratch module, gone by then, no longer costs later tests of the same worker their stored pass (25 of 142 ordinary files in gate 3926, 81 of 154 in 3927). Built and handed over: 5932e281bb33 (`l-scratch-links`) on unseen-reads; 31 real files on m1 stored 18 passes instead of 0. No clear gain in gate time expected. Waits for its landing with unseen-reads and narrow boots; then count the refused files in the first gates after it ^z4hmw8qe
- [ ] **NOT STARTED** A gate runs the files of one environment together behind the likely-red ones, longest first in each group, with one setting to switch it off; proof is ten m1 gates before and after, the count of `EnvironmentTeardownError`, the files left unfinished at the 300 s limit and the width of the recorded keys in both orders — orchestrator mail fbb88196 points 2 and 3, ask00016 ^grp7env4
- [ ] **NOT STARTED** Remove `LAND_VITEST_CACHE_DIR` and `LANDER_VITEST_CACHE_DIR` with their stub tests, once no lander reads them — orchestrator mail fbb88196 point 4, ask00016 ^vcd7rm24
- [x] **DONE** (2026-12-25) Counted gates with `EnvironmentTeardownError` in the logs both landers retained through 2026-12-25 18:08. Before the teardown fix (`454a59466baa`, 2026-12-24 16:15), 5 of 649 gates showed the error, all refusals on 20–22 December. None of the 242 gates after the fix showed it. The last 190 gates before the fix were also clear, so the count cannot establish that the fix caused the change. Orchestrator mail 63feaa74, ask00016 ^tdcn5r8w
- [ ] **NOT STARTED** Which tests key on the whole tree depends on the order of a worker's files: between two runs of the same 74 files the flag changed for 30, and 18 had it both times. A native addon nobody checked stays loaded and marks every later file of its worker (`addons` in `tooling/vitest/trace-reads.ts`) is the likely cause, not confirmed: log what sets the flag first (numbers below) — replay 3277 → 3278, ask00016 ^krdr4w8b
- [ ] **IN FLIGHT** The order of the tests step, not reuse, sets how long a gate takes. The single run is on main (`7b7cb7ff7422`). Left: compare ten real gates after it with the replay, then replay the early start and the pauses between Vitest runs again, and build only what takes 10 s or more off the median (numbers below) — ask00016 ^rv4nd8sg
- [x] Wake each scan and wait for the queue’s memory decision. On cascade the 26 cases took 44.58 and 48.95 s before, 42.72 and 42.77 s after (c2cbfc964346b043, b7a679cf8e754ccf, c98b475bf58199f9, f595116d1a509719). Both checks caught planted faults in 9854f0ff6f2328f8. Part of rv4nd8sg, mail 8c89d59e ^dq6tn3wk
- [x] Each landing check keeps both one-minute load readings in phases.tsv, including an early refusal. The missing reading failed in c2cbfc964346b043 and the restored pair passed in c98b475bf58199f9. Part of rv4nd8sg, mail 8c89d59e ^hw4xd9rt
- [ ] A stored pass names only the modules the test ran, not every module it could load: use the recorder's `ran` list in `tooling/cache/run-unit.ts` once it is on main. A failed file, or one that starts a child process, keeps the whole list. Plant a fault behind a lazy import that ran and one in a module loaded again after `vi.resetModules()`, then count the repeat runs again (more below) — ask00016 ^q7dm3vwt
- [ ] **NOT STARTED** A `package.json` edit that loads nothing (a script, a description) ends the pass of every test that loads the package. Key the fields that can change a test, not the file's bytes; a test that reads the manifest keeps the whole file. A changed export or dependency version must still miss (numbers below) — gate repeat of seq 3295, ask00016 ^pkgx7n3d
- [ ] **NOT STARTED** What pkgx7n3d leaves: an added `exports` line still ends the pass of every test that loads the package. Key only the `exports` entries a test can resolve through: every pattern and every entry it used stay. It ends all stored passes once, so land it with another key change (planted cases and numbers below) — mail 8dead985, ask00016 ^xpt4m8vd
- [ ] A test that sets a variable on its own process to a path in the checkout, then starts a child outside the checkout, is not seen as handing it that path (`ownVariables` in `tooling/vitest/trace-reads.ts`). Compare with the environment at the worker's start, with a planted child that reads a source through such a variable (more below) — mail 48e77f1f ^envw7k2d
- [ ] While a gate runs on a Linux host, no new fleet job starts there, the ones already running finish at idle CPU weight, and main-check's helper shard is under the same limit. Nothing is paused. Compare floor end and regen over ten gates afterwards. Built by the fleet queue's thread, 6259f03d (numbers below) ^gt3m5hwz
- [ ] **NOT STARTED** The whole `node_modules/.pnpm/lock.yaml` is in every unit, typecheck and task key (`toolchainOf` in `tooling/cache/cache.ts`), so a new `link:` between two workspace packages ends every pass. Key the resolved outside packages apart from the workspace links; a version change must still miss. Agree with the agent working on too-wide inputs first (numbers and planted cases below) — ask00016 ^kf7wmq3n
- [ ] **NOT STARTED** A green half of a split batch whose push lost to the other lane is queued again at once, not when the whole split ends (batch 3387 on 2026-12-24: 11 minutes later); the batch's end must not record those lines twice — mail 0ea01a4d ^grh7vp2n
- [ ] **NOT STARTED** No typecheck covers about 30 tooling folders, `plugins/*/ui`, the bench folders and `verification/test`: the `include` list of `tsconfig.json` does not name them, so a file there is checked only when a listed file imports it. — mail d524ab7c ^tscv8g4p
  - Measured 2026-12-24 on c599b86669f8, without the planted lint fixtures: 184 errors in 63 files (tooling 68, bench 95, `verification/test` 19, `apps/cli/build.ts` 1, `plugins/ai-accounts/smoke.ts` 1, `plugins/*/ui` 0).
  - First a guard test that fails when a tracked `.ts` or `.tsx` file is covered by no typecheck, with a list of exceptions and a reason for each. Then the folders: tooling that drives landings and tests, `plugins/*/ui`, `verification/test`, bench. A folder is listed only once its errors are fixed; measure the whole typecheck before and after on cascade and m1
- [ ] **NOT STARTED** A file outside every package that imports a package file by its path is checked again when that file changes, but not when a file two steps behind it does: the key of the `outside` typecheck unit holds only the direct target (`unitsOf` in `tooling/cache/packages.ts`). — mail b77f5a90 ^ts9pw2kd
  - The whole closure would check `outside` again far more often, as `apps/cli` is in it. Waits for a count of how many landings that adds; starts when an error passes a gate this way or that count is made
- [x] **DONE** A landing gate names its Node in the verdict (`gate on Node v…`, `plugins/integration-queue/src/lander-reuse.ts`), and a host whose Node is older than `.node-version` on the branch the queue lands on is skipped (`old-node`, `plugins/integration-queue/src/landing-hosts.ts`). m1, cascade and the owner's Mac run 24.22.3 since 2026-12-27 or earlier — `ttntsyru` ^gn0d3vrs
- [ ] **NOT STARTED** The "What caused cache misses" card on the Usage page, second round (ask rp9jqwpt; the council's notes in `research/usage-cache-misses-2026-12-23.md`) ^c4m7hvq2
  - The miss rate over time beside its causes, the causes per model and per session, what the misses cost, and a next step on "Cache expired" and "Prompt changed".
  - The right cause for a request that misses 60 to 114 minutes after the last one although a cache-warm ping ran between them: it reads "Cache expired" today, and the prompt may have changed instead.
- [ ] **NOT STARTED** A postponed system file that a gate always interrupts stays without a verdict and nothing says so: `claude-live.system.test.ts` was stopped in five runs in a row from 05:33 on 2026-12-24. The queue puts the most interrupted file last. After three interruptions it goes first in the next postponed run, and the list shows "no verdict since …" (mail d44bbb2e) ^nv3rt8dw
  - To settle in the build: a file that goes first and is stopped again must not keep the files behind it from ever running, the reason it goes last today (`tooling/land-queue/system-deferred.ts`, `queue`).
- [ ] **NOT STARTED** `apps/web/test/attachments.system.test.ts` waits 45 s now and then for an answer that never comes: another model call takes the script's first answer. Find which one: read `usage.requests` (thread, purpose, how each ended) in the record a failed browser test now prints, and see whether the turn asked twice (a real cost outside tests) or something else asked first. ^msgansw7
  - Seen in runs 6d9e486ce9341447 (2026-12-24) and 927e3b6b7f79682c (2026-12-25), both on m1; ten rounds in between, run d0c20ce093d82c90, were green. The second red was recorded: the turn completed in 92 ms with "The log ends with END.", the script's second answer. The first has no such record, so the same cause there is only likely.

### Earlier decisions

- OQ7. tsrs memory measurement — `DECIDED` (owner 00:00)

### Numbers behind the test-reuse items (2026-12-24)

As counted when each item was written, named by the item's id.

- **krdr4w8b.** Which tests key on the whole tree depends on the order of a worker's files: between two runs of the same 74 files the flag changed for 30, and 18 had it both times. A native addon nobody checked stays loaded and marks every later file of its worker (`addons` in `tooling/vitest/trace-reads.ts`) is the likely cause, not confirmed: log what sets the flag first. Split the files by cause before building: 68 of the 202 files compared in the repeat of seq 3295 had the mark, and none of them missed for that alone; over 19 gates at most 43 did First slice, before that split: each tree guard declares the files and folders it reads, its key is those plus its imports, and a read it did not declare fails the guard. Five guards first, chosen by seconds they would really be reused for, with one planted fault each; the rest after those have landed — replay 3277 → 3278, ask00016 Corrected 2026-12-24: the three bundler guards read source the recorder does not see, so for five guards the gain over ten gates is at most 18 s of test time alone and 119 s with narrower package.json, lockfile and listing keys. Put off on 2026-12-24 (orchestrator): the five are styles, builtins, thin-import-graph, entry-chunk and render-parity, and that is too little for a rule every guard's author must follow. Look again only if the keys get narrower; the numbers are in plans/31-deferred.md.
- **rv4nd8sg.** The order of the tests step, not reuse, sets how long a gate takes: over the last ten gates of 2026-12-24 (03:13 to 04:25) tests was the longest step every time, median 207 s. The landing host starts no other test until every guard and the line's own tests have ended (median 92 s), then takes the rest in up to seven Vitest runs one after another, also when no other host shares the work. A replay of nine of those gates from their logs (today's order within 6 s of the clock on each) puts the median at 183 s with one run when a single host is left (`claim` in `tooling/land-shard/shard-plan.ts`), at 182 s when the rest also stops waiting for the guards, and at 155 s if every guard were reused too, which is a ceiling. The single run is written (`l-speed-one-run`), not landed. Left: compare ten real gates after it with the replay, then replay the early start and the pauses between Vitest runs again and build only what takes 10 s or more off the median — wall time of ten gates, ask00016
  Records read on 2026-12-28, passed checks on m1: the step's median went from 122 s (14 to 20 December, 376 checks) to 211 s (26 to 28 December, 302 checks). Selections did not grow; for those of 200 files or more, the step's time divided by the files chosen went from 306 ms (14 to 19 December) to 634 ms (20 and 21 December) and is 642 ms now. The step up falls between the afternoon of 19 December and the next morning; the system part slowed in the same hours, so a busier host is likely, not proven (no load was recorded). In 121 checks since 26 December that kept their file times: 176 s median, about 100 s of it file work on four workers and 69 s outside it; guards and the line's own tests end after 83 s. `tooling/test-remote/test/detached-queue.test.ts` costs 75 s of file time each time and ran in 42 of the 121. The test budget stays at 490 s (orchestrator, 2026-12-28): 300 s would save at most 47 s in three of four checks and leave more tests to run only after the push, where four went red that day.
- **q7dm3vwt.** A stored pass names only the modules the test ran, not every module it could load: `tooling/cache/run-unit.ts` takes them from Vitest's record of its own run, so the `ran` list of the test-select change (d5e0e7e4948c) does not reach it yet. Once that change is on main, use `ran` there (a failed file, or one that starts a child process, keeps the whole list), plant a fault in a module behind a lazy import that ran, and one in a module loaded again after `vi.resetModules()` (untested, mail ecf15cd7), and count the repeat runs again.
- **pkgx7n3d.** An `exports` line added to a package's `package.json` ends the pass of every test that loads the package, though no test imports the new entry. Key what each import resolves to and the fields that can change a test, not the file's bytes; a test that reads the manifest keeps the whole file. Over 19 gates at most 89 misses had only this cause, 84 of them in one repeat. Then replay seq 3295 and the last five landings, with a planted change that must still miss — gate repeat of seq 3295, ask00016 Found 2026-12-24: `tooling/test-leaks/global.ts` imports `wall-clock.ts` from `packages/runtime-contracts`, so that package's package.json is an input of every stored pass, and one added `exports` line (5baaad13b87) ended them all. Looked at again 2026-12-24, at the orchestrator's request (mail 48e77f1f): moving that one import is not enough. `vitest.config.ts`, `tooling/test-leaks/run-root.ts` and `tooling/vitest/failure-load.ts` import `wall-clock.ts` too, and the shared setup also reaches `apps/web/package.json` (`production-build-global.ts`) and `packages/runtime/package.json` (`boot-scope.ts`), so all three manifests are inputs of every pass. In the ten days before, 44 commits touched one of the three, and 19 of those touched no other file that every pass shares.
- **xpt4m8vd.** What ^pkgx7n3d leaves: its first change drops only the package.json fields that load nothing, so an added `exports` line still ends the pass of every test that loads the package (gate of 2026-12-24 03:52: one line in `packages/runtime-contracts/package.json`, in the key of 58 of 66 guards, no guard reused). Key only the `exports` entries a test can resolve through: every pattern and every entry it used stay. Planted cases: a new exact entry that shadows a pattern the test used misses; a test that tried a missing subpath and caught the failure misses once the entry exists, which needs the recorder to note failed resolutions; an unrelated new entry hits. Worth at most 27 more reuses of 660 guard runs over ten gates (model of thread 189f962d, an upper bound). It ends all stored passes once, so land it with another key change — mail 8dead985, after ^pkgx7n3d, ask00016
- **envw7k2d.** A test that sets a variable on its own process (`process.env.X = <a path in the checkout>`) and then starts a child outside the checkout is not seen as handing it that path: `ownVariables` in `tooling/vitest/trace-reads.ts` compares with the environment at the moment of the call. The unit tests found on 2026-12-24 that set one hand over scratch paths, so no stored pass is known to be wrong. Compare with the environment at the worker's start, with a planted child that reads a source through such a variable; do it together with another change of the recorder, because every edit of it ends all stored passes once — wrong-pass check, mail 48e77f1f
- **gt3m5hwz.** While a gate runs on a Linux host, no new fleet job starts there, the ones already running finish at idle CPU weight, and main-check's helper shard is under the same limit. Nothing is paused: a stopped test hits its time limits and reports a false red. Measured 2026-12-24 on gate 3317 (5m20s, 285 unit files left to main-check): regen took 146 s, median 160 s over that night's nine full runs against 91 s over fifteen on 2026-12-22. Idle weight does not count between a login session and the user's systemd slice, so the gate has to start in a user slice too. Compare floor end and regen over ten gates afterwards. Built by the fleet queue's thread (6259f03d)
- **kf7wmq3n.** The whole `node_modules/.pnpm/lock.yaml` is in every unit, typecheck and task key (`toolchainOf` in `tooling/cache/cache.ts`), so a new `link:` between two workspace packages ends every pass. In the four lockfile changes compared, only `importers` entries were added and no package version changed. Over 19 gates 3,251 of the 4,929 misses with an earlier pass had this cause, but only 6 had no other: alone it saves nothing, with the package manifest at most 144. In 79% of the 5,239 misses over 20 gates a file the test loaded or read had changed since every earlier pass; in 69% (78% of the seconds) it was a code file, not a package.json. Key the resolved outside packages apart from the workspace links; a version change must still miss everything. Agree with the agent working on too-wide inputs before building — miss split of 19 gates, ask00016 Typecheck counted 2026-12-24 over the 98 gates of 2026-12-23 and 24 with a known commit: 13 lost their typecheck results only to the lockfile (10 of them ran every unit). A key with each unit's own resolved packages, transitively, would have kept 347 of the 3,280 unit checks they ran, and no lockfile in the key at all 359: these landings also change sources most units import. If built: a changed version of a transitive dependency must miss, an unrelated one must hit, and the root's packages count for every unit, because every folder resolves them (mail ce87ab91)
- **tcr5n8wd.** Every file of `tooling/cache`, `tooling/gate-cache` and `tooling/typecheck` is in every typecheck key (`runRoots` in `tooling/cache/packages.ts`), so an edited README, test or `trusted-keys.json` there runs all 283 units again. Over the 98 gates of 2026-12-23 and 24 with a known commit, 13 lost their results only to this part of the key or a root config; with only the files that decide a typecheck in the key, at most 2,068 of the 3,394 unit checks they ran would have been kept. Key what `tooling/typecheck/main.ts` and the unit split import, with planted cases: a changed checker argument or unit rule misses, a changed README, test or trusted key hits. Counted with `.tmp/speed/tcount/sim.mjs`, after mail ce87ab91, ask00016

## Verification still open

- [ ] A test of the gate's first group that failed and then passed alone must not switch off the time cut. `fast_wait` in `land-git.sh` cuts only while `tests.floor.rc` is 0, and the passing rerun does not change it. Read in the code; fits gate 4463 (2026-12-27): `time-limit.effect.test.ts` timed out, passed again, the unit part was killed at 684 s and no red was repeated. Needs a failing test first; waits for the next change of the gate's cut. ^fcr5wk8n

## Follow-ups of the narrow test boot (2026-12-25)

From the owner's words of 2026-12-23, "ALL of our tests should run with exactly what they need; not the whole thing. if tomorrow i want to
move all our plugins into another repo; it should still mostly work". Each line waits for the narrow boots to be on main; the
landing lead's mail with that commit starts them, in this order.

- [x] Measure what a test start gains when it imports only the plugins it boots, on one file in a fresh process, then build it or drop it. **Dropped**, measured on m1 (run 3425e2ccfce3d14b, 5 rounds each): importing the 30 picked plugin entries takes 6–7 ms against 20–24 ms for all 153, and the whole test run gains nothing (median 3,944 ms against 3,936 ms) ^nb4mpt2k
- [x] A file that boots with no recorded row of its own fails and names the command that records it; one that boots the whole plugin set needs its written reason in `tooling/test-boot/whole-set.json`. Of 542 files checked, 56 booted without a row and have one now, and 5 rows grew. Proof: `plugins/plans/test/starter.test.ts` without its row, 17 of 17 tests fail; under the old guard all 17 passed ^nb5rwk7f
- [x] The hand-written plugin lists of `plugins/backup/test/backup.test.ts` and of the `agent-mail`, `remote-agents` and `remote-drafts` tests are gone; the recorded boot picks their plugins. A list had hidden the approvals guard from two tests of `delegation-later-briefs.test.ts`, which now state the permission they assume. Proof: the 16 files that share them pass (145 tests); `messages.send` taken out of the row of `delegation-limit-resume.test.ts` fails its 16 tests and names the missing plugin ^nb6hst3w
- [x] No unit test file names its plugins by hand with `onlyBuiltins` any more, and the goals, plans, backlog, reviews and chat-bridge harnesses and one Browser use file dropped `withoutToolingBuiltins`: 111 files boot what their recorded rows name, and leave out only what a case replaces or switches off (M1, 2026-12-31). The old lists had hidden two product faults, `g4estap7` and `j3bpr7sv`, and four races with the subagent pool's first pass ^nbh4kw7p
- [ ] The rest of the hand-written lists: 33 unit files still use `withoutToolingBuiltins`, and system files are not narrowed at all, so the swarm and evals harnesses, `isolated-batch.system` and the agent-runtimes harness (about 80 system files, agree it with the agent who moves plugins apart) keep theirs. Record rows for the `system` project first, then remove the lists, `onlyBuiltins` and its test ^nd3sys7k
- [x] Test homes start from a migrated copy again. One step of `plugins/codemode` used the client of the boot that declared it, so no set with codemode could be copied and each home ran every migration (86 of 136 databases in six files, about 110 ms each). The step is declared once now; a set that cannot be copied fails and names its plugin. Six files, 118 tests, one worker, four alternating rounds on the M1: 30.9 s before, 19.5 s after (2026-12-31) ^nc7tpy4k
- [x] A new test home gets the tables its plugins' migrations end with instead of running every step, about 167 ms per full run. Each plugin's list runs once per process, alone in an empty database (`packages/storage/src/migrated-tables.ts`); an installation still runs each step, and a test compares the two for the default set. 25 booting files, 78 tests, one worker, three alternating rounds on the M1: 25.2 s before, 18.8 s after (measured 2026-12-31) ^nd2qk6vh
- [x] The next costs of a test start, each measured alone on the M1 (2026-12-31). Nothing left pays: 34 booting files take about 0.5 s (plugins) and 1.1 s (command line) of work each, little of it waiting; no function of ours is above 1.5 % (plugins) or 8 % (command line). Tried and dropped: disk syncing off (31.2 s against 31.0 s), reading claimed letters once per level in `placeCommands` (2.1 ms a call both ways). Left as is: option schemas, 3 % of command-line files ^nb7cst9d
- [x] The slow tests of `apps/cli/test/obvious.test.ts` and the backlog have their reason next to them (M1, 2026-12-31). `obvious`: its cases run side by side, 3 s for the whole file. Backlog, 46 tests in 14 s: the first case of a file loads the plugins' code, and the workspace cases wait for the real `jj` they are about (16 to 45 programs each). Keep-awake really starts its program 63 times there and costs nothing measurable: 14.1 s with it, 14.0 and 16.7 s without ^nb8bvs4x
- [x] Everyone who waited for the narrow boots has the commit: on main since 2026-12-30 as 59434c6d2148 and 8371dedde58e, sent on 2026-12-31 to the agent who moves plugins apart and to the holders of `p8kd4xwm`, `z4hmw8qe`, `dtc6stb3`, `grd6cs3w` and `gst4wm7k` ^nb9tmw3s
- [ ] The import cuts of version 10 that version 11 left out: the plugin sources still have 32 imports of another plugin's whole index (11 in version 10, 77 before it), and `plugins/notreui/src/plugin.ts` loads its checker, and with it the browser UI library (216 modules on 2026-12-23), at every start. Measure one start with and without, then bring back what pays; agree the imports with the agent who moves plugins apart ^nbt2cz5w
- [x] What only the full unit run on main used is gone: `--record`, `--record-age` and `SHARD_RESERVE` of `shard-unit.ts`, `shard-record.ts`, `gate-clock.*`, `yield-to-gate.ts`, `rerun-alone.ts --main`, `size-report.ts` and the function coverage with its carry in the selector. No gate read that coverage, so no selection changes. Nothing renews `host-durations.json` now; the last one is still read. Proof: the land-shard, test-select and selector tests on a fleet host ^nc4drw8p
- [x] Decide what the post-merge backstop (`post_merge`, shadow) judges now that no run on main records the whole unit project. **Removed** (orchestrator, 2026-12-31): the check after each push already reports the reds and which landings left a file out ^nc5pmg7t

## Quarantined tests of main on 2026-12-31 (repair)

Each test is in `tooling/quarantine/quarantine.json` with its plans/17 row. A test comes out of quarantine when its repair is done: delete its entry and its row in the same change, with the red-before and green-after run ids.

- [ ] Q36 `plugins/runs/test/running-range.system.test.ts` (plans/17 Q36): the Runs row in Settings never opens the running range beside the named thread; the click times out after 15 s on m1 (run bd3b4dd7cad86ecb, main 8f96a02e). Cause not found: find which change stops the row from opening the range; the test comes out of quarantine when it is green on main ^qr36ab7k
- [ ] Q37 `plugins/thread-notify/test/thread-notice.system.test.ts` (plans/17 Q37): at 390 px the notice's words sit 34.4 px under a long title, not within 1 px of a short title's (run bd3b4dd7cad86ecb). Cause not found: check the folded row's layout at phone width; it comes out of quarantine when green on main ^qr37cd9m
- [ ] Q38 `plugins/threads/test/jump-to-unread.system.test.ts` (plans/17 Q38): on a phone the agent's jump to the last message read ends at offset -28222 px, never in the pane (run bd3b4dd7cad86ecb). Cause not found: find where the jump's scroll target is computed on a phone; it comes out of quarantine when green on main ^qr38ef2n
- [ ] Q39 `apps/web/test/thread-switch-steady.system.test.ts` (plans/17 Q39): after a switch to another thread and back, two chrome items differ from before the switch (run bd3b4dd7cad86ecb). Cause not found: find the two items that move on the switch back; it comes out of quarantine when green on main ^qr39gh5p
- [ ] Q40 `plugins/workspace/test/new-thread-start-folder.system.test.ts` (plans/17 Q40): the first file tool of a plain chat never offers Pick a folder, so the control never shows and the test times out after 10 s (run 29a2806fe5c23946, main aa5a25fc; landings c8210b0d3243 and e2117f09fb60 left it out of their gates). Cause not found: find why the folder control is not drawn for a plain chat; it comes out of quarantine when green on main ^qr40jk8t
- [ ] Q45 `apps/web/test/dock-fit.system.test.ts` (plans/17 Q45): the launcher views' chips, the PR toolbar and the device view run past their panes in four placements (run 8e019d27ba5051dd, main aa5a25fc; #205 is the only landing since the last green main). Cause not found: find which change moves the chrome; it comes out of quarantine when green on main ^qr45mk6w
- [ ] Q46 `plugins/ai-accounts/test/accounts-panel.system.test.ts` (plans/17 Q46): the thread header's route chip never shows `[data-route-account="claude-work"]` within 20 s, and a first run timed out at 120 s (main 4bcb070d, runs 4d5f33aad5ba922f and a second one on another test host). Cause not found: open the panel by hand on a scratch home, find which change stops the chip rendering, and repair it; the test comes out of quarantine when green on main ^qr46ab7k
- [ ] Q47 `verification/test/web-traffic-budget.system.test.ts` (plans/17 Q47): the cold scenario's `ui.contributions` is 154,175 B against 139,264 B and `ui.operations` 20,787 B against 19,456 B (main 4bcb070d, run 718a94c31a12c099 on m1). Cause not found: find the change that grew the two payloads and trim it; the budgets are not raised. It comes out of quarantine when green on main ^qr47cd9m
