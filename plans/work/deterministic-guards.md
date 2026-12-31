---
work: plan
id: r4agg4zz
workstream: rcjhw814
short: Guards
audience: internal
---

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

| #   | Piece                                                             | Where                                                                                                                                   | What it does                                                                                                                                                             | D/M |
| --- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --- |
| I1  | Shared clause language                                            | `packages/kernel/src/clause.ts:1-302` (`Clauses.check`, `eachOutcome`, `countOutcome`)                                                  | `equals/in/matches/exists/lt/gt/before/olderThan`, `any`, `each`, `count`; three-valued (`holds/fails/unknown`)                                                          | D   |
| I2  | Guards                                                            | `plugins/guards/src/contracts.ts:49-135` (`QueryRead`, `ChecksRead`, `CommandRead`, `GuardSpec`), `evaluate.ts` `decide()`             | Reads query operations, holds clauses, `met/unmet/unknown` + residual (labels, max 20, `contracts.ts:14`) + `evidenceHash`; never calls a model                          | D   |
| I3  | Guard compile                                                     | `guards.compile`, `plugins/guards/src/compile.ts`                                                                                       | One model turn: sentence → guard + fixtures; trusted only when the fixtures decide right                                                                                 | M once, then D |
| I4  | Guard shadow / memo                                               | `guards.consult` / `guards.observe` (`contracts.ts:307-341`)                                                                            | Judge answer memoized per evidence hash; 3 disagreements propose a revision                                                                                              | D+M |
| I5  | **Condition probes** (the "condition guards")                     | `plugins/plans/src/condition-probes.ts:170-177` (`ConditionProbes.checks/guard/judge`), conditions in `plugins/plans/src/contracts.ts:41-80` | `Checks` (receipt first, transient rerun), `Guard` (guards.eval), `Judge` (decide.ask, timeout → unavailable), `Approval`, `Event`; plans and goals share it            | D (Judge: M) |
| I6  | Goal done-when                                                    | `plugins/goals/src/done-when.ts:28-42`, duplicate `GuardCondition` at `plugins/goals/src/contracts.ts:48-59`                            | Probe before each round, refuses `goals_complete` while not `met`                                                                                                        | D   |
| I7  | Goal self-heal                                                    | `plugins/goals/src/second-opinion.ts:60,111`                                                                                            | Judge second opinion when a condition fails; pause after disputes                                                                                                        | M advises |
| I8  | Decision callbacks                                                | `decide.ask` `plugins/decide/src/contracts.ts:61`; `DecisionAdvice` / `DecisionCallers` `packages/runtime-contracts/src/decision-advice.ts:52,101` | One judge seam; 12 declared callers (delegation `:1979`, integration-queue `:1093`, goals `:1026`, plans `:591`, agent-mail `:975`, backlog `:250`, memory `:293`, self-improve `:821`, watchtower `:292`, tools-core approvals `:228`, notification-routing `:441`, agent-loop questions `:1968`) | M, advisory only |
| I9  | Triggers pipeline                                                 | `plugins/triggers/src/pipeline.ts:132` (filter → loop → dedup → rate limit → action), actions `contracts.ts:44-72`                      | `Wake / StartRun / Invoke / Signal / Steps`, `{{event.*}}` templates (`template.ts:25`), dedup, 30/h default rate limit                                                   | D   |
| I10 | Trigger source `guard`                                            | `plugins/triggers/src/sources/guard.ts:67-120`                                                                                          | `guards.eval` every `1m`, fires on a **flip** after `stable` (2) agreeing reads; `unknown` never fires; first settle is baseline only                                     | D   |
| I11 | Other sources                                                     | `timer`/`cron` `sources/time.ts:65,108`; `run/thread/event/process/plugin` `sources/kernel.ts:52-438`; `landing` `sources/landing.ts:79`; `poll/script/github.pr/vcs.ref` `sources/commands.ts:180-331`; `operation/tests/webhook` `plugin.ts:512-557`; `goal.turns` `plugins/goals/src/source.ts:54`; `accounts.quota` `plugins/ai-accounts/src/quota-source.ts:166`; `fleet.worker` `plugins/fleet/src/worker-source.ts:48` | Edge events into the same pipeline                                                                                                                                       | D   |
| I12 | `wake_me`                                                         | `plugins/triggers/src/contracts.ts:414-455` (`wakeSources`: timer … landing)                                                            | Sugar over `triggers.create` with a `Wake` action. The **order** it carries is prose                                                                                     | D fires, M acts |
| I13 | Landing hooks                                                     | `landing` source (`sources/landing.ts:79-100`, polls `landing.history` every 30 s); base-status breaker `plugins/integration-queue/src/base-status.ts:4-20` (main-check writes per sha; holds lines while main is red) | Verdict events; hold/dispatch in code                                                                                                                                   | D   |
| I14 | Backlog ready queue                                               | `backlog.list ready:true` / `backlog.start` / `backlog.reconcile` (`plugins/backlog/src/contracts.ts:262,555,623`)                      | Claims (no double take), start = thread + workspace + `agent.run`; reconcile releases expired claims                                                                     | D   |
| I15 | Policies                                                          | `plugins/policies/README.md` (`policies.check`)                                                                                         | Deny rules on calls; refuse, never act                                                                                                                                   | D   |
| I16 | Spawn / check limits                                              | `machine.limits` / `machine.endSurplus` (`plugins/host-monitor/src/contracts.ts:222,232`), `checks.run` slots (owner-lessons L1)              | Refuse past a count                                                                                                                                                      | D   |
| I17 | Delegation sweeps                                                 | `resumeLimited` `plugins/delegation/src/plugin.ts:1751-1840` (every 60 s, words `limit-resume.ts:47`); `sweepStalled` `:1682-1742` (30 min) | `resumeLimited` already reruns a child whose turn failed on a plan/rate limit, after the reset it names. `sweepStalled` **reports** a stalled child to its lead and never restarts it | D   |
| I18 | Runs watchdogs and slots                                          | stall watchdog `plugins/runs/src/settings.ts:24` (off unless `afterMinutes` set), hung-call watchdog `:32` (default 30), `RunSlots` `maxRunningTurns` `settings.ts:20` / `run-slots.ts:92` (unset = unbounded) | A hard cap on concurrent turns already exists and queues the surplus; nothing sets it                                                                                     | D   |
| I19 | Main-check tick                                                   | removed 2026-12-31 with the full unit run (`LANDQ_MAIN_CHECK_EVERY`); left: the base-status tick and the post-push hooks `landing-host-steps.ts:548-558,664-689` | the base-status tick sees a new tip of main and records its static diagnostics; a manual push starts no tests                                                                           | D   |

Not found: any code that counts active turns against a band and dispatches; host-monitor has no load action (the
heavy-tsc detector `plugins/host-monitor/src/heavy-tsc.ts:42-92` only logs); policies are deny-only at call time. The
`landing` trigger source fires on `pushed | refused | cancelled` only; fleet ledger verdicts
(`landing-verdicts.ts:129-163`) publish no event. `decide.ask` gates deny when the judge errors (`plugins/decide`
gates `:115-143`); every other caller treats the answer as advice.

Reads the sweep needs, and whether one exists:

| Fact                                     | Read                                                                                                       | State                                                                                         |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Active turns machine-wide                | `runs.list { states: [running, waiting], kind: agent.turn, limit: 1000 }` (`plugins/runs/src/contracts.ts:489`) | exists; needs an R2 completeness declaration (below a limit). Cheaper counts: `runs.statusLines` working count (`:1267`), `server.clients` `activeTurns` (`plugins/server-clients/src/contracts.ts:114`), `delegation.running` |
| 1-min load                               | `machine.metrics` `.load.one` (`plugins/host-monitor/src/contracts.ts:69,167`)                                 | exists                                                                                        |
| Child silent N min                       | `RunSummary.lastActivityAt` (`plugins/runs/src/contracts.ts:155`), `pendingWait` (`:151`)                    | exists; "waiting on a named background job" and "workspace writes" have **no read** (S3)      |
| Latest run failed on a limit             | `runs.list { states: [failed], perThread: 1 }` + `reason` (`:148`)                                 | exists; reason text is free (W4 open field: regex only)                                       |
| Queue length / megaland running          | `landing.queue` (`plugins/integration-queue/src/contracts.ts:545`); megaland has no marker                  | length exists; "megaland running" needs a label read (S5)                                     |
| Account window                           | `accounts.quota` (`plugins/ai-accounts/src/contracts.ts:349`), source `accounts.quota`                     | exists                                                                                        |
| Ready work                               | `backlog.list { ready: true }`                                                                             | exists; asks and plan rows are not in it (S6 mirrors them)                                    |
| Base status after a manual push          | `vcs.ref` source on `main@origin`; base-status records are files, no operation                             | source exists; `landing.baseStatus` query and a main-check mutation missing (S7)              |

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

| #  | Addition                                   | Shape                                                                                                                                                                                                                                                                                         | Why                                                                                                     |
| -- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| A1 | Source `condition` (replaces `guard`)      | `{ condition, every, want: met\|unmet, fire: flip\|while, stable: 2, cooldown?, unknownAfter?: n }`. `flip` = today's `guard` source. `while` fires on every evaluation the status is not `want`, at most once per `cooldown`. `unknownAfter: n` emits one `stuck` event after n unknowns in a row. | The overnight rules are **level** rules ("while active < 10"), not edges. `unknownAfter` stops a dead read from silencing a rule. |
| A2 | Structured residual                        | Verdict gains `items: [{ label, item }]` (bounded, same 20 cap) beside `residual` labels                                                                                                                                                                                                       | A per-item action needs ids (runId, threadId), not text                                                 |
| A3 | `ForEach` step                             | `{ _tag: 'ForEach', over: 'event.data.items', max: n, steps: [StepAction] }`, each step rendered with `{{item.*}}`; per-item dedup `{{trigger.id}}:{{item.label}}`                                                                                                                             | Restart each hung child, one at a time, bounded                                                         |
| A4 | `Decide` step                              | `{ _tag: 'Decide', question, criteria, evidence, model?, on: { pass: 'continue', fail: 'skip' } }` through `decide.ask` with the guards memo (I4); `unavailable` = `skip`                                                                                                                       | The judgment parts stay a gate; the judge never chooses the action, only vetoes it                     |
| A5 | `cooldown`                                 | Per trigger (and per item under `ForEach`): no fire within it after a fire that ran                                                                                                                                                                                                             | `while` without it is a loop                                                                            |
| A6 | `delegation.fill` mutation                 | `{ target, cap, loadBelow, source: { backlog: { ready: true, tag? } }, agent, account?, max }`: reads active turns and load itself, starts `min(target-active, cap-active, max)` ready items with `backlog.start`, never above `cap` or `loadBelow`, returns what it started                    | Arithmetic and claiming in one atomic place, not in a template; reusable by any lead                    |

What stays the model's: splitting work into tight backlog items (Opus), the `Decide` gates (flash), and doing the
started item (executor). What leaves the model: **whether** and **how many** to dispatch, **when** a child is hung,
**which** child to restart, **when** to call a megaland, **when** a landed line restarts serve.

**Judgments are decision callbacks (owner, 2026-12-21).** A reconciler's `Decide` step is a `DecisionCallers` caller like
the 12 that exist (I8), not a private model call. Each rule that has a `Decide` step declares
`reconciler:<rule name>`, with its question, its advice setting (`off | decide`) and `active`, so `decide.callers` and
Settings › Decide list it. The ask goes through the same `decide.ask` chain, cheapest answer first:

1. The guard around, when the step names a `guardId`: a code verdict, cost 0.
2. The evidence rules (`exit code` regexes): cost 0.
3. Jev, the external classifier, when it is enabled.
4. Only then the cheap judge turn (flash).

The result is semi-deterministic code checks plus very cheap judgments. Code decides whether a rule applies. Config
decides who judges. A judgment can only veto the action, and a timeout or `DecideRefused` skips it (§2.3.2).

Which rules have a judgment part:

| Rule | Judgment | Caller |
| ---- | -------- | ------ |
| R1 load band | none: arithmetic in `delegation.fill`. Whether an item is ready to start is the existing `backlog` `readiness` caller, which `backlog.start` already asks | (backlog `readiness`) |
| R2 hung child | yes: "hung, or in a long legitimate step?" over the tail, after the three clauses matched | `reconciler:restart-hung` |
| R3 crash restart | yes, optional: "a transient crash worth a fresh session, or a deterministic failure that will crash again?" over `reason` + tail | `reconciler:restart-crashed` |
| R4 megaland | none to order it. The megaland lead's own judgment stays a turn | — |
| R5 line lands → do Y | none | — |
| R6 base status | none: main-check records are facts | — |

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
{ "id": "active-turns", "reads": [
    { "as": "runs", "op": "runs.list", "input": { "states": ["running", "waiting"], "kind": "agent.turn", "limit": 1000 } },
    { "as": "host", "op": "machine.metrics", "input": {} } ],
  "clauses": [ { "count": "runs", "where": [], "gt": 9 } ] }
```

```json
{ "name": "load band", "source": { "type": "condition", "config": {
    "condition": { "_tag": "Guard", "guardId": "active-turns" }, "want": "met", "fire": "while", "every": "5m", "cooldown": "5m", "unknownAfter": 3 } },
  "action": { "_tag": "Invoke", "operation": "delegation.fill", "input": {
    "target": 12, "cap": 20, "loadBelow": 14, "max": 6, "agent": "executor",
    "source": { "backlog": { "ready": true } } } } }
```

The cap of 20 already has a home: set `runs.maxRunningTurns: 20` (I18), and the 21st turn queues instead of running.
That is config, today. `delegation.fill` keeps only the floor (target) and the load gate (`loadBelow`); S4 makes
`agent.delegate` refuse with `LoadCapReached` when load ≥ `loadBelow`, so a lead dispatching by hand obeys it too.

### R2 Hung child: interrupt and rerun

```json
{ "id": "no-hung-children", "reads": [
    { "as": "live", "op": "agent.liveness", "input": { "states": ["running"] } } ],
  "scope": "live.items", "label": "threadId", "satisfies": "none",
  "clauses": [ { "path": "item.lastActivityAt", "olderThan": "30m" },
               { "path": "item.waitingOn", "equals": [] },
               { "path": "item.workspaceWrittenAt", "olderThan": "30m" } ] }
```

```json
{ "name": "restart hung", "source": { "type": "condition", "config": {
    "condition": { "_tag": "Guard", "guardId": "no-hung-children" }, "want": "met", "fire": "while", "every": "10m", "stable": 2 } },
  "action": { "_tag": "ForEach", "over": "event.data.items", "max": 3, "cooldown": "60m", "steps": [
    { "_tag": "Decide", "question": "Is this turn hung rather than in a long legitimate step?",
      "criteria": "hung = no tool output and no model output for 30 min and no named wait", "evidence": "{{item.item.tail}}" },
    { "_tag": "Invoke", "operation": "agent.interrupt", "input": { "threadId": "{{item.label}}", "force": true } },
    { "_tag": "Invoke", "operation": "messages.send", "input": { "thread": "{{item.label}}", "parts": [{ "_tag": "Text", "text": "Interrupted after 30 min of silence; continue the task from where it stopped." }] } },
    { "_tag": "Invoke", "operation": "agent.run", "input": { "threadId": "{{item.label}}" } } ] } }
```

`agent.liveness` is new (S3): per running turn, `lastActivityAt`, `waitingOn` (enabled triggers whose `wake_thread` is
that thread, background shell jobs), `workspaceWrittenAt` (newest mtime under its workspace, bounded walk), `tail`
(last 20 lines). The `Decide` gate is optional; the three clauses already match the prose rule. `sweepStalled` (I17)
already finds the same children every 30 min and only mails the lead: S3 reuses its query, and R2 is the missing act.

### R3 Limit-failed child: restart on a fresh session

```json
{ "id": "no-limit-failed", "reads": [
    { "as": "failed", "op": "runs.list", "input": { "states": ["failed"], "kind": "agent.turn", "perThread": 1, "limit": 200 } } ],
  "scope": "failed.items", "label": "threadId", "satisfies": "none",
  "clauses": [ { "path": "item.updatedAt", "olderThan": "6h", "not": true },
               { "path": "item.reason", "matches": "(?i)limit|claude exited|keeper ended|sign.?in" } ] }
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
{ "id": "queue-under-50", "reads": [
    { "as": "q", "op": "landing.queue", "input": {} },
    { "as": "mega", "op": "threads.list", "input": { "label": "megaland", "running": true } } ],
  "clauses": [ { "any": [ { "count": "q", "where": [ { "path": "state", "in": ["queued"] } ], "lt": 50 },
                          { "count": "mega", "where": [], "gt": 0 } ] } ] }
```

Action (`fire: while`, `every: 15m`, `cooldown: 3h`): `Invoke agent.delegate` with agent `claude-code` / Opus, one task
rendered from a fixed template (the megaland checklist: per-line tsc+lint precheck on the fleet, drop reds to their
owners, one full gate on survivors, log landed/refused/wall time), label `megaland`. The **decision** to megaland is
code; the megaland itself stays an Opus lead, as today.

### R5 "When line X lands, do Y"

Not installed for :7340: land-follow already restarts serve after the lander pushes (owner, §6). The shape below is for a Y
nothing else owns. Already expressible, today, with no new code: source `landing { bookmark }` (I13, `once: true`) and a `Steps` action.

```json
{ "name": "keeper handover landed → restart serve", "once": true,
  "source": { "type": "landing", "config": { "bookmark": "l-<handover-line>" } },
  "where": [ { "path": "data.state", "equals": "pushed" } ],
  "action": { "_tag": "Steps", "steps": [
    { "_tag": "Invoke", "operation": "runs.handover", "input": { "hot": true } },
    { "_tag": "Invoke", "operation": "agents.send", "input": { "to": "thread:0f26f62f-…", "body": "serve restarted on {{event.data.commit}}", "wake": false } },
    { "_tag": "Invoke", "operation": "agents.send", "input": { "to": "thread:ef074136-…", "body": "serve restarted on {{event.data.commit}}", "wake": false } } ] } }
```

The gap is habit, not code: the sweep prompt said it instead of creating this. Rule for leads (one AGENTS.md line):
any "when X happens, do Y" with a mechanical Y is a trigger, never a sentence in a sweep. `config.set` after megaland
pass 3 is the same shape (source `run { runIds: [pass-3] }`, `Invoke config.set`).

### R6 Base status after a manual push to main

Source `vcs.ref { ref: "main@origin" }` (I11) → `Invoke landing.mainCheck { sha: "{{event.data.sha}}" }` (S7), which
runs main-check on the fleet and writes the base-status record (I13). the base-status tick already looks for a new tip (I19), so
today a manual push is seen within 5 min: R6 is only a fast path. S7 shrinks to the `landing.baseStatus` read (so a
guard can hold on "main is green") and is optional.

### Not a reconciler

"Drain `claude-v` before its reset" is a routing preference: `delegation.fill`'s `account` with an `accounts.quota`
precondition (`account: { prefer: "claude-v", whenWindowBelow: 0.9 }`), not its own rule. "New owner asks become
workstream asks" is the asks intake, unchanged.

## 4. Slices

Order (owner, 2026-12-22: "we will need to prio this once the current goals are 100% finished"): this plan is the first work after the four
current plans. Before slice 1, a survey lists the checks written by hand today that a guard could replace (owner, same message: "think if
there are stuff we could refactor using this rather than some currently hardcoded stuff").

How the four words fit together: an **operation** does the work; a **guard** is a condition checked before or around an operation (its `admit`
or `around` phase); a **decision callback** answers when the condition needs a judgment instead of code; a **composition** wires several
operations, guards and decisions into one flow. They mix. The overlap to remove is the condition itself, written today in guards, in plan
steps, in a goal's done-when and in triggers: §2.1 makes it one.

Size: S ≤ 150 lines, M ≤ 400. `Exec` = a flash executor can do it from this text; `Opus` = needs design judgment or
cross-plugin moves. Every check is the one file's test with `--run`, on the fleet runner (`node --run test:remote`).

| #   | Slice                                                                                                                                   | Files                                                                                                                        | Falsifier test (fails before, passes after)                                                                                                                          | Check                                                              | Size | Who  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---- | ---- |
| S0  | Replay: evaluate R1–R4 clauses against the 2026-12-20/21 journal (read-only DB copy), hour by hour                                      | `.tmp/det-guards/2026-12-21/replay.ts` (scratch, not landed), report in this plan §0                                         | n/a: it **is** the falsifier. Pass = R1 `unmet` (active < 10) for ≥ 3 h of the overnight window                                                                       | `node .tmp/det-guards/2026-12-21/replay.ts`                         | S    | Exec |
| S1  | Extract `Condition` + `ConditionProbes` into `@notrecode/guards/conditions`; plans and goals import it; delete goals' duplicate           | `plugins/guards/src/conditions.ts` (moved), `plugins/plans/src/{contracts,conditions}.ts`, `plugins/goals/src/{contracts,done-when,second-opinion}.ts`, package exports | `plugins/guards/test/conditions.test.ts`: a goal and a plan step on the same `Guard` give the same verdict object; the moved `plans`/`goals` tests pass unchanged       | that test + `plugins/goals/test/done-when.test.ts --run`            | M    | Opus |
| S2  | Structured residual `items` on the guard verdict (A2)                                                                                    | `plugins/guards/src/{contracts,evaluate}.ts`                                                                                 | `plugins/guards/test/evaluate.test.ts`: a scoped unmet guard returns `items[0].item.threadId`                                                                         | that file `--run`                                                    | S    | Exec |
| S3  | `agent.liveness` query: lastActivityAt, waitingOn, workspaceWrittenAt, tail; R2 completeness declared                                    | `plugins/delegation/src/{contracts,liveness}.ts`                                                                             | `plugins/delegation/test/liveness.test.ts`: a turn with a wake trigger lists it in `waitingOn`; one with a fresh file has `workspaceWrittenAt` within the test's clock | that file `--run`                                                    | M    | Exec |
| S4  | `delegation.fill` (A6) + `agent.delegate` refusing past `cap`/`loadBelow` with `LoadCapReached`                                          | `plugins/delegation/src/{contracts,fill}.ts`, `plugin.ts`                                                                    | `plugins/delegation/test/fill.test.ts`: 8 active, target 12, cap 20 → starts 4; 20 active → 0; load 15 → 0; two concurrent fills never exceed cap                      | that file `--run`                                                    | M    | Opus |
| S5  | Source `condition` (A1) replacing `guard`, with `want`, `fire: while`, `cooldown` (A5), `unknownAfter`                                   | `plugins/triggers/src/sources/condition.ts` (from `guard.ts`), `contracts.ts`                                                | `plugins/triggers/test/condition-source.test.ts`: `while` fires each eval past cooldown, never on unknown; 3 unknowns emit one `stuck`; `flip` behaves as `guard` did     | that file `--run`                                                    | M    | Exec |
| S6  | `ForEach` (A3) and `Decide` (A4) steps in the pipeline                                                                                   | `plugins/triggers/src/{contracts,pipeline}.ts`                                                                               | `plugins/triggers/test/steps-foreach.test.ts`: 5 items, `max: 3` → 3 runs; a `Decide` fail skips the item's later steps; a judge timeout skips                          | that file `--run`                                                    | M    | Opus |
| S6b | Reconciler judgments as decision callbacks: each trigger with a `Decide` step declares `reconciler:<name>` through `DecisionCallers` (question, advice setting, active) and asks through `decide.ask` (via the operation registry, §6.6) | `plugins/triggers/src/{plugin,decide-step}.ts`                                                                              | `plugins/triggers/test/decide-callers.test.ts`: `decide.callers` lists `reconciler:restart-hung`; a `Decide` naming a met `guardId` passes with `decidedBy` guard and cost 0, and no judge turn runs; advice `off` skips the step's veto | that file `--run`                                                    | S    | Exec |
| S7  | `landing.baseStatus` query + `landing.mainCheck` mutation over the existing base-status records and main-check                           | `plugins/integration-queue/src/{contracts,landing-exposures,base-status}.ts`                                                 | `plugins/integration-queue/test/base-status-op.test.ts`: a record for sha X is returned; an unknown sha is `unknown`, never green                                       | that file `--run`                                                    | S    | Exec |
| S8  | Megaland label + `threads.list { label, running }` read, if missing                                                                     | `plugins/threads/src/contracts.ts`                                                                                           | `plugins/threads/test/list-label.test.ts`                                                                                                                             | that file `--run`                                                    | S    | Exec |
| S9  | Asks and plan rows mirrored as backlog items (`tag: ask` / `plan`), so `delegation.fill` has one ready queue                             | `plugins/workstream/src/asks.ts`, backlog sync                                                                               | `plugins/workstream/test/asks-backlog.test.ts`: an `owner:agent state:open` ask appears `ready`; answering it closes the item                                         | that file `--run`                                                    | M    | Opus |
| S10 | Install R1–R6 as config (`triggers/*.json` file origin) and strip the rules from `trg_773b8c78`'s prompt; the sweep keeps only judgment | `~/.notrecode` config (not the repo), one AGENTS.md line (R5 habit)                                                          | `triggers.history` shows R1 firing in the first 10 min after a forced dip below 10                                                                                     | `notre triggers history --id <R1>`                                   | S    | Opus |

Order: superseded by the council (§6.1): S0 → S4 → R1 on a timer → (S9) → primitive (S6b right after S6). The cap (`runs.maxRunningTurns: 20`)
is already live; R5 is not installed (§6, owner answers).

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
Seats: opus 7, astra 8, flash 8 (median 8). Decision: **adopt the reconciler, amended**. These amendments override §2–§4
where they differ:

1. Order: S0 → `runs.maxRunningTurns: 20` (config) → S4 → install R1 as `timer 5m → delegation.fill` (no guard in front;
   `fill` does nothing without a deficit) → S9 if S0 shows an empty ready queue → S1, S2, S3, S7, S8 → S5 → S6 → S10.
   Build the primitive only once R1 has held the band through repeated deficits.
2. "Active" counts running turns that are doing work. It excludes turns parked on a human question or a named wake
   (`pendingWait`) and excludes the orchestrator itself. Counting `waiting` turns over-dispatches against parked slots.
3. `fill` reserves capacity atomically (active turns + pending starts, released on failure) and rechecks load at
   admission. Serialized backlog claims do not bound capacity. It returns its reads and `started`, `emptyQueue` and
   `refusedLoad` as separate counts.
4. S0 replays "could have started", per tick: active turns, load, ready backlog count, open asks and plan rows, quota.
   A deficit alone does not prove dispatch was possible.
5. R2 uses no model by default. `Decide` stays an optional veto step and never a `Judge` inside a condition (that would
   break replay). Stability is per run. The exact run is revalidated right before the interrupt, and `agent.run` waits
   for the interrupt to finish.
6. `Judge` reaches `decide` through the operation registry, never a package import (guards ↔ decide cycle).
7. Dead-man switch: a reconciler that has not evaluated in 90 min mails the owner. Stuck and dead-man mails are
   `wake: false`.
8. `fire: while` acts on the first stable mismatch after startup. Its cooldown persists across restarts.
9. Reconcilers carry `kind: reconciler` so `triggers.list` can filter them.

Owner answers (2026-12-21):

1. `runs.maxRunningTurns` has been 20 live since 2026-12-21 around 11:50 (profile source, owner OK). The cap half of R1 is
   done. Overnight it was unset, so the cap did not cause the low count.
2. R5 is **not** installed as a trigger. land-follow already restarts :7340 after the lander pushes, and a second
   restarter would race it. R5 stays an example of the "when X lands, do Y" shape, for a Y that nothing else owns.
3. "Active" excludes turns waiting on a human or a wake, and the orchestrator (§6.2), as decided.
4. S0 goes to an executor now. Then S4 (`delegation.fill`) and the R1 timer go to executors, with Opus reviewing.

The line for a run slot (orchestrator, 2026-12-23, `DECIDED`):

1. A thread marked `runs.goesFirst` (a setting of that thread only) takes the next free slot before older turns, for a
   landing lead or a coordinator. Marked threads are oldest first among themselves. No running turn is stopped for one,
   and the mark is read when a slot frees, so marking a thread helps a turn that already waits.
2. A queued turn says its place ("Waiting to start: 5 ahead, 20 of 20 slots taken") in `runs.get`, `runs.list`, the thread's header and
   its conversation, where "Working" stood before.
3. The line is the installation's: turns driven by another process on the same home stand in it too (`run_line`), and a
   server that is gone loses its places after 10 s.
4. A turn in line is not running. The bar ("20 running · 7 in line"), the list's numbers and a parent's words about its
   subagents read one operation, `threads.counts` (`working`, `inLine`, `waiting`, the same per parent in `subagents`);
   it says this server's numbers, with each paired server's named beside them (`elsewhere`), never summed.
5. The look passed the visual council in round 2 (Opus 7, Astra 9, Flash 8; round 1 was 5, 7, 6):
   [research/slot-line-2026-12-24.md](../../research/slot-line-2026-12-24.md). No estimate of the time left: turns last
   from seconds to days, so a number would be a guess.

- [x] A turn driven by another process on the same home (a terminal, the daemon) stands in the same line for a run slot. Drop this item if the plan "terminal joins the live server" (`j4t7kx2m`) lands and no other process drives turns — done 2026-12-24: main holds `8897a1d2fb59` and `9735e318a610` ^s7tq2wxn
- [x] The thread list says the same as the slot line: Running's header ("2 · 3 in line · 1 on build-box") and a folded parent ("1 running · 2 in line · 1 waiting") read `threads.counts`; a compact row in line says "5 ahead" where its age stands, so its title is cut before its place (asks ae43hp24, cb1z5n51) — done 2026-12-24 ^w4nq8rtc
- [x] A thread that only waits leaves Running, in the list and in its counts, and says what it waits for. With it: a parent whose own turn ended, with no wake, and whose subagents all stand in line stands with them, not under Earlier; today Running's header counts those subagents while their parent is elsewhere (review of `^w4nq8rtc`, 2026-12-24) — done 2026-12-26: the group Waiting, `plugins/threads/test/thread-sections.test.ts` ("a thread that only waits leaves Active") ^h6vk2mzt
- [x] An optional time limit on one subagent, set when it is created or later, off by default (owner, 2026-12-23, ask 7ckyd2b4: "an optional time limit could be set at creation time or later on"). Time in line and waiting count; at the limit its turn stops, its work is kept and its parent is told. `runs` already has `timeout_millis` and `deadline_at`. Verified by time-limit.effect.test.ts and subagents-card.effect.test.ts in fleet run 3b798241125b288e and the server tests in 59a5e8af9535d603. ^tmbmt4kd
- [ ] **WAITS FOR THE OWNER** Should a thread whose usage limit resets by itself stand under Waiting instead of Needs you? Two of three seats said yes on 2026-12-26; it stays under Needs you until they answer ^qtawt5rs
- [ ] No pattern a person or an agent writes can hold up the server. The first line is done (2026-12-26): triggers, guards, plan steps and the `mcp` tool search match with `re2js`, in time that grows with the text only (`packages/kernel/src/pattern.ts`). Left: the readers named below, each on the same helper. Not urgent: it starts when the orchestrator gives the next slot (orchestrator, 2026-12-24) ^r3gxsw7k
  - Done: trigger source `match` and eval file scorers (`plugins/evals/test/scorers.test.ts` covers Unicode, inline flags and refused lookahead).
  - Policies completed 2026-12-31. Tool globs and input expressions use the shared compiler. `plugins/policies/test/policies.test.ts` proves unsupported expressions deny both actual and simulated calls and cannot be saved.
  - Agent presets completed 2026-12-31. The agent loop and MCP share the RE2 check. QA and research path exceptions test the target path separately. Proof in runtime-contracts and MCP tool-policy.test.ts and agent-presets.test.ts.
  - Page slots compile patterns while decoding contributions. The page uses the compiled matcher and hides items with invalid patterns. Regression sources in `packages/runtime-contracts/test/slot-when.test.ts` and `apps/web/test/bundle-budget.test.ts`. The repaired bundle awaits the batch gate.
  - Left: external hook matchers and federation redaction.
  - Rule for each: a guard, a policy or a tool rule whose pattern is refused or cannot run never lets the call through; it refuses or asks a person, with the reason. One planted test per kind.
  - `fs.grep` keeps its separate process and its time limit.
  - What a writer notices: looking ahead or behind, repeating an earlier group and long property names (`\p{Letter}`) are refused with what to write instead. `.` also matches a carriage return and U+2028. `(?i)` works.
  - A refused pattern in a saved trigger or guard decides nothing, `not: true` included; before, an unreadable one read as "does not match", which `not: true` turned into a hit.
  - Live server, 2026-12-26: 4 saved triggers and no guard have a pattern; none is refused. Why this engine: [plans/15](../15-inspiration.md).
- [x] Landing waits that ask at the same moment where their change stands share one git run with a fresh answer. After the start of 833ce699026e on 2026-12-24 each wait ran its own: 37 runs in 11 minutes, the slowest cut at 60 s. Build on de2fce13's change of `landed-elsewhere.ts` (owner ask 7ckyd2b4) — done 2026-12-26: main holds `3759ccd3e58` ^gr3h7npw
- [x] A run trigger that named a state a run can leave (`running`, `waitingApproval`) fired for a past one: the source reads the run's history from its start. 24 Dec: trg_f7b139ad waited for run e50c2784 to go back to `running` and fired at once, while the run stood in `waitingApproval`. A state from before the trigger was made now counts only while the run still stands in it. Proof: `plugins/triggers/test/run-past-state.test.ts`. ^rnstate7
- [x] A one-time landing trigger whose filter drops the last verdict waits for ever: `where data.verdict in [pushed, refused]` lets `cancelled` and `unqueued` pass unseen (24 Dec: trg_30ba8abe, trg_66c3753f). A final verdict the filter drops ends the trigger and wakes its thread with that reason; creating one says which endings it leaves out. Ask 7ckyd2b4 — done 2026-12-26: main holds `31f70047d51` ^wf7dr9pk

## Restarting a finished subagent on its last words (measured 2026-12-26)

`delegation.handbackAdvice` reads the last answer of a completed subagent (a regex, then `decide.ask`) and restarts the
subagent once when it seems to have handed its task back. Between 20 and 26 December it read 369 endings and restarted
99. Of the 92 restarted endings that could be read by hand, 2 were true stops, 51 were waiting for something (24 of the
92 had an armed wake) and 27 were done. The regex alone was right on 0 of 9. None of a sample of 74 endings it left alone
was a stop. One reader, not blind, labelled them; whether a restart still did useful work was not measured. The council
(three seats, median 8 out of 10) preferred to switch it off and keep a record. `DECIDED` by the owner on 2026-12-26
(question da40708b), replacing their default of 2026-12-20: a subagent is started again only when it stopped without an
answer. `stopped` is the default of `delegation.handbackAdvice`; `decide` brings the reading of the last words back.

A rule without a model was then replayed over the same records (2026-12-26), as they stood at each ending:

| Rule                                                                      | Needless restarts, of the 92 | Real stops caught, of the 4 known | Restarts among the 270 left alone |
| ------------------------------------------------------------------------- | ---------------------------- | --------------------------------- | --------------------------------- |
| Today: regex, then Jev                                                    | 90                           | 2                                 | 0                                 |
| Nothing can wake it (no trigger, background command or child)             | 49                           | 3                                 | 249                               |
| The same, and it neither mailed its parent that turn nor marked an ask built | 35                        | 3                                 | 223                               |
| Nothing can wake it, and its turn ended on a tool call, without an answer | 0                            | 3                                 | 2, both real stops                |

No record says "done", so "nothing can wake it" alone restarts finished subagents too. The last rule was found while
looking at these cases and rests on 3 stops, so it still has to prove itself on new ones. It misses the stop that ended
in a sentence ("… and hand over") with a trigger armed. The 2 stops it adds were missed by today's check, which skips an
ending without text. Of the 51 waiting subagents 40 had a trigger, a command or a child; 11 had nothing recorded.

- [ ] Look at the restart rule again after about 20 real stops, a small local classifier included. For that, record for each completed subagent its armed wakes and live jobs, how its text ends and whether someone had to rescue it later; failed and cancelled runs too. Restarts on the last words are off by default since hc3rvn7t. Our own classifier missed the bar on 2026-12-26 with one real stop to test it on (SM3 in [plans/15](../15-inspiration.md)); this record would give more. From ask yg47yzaz ^hb7stp4r
- [x] delegation.test.ts on a test host (42 passed, 02024974d795a5a6), queries in plugins/delegation/README.md. A subagent that ends its turn with an armed wake is reported to its parent as waiting, not as finished; and count how many wait with nothing recorded that would wake them. Found under yg47yzaz; starts with hb7stp4r, which records the same facts ^hb4wkq2n
- [ ] Handover for hb4wkq2n and hb7stp4r, including static checks and checking the read-only queries on scratch data. Deferred by the orchestrator until the batch pass. Turn snapshots are in delegation_turn_waits. Correlate later rescues when reviewing the sample for hb7stp4r. ^r4hw7kt3
- [ ] Say in Settings › Decide that Jev, an outside service, receives each subagent's task and last answer when `delegation.handbackAdvice` is set to `decide`. Less urgent since hc3rvn7t: by default nothing is sent. Found under yg47yzaz ^hb9jevp3
- [x] Restart a completed subagent once when its turn ended on a tool call without an answer and nothing can wake it; no text is read. Asked for by the orchestrator (mail cba6d260) under yg47yzaz. Built as the value `stopped` of `delegation.handbackAdvice` and made the default on the owner's answer (question da40708b, 2026-12-26); landed the same day (`209ae34e88c`) ^hc3rvn7t
- [ ] Low priority, no recorded case since 24 December: a background command that runs past the watch limit (`claudeBackgroundPinMs`, 4 hours) ends its watch silently, its subagent counts as finished, the command is then stopped and nobody is told; read from the code, not tried. ^hd5pnw2k
      Possible repair: tell the agent once at the limit. An earlier version of this row said 30 minutes, which was the limit until `965842e0000f` raised it on 24 December, and counted 2 commands as stopped by a restart; the one after that change had already been stopped about 27 minutes before its restart. Found under yg47yzaz
- [ ] Settle the licence of the title model's training rows before the model is given to anyone else: most of its invented messages and titles were written by Codex, and nobody has checked whether its terms allow passing on a model trained on them. Until then it stays on our own machines. Found under zvewtwqt; SM6 and SM8 in [plans/15](../15-inspiration.md) ^hcezgr2f
- [ ] Measure whether a small local model can tell which mails between agents need to wake the receiver now and which can wait for its next turn (about 3,700 mails a day). First only on past mails, with a word-count model, connected to no live mail; it stops there if it cannot spare 10 % of the turns while keeping 99 % of the needed wakes. Starts once the title model is settled. Found under zvewtwqt ^hf0n9jtm
- [x] The PC with the RTX 4070 saw one of its two memory sticks after they were moved; both pressed in again, and Windows shows 32 GB in A2 and B2 (_measured_ 2026-12-30). Crashes are counted from there against the time before ^mst7k2qd
- [ ] Train flan-t5-base for thread titles (SM6 in [plans/15](../15-inspiration.md)). It runs on a test host that is also used for games, so it has to pause by itself. Trained under that guard (ask jvpt9rf0): 3956 steps in about 40 minutes, held-out loss 3.58 → 1.83, card at most 77 °C, titles written for the 175 invented test messages. What is left: the blind judge round on all 175 with the free DeepSeek judge; it starts again on 1 January ^cg3c9fta
  - First blind round, 40 of those messages, judged by Haiku 5.5: flan-t5-base 5.88 of 10 (10 % bad), flan-t5-small 5.33 (25 %), Claude 8.20. Base minus small is +0.55, between -0.05 and 1.10, so the lead over small is not sure yet.
  - Second blind round, all 175, judged by Haiku 5.5: flan-t5-base 6.26 of 10 (10.9 % bad), flan-t5-small 5.45 (21.1 %), Claude 8.39. Base minus small is +0.82, between 0.50 and 1.13. The goal of 6.5 is missed by 0.24; a longer run and a title picker with four checks (language, unknown letters, repeated words, cut words) go into the DeepSeek round next to it.
- [ ] Propose more or better training rows for the title model's meaning errors, with numbers: about 12 of the 19 bad titles in the 175-message round get the meaning wrong, which the title picker's checks cannot fix. Starts when the DeepSeek round shows whether the longer run and the picker close the gap to 6.5 (orchestrator, mail 33593c4e; wake trg_99131ae3) waits:cg3c9fta ^t7rw2kna
- [ ] Prove the title trainer resumes exactly: on a tiny fixed fixture, stop at a pause, resume, and compare the next batch, the optimizer step, the learning rate, the loss, the final logits, the sampler and the random state against an uninterrupted run. Starts when the graphics card is free (ask c8fkeanh) ^vr3ct8wy
- [ ] A remote step that hangs must wake the agent that started it: on 31 December a one-minute step on the test host finished at 09:00, but the SSH session that started it never returned and no notice came, so the host sat idle until 11:24. Each long or remote step gets a timeout or a run trigger that wakes the agent, never silence (orchestrator, mail a1918c09) ^w4hngs7e
- [ ] Resume flan-t5-large training and the 1/4-core fp32/8-bit timing on a test host that is also used for games; starts again when the orchestrator says so (ask rzac8bng) ^qz7m4kd2
