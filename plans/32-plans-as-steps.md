# 32 — Plans as steps with win conditions

Status: `DECIDED` 2026-11-28 for rows 1–5 in §1 (the user answered the open decisions of
`.tmp/plans/goals-as-steps.md` (an unversioned working note)) and 2026-12-12 for row 6. The feature itself is
`◐` in [VISION.md](../VISION.md) §8.7: the data, the operations and the step engine are built (§3.1); the step budget
(B8) and the web/TUI surfaces stay open.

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

Rows that stay open or candidate:

| Item                                                                        | Status    | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One loop policy shared by `goals` and `plans` as _code_, not as a migration | CANDIDATE | Decision 2 rules out folding `goals` into a one-step plan. Sharing the round/stall/budget policy internally remains a later refactor, not a product move.                                                                                                                                                                                                                                                                                                           |
| The plan editor (write, reorder and preview steps in the UI)                | OPEN      | The CLI and the agent tools are the v1 surface; a step that has started cannot be edited (replay would need mutable input), so the editor is a new-plan surface.                                                                                                                                                                                                                                                                                                    |
| `notre plans show` in the web thread header and the TUI status line         | OPEN      | `plans.get` already projects what both need; the surfaces are chunk B/C work, not data.                                                                                                                                                                                                                                                                                                                                                                             |
| Who may `plans.extend` a step a person rejected                             | OPEN      | The `plans.extend` description says an agent may only continue a step it stalled or ran out of rounds on, and a person may continue any park; the implementation lets any caller signal `plan.extend`. The engine now parks a rejection too, so the gap is: an agent can ask the same person again without their word. Decide whether the runner refuses a non-person extend under a `rejected` park (one journaled reason away) or the description drops the rule. |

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
   fingerprint, the round cap with its `plan.extend` wait, `onFail` repair rounds and `step.rollback` as the round's
   saga step. `verification/acceptance/test/14-plan-steps.test.ts` is live (five cases, scratch home, scripted model). The step
   budget is the one row left (`◐`, B8).
2. Chunk C already landed the records around it: the three example plans under `plugins/plans/examples/`, the catalog page, the
   `VISION.md` §7.12 and §8.7 lines, and one adopt row in [15-inspiration.md](15-inspiration.md).
3. `runs.retention` can prune a settled plan run, and a plan is evidence: leave retention off for `plan.run`, or prune by
   kind.

### 3.1 Chunk B: the gap, and the progress through it

What chunk B promised (§3.1 above), what chunk A/C left behind, and what this chunk adds. Paths are from the repo root.

| #   | Promised                                        | What exists before chunk B                                                                                                                     | Gap                                                                                                                      | Status |
| --- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------ |
| B1  | A plan runs its steps in order                  | `plugins/plans/src/run-kind.ts` journals one activity per step and completes: no round, no condition, nothing can park                         | `step-runner.ts`: one round at a time, each round its own activity, the plan passing only through its conditions         | `✓`    |
| B2  | `Checks` = `checks.run` then `checks.done`      | `checks.*` exists (`plugins/project-checks/src/contracts.ts`); no plan ever calls it, `PlanStepView.receiptId` is always `null`                | `conditions.ts`: run the declared checks, then `checks.done`, read `status`, journal the receipt id                      | `✓`    |
| B3  | `Judge` = `decide.ask`                          | `decide.ask` exists (`plugins/decide/src/contracts.ts`); nothing calls it from a plan                                                          | the judge turn with the round's evidence as `evidence`, `criteria` as the step's criterion                               | `✓`    |
| B4  | `Event` = `awaitEvent`, one trigger per wait    | `awaitEvent` exists (`plugins/runs/src/waits.ts`), the condition's `where` and `timeoutHours` are stored but nothing matches or times them out | one wait per delivery, `where` matched with the trigger's own `Template.matchesAll`, `timeoutHours` as the wait deadline | `✓`    |
| B5  | `Approval` = `awaitApproval` with `return`      | the gate and its approvers are checked by `plans.approve`/`plans.reject`, but no run ever parks on a person                                    | the step parks on `plan.<planId>.<stepKey>`; a rejection journals `rejected` and parks instead of failing                | `✓`    |
| B6  | Stall fingerprint, round cap, `plan.extend`     | `loop` (rounds, stall, timeout, cost) is stored and never read; `plans.extend` has a wait to signal and no waiter                              | rounds counted per step, the stall fingerprint stopping a step that repeats, the cap parking on `plan.extend`            | `✓`    |
| B7  | `onFail` repair rounds                          | stored, never read                                                                                                                             | a failed condition's next round uses `onFail.repair` instead of `do`                                                     | `✓`    |
| B8  | The step budget                                 | `plan.budgetMicros` and `loop.maxCostMicros` are stored and never enforced                                                                     | `budgets.set` for the plan's run at `plans.start`; the step's own spend counted per round                                | `◐`    |
| B9  | Acceptance 14                                   | `verification/acceptance/test/14-plan-steps.test.ts` was `describe.skip`                                                                       | its five cases prove the engine end to end on a scratch home, no tokens                                                  | `✓`    |
| B10 | A step says what it changes, and what undoes it | `Step` has `do`, `run`, `condition`, `after`; no rollback, though the runs engine already has sagas (`activity({ compensate })`)               | `step.rollback`: `Undo` actions registered as the round's compensation, or `None` with the reason it has none            | `✓`    |

Resume here: B8 is the only row left (`◐`). `budgetMicros` sets one `budgets.set` row scoped to the plan's run, so a
guard refuses an overspending call inside a step; what is missing is a _per-step_ `loop.maxCostMicros` accumulator, which
needs the cost a round spent reported back by `agent.run` (today only `decide.ask` reports `costMicros`). Pick it up
with the budget work in [plans/17 §BU](17-verification-debt.md#bu--budgets), not by guessing a cost in the step runner.

## 4. Evidence

| Claim                                                                | Proof                                                                                                                 |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| A plan runs as one durable run and projects onto its steps           | `plugins/plans/test/plans.test.ts` — "runs a plan as one durable run…"                                                |
| A gate without a reason is refused, with the reasons it may name     | `plugins/plans/test/plans.test.ts` — "refuses an Approval step that names no reason…"                                 |
| The owner and the named participants approve, nobody else            | `plugins/plans/test/plans.test.ts` — "refuses an agent, a stranger and whoever did the work"                          |
| A device granted `runs.start` cannot start the plan kind             | `plugins/plans/test/plans.test.ts` — "refuses a caller granted runs.start but not plans.start…"                       |
| The scratch list promotes into judged steps                          | `plugins/plans/test/plans.test.ts` — "promotes the thread’s open todos into one judged step each"                     |
| A step takes a round, then its condition decides it                  | `plugins/plans/test/plans.test.ts` — "runs a plan as one durable run: each step parks…"                               |
| A `Checks` step completes on the receipt it ran, and names it        | `plugins/plans/test/step-runner.test.ts` — "a Checks step runs the declared checks…"                                  |
| A condition this installation cannot run parks, never fails          | `plugins/plans/test/step-runner.test.ts` — "a condition this installation cannot run parks…"                          |
| A cancelled plan undoes a step that declared `rollback: Undo`        | `plugins/plans/test/step-runner.test.ts` — "a cancelled plan undoes the steps that declared a rollback…"              |
| The engine end to end on a real installation, no tokens              | `verification/acceptance/test/14-plan-steps.test.ts` — five cases on scratch homes with the scripted model            |
| A rambling judge is never a pass                                     | `plugins/decide/test/decide.test.ts` — "refuses prose instead of a verdict…"                                          |
| A plugin can replace the judge by contribution                       | `plugins/decide/test/decide.test.ts` — "a plugin replaces the judge by overriding decide/judge-turn…"                 |
| A probe that already holds spends zero agent rounds                  | `plugins/plans/test/probe.test.ts` — "a step whose checks already pass is done on its receipt, with zero agent turns" |
| The same step without `probe` spends the round (the control)         | `plugins/plans/test/probe.test.ts` — "the same step without the field spends the round…"                              |
| A failed probe is journaled and the round still runs                 | `plugins/plans/test/probe.test.ts` — "a probe that fails is journaled, then the round it proved necessary runs"       |
| `probe: "first"` on anything but `Checks` is refused before spending | `plugins/plans/test/probe.test.ts` — "refuses `probe: \"first\"` on a Judge step…"                                    |
| A plan's steps run in edge order, not declaration order              | `plugins/plans/test/graph.test.ts` — "runs a diamond A → B, A → C, B/C → D in edge order…"                            |
| A predecessor that never passes holds its dependents                 | `plugins/plans/test/graph.test.ts` — "keeps a dependent step from running when a predecessor’s check never passes"    |
| An edge naming no step, or a cycle, is refused before anything runs  | `plugins/plans/test/graph.test.ts` — "refuses a graph whose edge names no step of the plan, and one that loops…"      |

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
| S5  | a token meter for plans: per-step `roundTokens`/`decidedBy` from `usage.requests`, so a saving is read, not claimed                                                                                  | `OPEN`                                                                                             |
| S6  | the PoC below, run before S2–S3 claim numbers                                                                                                                                                        | `OPEN`                                                                                             |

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

Not run yet (`OPEN`, S6). The three arms above are the script; when it runs, add a table here with calls, tokens and cost
per arm and the verdict against the pass bar.
