# 32 — Plans as steps with win conditions

Status: `DECIDED` 2026-11-28 for rows 1–5 in §1 (the user answered the open decisions of
`.tmp/plans/goals-as-steps.md` (an unversioned working note)) and 2026-12-12 for row 6. The feature itself is
`◐` in [VISION.md](../VISION.md) §8.7: the data, the operations and the step engine are built (§3.1), a step's own spend
limit included; the web/TUI surfaces stay open.

A goal is a loop whose stop rule is prose; a plan is the same loop with a condition per step and a position in a
sequence. What a plan adds is only that: a step says what proves it done (a recorded check, a named event, a judge, or a
person saying go), the thread stops there until that holds, and the proof stays with the step. `todos` stays the cheap
scratch list — a display of intent, written many times per turn — and a plan is a commitment with journaled evidence.
Status tags follow [README.md](README.md#status-legend).

## 1. Decisions (the user's answers, 2026-11-28)

| #   | Item                                                                                        | Status  | Why it is the answer                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ------------------------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | A human gate is its own step, and an `Approval` step MUST name a `reason` from a fixed list | DECIDED | Human gates are rare by design. The list is `destructive`, `production`, `money`, `secrets`, `permissions`, `requested-by-user`: a person is asked for an action the agent must not take alone. A plan an agent drafts with an `Approval` step that names no reason is refused with the list as its hint, and every tool description says so and tells the agent to decide on its own otherwise. |
| 2   | `goals` stays its own plugin; a profile chooses `goals` or `plans`                          | DECIDED | No alias over a one-step plan and no freeze of `goals`. The two share the loop policy, not the product: a goal is "keep going until the objective holds", a plan is "these steps, in this order, each with its proof". A profile that enables both works; neither rewrites the other's rows.                                                                                                     |
| 3   | `plans.start` accepts `stepsFrom: 'todos'` in v1                                            | DECIDED | The cheap promotion path: the list the agent already wrote becomes one judged step per open item, and a completed item is left out. Without it the first thing a user does with a plan is retype their todo list.                                                                                                                                                                                |
| 4   | Approvers are the plan's owner plus the participants the step names in `by`                 | DECIDED | The agent or run that did the step's work can never approve it, and no agent, bot or service can approve anything: the point of a gate is a human answer, not a second signature from the same actor. Self-review is prevented by the same rule.                                                                                                                                                 |
| 5   | A `Judge` condition goes through `decide.ask({ question, criteria, evidence })`             | DECIDED | A pluggable decision operation: `{ verdict: 'pass' \| 'fail', reason }`, defined in the same chunk as the plan data. The default implementation is a separate model turn that reads only what the caller passes (no thread, no workspace, no tools); a classifier adapter such as `@dshfiles/jev` replaces it later by contributing an `impl` that overrides `decide/judge-turn`.                |
| 6   | A step asks its own check _before_ it spends a round (`Step.probe: 'first'`)                | DECIDED | (owner, 2026-12-12, option A of the HarnessMM answers) A guard that already holds must cost zero model calls: a re-run of a landed plan, or a step a person already fixed by hand, pays no agent turn. Off by default and opt-in per step, so nothing changes for an existing plan; only a `Checks` step may ask, because a judge needs the round's evidence and a person or an event is a wait. |

| 7 | A goal's done-when is a list of plan conditions, probed before every round | DECIDED | (orchestrator for the owner, 2026-12-19; megacook `.tmp/megacook/2026-12-19/goal-done-when/verdict.md`) Revisits row 2: the goal is the one object a person and an agent hold, a workstream item names it (`node`), and the plans conditions are its engine. `goals.create { doneWhen: [Checks \| Judge] }` probes the checks (fresh receipt first, then a run, a transient red retried) and, once they pass, the judge (memoised on criteria + evidence + model) before each round; met completes with no model call, and `goals_complete` from an agent is refused while a condition fails, the refused round counting as idle. Details in §7. |
| 8 | A plan acts as itself, for whoever started it: before and after an approval, a resume, a retry, an undo and a restart | DECIDED | (orchestrator for the owner, 2026-12-26; the owner may veto) The same shape an automation's actions have (`{ kind: 'automation', onBehalfOf: starter }`), so every existing check reads a plan like an automation and no list of operations is kept. The starter is stored with the plan. Saying go opens the gate and lends no rights to what follows. |
| 9 | An action only a person may do parks its step, by name | DECIDED | (orchestrator for the owner, 2026-12-26) A refusal is not a failure to retry and never passes silently: the step waits, says which action and what to do, and a person who did it continues with `plans.extend`. An action that failed in another way is named by the approval, the wait or the turn after it, or in the thread when the condition holds anyway. |

Rows that stay open or candidate:

| Item                                                                        | Status                  | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One loop policy shared by `goals` and `plans` as _code_, not as a migration | CANDIDATE               | Decision 2 rules out folding `goals` into a one-step plan. Sharing the round/stall/budget policy internally remains a later refactor, not a product move.                                                                                                                                                                                                                                                                                                                         |
| The plan editor (write, reorder and preview steps in the UI)                | OPEN                    | The CLI and the agent tools are the v1 surface; a step that has started cannot be edited (replay would need mutable input), so the editor is a new-plan surface.                                                                                                                                                                                                                                                                                                                  |
| `notre plans show` in the web thread header and the TUI status line         | ◐                       | `plans.get` and the Plans panel (`plugins/plans/src/ui/plans.ts`) landed; the web thread header and TUI status line surfaces are still missing.                                                                                                                                                                                                                                                                                                                                   |
| Who may `plans.extend` a step a person rejected                             | OPEN (policy undecided) | `plans.extend` exists; its description says an agent may only continue a step it stalled or ran out of rounds on, and a person may continue any park, while the implementation lets any caller signal `plan.extend`. The engine now parks a rejection too, so the gap is: an agent can ask the same person again without their word. Decide whether the runner refuses a non-person extend under a `rejected` park (one journaled reason away) or the description drops the rule. |

## 2. What chunk A ships

1. `plugins/plans`: `plans.start|get|list|pause|resume|cancel|extend|approve|reject|watch` on the kernel contracts, one
   `plans` row per plan (the run stays the state machine, the row only says which run is a thread's plan), and
   `run-kind.ts` journaling one activity per step so the projection, the refusals and `runs.kinds` are real before the
   engine lands.
2. `plugins/decide`: the decision seam of row 5 with its default judge turn, its refusals (`DecideNotConfigured`,
   `DecideRefused` for an empty, unreadable or unknown verdict) and an `Internal` exposure, so no agent gets a judge
   tool of its own.
3. Both as runtime builtins, on by default, `plans` requiring `decide`: nothing is read and nothing spends until
   `plans.start` or `decide.ask` is called.
4. Refusal tests: a gate without a reason, a repeated step key, a step that does nothing, an agent or a stranger
   approving, a shortened plan id, and a caller granted `runs.start` but not `plans.start`.

## 3. What remains

1. Chunk B **landed** (§3.1): the step runner (`checks.run` + `checks.done`, `awaitEvent` with one trigger per wait,
   `decide.ask` for `Judge`, `awaitApproval` with `mode: 'return'` so a rejection parks instead of failing), the stall
   fingerprint, the round cap with its `plan.extend` wait, `onFail` repair rounds, `step.rollback` as the round's
   saga step, and the step's own spend limit (`loop.maxCostMicros`, counted per round and parked like the cap).
   `verification/acceptance/test/14-plan-steps.test.ts` is live (five cases, scratch home, scripted model).
2. Chunk C already landed the records around it: the three example plans under `plugins/plans/examples/`, the catalog page, the
   `VISION.md` §7.12 and §8.7 lines, and one adopt row in [15-inspiration.md](15-inspiration.md).
3. `runs.retention` can prune a settled plan run, and a plan is evidence: leave retention off for `plan.run`, or prune by
   kind.

### 3.1 Chunk B: the gap, and the progress through it

What chunk B promised (§3.1 above), what chunk A/C left behind, and what this chunk adds. Paths are from the repo root.

| #   | Promised                                        | What exists before chunk B                                                                                                                     | Gap                                                                                                                                       | Status |
| --- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| B1  | A plan runs its steps in order                  | `plugins/plans/src/run-kind.ts` journals one activity per step and completes: no round, no condition, nothing can park                         | `step-runner.ts`: one round at a time, each round its own activity, the plan passing only through its conditions                          | `✓`    |
| B2  | `Checks` = `checks.run` then `checks.done`      | `checks.*` exists (`plugins/project-checks/src/contracts.ts`); no plan ever calls it, `PlanStepView.receiptId` is always `null`                | `conditions.ts`: run the declared checks, then `checks.done`, read `status`, journal the receipt id                                       | `✓`    |
| B3  | `Judge` = `decide.ask`                          | `decide.ask` exists (`plugins/decide/src/contracts.ts`); nothing calls it from a plan                                                          | the judge turn with the round's evidence as `evidence`, `criteria` as the step's criterion                                                | `✓`    |
| B4  | `Event` = `awaitEvent`, one trigger per wait    | `awaitEvent` exists (`plugins/runs/src/waits.ts`), the condition's `where` and `timeoutHours` are stored but nothing matches or times them out | one wait per delivery, `where` matched with the trigger's own `Template.matchesAll`, `timeoutHours` as the wait deadline                  | `✓`    |
| B5  | `Approval` = `awaitApproval` with `return`      | the gate and its approvers are checked by `plans.approve`/`plans.reject`, but no run ever parks on a person                                    | the step parks on `plan.<planId>.<stepKey>`; a rejection journals `rejected` and parks instead of failing                                 | `✓`    |
| B6  | Stall fingerprint, round cap, `plan.extend`     | `loop` (rounds, stall, timeout, cost) is stored and never read; `plans.extend` has a wait to signal and no waiter                              | rounds counted per step, the stall fingerprint stopping a step that repeats, the cap parking on `plan.extend`                             | `✓`    |
| B7  | `onFail` repair rounds                          | stored, never read                                                                                                                             | a failed condition's next round uses `onFail.repair` instead of `do`                                                                      | `✓`    |
| B8  | The step budget                                 | `plan.budgetMicros` and `loop.maxCostMicros` are stored and never enforced                                                                     | `budgets.set` for the plan's run at `plans.start`; the step's own spend summed per round from what its turn metered, parking past the cap | `✓`    |
| B9  | Acceptance 14                                   | `verification/acceptance/test/14-plan-steps.test.ts` was `describe.skip`                                                                       | its five cases prove the engine end to end on a scratch home, no tokens                                                                   | `✓`    |
| B10 | A step says what it changes, and what undoes it | `Step` has `do`, `run`, `condition`, `after`; no rollback, though the runs engine already has sagas (`activity({ compensate })`)               | `step.rollback`: `Undo` actions registered as the round's compensation, or `None` with the reason it has none                             | `✓`    |

B8 is done (`plugins/plans/src/step-runner.ts`). Each round's activity reads what its turn cost (`usage.report` grouped
by run, the group whose key is the round's turn run id) and journals it as the round's `costMicros`, so a replay sums the
same numbers. A step whose rounds reach its `loop.maxCostMicros` buys no further round and parks on `plan.extend` like the
round cap, its reason naming what it spent and the cap; an extension grants it a fresh budget. A step that declares no
`maxCostMicros` is untouched, and an installation with no usage recorder (or a store that cannot be read) counts nothing
rather than parking on a cost nobody measured. The cost is left out of the stall fingerprint: a round that cost more but
produced the same is still idle. `budgetMicros` keeps its own row: the plan's guard refuses an overspending call wherever
it is made, the step's cap decides when the step stops asking.

## 4. Evidence

| Claim                                                                 | Proof                                                                                                                 |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| A plan runs as one durable run and projects onto its steps            | `plugins/plans/test/plans.test.ts` — "runs a plan as one durable run…"                                                |
| A gate without a reason is refused, with the reasons it may name      | `plugins/plans/test/plans.test.ts` — "refuses an Approval step that names no reason…"                                 |
| The owner and the named participants approve, nobody else             | `plugins/plans/test/plans.test.ts` — "refuses an agent, a stranger and whoever did the work"                          |
| A device granted `runs.start` cannot start the plan kind              | `plugins/plans/test/plans.test.ts` — "refuses a caller granted runs.start but not plans.start…"                       |
| The scratch list promotes into judged steps                           | `plugins/plans/test/plans.test.ts` — "promotes the thread’s open todos into one judged step each"                     |
| A step takes a round, then its condition decides it                   | `plugins/plans/test/plans.test.ts` — "runs a plan as one durable run: each step parks…"                               |
| A `Checks` step completes on the receipt it ran, and names it         | `plugins/plans/test/step-runner.test.ts` — "a Checks step runs the declared checks…"                                  |
| A condition this installation cannot run parks, never fails           | `plugins/plans/test/step-runner.test.ts` — "a condition this installation cannot run parks…"                          |
| A step that outspends its `maxCostMicros` parks, naming spent and cap | `plugins/plans/test/step-runner.test.ts` — "a step stops at its own cost budget and parks on plan.extend…"            |
| A cancelled plan undoes a step that declared `rollback: Undo`         | `plugins/plans/test/step-runner.test.ts` — "a cancelled plan undoes the steps that declared a rollback…"              |
| The engine end to end on a real installation, no tokens               | `verification/acceptance/test/14-plan-steps.test.ts` — five cases on scratch homes with the scripted model            |
| A rambling judge is never a pass                                      | `plugins/decide/test/decide.test.ts` — "refuses prose instead of a verdict…"                                          |
| A plugin can replace the judge by contribution                        | `plugins/decide/test/decide.test.ts` — "a plugin replaces the judge by overriding decide/judge-turn…"                 |
| A probe that already holds spends zero agent rounds                   | `plugins/plans/test/probe.test.ts` — "a step whose checks already pass is done on its receipt, with zero agent turns" |
| The same step without `probe` spends the round (the control)          | `plugins/plans/test/probe.test.ts` — "the same step without the field spends the round…"                              |
| A failed probe is journaled and the round still runs                  | `plugins/plans/test/probe.test.ts` — "a probe that fails is journaled, then the round it proved necessary runs"       |
| `probe: "first"` on anything but `Checks` is refused before spending  | `plugins/plans/test/probe.test.ts` — "refuses `probe: \"first\"` on a Judge step…"                                    |
| A plan's steps run in edge order, not declaration order               | `plugins/plans/test/graph.test.ts` — "runs a diamond A → B, A → C, B/C → D in edge order…"                            |
| A predecessor that never passes holds its dependents                  | `plugins/plans/test/graph.test.ts` — "keeps a dependent step from running when a predecessor’s check never passes"    |
| An edge naming no step, or a cycle, is refused before anything runs   | `plugins/plans/test/graph.test.ts` — "refuses a graph whose edge names no step of the plan, and one that loops…"      |

## 5. HarnessMM-style probe: ask the guard first

Source: the owner's option A in the 2026-12-12 answers (HarnessMM / arXiv 2610.32813 in one line: plan once, guards are
cheap, the model only for something new). What we already had was a durable plan whose steps carry a machine-checkable
condition, checks as data, and `decide.ask` with jev under it; what was missing is that a step spends a round _before_ it
checks. Slice 1 closes exactly that, and nothing more.

| #   | Slice                                                                                                                                                                                                | Status                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| S1  | `plans`: probe before the round — `Step.probe: 'first'`, journaled `step:<key>:probe-<n>`, `via: 'probe'`, receipt kept, no turn and no `run` actions                                                | `✓` this change                                                                                    |
| S2  | `decide`: a rule layer before jev and the judge (exit code, stale receipt abstains), so a deterministic guard needs no HTTP and no model; LLM fallback off by default (`decide.rules.modelFallback`) | `◐` this change (exit code, stale abstain, undecided refusal; receipt currency + file exists left) |
| S3  | `plans`: graph edges — `Step.needs`, `DagLayers` validation, layers at `PlanDefinition.concurrency`                                                                                                  | `✓` this change                                                                                    |
| S4  | `workstream`: a plan row shows its phase and current step from `plans.get` (read-only, no new state)                                                                                                 | `OPEN`                                                                                             |
| S5  | a token meter for plans: per-step `roundTokens`/`decidedBy` from `usage.report` grouped by `run` (each round's turn run id), so a saving is read, not claimed                                        | `DONE` (§7.4 P5): `plans.get` steps carry both; a probe-held step journals `held-<n>`              |
| S6  | the PoC below, run before S2–S3 claim numbers                                                                                                                                                        | `DONE` 2026-12-20, §5.4: C passes, B misses the token bar                                          |

### 5.1 Slice 1 as built

`runStep` asks the step's `Checks` condition once, before round 1, when the step declares `probe: 'first'`
(`plugins/plans/src/step-runner.ts`, `probed`). A pass journals the probe, journals `step:<key>:round-1` as
`{ via: 'probe', actions: 0, turnRunId: null }`, journals the receipt and runs the step's `after` actions through the same
`proved` path a round uses, so `plans.get` reads the step as done exactly as before. A fail or an unavailable condition
falls through to the normal round (a probe never replaces work that is needed), and the failed probe stays in the journal
as evidence. Declared `run` actions do **not** run on a probe pass: the check is the proof that work happened, and
repeating it would double a side effect. A `probe: 'first'` anywhere but on a `Checks` step is refused by
`PlanRules.probeRefusalOf` with the reason. Off by default: absent, a step behaves as it always did.

### 5.2 Slice 3 as built

`Step.needs` names the steps a step waits for, and `PlanDefinition.concurrency` (default 1) says how many steps of one
layer may run at once. `PlanRules.graphRefusalOf` refuses an edge naming no step of the plan, a self-loop and a longer
cycle with `DagLayers` (shape first, then cycle), before a run exists; `PlanRules.layersOf` hands the engine its layers,
and a graph that does not partition (a run started outside `plans.start`, so never validated) falls back to declaration
order rather than silently dropping the steps of a cycle. The engine runs one layer at a time: a step starts only once
every step it needs has proved its own condition, a step whose check never passes parks on `plan.extend` and holds the
steps that need it, and a sibling that needs nothing of it can still finish inside the same layer. `plans.get` now
reads a parked step as `waiting` even while a sibling runs beside it, instead of calling it `done` because a later
step’s marker exists. Default `concurrency: 1` keeps every existing plan running one step at a time, in declaration
order.

### 5.3 The PoC measurement plan (the land-and-fix loop, 3 arms)

Flow: the loop we repeat all day — a red `checks.run` on a one-file change, the fix, the green re-run, then land. One
task, three arms, on a scratch home and a scratch workspace (golden rule 18), same model and same starting commit per arm.

| Arm                    | Setup                                                                                                                                                             | The measurement                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| A (today)              | a plain thread prompt: "make `node --run check` green", agent loop as it is                                                                                       | `usage.requests` rows for the thread: model calls, `inputTokens`, `cachedTokens`, cost |
| B (plan + probe-first) | `plans.start` with a `Checks` step (`checks: ['typecheck']`, `probe: 'first'`) then a `Checks` step (`checks: ['tests']`, `probe: 'first'`), work step in between | calls, tokens, cost, and the plan's journal (probes, rounds, receipts)                 |
| C (guard already true) | the same plan started on the tree where both checks already pass                                                                                                  | calls and tokens must be 0                                                             |

Per arm and repetition (n = 3, alternating order to dodge cache drift): model calls, `inputTokens`, `cachedTokens`, cost
from `usage.requests`; rounds, probes and receipts from `runs.get` activities. Success = the same checks green and the
same file diff.

Pass bar, written before running ("measure first"): **B ≤ 50 % of A's tokens/task at equal success**, and **C = 0 model
calls and 0 tokens**. If B misses 50 %, slice 1 is still right and the number goes here honestly; if C is not 0, slice 1
has a bug, not a tuning problem. Cost: ~6 short runs on a cheap model; the script and the numbers go under §5.3 when run.

What the PoC does **not** prove: per-tool-call decision reuse inside a turn (HarnessMM's G4, where its 88 % number comes
from). A plan-level probe saves _rounds_; it must never be read as "we are at HarnessMM".

### 5.4 PoC numbers

Run 2026-12-20 on a scratch home (`.tmp/guards/2026-12-19/p1-home`, its own port 7461, stopped after), cheapest model,
the fixture `.tmp/guards/2026-12-19/p1-fixture` (one-line bug in `src/cart.js`, `typecheck` + `tests` declared). Driver
`p1/arm.sh`, raw rows `p1/<arm><n>.usage.json` (thread `usage` totals). Every run ended green with the same one-line
diff; order alternated A/B/C.

| Run | Turns | Tokens  | Cached in | Cache write | Output | Cost (µ$) |
| --- | ----- | ------- | --------- | ----------- | ------ | --------- |
| A1  | 1     | 122,629 | 89,514    | 31,403      | 1,704  | 8,029     |
| A2  | 1     | 122,706 | 118,992   | 1,930       | 1,776  | 2,465     |
| A3  | 1     | 185,375 | 181,166   | 2,397       | 1,800  | 3,192     |
| B1  | 1     | 121,873 | 119,097   | 1,557       | 1,211  | 2,109     |
| B2  | 1     | 151,072 | 148,441   | 1,362       | 1,259  | 2,387     |
| B3  | 1     | 151,748 | 148,903   | 1,456       | 1,379  | 2,471     |
| C1  | 0     | 0       | 0         | 0           | 0      | 0         |
| C2  | 0     | 0       | 0         | 0           | 0      | 0         |
| C3  | 0     | 0       | 0         | 0           | 0      | 0         |

Verdict against the bar:

1. **C passes**: 0 model calls and 0 tokens in 3/3. A guard that is already true costs nothing.
2. **B misses the 50 % token bar**: mean 141,564 tokens against A's 143,570 (98.6 %). Cost is 2,322 µ$ against 4,562
   (51 %), but A1 paid a cold cache; against the warm A2–A3 (2,829) B is 82 %. Output is ~27 % smaller in B.
3. Why B saves so little here: the task is one turn in both arms. Probe-first saves _rounds_, and A never needed a second
   round on a one-line bug, so the only saving left is the shorter prompt. The bar needs a task where A loops (a red that
   takes two or more fixes); that is the next PoC, not a tuning of slice 1.

Found while running it:

1. The first C1 (before `l-guards-scoped-checks`) spent 3 rounds on a tree that was already green: a probe that ran the
   wrong scope read red. Fixed and queued; the C runs above are after the fix.
2. Cancelling a plan step's turn (`runs cancel <plan>-step-<id>-round-1-turn`) started round 2 instead of stopping, and
   `runs cancel <plan>` printed "cancelled running" while the plan kept running. Fixed in `l-guards-plan-cancel`: a
   round cancels its turn once the plan's cancel is recorded, and a round whose turn was cancelled parks the step.
3. A project's `approvals.mode: full-access` cannot loosen the installation default `ask` (the strictest layer wins), so
   an unattended plan step waits on an approval nobody answers. The scratch home sets it at installation scope. This
   is deliberate: `approvals.mode` is the one `stricter` merge (`packages/runtime/src/config.ts` `mergeConfig`, rule 4)
   so a cloned repository cannot lower the owner's approvals; every other scalar lets the project win. Left as is; a
   trusted-project opt-in is the owner's call.
4. `plans.start` drives the plan inline until it parks or settles and inserts the plan row only after, so `plans.get`
   and `plans.cancel` cannot find a plan whose first round is still running. Cancel it through `runs cancel <run>`.

#### PoC 2: a red that takes several fixes

Same scratch rules (own home, port 7461, serve stopped after), claude-code/haiku. The fixture (artifacts in
`.tmp/guards/2026-12-19/p2*`) has a `var` in two files, linted one file at a time, and 6 test cases whose expected values are sealed: each is
encrypted with a key derived from the actual results of the cases before it, and only the first failure prints. No
agent can see the whole answer up front, so it has to fix, rerun and fix again. Arm A is one `notre chat` ("make `node
--run check` green"); arm B is a 2-step plan (lint, then tests, each `Checks`, probe first, at most 4 rounds).

| Run | Result | Turns (rounds)      | Check runs in A | Tokens  | Output | Cost (µ$) |
| --- | ------ | ------------------- | --------------- | ------- | ------ | --------- |
| A1  | green  | 1                   | 8               | 340,364 | 5,165  | 10,784    |
| A2  | red    | 1                   | 2               | 125,631 | 2,361  | 3,056     |
| A3  | green  | 1                   | 5               | 232,248 | 4,498  | 5,704     |
| B1  | green  | 3 (lint 1, tests 2) | —               | 622,300 | 7,408  | 15,145    |
| B2  | green  | 2 (lint 1, tests 1) | —               | 535,213 | 5,906  | 9,864     |
| B3  | green  | 2 (lint 1, tests 1) | —               | 479,357 | 6,608  | 9,813     |

Verdict:

1. **A loops, as wanted**: 5 and 8 fix-and-rerun cycles inside one turn in the green runs, with no reads of git
   history or files outside the fixture.
2. **B is more reliable**: green 3/3 against A's 2/3. A2 stopped after 2 cycles to ask which money format was right
   (the global instructions say "ask, don't guess"), and nothing brought it back. In B1 the tests step's first round
   ended red too; the `Checks` condition read it and round 2 finished the job with no human.
3. **B misses the token bar, and is more expensive**: mean 545,623 tokens against A's 232,748 (234 %); cost 11,607 µ$
   against 6,515 (178 %). Against A's green runs only (286,306 tokens, 8,244 µ$) B is still 191 % and 141 %.
4. Why: probe-first saves a round only when a step is already green, and here neither step was. Each round is a fresh
   agent session that re-reads the repo and the prompt, and the agent still loops inside its turn, so B pays A's
   loop plus one session start per step and per extra round. The lint step is a whole session for a two-line fix.
5. What that means for the bar: a plan step does not make a red-to-green task cheaper; it buys "keeps going until the
   check passes" at the price of a session per round. The saving §5 claimed holds for guards that are already true
   (PoC 1, C: 0 tokens) and for re-checks, not for doing the work. Coarser steps (one `Checks` step on `check`
   instead of lint then tests) should cut the extra session; not measured.

Two earlier PoC 2 fixtures were thrown away: one let the agent fix everything in one pass (`p2-invalid-onepass`), and
one kept the green commit in the fixture's git history, which A1 read (`p2-invalid-peek`). A third had a source
constant contradicting a test, so the agent rightly stopped to ask (`p2-invalid-ambiguous`).

## 6. Compiled guards: a deterministic check for a prose objective

Source: owner ask, 2026-12-18 ("Merge all open PRs on the notrecode repo" is the objective; generate a deterministic
check once instead of an LLM round trip each time we re-check a condition decided long ago). Nothing in this plan did
it yet: a `Checks` step names the project's declared commands only (`plugins/project-checks/src/contracts.ts`
`CheckDefinition`), a goal's stop rule is prose, and anything else falls to `Judge` (`decide.ask`), which pays a model
turn on every round, wake and resume and can flip on identical evidence. §5's probe makes a guard cost zero turns, but
only for a guard that already exists as a declared check. This section is the missing half: turning the objective into
one.

### 6.1 The need, rephrased (what the council was shown)

1. A person states an arbitrary objective in prose; a model compiles it **once** into a check that only reads.
2. The check is re-evaluated many times (each round, on a schedule, on an event, on resume) with no model call, and
   answers `met | unmet | unknown` with the residual (what is still in the way), never a guess.
3. The model is asked again only when the check cannot decide, or when the objective or the reads it relies on change.

### 6.2 References (replicate-best)

| Reference                                  | What it does                                                                                                               | Verdict                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Kubernetes status conditions               | `True / False / Unknown` + `reason`, `observedGeneration` ties a verdict to the spec version it saw _(recall)_             | copy: tri-state, verdict pinned to the guard and objective revision                     |
| Argo Rollouts `AnalysisTemplate`           | a metric query + `successCondition` / `failureCondition`, an explicit inconclusive result, `interval` × `count` _(recall)_ | copy: read and assertion split, inconclusive as a first-class result                    |
| Prometheus alert rules                     | `absent()` for missing data, `for:` so a flip must hold N evaluations _(recall)_                                           | copy: missing data is unknown; a trigger acts on a flip only after two stable reads     |
| GitHub required status checks              | merge is gated on named, deterministic checks, re-run on each push, never on a reviewer's prose _(recall)_                 | copy: a guard is a named, re-runnable gate with its receipt                             |
| Temporal `condition(fn)`                   | a durable wait on a deterministic predicate over workflow state, replay-safe _(recall)_                                    | adapt: our runs already wait on events; the predicate here reads operations, not memory |
| Bazel / Nx affected                        | re-evaluate only when the inputs a result depends on changed _(recall)_                                                    | adapt: a verdict is cached by its reads' inputs and their `maxAge`, not re-run blindly  |
| CEL (Kubernetes ValidatingAdmissionPolicy) | typed, terminating, cost-bounded expressions _(recall)_                                                                    | keep as the fallback language (O2) if the clause language fails the §6.6 falsifier      |
| XState guards                              | pure predicates on transitions                                                                                             | reject as the check itself (O4); the plan run already owns the lifecycle                |
| AWS Config / dbt tests (Flash, round 1)    | versioned assertion suites, evaluated per resource, "not applicable" as a result _(recall)_                                | copy: per-item evaluation, the residual is the failing items                            |

### 6.3 Options and the council

Council 2026-12-18, two rounds through the official CLIs (`ask-rephrased` round 1 neutral, round 2 on the default
below): Claude Opus 5.5, GPT 6.3 Astra (medium), DeepSeek 4.1 Flash. Answers stay outside the repository.

| Option                                                                                                   | Opus | Astra | Flash | Status                                              |
| -------------------------------------------------------------------------------------------------------- | ---- | ----- | ----- | --------------------------------------------------- |
| O1 read plan (bounded read-only operation calls) + the triggers' `where` clauses, extended, run per item | 8    | 9     | 8     | `CANDIDATE` (the default)                           |
| O2 read plan + CEL expressions (a new dependency)                                                        | 6    | 7     | 7     | `CANDIDATE` only if O1 fails the §6.6 kill line     |
| O3 a read-only codemode program (only query operations handed in) returning `{ status, residual }`       | 5    | 7     | 6/8   | hand-written or person-approved escape hatch only   |
| O4 a generated XState machine per objective                                                              | 2    | 3     | 3     | `REJECTED`: an objective is a state, not a process  |
| O5 a fixed operation sequence whose output goes to the judge every time                                  | 3    | 2     | 2     | `REJECTED`: re-pays the model; kept as the baseline |
| The default (§6.4), round 2                                                                              | 8    | 8     | 8     | round 2 findings folded in below                    |

Round 1 was unanimous on a typed read plan plus a side-effect-free assertion, a tri-state verdict pinned to the
objective's version, and (Opus, Astra) returning the residual instead of a boolean. Flash added the shadow run beside
the judge and the evidence-hash memo; round 2 then narrowed both (below).

### 6.4 The design (`CANDIDATE`, owner to decide)

| #   | Item                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Status                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| G1  | A **guard** is data: `{ objective, objectiveHash, reads: [{ as, op, input, maxAge }], scope, satisfies: all \| none \| any \| count <cmp> n, clauses, revision }`. `reads` may name **query** operations only (`operations.list` kind), refused at compile otherwise; no shell `command` read in v1.                                                                                                                                                                                       | CANDIDATE                                                                |
| G2  | The clause language is the triggers' `WhereClause` (`plugins/triggers/src/contracts.ts`), moved to a shared contract and extended with `lt / gt / before / olderThan` and `each(path, clauses)` / `count(path)`; one predicate language, not two (golden rule 15).                                                                                                                                                                                                                         | DECIDED (a), provisional                                                 |
| G3  | Three-valued evaluation: a missing path, a truncated page or a capped read is `unknown`, never `false`. A confirmed violation still proves `unmet` under `all` even when another read is incomplete. Reads must say whether they are complete (29 of 112 plugin contracts carry a cursor or truncation marker today).                                                                                                                                                                      | CANDIDATE                                                                |
| G4  | The verdict is `{ status, residual, unresolved, evidenceHash, evaluatedAt }`; `olderThan` uses the recorded `evaluatedAt`, so the same evidence always gives the same verdict. `residual` (the open PRs left) is what the working agent gets as its next round's list.                                                                                                                                                                                                                     | CANDIDATE                                                                |
| G5  | One owner, a `guards` plugin: `guards.compile` (mutation, one model turn, only when asked), `guards.eval` (query, no model), `guards.get/list`, `guards.revise`. Consumers by contribution: a plan step `condition: { _tag: 'Guard', guardId }` with `probe: 'first'` (§5); a goal's probe before each round and its stop when `met`; a trigger source `guard` firing on a flip after two stable reads; a `decide` rule that answers from a guard verdict before Jev or the judge (§5 S2). | CANDIDATE                                                                |
| G6  | Review renders the clauses **deterministically** in plain words (not a second model's back-translation, which shares the first's misreading), with today's live residual, per-clause hit counts, two items that just pass and one boundary item that flips the verdict.                                                                                                                                                                                                                    | DONE (P3)                                                                |
| G7  | Trust comes from counterexample coverage, not an agreement count: compile emits positive, negative, empty and incomplete fixtures, and the guard is trusted when it decides all of them right. Until then it runs in shadow beside `decide.ask`, journaling disagreements.                                                                                                                                                                                                                 | DONE: fixture trust (P3); shadow beside decide.ask (P5)                  |
| G8  | `unknown` stays `unknown` for deterministic consumers (a plan step parks, a goal keeps going, a trigger waits). Asking the judge is explicit, and its answer is memoized by `evidenceHash + guard revision + objective hash + evaluator version`.                                                                                                                                                                                                                                          | DONE (P5): memo per evidenceHash, revision, evaluator, question          |
| G9  | Staleness: a guard revision is immutable and keyed by objective hash, the read operations' schema versions, the evaluator version and the compiler model. A changed key or K judge disagreements raise a **revision proposal** a person approves; an approved guard is never regenerated silently.                                                                                                                                                                                         | PARTIAL (P5): 3 disagreements or contract drift propose; enum drift only |
| G10 | O3 codemode guards exist only when a person wrote or approved them, run with query operations only, and carry the same verdict shape.                                                                                                                                                                                                                                                                                                                                                      | CANDIDATE                                                                |

Gap the example needs: "merge all open PRs on the notrecode repo" reads a repository's open pull requests, and only the
thread-scoped `thread.pullRequest.list` exists. A `github.pulls.list` query (in `workstream-github` or its own plugin)
comes before that guard compiles; the guard is then `reads: [{ as: 'prs', op: 'github.pulls.list', input: { repo, state:
'open' } }]`, `scope: prs.items`, `satisfies: none`, residual = the PRs still open.

### 6.5 Slices

| #   | Slice                                                                                                              | Status                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| C0  | The falsifier (§6.6), run before any code                                                                          | `DONE`: failed twice, §6.7 and §6.9                                                                                    |
| C1  | Shared clause contract (G2) with the comparisons and quantifiers, the triggers migrated onto it in the same change | `DONE`: `packages/kernel/src/clause.ts`                                                                                |
| C2  | `guards` plugin: data, `eval` with tri-state and residual (G1, G3, G4), hand-written guards only, no model         | `DONE`: `plugins/guards`                                                                                               |
| C3  | `guards.compile` with fixtures and the deterministic review rendering (G6, G7)                                     | `DONE`: `guards.review`, compile hygiene, `guards.compile` with fixture trust (P3)                                     |
| C4  | Consumers: plan `Guard` condition with probe, goal probe and stop, trigger source, `decide` rule (G5)              | `DONE`: goal `Guard` done condition; plan step `Guard` with probe, `guard` trigger source, `decide.ask` `guardId` (P4) |
| C5  | Shadow, memo and revision proposals (G7–G9), and the S5 token meter reading what a guard saved                     | `DONE` (§7.4 P5): shadow, memo, proposals and the S5 meter                                                             |

### 6.6 Riskiest assumption and its falsifier

The assumption all three seats named: **most real prose objectives fit read plan + clauses + `each`/`count`** without
being silently weakened. Falsifier, before C1: take 30 objectives from owner asks and goals history, compile each to
O1 by hand-prompted model, label adversarial snapshots (boundary items, truncated reads), and time the review.
Kill line, written before running: fewer than 24 of 30 compile faithfully, a median review over 60 s, or **any** guard
that declares `met` falsely. Then O2 (CEL) replaces the extended clauses as G2, and the rest of §6.4 stands.

### 6.7 C0 results (2026-12-18)

30 objectives taken from asks, goals, plans and skills, compiled in one turn of Claude Opus 5.5 that could read the
repository and the 432 query contracts. Every guard was graded against its operation's output contract. Guards 4 and 6
were also run through a scratch tri-state evaluator, with met, boundary and truncated snapshots.

| Outcome       | n   | What                                                                                                                                                                                                                    |
| ------------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Faithful      | 11  | Disk headroom, quota left, budgets, leftovers, health, pending reviews, toolchain floors, heavy processes, landed-not-closed asks and others                                                                            |
| Weakened      | 7   | A page of 200 rows standing in for "every"; `updatedAt` standing in for "last event" or "became ready"; a file-name glob standing in for "has panel code"; "has a linked thread" standing in for "a thread works on it" |
| No operation  | 6   | Open PRs on a repository; the checks each landing ran; a thread's 22 named revisions; main-check runs; unused exports (knip); per-test-file gate durations                                                              |
| Inexpressible | 5   | Median of 10 gate times; one read per installed plugin; fleet targets joined with host versions; subagents joined with their parent's archive time; a trigger's cron period compared with its last fire                 |
| **False met** | 1   | "No queue entry of mine is red" compiled as `status in [queued, running, refused]`. `landing.queue` also has `host-failed`, and the evaluator answers `met` for a host-failed entry. The compiler counted it faithful   |

**Kill line tripped on both counts:** 11 faithful, below the 24 needed, and 1 false met, where 0 were allowed. Review
time was not measured. By the rule written before the run, O2 (CEL) replaces G2.

The numbers also show what CEL does not fix:

- CEL recovers at most the aggregation and arithmetic cases, 2–3 of 5.
- The fan-out and the joins need reads that depend on other reads.
- The 6 no-operation cases and most weakened ones need data that no read returns.
- The false met was a misreading the grammar could have expressed correctly.

So CEL lifts O1 to about 14 of 30 at best. The gap is in the reads (§6.8), not in the expression language.

### 6.8 Escape hatch: does a guard need code or a fetch? (council, 2026-12-18)

The owner's pushback, rephrased for the seats: most checks are one-off ("is there an open PR on this repo" had no
operation). If every new fact needs a typed operation first, guards have a gap each time. Should guards get an escape
hatch, which one, and when?

How the reference systems handle it:

- GitHub Actions: a `run:` step writes outputs; `if:` tests them.
- Argo Rollouts: `web` and `job` providers, then `successCondition`.
- Argo Workflows: a script step's outputs, then `when`.
- Temporal: activities do the I/O; `condition(fn)` stays pure.
- Zapier and n8n: Code and HTTP steps, then a Filter.
- XState: actors fill the context; named guards stay pure.

Every one of them puts the hatch in the **data-producing step** and keeps the predicate pure. The one exception is
Kubernetes admission webhooks, and Kubernetes added CEL to move away from them.

The seats were Claude Opus 5.5, GPT 6.3 Astra (medium) and DeepSeek 4.1 Flash, scoring 7, 9 and 7 (median 7). Their
ranking was unanimous except for Flash's position for E3.

| Option                                                                                     | Verdict                                                                                                                      |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| E2 fetch read: an allowlisted CLI read (`gh … --json`) or HTTP GET as a read source        | `ADOPT NOW`. It replaces "no shell `command` read in v1" in G1                                                               |
| E5 promote a fetch read used repeatedly (3+ guards, or over a week) into a typed operation | `ADOPT`, as E2's graduation path                                                                                             |
| E1 judge fallback while a read is missing                                                  | `KEEP` as the fallback, with each fallback counted                                                                           |
| E3 sandboxed TS predicate                                                                  | `DEFER` until more than 5–10% of the next 50–100 objectives remain inexpressible after E2 and the read additions. G10 stands |
| E4 XState machine per objective                                                            | `REJECTED` again: an objective is a predicate over state, not a process                                                      |

Trust model for E2:

- The person approves the exact command or URL once, shown as a diff, and it is pinned. Any change needs approval again.
- It runs with read-only credentials, network access only to the declared host, a timeout and an output-size cap, and
  no shell interpolation of data.
- The output schema is sampled and pinned at compile time. A failure, schema drift or truncated output gives
  `unknown`, never `met`.

Findings still open (Opus and Astra):

- Dependent reads (`forEach` over another read's rows) for the fan-out and the joins.
- Reads that declare whether they are complete, so a page of rows gives `unknown`.
- An **enum-exhaustiveness check** at compile time: a clause on an enum field must place every value in the contract
  on the met side or the unmet side. This would have caught `host-failed`. No escape hatch fixes a misread intent.

### 6.9 C0 re-run with the §6.8 read additions (2026-12-18)

The owner approved, as an experiment, keeping O1 and adding the four §6.8 items before deciding G2:

- the E2 fetch read: `gh`, `jj` or `git` with pinned args, or an HTTP GET, returning raw JSON with no `--jq` or template;
- dependent reads: `forEach` over an earlier read's rows, with `$row.<path>` inputs;
- a required completeness declaration on every list read: `always`, a flag, a cursor, a count against a total, or below a limit;
- a required `enumCoverage` that sorts every contract value of an enum field into violating or fine.

Setup: the same 30 objectives, a fresh compile by one Claude Opus 5.5 turn that did not see the first run's output, and
the same grading against the contracts. A scratch evaluator ran 22 adversarial snapshots on guards 4, 8, 10, 12, 15
and 22: boundary items, a truncated page, a capped list, a failed read and a failed dependent call. Every one gave the
expected verdict.

| Outcome         | C0 (O1) | Re-run (O1 + §6.8) | What moved                                                                                                                                                                                                                                                                              |
| --------------- | ------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Faithful        | 11      | 11                 | Gained conformance of every plugin (dependent read), unread inbox (cursor) and questions waiting on the owner (escalation time). Gained guard 4 (no longer a false met). Lost Mistral freshness, budgets, leftovers and health: the second compile labelled them weakened more strictly |
| Weakened        | 7       | 14                 | Open PRs (`gh pr list` fetch; a PR closed without merging also passes), the checks of each landing and per-file gate times (integration-queue receipts only), the 22 revisions (ids still a placeholder), and subagents of archived parents                                             |
| No operation    | 6       | 2                  | Left: main-check runs on main (a fleet script with no record any read reaches), and knip unused exports (no allowlisted fetch runs knip)                                                                                                                                                |
| Inexpressible   | 5       | 3                  | Left: median of 10 gate times (aggregation), fleet versions compared with this host's (field against field across reads), cron period against last fire (duration from data)                                                                                                            |
| **False met**   | 1       | **0**              | Guard 4 now covers all 7 `landing.queue` statuses (`held` and `host-failed` are violating). The enum check refuses the C0 guard 4 ("status: no enum coverage")                                                                                                                          |
| Guards compiled | 19      | 25                 |                                                                                                                                                                                                                                                                                         |

**The kill line still trips**: 11 faithful, below the 24 needed. False mets are now 0, so the trip comes from the faithful count
alone. Review time was again not measured. Per the owner's instruction, this run stops here, and G2 goes back to the owner.

What the numbers say:

1. The read additions turned the "no data" cases into guards (6 no-operation and 5 inexpressible became 2 and 3). Most of
   those guards are weakened, though, not faithful. A fetch or a dependent read reaches data that answers a narrower
   question than the prose asks.
2. The enum check and declared completeness did the safety work: 0 false met, and every capped or failed read gave
   `unknown` in the probes.
3. A faithful score of 24 of 30 looks out of reach for any predicate language over today's reads. The weakened cases are
   mostly a missing field (when an item became ready, the last event of a run, a PR's merge state), not missing syntax.
   CEL would add the median and possibly the cron period: 13–14 of 30.
4. Two compile-hygiene faults that a checker must refuse: clause paths inside `scope`/`each`/`count` were written without
   the `item.` prefix (normalized mechanically for the probes), and two guards kept placeholders (`<REV_1>`,
   `<OWNER_DISCORD_CHANNEL_ID>`) that the objective never supplied.

Options for the owner (G2), from the data:

- **a.** Lower the bar to "0 false met, and every weakening named in plain words", and ship O1 with the §6.8 reads,
  because a weakened guard flagged as weakened is still a useful probe.
- **b.** Keep the 24-of-30 bar and switch to CEL as the rule says, knowing it reaches about 13–14.
- **c.** Keep the bar, and first add the missing fields (ready-since, last-event time, PR merge state) to their
  operations (E5), then run C0 a third time.

G2 went to option (a) on 2026-12-19 (the orchestrator, so the §6 slices are not blocked; recorded in the owner's morning
report, who may overturn it): the bar is 0 false `met`, and every weakening a compiled guard makes is named in plain
words to the person who approves it. O1 stays, with the §6.8 reads. Scratch evidence of the runs above is in
`/tmp/guards-c0/rerun` (`prompt.md`, `compile.out`, `guards.json`, `eval2.mjs`, `probe.mjs`) and is not versioned.

### 6.10 Toward near-certain guards (2026-12-19)

The owner kept G2 (a) and added: "we rly should have a 99% reliable guard". Here, reliable means that a `met` verdict is
true. A guard may say `unknown` as often as it must, but it must never give a false `met`. Every place where a guard can
still be wrong is listed below, with its fix and status. The rule for each fix is the same: when the program cannot
prove something, the verdict becomes `unknown`.

| #   | Weak spot                                                                                                           | Fix                                                                                                                                                                                                                                                                                                            | Status                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| W1  | An enum value the clauses never name (C0 guard 4: `host-failed`)                                                    | R1 `enumCoverage`. When a clause reads a field that the read's output JSON Schema closes to an enum, `enumCoverage` must sort every value exactly once, as fine or violating. Missing coverage, a value sorted twice or not at all, or a value the enum lacks is refused at create                             | DONE (R1)                                                                               |
| W2  | The operation gains an enum value after the guard was written                                                       | R1: the same check runs again at every `guards.eval` against the contract as it is now. Drift gives `unknown`, with "does not sort `<value>`"                                                                                                                                                                  | DONE (R1)                                                                               |
| W3  | The clauses accept an item that the coverage calls violating (a clause that forgot a value)                         | R1: for each accepted item, any value under a coverage path that is sorted violating gives `unknown` (a contradiction), never `met`. The reverse case, a fine value the clauses reject, gives a false `unmet`. That is the safe direction, and it is left as is                                                | DONE (R1)                                                                               |
| W4  | A field the contract leaves open (`Schema.Json`, a free string, a field only some union members declare)            | No enum is found, so no coverage is required, and the guard relies on the clause alone. Fixes: tighten the operation's output contract (E5), and have the review rendering (P3, G6) name every clause over an open field                                                                                       | PARTIAL (P3a: `guards.review` names every one; E5 open)                                 |
| W5  | A list read that silently stops (a cap, a limit, a page with no cursor)                                             | R2: every read that a scope, `each` or `count` reads must declare its completeness: `always`, a flag, a cursor, a count against a total, or below a limit. A read with no declaration is refused, and an incomplete read gives `unknown`                                                                       | DONE (R2)                                                                               |
| W6  | Old evidence: a cached read, or an old check receipt                                                                | P6 `maxAge` on reads. The R3 checks read takes the receipt's time and revision, so a stale receipt or one for another revision gives `unknown`                                                                                                                                                                 | DONE (R3, P6)                                                                           |
| W7  | Facts that no operation records (main-check runs, knip, `gh` state)                                                 | R4, the E2 command read. The command is pinned (argv only, no shell), approved once by a person through an owner-only `guards.approve`, run with a timeout and an output cap, and its output is decoded as JSON. An unapproved or changed command, a failure, truncation or undecodable output gives `unknown` | DONE (R4)                                                                               |
| W8  | A command read cannot be sandboxed on macOS: read-only credentials and network limited to one host are not enforced | The command is limited to an allowlist of read-only subcommands, and a person must approve the exact argv. Kernel-level isolation is not built                                                                                                                                                                 | NAMED, not fixed                                                                        |
| W9  | The guard answers a narrower question than the objective (the 14 "weakened" of §6.9)                                | A program cannot prove this. P3 compile names every weakening in plain words, P1 measures how often the judge agrees, and P5 shadows `decide.ask` and logs disagreements                                                                                                                                       | PARTIAL: compile names weakenings (P3); shadow counts judge disagreements (P5); P1 open |
| W10 | Compile hygiene: a clause path without `item.`, a placeholder like `<REV_1>`                                        | P3: the compile checker refuses both before the guard is shown for review                                                                                                                                                                                                                                      | DONE (P3a)                                                                              |
| W11 | The read operation itself is wrong (a bug, or a stale cache upstream)                                               | Out of the guard's reach. The guard is only as true as its reads                                                                                                                                                                                                                                               | NAMED, not fixed                                                                        |
| W12 | `olderThan` measures from this host's clock                                                                         | Clock skew against the source's timestamps can shift a boundary by the skew. A margin is left to the person writing the guard                                                                                                                                                                                  | NAMED, not fixed                                                                        |

## 7. A goal's done-when (2026-12-19)

Decision 7 in §1. The loop stays the goals plugin's light loop (the `goal-<id>` trigger, its dedupe, stall, cap and
budget); what changes is the stop rule: a goal with `doneWhen` asks its conditions before it spends a round.

### 7.1 Semantics

1. Probe order: each `Checks` condition reads `checks.done` first; a current receipt covering the named checks is `met`
   at no cost. Otherwise `checks.run`, and when every red required check is `timed-out` or `error` (or `failed`, with
   `goals.retryFailedChecks`), only those rerun, up to `goals.checkRetries` (default 1, max 3). A check that passes on
   rerun is reported as flaky in the evidence.
2. A `Judge` condition is asked only when every check passed. The engine builds its evidence (objective, receipt summary,
   the agent's latest message), never the agent; the answer is memoised on criteria + evidence + model, so an unchanged
   round asks no second time. A judge that cannot answer (no decide plugin, refusal, 90 s timeout) is `unknown`.
3. Tri-state: any `unmet` is unmet, else any `unknown` is unknown, else met. An infrastructure failure is never success.
4. `met` completes the goal with the probe as evidence, even on the last round. Otherwise the round prompt carries
   "Still failing: …" or "Could not be checked: …".
5. `goals_complete` from an agent is refused while the probe is not `met`; the refused round counts as idle, so an agent
   that only claims stalls after `stallRounds`. A person's `complete` is never probed.
6. Storage: migration `002-goal-done-when` adds nullable `done_when`, `node`, `verdict`, `judge_memo`, `claim_round`
   columns; a row written before it decodes as a goal without conditions (`store-migration.test.ts`).

### 7.2 Reliability suite

`plugins/goals/test/done-when.test.ts` runs the real kernel on a scratch home with a scripted model and real `sh` checks,
counting model and judge calls per scenario:

| Scenario                       | Asserted                                             |
| ------------------------------ | ---------------------------------------------------- |
| Already met at creation        | 0 model calls, complete                              |
| Turns green after a round      | 2 rounds; the prompt names the failing check         |
| Never green, `maxRounds: 3`    | blocked `round-limit` after exactly 3 calls          |
| A check times out once         | retried, 0 calls, evidence says flaky                |
| `checkRetries: 0`              | the same timeout costs a round                       |
| A real failure                 | not retried; retried only with `retryFailedChecks`   |
| An agent that only claims done | 3 refusals, paused stalled, never complete           |
| A claim once the checks pass   | completes                                            |
| Unchanged evidence             | the judge is asked once per distinct evidence (memo) |
| A failing check                | the judge is never asked                             |
| No checks plugin               | `unknown`, the claim is refused                      |

### 7.3 Slices

| Slice                                                                                                                      | Status                          |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| 1. `doneWhen` / `node` / verdict on the goal, probe-first, refusal, suite (§7.2)                                           | landed (`Work-Item: fa36qjta`)  |
| 2. §6 compiled guards C1, C2, C4 under G2 (a): shared clause contract, guards plugin, a `Guard` done condition             | landed (`Work-Item: fa36qjta`)  |
| 3. Judge agreement report on labelled fixtures (non-gating) and the §5.3 PoC numbers                                       | `DECIDED` 3s3d7w8b (§7.4 P1)    |
| 4. Durable steps, `Approval` and `Event` conditions through the plan run; one decide function shared with the plans engine | landed (`Work-Item: fa36qjta`)  |
| Tamper guard (an agent editing the checks it is judged by)                                                                 | DEFERRED ([31](31-deferred.md)) |

Resume here: owner 3s3d7w8b via 1793c9c6 approved slice 3 on 2026-12-31. The non-gating measurements
below supersede the preliminary shared prompt. Batch verification is pending. No default changes.

**Judge agreement (2026-12-31).** Eight independent ephemeral Codex CLI turns used
`judgeSystem`, `judgePrompt` and `readVerdict` from the production judge. The CLI included repository instructions.
The scorer in `verification/bench/judge-agreement/report.ts` found 6/8 agreement, no missing answers and no
false positives. Both false negatives (a and h) showed a passing cart run without saying when the cart was edited.
The criterion required a pass after the latest edit. Clarify that boundary before drawing conclusions about other
transcripts. This sample covers one model and bypasses the surrounding `decide.ask` operation.

**§5.3 scratch replication (2026-12-31).** Same source tree as 7ae9418e, fresh homes, ABC/BCA/CAB.
All nine finished green with the same cart line. A and B changed addition to multiplication. C began fixed.
Each repetition of an arm gave the same counts. Cost uses catalog rates in microdollars, estimated from CLI usage.

| Arm | CLI turns | Input | Cached | Output | Estimated µ$ | Rounds | Probes | Check receipts | Plan receipts |
| --- | --------- | ----- | ------ | ------ | ------------ | ------ | ------ | -------------- | ------------- |
| A   | 1         | 14917 | 9344   | 18     | 49042        | 1      | 0      | 2              | 0             |
| B   | 1         | 14916 | 9344   | 18     | 49034        | 2      | 2      | 3              | 2             |
| C   | 0         | 0     | 0      | 0      | 0            | 2      | 2      | 2              | 2             |

B missed the 50% bar at 14,934 / 14,935 tokens (99.99%). C met the zero-call and zero-token bar three times.
The scratch runtime recorded `usage.requests`, `checks.run` receipts and plan activities. Only one test host ran
the JavaScript type contract and cart examples. The type contract checked runtime types. A bounded CLI adapter
supplied the failing example and accepted only the exact corrected line. This isolates probe behaviour but leaves
normal agent-loop discovery, tool costs and static compilation unmeasured. The combined table and raw records
are under `.tmp/judge-agreement/2026-12-31/` in `combined.md`, `independent/`, `arms/` and `fleet.json`.

### 7.4 Proposals (2026-12-19, not built)

Each row is `CANDIDATE`: an assistant proposal, not a decision, until the owner approves it.

| #   | Proposal                                                                                                                                                           | From       | Status                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------- |
| P1  | Slice 3: the non-gating judge report found false negatives on fixtures a and h. The three-arm scratch probe left the full production loop unmeasured.              | §5.3, §7.3 | `OPEN` 25f62ca7. Do not rely on `Judge` until both errors are fixed and the full production loop is measured. |
| P2  | Slice 4: durable steps, `Approval` and `Event` conditions through the plan run, one decide function shared with the plans engine                                   | §7.3       | `DONE`: waits start a plan (`goal.planId`), no round while only waits are left; `ConditionProbes` shared      |
| P3  | C3: `guards.compile`, a sentence to a guard, with fixtures and the deterministic review rendering (G6, G7)                                                         | §6.5       | `DONE`                                                                                                        |
| P4  | C4 rest: a plan step's `Guard` condition with probe, a guard as a trigger source, a guard as a `decide` rule (G5)                                                  | §6.5       | `DONE`                                                                                                        |
| P5  | C5: shadow evaluation, memo and revision proposals (G7–G9), and the S5 token meter reading what a guard saved                                                      | §6.5       | `DONE`: shadow, memo, proposals, S5 meter (usage rows carry their run id)                                     |
| P6  | The §6.8 read additions guards do not have yet: E2 fetch reads (gh/jj/git in R4; HTTP GET not built), dependent reads, `maxAge` on a read, a count for `satisfies` | §6.8       | `DONE` but the HTTP GET fetch read                                                                            |
| P7  | Recorded CLI evidence for the `notre guards …` verbs; the features surfaces cap (130) is full, so this needs a surface freed or the cap reviewed                   | §6.5       | `DONE`: `guards-{list,get,eval,review}.txt` recorded; recordings cover the cli surface, so the cap stays 130  |

### 7.5 Self-heal: a judge's second opinion when a condition fails (2026-12-20)

Owner idea, 2026-12-20: a cheap judge is asked only when a programmatic condition fails or is in doubt. It checks
whether the work was actually fine and the condition was wrong, then repairs: it proposes a corrected condition or marks
the condition suspect for review. The programmatic conditions stay the primary path. The judge only helps the goal heal
itself.

1. Opt-in per goal: `goals.create { selfHeal: { model? } }`. Without it, nothing changes and no judge is asked.
2. When: after a probe whose verdict is not `met` and that is not only waiting. Each `Guard` condition the guard does not
   find `met` (`unmet` or `unknown`) gets one question to the judge. The evidence is the objective, the guard's residual
   or unresolved reads, and the agent's latest message.
3. Memo: the question goes through `guards.consult`, so the same question at the same evidence is answered from the
   guard's journal at no cost. Every new answer is journaled with `guards.observe`.
4. Repair: `guards.observe` counts the judge's disagreements with the guard. At three, `guards.review` proposes a
   revision (G9), and a person makes it. That is the "corrected condition" path, already built in P5.
5. Never a silent flip: the verdict stays the guard's. A judge that says done while the guard says unmet journals a
   goal event `second-opinion` that names the guard, its residual, the judge's reason and `notre guards review <id>`.
   The owner hears of it when S3 pauses the goal for review: the stop notice is the one goals already send. An agreeing judge journals a `second-opinion` event too, so every judge call has a line.
6. Cost: at most one judge call per failing guard per distinct evidence. A round that changes the agent's message
   changes the evidence, so it can cost one call per round per failing guard. A red `Checks` keeps its last answer on
   the goal (`opinion_memo`), so the same red beside the same message is asked once.
7. Disputes: a probe where the judge calls the work done beside a failing condition counts one; a stored answer that
   still stands counts too, and any other probe resets it. At `selfHeal.reviewAfter` in a row (default 2) the goal
   pauses with reason `disputed`, names each condition's review command and notifies its owner; resuming resets it.
8. Judge completes (S4, owner decision 2026-12-20): with `selfHeal.complete` on, a probe where the judge calls the work
   done beside every failing guard and red checks completes the goal. The evidence names each condition, its finding
   and the judge's reason. It never overrules a `Judge`, `Approval` or `Event` condition: with one left, the goal
   pauses as in 7 instead.

| Slice                                                                                                                               | Status            |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| S1. `selfHeal` on create, the second opinion on `Guard` conditions, the `second-opinion` event                                      | `DONE` 2026-12-20 |
| S2. `selfHeal` on `goals.update`; a second opinion on a red `Checks` (the check's own output as the evidence)                       | `DONE` 2026-12-20 |
| S3. Pause for review (and notify the owner) after N disagreements, not spend rounds against a condition the judge calls wrong       | `DONE` 2026-12-20 |
| S4. An opt-in `accept` mode: the judge's pass completes the goal, with the guard's residual and the reason recorded as the evidence | `DONE` 2026-12-20 |

### 7.6 Where else a cheap judge pays: decision callbacks, ranked (2026-12-20)

The primitive already exists: `decide.ask`, reached by id through `DecisionAdvice` (no caller depends on the judge
plugin), each caller listed by `DecisionCallers.declare` in Settings › Decide, with `jev` as the cheap classifier that adds
a verdict cache and an audit ledger. Guards add the memo per question and evidence, plus the disagreement count
(`guards.consult` and `guards.observe`). Ten callers are declared today. Most are off by default: backlog `readiness`,
delegation `handback`, integration-queue `flake`, memory `supersede`, self-improve `signal`, watchtower
`weak-detection`, goals `stall` and `selfHeal`, notification-routing `urgency`, tools `risk`, and plans `judge-step`.
Owner decisions: notification-routing `urgency` stays off (2026-12-20); delegation `handback` is off by default since
2026-12-26 (question da40708b), after being on since 2026-12-20: a subagent is started again only when it stopped
without an answer, which asks no judge.

Rule for every new caller: the judge only advises. It may demote, label or suggest, and it never takes an irreversible
step on a pass. The one owner-approved exception is a goal's `selfHeal.complete` (7.5 point 8), opt-in per goal. A
caller whose wrong pass destroys something may only use the judge as a veto.

| #   | Place                                               | Decision                                                       | Evidence                                                          | Cost                              | Wrong call costs                                                                   | Status                                    |
| --- | --------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------- |
| 1   | integration-queue: a refused fleet land             | Did the change cause the red, or is it unrelated?              | The refusal note, the failed gate's log tail, the change's files  | 1 call per refusal                | "unrelated" on a real red: one wasted requeue; the gate still blocks it            | `DONE`: `refusalAdvice`, advisory note    |
| 2   | agent-mail: mail received by an agent               | Does this mail need an answer or an action, or is it FYI?      | The mail body, its sender, whether it is a reply                  | 1 call per mail                   | An ask read as FYI waits until the next turn; it is posted unread, never dropped   | `DONE`: `wakeAdvice`, FYI posts unwoken   |
| 3   | delegation: a child's turn on wake or completion    | Is the child done, or did it hand the task back?               | The child's last answer                                           | 1 call per unclear answer         | A done child resumed once: one turn. Measured: 2 of 92 restarts right (`hb7stp4r`) | built (`handback`), off by default        |
| 4   | delegation/runs: a child run that failed            | Is the failure transient (rate limit, network, host lost)?     | The run's reason and last error, the host's state                 | 1 call per failed child           | A permanent failure restarted once (cap 1); a transient one waits for a person     | candidate                                 |
| 5   | questions: an open question whose answer went stale | Was the question answered, or made moot, by what followed?     | The question, the thread's messages since                         | 1 call per stale question         | A live question closed: the asker asks again                                       | another child builds it on `decide.ask`   |
| 6   | notification-routing: route a notice                | Is it urgent for this person now?                              | The notice, the person's rules                                    | 1 call per notice                 | A late notice, or an extra one                                                     | built (`urgency`), off by default         |
| 7   | leftovers: removing a branch or workspace           | Is the branch superseded (its work on main or in a successor)? | The branch's diff against main, its successors, its last activity | 1 call per candidate              | Lost work if it could approve, so the judge is a veto only: a fail keeps the item  | candidate, veto only                      |
| 8   | notreui: an agent calls `notreui.suggest`           | Which kinds of component suit the data it describes?           | The agent's one-sentence description, at most 500 characters      | 5 calls per ask, none per message | A needless or missing suggestion; the agent still chooses                          | `DONE`: `componentAdvice`, off by default |

Gaps in the primitive, as slices:

1. A memo outside guards: the judge turn caches nothing unless `jev` is on, so callers 1, 2 and 4 hash their question
   (as goals and the decide guard rule do) and skip a repeat at the same evidence.
2. Agreement over time: only guards count disagreements. A caller whose verdicts are later confirmed or refuted, such as
   a requeued land that goes green or red, should feed that back, so a judge that is often wrong for one caller shows in
   `decide.callers`.
3. P1 measures judge agreement on labelled fixtures. Its report is the bar a caller must clear before its default turns
   to `decide`.
