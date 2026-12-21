Answer from knowledge only; do not run commands or edit files. Answer in at most 400 words.

You are one seat of a 3-seat design council for NOTREcode, an Effect-based agent harness (plugins: guards, triggers, plans, goals, decide, delegation, backlog, runs, integration-queue).

Problem: an orchestrator agent is woken every 30 min by a prose "sweep" prompt: keep 10-16 active agent turns (cap 20, load < 14), restart hung or limit-failed children, order a megaland at 50+ queued lines, restart a server when a named line lands. Overnight it kept only 2-5 turns active for hours. Prose orders are not followed. The owner wants deterministic checks as one reusable primitive.

Proposed design (full plan below): a "reconciler" = an existing Trigger whose new source `condition` (generalizing the existing flip-only `guard` source with want/fire:flip|while/cooldown/unknownAfter) evaluates a Condition (Checks | Guard | Judge, extracted from plans into the guards plugin, goals' duplicate deleted), plus two new pipeline steps (ForEach over structured residual items, Decide = memoized decide.ask gate that can only veto, timeout = skip), plus a `delegation.fill` mutation (reads active turns + load, starts min(target-active, max) ready backlog items, refuses at load >= loadBelow). Cap 20 via the existing runs.maxRunningTurns slot pool. unknown never acts.

Questions (answer each, pick an option, say why):
Q1. Reconciler as triggers additions (proposed) vs a new `reconcilers` plugin?
Q2. Dispatch arithmetic in a `delegation.fill` operation (proposed) vs Steps template arithmetic in trigger config?
Q3. Decide gate: veto-only step inside the action (proposed) vs judge in the condition (Judge condition) vs no model at all for R2 hung detection?
Q4. Extract Condition into guards (proposed) vs a new shared package vs leave in plans and import?
Q5. Biggest risk or missing piece; slice order change, if any.

End with one line: `overall <n>/10` for the design as proposed.

---- PLAN ----

# Deterministic guards: standing orders the code keeps, not the model

Status: `CANDIDATE`, 2026-12-21. Plan only, nothing built. Owner ask, 2026-12-21: "we need more deterministic checks
rather than praying that you'll follow orders … the workstream semi-deterministic condition guards and/or the decision
callbacks … make that a primitive that could be used anywhere (maybe extract part of it from the workstream condition
guards?)".

Resume here: §6 council decision, then S0 (the falsifier) on the live database, then S1.

## 0. The failure this answers

The orchestrator (thread `ae2be877`) is woken by `trg_773b8c78`, a `timer` trigger (`every: 30m`, 75 fires by
2026-12-21 10:59 UTC). Its whole action is one prose `Wake` message carrying seven rules: keep 10–16 active turns, cap
20 or 1-min load ≥ 14, restart hung and limit-failed children, drain account `claude-v`, order a megaland at 50+ queued
lines, restart `:7340` when a named line lands, switch `integration-queue.remote` after megaland pass 3. Overnight it
kept 2–5 turns active for hours. Every rule was model-judged on every fire: the trigger was deterministic, the order
was not.

Root cause (falsifiable): the code knows the active-turn count, the load, the queue length and each child's last
activity (§1 reads), but no code compares them with the target; only the woken model does, and it may not. Falsifier:
replay the overnight window (S0) with the §3 conditions evaluated against the journal. If the conditions say `unmet`
(deficit ≥ 5) for the hours the orchestrator idled, a reconciler would have dispatched; if they say `met` or `unknown`,
the reads are wrong and the plan changes before any code.

## 1. Inventory: what exists

`D` = decided by code, `M` = model-judged, `D+M` = code decides, the model only advises or fills a gap.

| #   | Piece                                         | Where                                                                                                                                                                                                                                                                                                                                                                                                                         | What it does                                                                                                                                                                                                                                                                                       | D/M              |
| --- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| I1  | Shared clause language                        | `packages/kernel/src/clause.ts:1-302` (`Clauses.check`, `eachOutcome`, `countOutcome`)                                                                                                                                                                                                                                                                                                                                        | `equals/in/matches/exists/lt/gt/before/olderThan`, `any`, `each`, `count`; three-valued (`holds/fails/unknown`)                                                                                                                                                                                    | D                |
| I2  | Guards                                        | `plugins/guards/src/contracts.ts:49-135` (`QueryRead`, `ChecksRead`, `CommandRead`, `GuardSpec`), `evaluate.ts` `decide()`                                                                                                                                                                                                                                                                                                    | Reads query operations, holds clauses, `met/unmet/unknown` + residual (labels, max 20, `contracts.ts:14`) + `evidenceHash`; never calls a model                                                                                                                                                    | D                |
| I3  | Guard compile                                 | `guards.compile`, `plugins/guards/src/compile.ts`                                                                                                                                                                                                                                                                                                                                                                             | One model turn: sentence → guard + fixtures; trusted only when the fixtures decide right                                                                                                                                                                                                           | M once, then D   |
| I4  | Guard shadow / memo                           | `guards.consult` / `guards.observe` (`contracts.ts:307-341`)                                                                                                                                                                                                                                                                                                                                                                  | Judge answer memoized per evidence hash; 3 disagreements propose a revision                                                                                                                                                                                                                        | D+M              |
| I5  | **Condition probes** (the "condition guards") | `plugins/plans/src/condition-probes.ts:170-177` (`ConditionProbes.checks/guard/judge`), conditions in `plugins/plans/src/contracts.ts:41-80`                                                                                                                                                                                                                                                                                  | `Checks` (receipt first, transient rerun), `Guard` (guards.eval), `Judge` (decide.ask, timeout → unavailable), `Approval`, `Event`; plans and goals share it                                                                                                                                       | D (Judge: M)     |
| I6  | Goal done-when                                | `plugins/goals/src/done-when.ts:28-42`, duplicate `GuardCondition` at `plugins/goals/src/contracts.ts:48-59`                                                                                                                                                                                                                                                                                                                  | Probe before each round, refuses `goals_complete` while not `met`                                                                                                                                                                                                                                  | D                |
| I7  | Goal self-heal                                | `plugins/goals/src/second-opinion.ts:60,111`                                                                                                                                                                                                                                                                                                                                                                                  | Judge second opinion when a condition fails; pause after disputes                                                                                                                                                                                                                                  | M advises        |
| I8  | Decision callbacks                            | `decide.ask` `plugins/decide/src/contracts.ts:61`; `DecisionAdvice` / `DecisionCallers` `packages/runtime-contracts/src/decision-advice.ts:52,101`                                                                                                                                                                                                                                                                            | One judge seam; 12 declared callers (delegation `:1979`, integration-queue `:1093`, goals `:1026`, plans `:591`, agent-mail `:975`, backlog `:250`, memory `:293`, self-improve `:821`, watchtower `:292`, tools-core approvals `:228`, notification-routing `:441`, agent-loop questions `:1968`) | M, advisory only |
| I9  | Triggers pipeline                             | `plugins/triggers/src/pipeline.ts:132` (filter → loop → dedup → rate limit → action), actions `contracts.ts:44-72`                                                                                                                                                                                                                                                                                                            | `Wake / StartRun / Invoke / Signal / Steps`, `{{event.*}}` templates (`template.ts:25`), dedup, 30/h default rate limit                                                                                                                                                                            | D                |
| I10 | Trigger source `guard`                        | `plugins/triggers/src/sources/guard.ts:67-120`                                                                                                                                                                                                                                                                                                                                                                                | `guards.eval` every `1m`, fires on a **flip** after `stable` (2) agreeing reads; `unknown` never fires; first settle is baseline only                                                                                                                                                              | D                |
| I11 | Other sources                                 | `timer`/`cron` `sources/time.ts:65,108`; `run/thread/event/process/plugin` `sources/kernel.ts:52-438`; `landing` `sources/landing.ts:79`; `poll/script/github.pr/vcs.ref` `sources/commands.ts:180-331`; `operation/tests/webhook` `plugin.ts:512-557`; `goal.turns` `plugins/goals/src/source.ts:54`; `accounts.quota` `plugins/ai-accounts/src/quota-source.ts:166`; `fleet.worker` `plugins/fleet/src/worker-source.ts:48` | Edge events into the same pipeline                                                                                                                                                                                                                                                                 | D                |
| I12 | `wake_me`                                     | `plugins/triggers/src/contracts.ts:414-455` (`wakeSources`: timer … landing)                                                                                                                                                                                                                                                                                                                                                  | Sugar over `triggers.create` with a `Wake` action. The **order** it carries is prose                                                                                                                                                                                                               | D fires, M acts  |
| I13 | Landing hooks                                 | `landing` source (`sources/landing.ts:79-100`, polls `landing.history` every 30 s); base-status breaker `plugins/integration-queue/src/base-status.ts:4-20` (main-check writes per sha; holds lines while main is red)                                                                                                                                                                                                        | Verdict events; hold/dispatch in code                                                                                                                                                                                                                                                              | D                |
| I14 | Backlog ready queue                           | `backlog.list ready:true` / `backlog.start` / `backlog.reconcile` (`plugins/backlog/src/contracts.ts:262,555,623`)                                                                                                                                                                                                                                                                                                            | Claims (no double take), start = thread + workspace + `agent.run`; reconcile releases expired claims                                                                                                                                                                                               | D                |
| I15 | Policies                                      | `plugins/policies/README.md` (`policies.check`)                                                                                                                                                                                                                                                                                                                                                                               | Deny rules on calls; refuse, never act                                                                                                                                                                                                                                                             | D                |
| I16 | Spawn / check limits                          | `host.limits` / `host.endSurplus` (`plugins/host-monitor/src/contracts.ts:222,232`), `checks.run` slots (owner-lessons L1)                                                                                                                                                                                                                                                                                                    | Refuse past a count                                                                                                                                                                                                                                                                                | D                |
| I17 | Delegation sweeps                             | `resumeLimited` `plugins/delegation/src/plugin.ts:1751-1840` (every 60 s, words `limit-resume.ts:47`); `sweepStalled` `:1682-1742` (30 min)                                                                                                                                                                                                                                                                                   | `resumeLimited` already reruns a child whose turn failed on a plan/rate limit, after the reset it names. `sweepStalled` **reports** a stalled child to its lead and never restarts it                                                                                                              | D                |
| I18 | Runs watchdogs and slots                      | stall watchdog `plugins/runs/src/settings.ts:24` (off unless `afterMinutes` set), hung-call watchdog `:32` (default 30), `RunSlots` `maxRunningTurns` `settings.ts:20` / `run-slots.ts:92` (unset = unbounded)                                                                                                                                                                                                                | A hard cap on concurrent turns already exists and queues the surplus; nothing sets it                                                                                                                                                                                                              | D                |
| I19 | Main-check tick                               | `LANDQ_MAIN_CHECK_EVERY` (`plugins/integration-queue/src/landing-config.ts:448`, default 300 s), post-push hooks `landing-host-steps.ts:548-558,664-689`                                                                                                                                                                                                                                                                      | main-check already re-reads `main@origin` every 5 min, so a manual push is seen within 5 min                                                                                                                                                                                                       | D                |

Not found: any code that counts active turns against a band and dispatches; host-monitor has no load action (the
heavy-tsc detector `plugins/host-monitor/src/heavy-tsc.ts:42-92` only logs); policies are deny-only at call time. The
`landing` trigger source fires on `pushed | refused | cancelled` only; fleet ledger verdicts
(`landing-verdicts.ts:129-163`) publish no event. `decide.ask` gates deny when the judge errors (`plugins/decide`
gates `:115-143`); every other caller treats the answer as advice.

Reads the sweep needs, and whether one exists:

| Fact                            | Read                                                                                                            | State                                                                                                                                                                                                                          |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Active turns machine-wide       | `runs.list { states: [running, waiting], kind: agent.turn, limit: 1000 }` (`plugins/runs/src/contracts.ts:489`) | exists; needs an R2 completeness declaration (below a limit). Cheaper counts: `runs.statusLines` working count (`:1267`), `server.clients` `activeTurns` (`plugins/server-clients/src/contracts.ts:114`), `delegation.running` |
| 1-min load                      | `host.metrics` `.load.one` (`plugins/host-monitor/src/contracts.ts:69,167`)                                     | exists                                                                                                                                                                                                                         |
| Child silent N min              | `RunSummary.lastActivityAt` (`plugins/runs/src/contracts.ts:155`), `pendingWait` (`:151`)                       | exists; "waiting on a named background job" and "workspace writes" have **no read** (S3)                                                                                                                                       |
| Latest run failed on a limit    | `runs.list { states: [failed], latestPerThread: true }` + `reason` (`:148`)                                     | exists; reason text is free (W4 open field: regex only)                                                                                                                                                                        |
| Queue length / megaland running | `landing.queue` (`plugins/integration-queue/src/contracts.ts:545`); megaland has no marker                      | length exists; "megaland running" needs a label read (S5)                                                                                                                                                                      |
| Account window                  | `accounts.quota` (`plugins/ai-accounts/src/contracts.ts:349`), source `accounts.quota`                          | exists                                                                                                                                                                                                                         |
| Ready work                      | `backlog.list { ready: true }`                                                                                  | exists; asks and plan rows are not in it (S6 mirrors them)                                                                                                                                                                     |
| Base status after a manual push | `vcs.ref` source on `main@origin`; base-status records are files, no operation                                  | source exists; `landing.baseStatus` query and a main-check mutation missing (S7)                                                                                                                                               |

## 2. The primitive: a **reconciler**

A reconciler keeps a condition true: on a cadence or an event, code evaluates a condition; when it is not what the
reconciler wants, code runs the action, bounded by a budget, a cooldown and a dedup key. The model is reached only
through an explicit `Decide` step (a gate, memoized) or because the action itself starts a turn with a bounded task.
Name: it reconciles observed state toward a declared one (Kubernetes controllers, Symphony's reconcile tick — backlog
row 18 already adopted the word).

It is three existing pieces plus four small additions, not a new engine:

```text
Reconciler = Trigger {
  source:  condition (NEW: generalizes `guard`)  |  any existing edge source (landing, vcs.ref, run, cron…)
  where:   clauses (I1, unchanged)
  action:  Steps [ …Invoke | Wake | StartRun, ForEach (NEW), Decide (NEW) ]
  dedupKey, rateLimit (I9, unchanged), cooldown (NEW)
}
Condition = the plans/goals condition union, MOVED to guards (extract):  Checks | Guard | Judge
```

### 2.1 Extract (no duplicate): `Condition` moves to guards

1. `Checks | Guard | Judge` contracts (`plugins/plans/src/contracts.ts:41-58`) and `ConditionProbes`
   (`plugins/plans/src/condition-probes.ts`) move to `@notrecode/guards/conditions`. Guards already owns "a condition
   code decides"; plans keeps `Approval | Event` (they are waits of a durable run) and unions them in.
2. Goals imports from guards, not plans; its duplicate `GuardCondition` (`plugins/goals/src/contracts.ts:48`) is deleted.
3. One evaluator `Conditions.evaluate(condition) → { status: met|unmet|unknown, residual, items, evidenceHash }`, the
   probes' outcome normalized. Plans step, goal done-when, `condition` trigger source and `decide`'s guard rule all
   call it. Nothing evaluates a condition twice in two ways.

### 2.2 Additions

| #   | Addition                              | Shape                                                                                                                                                                                                                                                                                               | Why                                                                                                                               |
| --- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Source `condition` (replaces `guard`) | `{ condition, every, want: met\|unmet, fire: flip\|while, stable: 2, cooldown?, unknownAfter?: n }`. `flip` = today's `guard` source. `while` fires on every evaluation the status is not `want`, at most once per `cooldown`. `unknownAfter: n` emits one `stuck` event after n unknowns in a row. | The overnight rules are **level** rules ("while active < 10"), not edges. `unknownAfter` stops a dead read from silencing a rule. |
| A2  | Structured residual                   | Verdict gains `items: [{ label, item }]` (bounded, same 20 cap) beside `residual` labels                                                                                                                                                                                                            | A per-item action needs ids (runId, threadId), not text                                                                           |
| A3  | `ForEach` step                        | `{ _tag: 'ForEach', over: 'event.data.items', max: n, steps: [StepAction] }`, each step rendered with `{{item.*}}`; per-item dedup `{{trigger.id}}:{{item.label}}`                                                                                                                                  | Restart each hung child, one at a time, bounded                                                                                   |
| A4  | `Decide` step                         | `{ _tag: 'Decide', question, criteria, evidence, model?, on: { pass: 'continue', fail: 'skip' } }` through `decide.ask` with the guards memo (I4); `unavailable` = `skip`                                                                                                                           | The judgment parts stay a gate; the judge never chooses the action, only vetoes it                                                |
| A5  | `cooldown`                            | Per trigger (and per item under `ForEach`): no fire within it after a fire that ran                                                                                                                                                                                                                 | `while` without it is a loop                                                                                                      |
| A6  | `delegation.fill` mutation            | `{ target, cap, loadBelow, source: { backlog: { ready: true, tag? } }, agent, account?, max }`: reads active turns and load itself, starts `min(target-active, cap-active, max)` ready items with `backlog.start`, never above `cap` or `loadBelow`, returns what it started                        | Arithmetic and claiming in one atomic place, not in a template; reusable by any lead                                              |

What stays the model's: splitting work into tight backlog items (Opus), the `Decide` gates (flash), and doing the
started item (executor). What leaves the model: **whether** and **how many** to dispatch, **when** a child is hung,
**which** child to restart, **when** to call a megaland, **when** a landed line restarts serve.

### 2.3 Guarantees (each a test)

1. `unknown` never acts; `unknownAfter` reports it once (mail to the owner thread), so silence is visible.
2. A `Decide` that times out or is refused skips; it never passes.
3. `ForEach` honours `max` and per-item `cooldown`; a restart storm is impossible by construction.
4. `delegation.fill` never exceeds `cap` and never starts when load ≥ `loadBelow`, even under concurrent fires
   (claims are serialized, I14).
5. Every fire journals the verdict's `evidenceHash` (I9 history), so "why did it (not) act" is one `triggers.history` read.

## 3. The sweep's rules as reconcilers

Guards are written as `guards.create` specs; reconcilers as `triggers.create` specs. Names, thresholds and thread ids are
config, not code. `$ORCH` = `ae2be877-ed41-4a45-a3a9-e7aab9a6eb46`.

### R1 Load band: keep 10–16 active, never above 20 or load 14

```json
{
  "id": "active-turns",
  "reads": [
    { "as": "runs", "op": "runs.list", "input": { "states": ["running", "waiting"], "kind": "agent.turn", "limit": 1000 } },
    { "as": "host", "op": "host.metrics", "input": {} }
  ],
  "clauses": [{ "count": "runs", "where": [], "gt": 9 }]
}
```

```json
{
  "name": "load band",
  "source": {
    "type": "condition",
    "config": {
      "condition": { "_tag": "Guard", "guardId": "active-turns" },
      "want": "met",
      "fire": "while",
      "every": "5m",
      "cooldown": "5m",
      "unknownAfter": 3
    }
  },
  "action": {
    "_tag": "Invoke",
    "operation": "delegation.fill",
    "input": {
      "target": 12,
      "cap": 20,
      "loadBelow": 14,
      "max": 6,
      "agent": "executor",
      "source": { "backlog": { "ready": true } }
    }
  }
}
```

The cap of 20 already has a home: set `runs.maxRunningTurns: 20` (I18), and the 21st turn queues instead of running.
That is config, today. `delegation.fill` keeps only the floor (target) and the load gate (`loadBelow`); S4 makes
`agent.delegate` refuse with `LoadCapReached` when load ≥ `loadBelow`, so a lead dispatching by hand obeys it too.

### R2 Hung child: interrupt and rerun

```json
{
  "id": "no-hung-children",
  "reads": [{ "as": "live", "op": "agent.liveness", "input": { "states": ["running"] } }],
  "scope": "live.items",
  "label": "threadId",
  "satisfies": "none",
  "clauses": [
    { "path": "item.lastActivityAt", "olderThan": "30m" },
    { "path": "item.waitingOn", "equals": [] },
    { "path": "item.workspaceWrittenAt", "olderThan": "30m" }
  ]
}
```

```json
{
  "name": "restart hung",
  "source": {
    "type": "condition",
    "config": {
      "condition": { "_tag": "Guard", "guardId": "no-hung-children" },
      "want": "met",
      "fire": "while",
      "every": "10m",
      "stable": 2
    }
  },
  "action": {
    "_tag": "ForEach",
    "over": "event.data.items",
    "max": 3,
    "cooldown": "60m",
    "steps": [
      {
        "_tag": "Decide",
        "question": "Is this turn hung rather than in a long legitimate step?",
        "criteria": "hung = no tool output and no model output for 30 min and no named wait",
        "evidence": "{{item.item.tail}}"
      },
      { "_tag": "Invoke", "operation": "agent.interrupt", "input": { "threadId": "{{item.label}}", "force": true } },
      {
        "_tag": "Invoke",
        "operation": "messages.send",
        "input": {
          "thread": "{{item.label}}",
          "parts": [{ "_tag": "Text", "text": "Interrupted after 30 min of silence; continue the task from where it stopped." }]
        }
      },
      { "_tag": "Invoke", "operation": "agent.run", "input": { "threadId": "{{item.label}}" } }
    ]
  }
}
```

`agent.liveness` is new (S3): per running turn, `lastActivityAt`, `waitingOn` (enabled triggers whose `wake_thread` is
that thread, background shell jobs), `workspaceWrittenAt` (newest mtime under its workspace, bounded walk), `tail`
(last 20 lines). The `Decide` gate is optional; the three clauses already match the prose rule. `sweepStalled` (I17)
already finds the same children every 30 min and only mails the lead: S3 reuses its query, and R2 is the missing act.

### R3 Limit-failed child: restart on a fresh session

```json
{
  "id": "no-limit-failed",
  "reads": [{ "as": "failed", "op": "runs.list", "input": { "states": ["failed"], "kind": "agent.turn", "latestPerThread": true, "limit": 200 } }],
  "scope": "failed.items",
  "label": "threadId",
  "satisfies": "none",
  "clauses": [
    { "path": "item.updatedAt", "olderThan": "6h", "not": true },
    { "path": "item.reason", "matches": "(?i)limit|claude exited|keeper ended|sign.?in" }
  ]
}
```

Action: `ForEach max 5, cooldown 2h` → `Invoke agent.run { threadId, retry: true, freshSession: true }`. Choosing "an
account with quota" is `agent.run`'s existing routing; when every account is out, the run fails again and the cooldown
caps the retries.

Most of R3 is built: `resumeLimited` (I17) reruns limit failures every 60 s. The reconciler above covers only the
failures its words deliberately skip (`claude exited`, `keeper ended`, `sign-in`): those are crashes, not limits, and
a fresh session is the right retry. Check first (S0) whether the overnight dead children were limit failures
`resumeLimited` missed (then fix its words, no new rule) or crashes (then install R3 as written).

### R4 Queue threshold: order a megaland

```json
{
  "id": "queue-under-50",
  "reads": [
    { "as": "q", "op": "landing.queue", "input": {} },
    { "as": "mega", "op": "threads.list", "input": { "label": "megaland", "running": true } }
  ],
  "clauses": [
    {
      "any": [
        { "count": "q", "where": [{ "path": "state", "in": ["queued"] }], "lt": 50 },
        { "count": "mega", "where": [], "gt": 0 }
      ]
    }
  ]
}
```

Action (`fire: while`, `every: 15m`, `cooldown: 3h`): `Invoke agent.delegate` with agent `claude-code` / Opus, one task
rendered from a fixed template (the megaland checklist: per-line tsc+lint precheck on the fleet, drop reds to their
owners, one full gate on survivors, log landed/refused/wall time), label `megaland`. The **decision** to megaland is
code; the megaland itself stays an Opus lead, as today.

### R5 "When line X lands, do Y"

Already expressible, today, with no new code: source `landing { bookmark }` (I13, `once: true`) and a `Steps` action.

```json
{
  "name": "keeper handover landed → restart serve",
  "once": true,
  "source": { "type": "landing", "config": { "bookmark": "l-<handover-line>" } },
  "where": [{ "path": "data.state", "equals": "pushed" }],
  "action": {
    "_tag": "Steps",
    "steps": [
      { "_tag": "Invoke", "operation": "runs.handover", "input": { "hot": true } },
      {
        "_tag": "Invoke",
        "operation": "agents.send",
        "input": { "to": "thread:0f26f62f-…", "body": "serve restarted on {{event.data.commit}}", "wake": false }
      },
      {
        "_tag": "Invoke",
        "operation": "agents.send",
        "input": { "to": "thread:ef074136-…", "body": "serve restarted on {{event.data.commit}}", "wake": false }
      }
    ]
  }
}
```

The gap is habit, not code: the sweep prompt said it instead of creating this. Rule for leads (one AGENTS.md line):
any "when X happens, do Y" with a mechanical Y is a trigger, never a sentence in a sweep. `config.set` after megaland
pass 3 is the same shape (source `run { runIds: [pass-3] }`, `Invoke config.set`).

### R6 Base status after a manual push to main

Source `vcs.ref { ref: "main@origin" }` (I11) → `Invoke landing.mainCheck { sha: "{{event.data.sha}}" }` (S7), which
runs main-check on the fleet and writes the base-status record (I13). main-check already ticks every 300 s (I19), so
today a manual push is seen within 5 min: R6 is only a fast path. S7 shrinks to the `landing.baseStatus` read (so a
guard can hold on "main is green") and is optional.

### Not a reconciler

"Drain `claude-v` before its reset" is a routing preference: `delegation.fill`'s `account` with an `accounts.quota`
precondition (`account: { prefer: "claude-v", whenWindowBelow: 0.9 }`), not its own rule. "New owner asks become
workstream asks" is the asks intake, unchanged.

## 4. Slices

Size: S ≤ 150 lines, M ≤ 400. `Exec` = a flash executor can do it from this text; `Opus` = needs design judgment or
cross-plugin moves. Every check is the one file's test with `--run`, on the fleet runner (`node --run test:remote`).

| #   | Slice                                                                                                                                   | Files                                                                                                                                                                 | Falsifier test (fails before, passes after)                                                                                                                          | Check                                                    | Size | Who  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ---- | ---- |
| S0  | Replay: evaluate R1–R4 clauses against the 2026-12-20/21 journal (read-only DB copy), hour by hour                                      | `.tmp/det-guards/2026-12-21/replay.ts` (scratch, not landed), report in this plan §0                                                                                  | n/a: it **is** the falsifier. Pass = R1 `unmet` (active < 10) for ≥ 3 h of the overnight window                                                                      | `node .tmp/det-guards/2026-12-21/replay.ts`              | S    | Exec |
| S1  | Extract `Condition` + `ConditionProbes` into `@notrecode/guards/conditions`; plans and goals import it; delete goals' duplicate         | plugins/guards/src/conditions.ts (moved), `plugins/plans/src/{contracts,conditions}.ts`, `plugins/goals/src/{contracts,done-when,second-opinion}.ts`, package exports | plugins/guards/test/conditions.test.ts: a goal and a plan step on the same `Guard` give the same verdict object; the moved `plans`/`goals` tests pass unchanged      | that test + `plugins/goals/test/done-when.test.ts --run` | M    | Opus |
| S2  | Structured residual `items` on the guard verdict (A2)                                                                                   | `plugins/guards/src/{contracts,evaluate}.ts`                                                                                                                          | plugins/guards/test/evaluate.test.ts: a scoped unmet guard returns `items[0].item.threadId`                                                                          | that file `--run`                                        | S    | Exec |
| S3  | `agent.liveness` query: lastActivityAt, waitingOn, workspaceWrittenAt, tail; R2 completeness declared                                   | `plugins/delegation/src/{contracts,liveness}.ts`                                                                                                                      | plugins/delegation/test/liveness.test.ts: a turn with a wake trigger lists it in `waitingOn`; one with a fresh file has `workspaceWrittenAt` within the test's clock | that file `--run`                                        | M    | Exec |
| S4  | `delegation.fill` (A6) + `agent.delegate` refusing past `cap`/`loadBelow` with `LoadCapReached`                                         | `plugins/delegation/src/{contracts,fill}.ts`, `plugin.ts`                                                                                                             | `plugins/delegation/test/fill.test.ts`: 8 active, target 12, cap 20 → starts 4; 20 active → 0; load 15 → 0; two concurrent fills never exceed cap                    | that file `--run`                                        | M    | Opus |
| S5  | Source `condition` (A1) replacing `guard`, with `want`, `fire: while`, `cooldown` (A5), `unknownAfter`                                  | plugins/triggers/src/sources/condition.ts (from `guard.ts`), `contracts.ts`                                                                                           | plugins/triggers/test/condition-source.test.ts: `while` fires each eval past cooldown, never on unknown; 3 unknowns emit one `stuck`; `flip` behaves as `guard` did  | that file `--run`                                        | M    | Exec |
| S6  | `ForEach` (A3) and `Decide` (A4) steps in the pipeline                                                                                  | `plugins/triggers/src/{contracts,pipeline}.ts`                                                                                                                        | plugins/triggers/test/steps-foreach.test.ts: 5 items, `max: 3` → 3 runs; a `Decide` fail skips the item's later steps; a judge timeout skips                         | that file `--run`                                        | M    | Opus |
| S7  | `landing.baseStatus` query + `landing.mainCheck` mutation over the existing base-status records and main-check                          | `plugins/integration-queue/src/{contracts,landing-exposures,base-status}.ts`                                                                                          | plugins/integration-queue/test/base-status-op.test.ts: a record for sha X is returned; an unknown sha is `unknown`, never green                                      | that file `--run`                                        | S    | Exec |
| S8  | Megaland label + `threads.list { label, running }` read, if missing                                                                     | `plugins/threads/src/contracts.ts`                                                                                                                                    | plugins/threads/test/list-label.test.ts                                                                                                                              | that file `--run`                                        | S    | Exec |
| S9  | Asks and plan rows mirrored as backlog items (`tag: ask` / `plan`), so `delegation.fill` has one ready queue                            | `plugins/workstream/src/asks.ts`, backlog sync                                                                                                                        | plugins/workstream/test/asks-backlog.test.ts: an `owner:agent state:open` ask appears `ready`; answering it closes the item                                          | that file `--run`                                        | M    | Opus |
| S10 | Install R1–R6 as config (`triggers/*.json` file origin) and strip the rules from `trg_773b8c78`'s prompt; the sweep keeps only judgment | `~/.notrecode` config (not the repo), one AGENTS.md line (R5 habit)                                                                                                   | `triggers.history` shows R1 firing in the first 10 min after a forced dip below 10                                                                                   | `notre triggers history --id <R1>`                       | S    | Opus |

Order: S0 → (S1, S2, S3, S7, S8 in parallel) → S5 → S6 → S4 → S9 → S10. Installable today with no code: R5, and
`runs.maxRunningTurns: 20` (the cap half of R1).

## 5. Risks

1. A `while` rule that acts on a wrong read loops. Bound: `cooldown`, `max`, the existing 30/h rate limit, and
   `unknown` never acts.
2. `agent.liveness`'s workspace walk on a big tree is slow. Bound: newest mtime under tracked paths only, a 2 s budget,
   `unknown` past it.
3. `delegation.fill` dispatches work nobody split well. That is the Opus half of the bargain: the ready queue is the
   contract between planning and execution, and an empty queue dispatches nothing (and says so).
4. Moving `Condition` (S1) touches plans and goals at once; it lands as one revision, tests unchanged.

## 6. Council

See [research/deterministic-guards-council-2026-12-21.md](../../research/deterministic-guards-council-2026-12-21.md).
Decision: pending.
