# Swarm: a DAG of cheap agents over one cached prefix

Owner ask (2026-12-08, through the web-ux lead): a way to run a **swarm** of 3–15 cheap agents on one task whose steps
are truly parallel. A spec becomes a task graph; each task owns declared paths in its own jj workspace, and the claims
are checked at merge so two agents never land on one file; every child shares one byte-identical cached prompt prefix
(the spec and repo context once, a tiny per-task suffix), then a join/integration step, retries and a budget cap — with
proof that it saves wall time or tokens at a good success rate.

Status: `CANDIDATE` (S1–S4 built and proven by real runs; **S5 measured the gate and it failed**, so the plugin stays
off by default and S6 is not started; [§5.4](#54-s5s-measurement-2026-12-08-cachyos) has the numbers). Verified against
main `190c0f28` on 2026-12-08, updated after S5 on cachyos. Related: [plans-as-steps](../32-plans-as-steps.md), [fleet order dispatch](../../docs/guide/fleet-order-dispatch.md),
[delegation](../../plugins/delegation/README.md), [workflows](../../plugins/workflows/README.md),
[best-of](../../plugins/best-of/README.md), [agent-loop prompt cache](../../plugins/agent-loop/README.md#cache-and-the-frozen-prefix).

Council round 1 (2026-12-08, two Flash seats and Sol run from the shell) read this plan and its findings are folded in
below; the verbatim answers and a findings table are in [swarm-council-2026-12-08](../../research/swarm-council-2026-12-08.md).
The item-attachment question (§7) also has an outside read: [swarm-work-items-2026-12-08](../../research/swarm-work-items-2026-12-08.md).
Round 2 is the Opus council seat and the owner's rule-15 addition (§9): its findings verbatim, then the amendments they
produced (D11, D12, the S2 cache threshold, the S3 acceptance test, the one-layer gate and the short-tool-list arm).

## 0. Design decisions

| #   | Decision                                                                                                                                                                                                                                                                                                            | Status      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| D1  | A new off-by-default `@notrecode/swarm` plugin. `workflows.run` keeps its semantics (shared workspace, no retry, no merge); the swarm **calls the same** DAG layer planner and ownership rule, moved once into a shared package (§9, D12) instead of growing a second one.                                                                                        | `PREFERRED` |
| D2  | Each task's thread and workspace are started on the loop `bestof.start` runs (`threads.create` + `workspaces.create { base }` + `agent.run` + `runs.watch`, `plugins/best-of/src/plugin.ts:328-450`), **extracted into one shared function** (D12) that `bestof.start` and `swarm.start` both call, so the packet's base is exact and 15 tasks fit one run tree; only the response-based spacing is reused from delegation (`makeStagger`, `stagger.ts:4`). `agent.delegate` is left untouched: its isolated mode pins no base and caps at 8 tasks per call, 8 unreported children. | `PREFERRED` |
| D3  | The prefix contract: each child inherits the coordinator's agent, so tools and system prompt are byte-identical (what `agent.context.prefix.hash` attests); the packet's `spec` block is the identical head of the first user message and the per-task suffix is its tail. Equal hashes prove only tools and system (`prefix.tokens` is system + tools, `agent-loop/src/context-report.ts:109`), so the proof is empirical and **quantitative**: the **second child's first call** in `usage.requests` serves the shared prefix — its `cachedTokens / inputTokens` at or above `prefixShareThreshold` (0.9, the call is the shared head plus a ~40-token tail) — while a spec-moved control run **inside S2** (the same bytes behind task-specific text) reports a materially lower share. A nonzero `cachedTokens` alone does not pass. S2's real run (2026-12-08) replaced the plan's literal `cachedTokens ≥ tokens(system + tools + spec)` estimate: four characters to a token over-counts the provider, so the estimate (7 379) exceeded the whole measured call (6 654) and a 98 % hit still failed it (§5.1). | `PREFERRED` |
| D4  | A task declares `own`: 1–64 exact POSIX files, validated by the rule `plans.previewOrders` already applies (exact, disjoint, case-safe, no glob/dir/traversal/reserved segment). After the task and again before landing, its actual changed paths must be a subset of `own`; an escape fails the task and names the paths. | `DECIDED` (owner ask) |
| D5  | One retry policy per task: attempts default 1 (max 2), and a **failed** task's retry is a fresh attempt — its own thread, a fresh workspace branched from the same input revision, and the attempt before's failure appended after the suffix (the shared head stays byte-identical, so the retry still hits the prefix). One policy (`retry.attempts`), one start loop (`@notrecode/fanout`), attempts named by deterministic ids (`…/task:<key>/a<n>`) so a crash replay finds the attempt it started instead of a second one. `runs.retry` is **not** the retry seam for a task: it re-enters `running` and replays the journal in the same thread and workspace (council P0-4), which is exactly the identity a retry must not reuse; it stays the manual path for a failed run. A claim escape, a budget refusal (budgets records the hold, S4 reads it) and a cancellation are never retried. | `DECIDED` (S4) |
| D6  | One `budgets` definition per swarm run tree, supplied by a person and named in the packet (`budget`, required to start: a person creates it with `budgets.set`, which refuses an agent caller). Before each layer starts — and before the join — the swarm reads `budgets.status` and refuses the start it cannot afford at worst (one call per task: its first message plus an output ceiling, priced from `models.list`; a task's later calls are the named residual). The verdict is recorded per layer (`swarm_budget_checks`) and `swarm.status` reports the budget live. Concurrent calls in one layer can still overshoot by at most one call each: per-call reservation stays budgets' work, not a second budget system. `maxAgents` is checked before any spend and hard-caps at 15. | `DECIDED` (S4) |
| D7  | The packet's optional `join` is a task, not an afterthought: a join that writes declares `own` and runs on the assembled candidate **before** the single landing; a read-only join runs after and only reports. One review gate opens on everything that landed, including a packet with no join. | `CANDIDATE` |
| D8  | Off by default (`plugins.builtin.swarm.enabled: false`), and every operation is exposed from one declaration: agent tool, MCP tool, `notre swarm …`, web palette action and a panel. A feature that spends tokens ships off until a measurement pays for it.                                                           | `DECIDED` (repo rules) |
| D9  | The swarm is an execution shape attached to a work item, not a workstream node kind: the packet names an optional backlog `itemId` and the workstream ids it serves, and the item's own rollup answers "what is left?". §7 has the options, the outside read and the pick.                                              | `PREFERRED` |
| D10 | A task with `dependsOn` starts from the packet base **plus its predecessors' accepted revisions**, not from the base alone: a dependency carries code, not just an answer string. Independent tasks share the base, so they can start together. The stack is **per layer**: `workspaces.stack` refuses workspaces on different bases (`workspace/src/workspaces.ts:1298`), so each layer is one stack call whose base is the previous layer's tip (the scratch bookmark after the layer before it), and the bookmark climbs layer by layer. | `PREFERRED` |
| D11 | **Accepted** means claim-checked and **stacked on the run's scratch bookmark, never landed**: a task's changes are accepted once its actual changed paths are a subset of `own` and `workspaces.stack` put its revisions on the staging bookmark (`workspaces/contracts.ts:546`, which never moves the base; only `workspaces.stackLand` does, after the gate). A dependent's input revision is that stacked commit (`units[i].commitId`), and its own claim diff is taken **against that input revision**, not against the packet base. | `PREFERRED` |
| D12 | One system per job (owner, rule 15, 2026-12-08): the child-start loop lifted from `bestof.start`, the ownership rule at `plans/orders.ts:128` and the DAG layer planner from `workflows` are written **once**, in a package both callers depend on, and `bestof.start`, `plans.previewOrders`, `workflows.run` and the swarm call or move them. `tooling/plugin-boundaries` refuses a plugin-to-plugin import (`allow.json` is empty), so a new shared package is the home if no existing one fits. A copy is a defect; a piece that genuinely differs must say where and why in its slice. | `DECIDED` (owner) |

## 1. What exists to reuse (verified at main `190c0f28`)

1. ✓ **Not used by the swarm: superseded by D2** (its isolated mode pins no base and caps at 8) — `agent.delegate`, one child thread and turn per task, in the background: `plugins/delegation/src/contracts.ts:43`; at most 8 tasks per call (`plugin.ts:171`), 8 unreported children (`plugin.ts:170`), depth 2 (`plugin.ts:169`), and `workspace: "isolated"` already gives each child its own jj workspace through `workspaces.create` (`contracts.ts:51`).
2. ✓ The cache-warm stagger — the next child starts once the previous one's **first model response** arrived, so the provider has just cached the prefix the batch shares: `plugins/delegation/src/stagger.ts:4`; on by default, bounded at 3 s (`stagger.ts:23`).
3. ✓ The frozen prefix — tools then system prompt stay byte-stable per thread, memory digest read once per thread and compaction epoch: `plugins/agent-loop/src/prompt-prefix.ts:16`; a child sends its coordinator's system prompt and tool list byte for byte, with the lineage as a turn **after** the prefix (`context.ts:64`, `agent-loop/README.md` §cache).
4. ✓ Prompt caching itself — `promptCache.enabled` default on, `{ enabled, ttl }` at `plugins/agent-loop/src/settings-contracts.ts:27` and `:203`, wired at `plugin.ts:636`; each call carries `cache: { key: threadId }`, and DeepSeek caches stable prefixes on its own (`agent-loop/README.md:131`).
5. ✓ The proof and the meter — `agent.context` reports the prefix's tokens, FNV-1a hash and ancestors, and the provider's cached tokens: `plugins/agent-loop/src/context-contracts.ts:83`, prefix `:53`, cache hit `:66`, `cacheBreak` `:73`; a child's hash equals its parent's (`agent-loop/README.md:135`, `:137`).
6. ✓ Tool search / deferred catalog — `tools.search` at `plugins/mcp/src/contracts.ts:150`, offers computed in `plugins/agent-loop/src/deferred.ts:91`, `auto` thresholds `{ tools: 8, tokens: 2000 }` at `settings-contracts.ts:35`; measured 13 eager tools = 1 071 est. tokens against 2 tools = 449 (`agent-loop/README.md:119`).
7. ✓ `workflows.run` — a real DAG: steps with `dependsOn` and `{{steps.id.answer}}`, layer by layer, `concurrency` default 4 max 8, ≤16 steps: `plugins/workflows/src/contracts.ts:60`; skips a failed step's dependents, no retry, no merge, one shared workspace (`workflows/README.md`).
8. ✓ `plans.previewOrders` — exact, disjoint path ownership per order (1–64 exact POSIX files), canonical packet plus one digest, and refusals naming the fix: `plugins/plans/src/contracts.ts:307`, the rule at `plugins/plans/src/orders.ts:128`; deploying the packet (pinning workspaces, checking changed paths before landing) is explicitly a later slice (`plans/README.md` §Executor orders).
9. ✓ **Not used by the swarm: superseded by D2** (the loop is extracted into one shared function both call, D12) — `bestof.start`, N attempts of one task, each its own thread and jj workspace off one base, staggered 250 ms, max 8: `plugins/best-of/src/contracts.ts:139`, `plugin.ts:191`; evidence (diffstat, checks, cost, tokens) through `bestof.compare`.
10. ✓ The workspace seams — `workspaces.create` `plugins/workspace/src/contracts.ts:263`, `changes` `:354`, `diff` `:397`, `paths` (S2's exact claim read), `integrate` `:454` (reports conflicts instead of advancing), `stack` `:546` (batch landing with per-unit conflicts).
11. ✓ The durable run — `runs.start` `plugins/runs/src/contracts.ts:247`, `runs.retry` `:275` (re-enters `running` and replays the journal, `run-machine.ts:74`), `runs.get` `:341`, `runs.watch` `:367`; the swarm's status, retry and resume ride these instead of new state.
12. ✓ Budgets that refuse before spending — metrics `costMicros`, `tokens`, `calls`, `wallMillis`, `quotaPercent` (`plugins/budgets/src/contracts.ts:24`), scoped to a run tree with delegated children included, pausing runs at the next step (`budgets/README.md`).
13. ✓ Serialized landing — `integrations.enqueue` `plugins/integration-queue/src/contracts.ts:279`: one batch at a time per target, stack then gate then advance, entries that conflict taken out and recorded (`integration-queue/README.md`).
14. ✓ Approved-packet dispatch, already governed — `backlog.dispatchOrder` `plugins/backlog/src/contracts.ts:723` with `docs/guide/fleet-order-dispatch.md`: a reviewed packet (digest, base, lane, per-order worker/account/model) becomes work one tick at a time, journaled `intent → start`.
15. ✓ The measurement harness — `evals.run` `plugins/evals/src/contracts.ts:245`, `evals.estimate` `:235`: an isolated scratch home and workspace per run, a hard `budgetMicros`, and one row per run with pass, cost, tokens and time (`verification/evals/README.md`).
16. ✓ The counters — `usage.report` `packages/runtime-contracts/src/usage.ts:150` and `usage.thread` `plugins/plugins/usage/src/usage-contracts.ts:80` give `inputTokens`, `cachedTokens`, `cacheWriteTokens`, `outputTokens` and `costMicros` per thread, model and account — measured, not estimated.
17. ✓ The cheap route pinned to one model — `models.routes` `plugins/models/src/routes-contracts.ts:58`; DeepSeek Flash is $0.30 in / $1.20 out / $0.006 cached per million at peak, `deepseek-v4.1-flash` being the gateway's name (`plugins/models/src/deepseek.ts:7`).
18. ✓ The off-by-default pattern and the channels budget — `packages/runtime/src/best-of-builtin.ts:7` (builtin present, disabled until `plugins.builtin.<id>.enabled`), and one `exposeTools` declaration feeding tool, MCP, generated CLI and palette (`best-of/README.md` §Operations).
19. ✓ Per-call usage — `usage.requests` `plugins/plugins/usage/src/usage-contracts.ts:172` gives one row per model call with `cachedTokens`, cost, duration and outcome: the only way to prove a *second child's first call* was served from the shared prefix.
20. ✓ A run's children — `runs.children` `plugins/runs/src/contracts.ts:539`: a swarm's task runs roll up under one run tree, so the work item needs one attempt link, not N.
21. ✓ The child-start loop — `bestof.start` created a thread, a workspace from a recorded shared base, `agent.run` and a `runs.watch` per candidate, in order, staggered (`plugins/best-of/src/plugin.ts:328-450`, batch row records the base). S2 lifted it into `@notrecode/fanout` (`startChildren`), swapped the sleep for `makeStagger` and made `bestof.start` call it (D12).

## 2. Gaps

| #   | Gap                                                                                                                                                                                                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | Nothing fans a **DAG** out with per-task isolated workspaces: `workflows.run` has the graph but one shared workspace, no retry, no merge; `best-of` has the workspaces and evidence but N copies of one task, not a graph; `plans.previewOrders` owns paths but dispatches nothing (one order per lane tick). |
| G2  | Path claims are a declaration, never an enforcement: nothing reads a task's actual changed paths and compares them with its declared `own` before a landing; `bestof.compare` reads a diffstat for a ranking, not a claim.                                                |
| G3  | No operation takes a spec plus tasks and starts the swarm: `agent.delegate` tops out at 8 tasks per call and reports per child; there is no packet, no layers, no join, no per-task `own`.                                                                                |
| G4  | The shared prefix is implicit, not a contract: nothing builds "spec + repo context once, tiny per-task suffix"; and the existing proof is too weak for it — `agent.context.prefix.hash` covers tools and system prompt only, the spec head of the first user message is outside it, and the per-thread cache key means equal hashes across child threads are not cross-child reuse. |
| G5  | No single hard cap for one fan-out (delegation 8/call, workflows 16 steps, best-of 8), so a 15-agent run has no one refusal that names 15 and the setting that raises it.                                                                                                |
| G6  | No evidence for fan-out width: `evals` compares configurations, not N; `usage` records per thread and model but no row per swarm run; no `verification/bench/` fixture prices N=1 against 5 and 15.                                                                                     |
| G7  | Retry is manual (`runs.retry`) and `workflows.run` retries nothing, so "retries and a budget cap" is not yet one policy with one journal. A retry also needs a fresh attempt identity while a crash replay recovers the existing child.                                                                                                                  |
| G8  | No channel surface: no tool, MCP tool, `notre` command, palette row or panel for a swarm, because the operation does not exist yet.                                                                                                                                        |
| G9  | The only N-workspace start loop that pins a shared base is `best-of`'s, and it is private to that plugin: `agent.delegate`'s isolated mode creates the workspace without a base and caps at 8 tasks and 8 unreported children, so a 15-task swarm cannot ride it and still share one base. The swarm owns the loop. |
| G10 | ✓ closed in S2: `workspaces.status.files` lists every changed file but as a display summary that collapses a rename into `{old => new}` (one path), which a claim cannot compare. `workspaces.paths` (`workspace/src/contracts.ts`) reads the exact paths with a rename's two endpoints as fields; `swarm.status` compares both against `own` (a rename whose old path or new path is outside the claim escapes, and the S2 test pins it). |
| G11 | Budgets are person-written and pause at the next step rather than reserving atomically across a concurrent burst, so a 15-call layer can overshoot a run-tree cap by up to one call per task; nothing yet prices a layer before it starts.                                                     |
| G12 | ✓ closed in S4: `runs.children` answered empty in the instant a fan-out's child row was journaled, because `agent.run` forked the whole `follow` loop (row creation included) while the caller read the tree. Fixed at the cause: `runs.start` takes `deferDrive`, so `agent.run` journals the row in the caller's fiber and forks only the drive (`follow` starts the same id again, which finds the row and kicks it); recovery drives a row a crash left `queued`. `plugins/runs/test/deferred-child-start.test.ts` pins it, and `swarm.start` dropped its 2 s `runs.get` wait and reads the tree with no wait. |

## 3. Shape of the feature

| Operation      | Kind     | What                                                                                                                                  |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `swarm.plan`   | query    | Validates a packet (spec, base, 1–15 tasks with `own` and optional `dependsOn`, optional join, budget) and answers the canonical packet, its digest, its layers, the per-task start order and a token/cost estimate. Refuses a cycle, overlapping `own`, more than `maxAgents`, or a task with no `own`. Starts nothing. |
| `swarm.start`  | mutation | Starts the **first layer**: each task on its own thread and workspace branched from the packet's `landing` bookmark (the `best-of` loop, now `@notrecode/fanout`), with the prompt = the `spec` block then the task suffix. Persons or agents; spends tokens; runs only when asked. |
| `swarm.land`   | mutation | Drives the rest, one idempotent step per call: accepts the current layer (claim check against its input revision, then one `workspaces.stack` call on the run's scratch bookmark), starts the next layer on the stacked tip, starts the writing join as its own claimed task on the assembled candidate, then lands everything once with `workspaces.stackLand` and opens one review gate. A claim escape is `SwarmClaimEscaped`, names the paths, and lands nothing. Persons or agents; spends tokens only for the layers it starts and the join; runs only when asked. |
| `swarm.status` | query    | The packet's tasks with their layer, input revision, acceptance, frozen claim (what it actually changed, taken at acceptance), thread, workspace, state, attempt, tokens and cost, the observed concurrency, each layer's stacked tip, the join and the landing receipt with its review gate. Read-only. |
| `swarm.cancel` | mutation | Cancels every task's latest attempt run, the join's and the swarm run tree, and records the stop: a resumed `swarm.land` refuses instead of waiting on tasks nobody drives. Nothing lands. |

Settings (`plugins.builtin.swarm.config`): `enabled` default `false`; `maxAgents` default 5, hard cap 15; `retry.attempts` default 1, max 2; `budget` required at start (a packet field naming a definition a person already created; no default that spends); `stagger` on; `executor` default the `executor` agent preset with a short, explicit tool list (files, shell, report), never the whole catalog.

A packet is data, like an executor order: `{ version, spec, base, tasks[], join?, budget, retry? }`. The prefix
is: inherited tools, inherited system prompt, then one first user message whose head is `spec` and whose tail is
`task <key>: <prompt>`. The byte-identical part is everything before that tail; the join's suffix carries the answers.
The `own` claim is a declaration checked after the fact (§6.1): it never prevents a write.

## 4. Slices (smallest first)

| Slice | State | Scope                                                                                                                                                                                                                                                             | Proof                                                                                                                       |
| ----- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| S1    | ✓     | `swarm.plan`: the packet Schema **v1 binds the repository, the landing bookmark and the expected commit in the digest** (a stale packet must fail: `backlog.dispatchOrder` compares packet fields with the lane's and never reads the live tip, `backlog/src/executor-dispatch.ts:169`), its refusals (cycle, overlap, >15, empty `own`, base moved), the layer planner and the ownership rule **moved once** into a shared package that `workflows.run`, `plans.previewOrders` and the swarm all call (D12: a copy is a defect; `workflows/src/plan.ts:37` already rejects duplicate ids, unknown dependencies and an undeclared placeholder, so that function moves rather than being re-derived), a **read-only** `workItems` lookup (`workstream.link` writes SQLite, so it cannot validate a plan), digest and estimate. Every channel from one declaration. | Tests for each refusal, a stale base, an unknown `itemId`/workItem, and one recorded `notre swarm plan`; no spend; `plans.previewOrders` and `workflows.run` still pass their own tests through the moved function. |
| S2    | ✓     | `swarm.start` **one layer only** (independent tasks: a dependent's accepted input needs S3's stack): the child-start loop **extracted from `bestof.start` into `@notrecode/fanout`** that `bestof.start`, `agent.delegate`'s stagger and the swarm call (D12), each task's run journaled as a **child of one `swarm.run` run with its own thread** (`runs.start`/`agent.run` gained `parentRunId`; the child API inherits the parent's thread, so plain `agent.run` left `runs.children` empty), each task on its own thread and workspace from the packet base, the spec+suffix prompt, the **exact** changed-paths read (`workspaces.paths`, a rename's two endpoints kept apart: `workspaces.status.files` collapses them, G10), `swarm.status` with attempt, tokens, claim escapes and **observed** concurrency (peak overlap), and the cache probe with its spec-moved control. | Scripted-model tests (5: workspaces at the packet base, the spec head byte for byte, changed paths + rename escape + prefix data, the one-layer and join refusals, a non-swarm run refused) and one real Flash run: all children report one prefix hash, and the second child's first call served 98 % of its prompt from cache while the spec-moved control served 38 % (38 % = system + tools only). §5.1 has the numbers. |
| S3    | ✓     | Claims at the merge and the landing: `swarm.land` accepts each layer (claim check against the task's **input revision**, then one `workspaces.stack` call onto the run's local scratch bookmark), starts the next layer on the stacked tip, runs a writing join as its own claimed task on the assembled candidate (a read-only join after the landing), then moves the packet's base **once** with `workspaces.stackLand` and opens one review gate on everything that landed. A claim escape fails the call with `SwarmClaimEscaped`, names the task and paths, and stacks or lands nothing; a conflicted layer is refused and its bookmark dropped. Acceptance is D11: a task is accepted only once its changed paths are inside `own` **and** its revisions sit on the scratch stack, not on the base. `swarm.status` reports each layer's acceptance and stacked tip, each task's layer and input revision, the join and the landing receipt. The landing receipt is the only state outside the run tree (a SQLite row), so a resumed call moves nothing twice. | `plugins/swarm/test/land.system.test.ts` (scripted model, 5 tests): a dependent's claim diff is taken against its input revision (a predecessor's file outside its `own` is not an escape, the dependent's own edit outside `own` is and fails with `claim-escaped` naming `stray2.txt`), a sibling's file is not read into an accepted task's claim once the layer stacked, a two-layer packet stacks in two calls, starts the dependent on the stacked tip (`base === layers[0].topCommit`), runs the writing join on the assembled candidate, lands once, opens exactly one pending review covering all 3 landed files and answers `already-landed` without moving the base again; a one-layer escape names `stray.txt` and leaves the base where it was; a read-only join starts after the landing on the landed tree. One real Flash run: §5.2. |
| S4    | ✓     | Retries and the budget: one retry policy (`retry.attempts`, max 2) whose retry is a **fresh attempt** (new thread, fresh workspace off the same input revision, the failure after the suffix, attempt ids `…/task:<key>/a<n>`), checked against the failure kind so a claim escape, a budget refusal (read from budgets' hold) and a cancellation never retry; the person-supplied `budget` in the packet, checked against `budgets.status` and the layer's worst case **before each layer starts and before the join**, with the verdict recorded per layer; `swarm.cancel`; and the `maxAgents` 15 refusal in `swarm.plan` and `swarm.start`. | A flaky task retried once and passing (two attempts in the tree, the retried one on its own thread and workspace); a layer refused before starting when the budget cannot afford its worst case; a start with no budget refused; a budget write by an agent refused; a 16-task packet refused by both operations; a cancel that refuses the landing; and one real Flash run (§5.3). |
| S5    | ✓     | Measurement: `verification/bench/swarm` ([verification/bench/swarm](../../verification/bench/swarm/README.md)) on a fixture with fifteen disjoint modules and a checked-in test each, two work scales (`small`: one function per module; `medium`: three), arms N=1 (the control on the swarm's own executor, the plan's `1b`), 5 and 15, the prefix-broken arm at the winning swarm width, paired interleaved runs, a person-written $3.00 budget for the whole bench, and the success check on the landed tree (`node --test`, `RESULT.md`, no escape) instead of a self-report. Arm 1 with the coordinator's wide catalog is not run: the gate's token claim is read like-for-like against `1b` (O6), and the wall claim is unaffected. | The numbers in §5.4 from a command that ran (`verification/bench/swarm/results/*.json`): 3/3 and 5/5 successes, zero retries, zero escapes, observed concurrency 5 of 5 and 6 of 15, cache share per arm; the gate fails both branches (21 % faster, 28 % more expensive), so the feature stays off and S6 is not started. The claimed escape is pinned by S3's scripted-model test (`plugins/swarm/test/land.system.test.ts`), not by a paid arm. |
| S6    | ○     | Only if S5 clears the gate: web panel (task rows, claim and landing state), palette, TUI, phone width, screenshots; a new screen also needs the visual council median ≥ 8.                                                                                         | Panel and palette on desktop and phone with screenshots; the gate's own verdict table.                                      |

## 5. Measurement plan

Fixed: **DeepSeek 4.1 Flash only** (`deepseek-v4.1-flash` through the gateway route, `models.routes` pins it); **hard cap
15**; one fixture whose steps are genuinely parallel and **at least 15 disjoint files** (the council's fix: eight files
cannot support a valid 15-way arm under D4) plus one file only the join may touch; the same base commit, the same executor, tool list and acceptance checks for every arm, the N=1 arm also doing the join and the same retries; **the gate's arms are one-layer graphs** (N=5 is five independent tasks), because a layer barrier is not part of the measured speedup (§6.6); a scratch
home and `--port 0`; one person-supplied budget; measured on cachyos, never the M4 (helper rule 28).

| Arm | What                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------ |
| 1   | N=1: one executor does every task in sequence — the control, same tools, same join, same checks.                          |
| 1b  | N=1 with the swarm's **short tool list** (`executor` preset, deferred catalog): arm 1's wider catalog is not a fair baseline for the token claim, so the cost/token branch is read against 1b as well as 1. |
| 2   | N=5: five **independent** tasks in one layer, staggered starts, `spec` in the prefix — **the gate's arm**.                 |
| 3   | N=15: fifteen tasks, the cap and the regression arm.                                                                     |
| 4   | N=5 with the prefix broken on purpose (stagger off, the same spec bytes moved behind task-specific text) — prices the prefix claim; run it only at the winning width. |
| 5   | The claim escape, once with the scripted model: a correctness test, not a benchmark arm.                                  |

Five **paired** repetitions per paid arm (same fixture, same base, interleaved order, cache state controlled; one outcome
moves a five-trial success rate by 20 points, so treat five as a pilot and report the interval). Metrics, all from
recorded evidence, never estimates:

1. **Wall time**: first task start to validated result, join and landing included — the primary metric, because the
   critical path and the join bound it. Report median and the lower bound across repetitions.
2. **Cost per successful run**: `costMicros` summed over the run tree, retries and failed runs included, priced at Flash's
   peak rates; the guardrail that stops a faster-but-pricier default.
3. **Total vs cached tokens**: `inputTokens`, `cachedTokens`, `cacheWriteTokens`, `outputTokens` from `usage.report`, and
   the cache share = `cachedTokens / inputTokens`; per call, the second child's first request is read from
   `usage.requests` — the only evidence that the shared prefix was served.
4. **Success rate**: arms whose landing passes the project's own checks and whose every task stayed inside its claim, as
   successes over repetitions, with the interval, not a single table.
5. **Conflicts**: claim escapes and rebase conflicts recorded by the landing.
6. Also: retries used, the join's share of wall time, and the **observed** concurrency (what ran, not what was requested).

Gate to keep the feature, set at **N=5** (N=15 is the cap and regression arm, not a second way to pass): median wall time
at least **30 %** lower than N=1, success no worse than N=1's, and cost per successful run at most **1.1×** N=1's; or, if
the token claim is the one that matters, cost per successful run at least **25 %** lower with wall time at most 1.1× and
the same success guard. The broken-prefix arm must show a materially lower cached share or the prefix claim is withdrawn.
Five repetitions make this a screening gate: a result whose interval spans the threshold is inconclusive, not a pass.
Below the gate, the plan records the numbers and the feature stays off (or is dropped). Today's expectations from
recorded evidence: a warm child reports ~83 % cached (VISION §27), a cold prefix is paid once per burst (stagger), and a
deferred catalog is 449 tokens against 1 071 (S2's short tool list).

### 5.1 S2's real proof run (2026-12-08)

One `swarm.start` and one spec-moved control on a scratch home and a scratch jj repository, DeepSeek 4.1 Flash only
(`opencode-go/deepseek-v4.1-flash`, account `opencode-go_mathias`), three tasks of one layer on three disjoint files, one
installation budget of $0.50 (`budgets.set`, `onExceed: deny`), server on `--port 0`, nothing of it after the run. The
spec was ~6.8 k estimated tokens, every task wrote one file through `fs.write`.

| What | Main (spec first) | Spec-moved control |
| ---- | ---------------- | ------------------ |
| Run | 3 tasks, one layer, `swarm.run` with 3 child `agent.turn` runs | 2 tasks, the spec behind task-specific text |
| Wall time (start → every task settled) | **9.6 s** | 9.1 s |
| Observed concurrency (peak overlap) | **3** | 2 |
| Calls | 11 | 7 |
| Input / cached tokens | **74 860 / 66 432** (88.7 % cached) | 17 606 / 13 824 (78.5 % cached, own-thread later calls) |
| Output tokens | 507 | 354 |
| Cost (`costMicros`) | **1 768 µ$** | 821 µ$ |
| Prefix hashes (`agent.context.prefix.hash`) | **one, `e9db4924`, on all 3 children** | one, `e9db4924` |
| Second task's first call | **6 528 / 6 654 cached (98.1 %), passes** | 896 / 2 370 cached (37.8 %), fails |
| Claim escapes | **none** (each task's changed paths are exactly its own file) | not claimed (control) |
| Budget after both runs | 2 589 of 500 000 µ$ spent, state `ok` | |

Two corrections came out of the numbers, both in the code S2 shipped:

1. **Spacing on the first streamed element was too early.** With it, the second task's first call read 0 cached tokens
   while the third, started a moment later, read 6 528: the gateway commits the prefix to its cache when the call
   finishes, not when its first token arrives. `@notrecode/fanout`'s stagger now takes `releaseOn: 'call-completed'` and
   the swarm uses it; delegation keeps the first-response default. After the change the second task hits (98.1 %).
2. **The plan's `cachedTokens ≥ tokens(system + tools + spec)` estimate cannot pass.** The 4-characters-per-token
   estimate (7 379) was larger than the provider's whole measured call (6 654), so even a near-full hit failed. The pass
   rule is the call's own measured share (`cachedTokens / inputTokens ≥ 0.9`), the estimate is still reported as
   `atLeast`, and the spec-moved control (37.8 %) shows the share moves with the prefix.

Not proven here: a dependent task (S3's stack), the landing, retries and the N=1 vs N=5 gate (§5's arms). The run spent
2 589 µ$ of its 500 000 µ$ cap; per-task cost was 302–1 252 µ$, the warm tasks ~4× cheaper than the cold one.

### 5.2 S3's real run (2026-12-08)

One `swarm.start` and two `swarm.land` calls on a scratch home and a scratch jj repository, DeepSeek 4.1 Flash only
(`opencode-go/deepseek-v4.1-flash`, account `opencode-go_mathias`), three tasks in two layers (two independent, then one
dependent), one installation budget of $0.50 (`budgets.set`, `onExceed: deny`), server on `--port 0`, nothing of it
after the run.

| What | Value |
| ---- | ----- |
| Layers | 2: `[api, b]`, then `[docs]` (depends on `api`) |
| Stack calls / landings | 2 layer stack calls, one `workspaces.stackLand`; the scratch bookmarks are gone after the run |
| Dependency carried code | layer 1's input revision is layer 0's stacked tip (`446a69fb`), and `docs.txt` landed the `api.txt` content (`api-from-layer-0`) |
| Claims | each task changed exactly its own file (`api.txt`, `b.txt`, `docs.txt`), 0 escapes |
| Wall time (start → landed) | **27.4 s** (the whole process, server boot included: 45.4 s) |
| Observed concurrency | **2** (the two independent tasks) |
| Calls | 11 |
| Input / cached tokens | 14 289 / 11 392 (**79.7 % cached**); the second task's first call 1 024 / 1 137 (**90.1 %**) |
| Output tokens | 641 |
| Cost | **852 µ$** of the 500 000 µ$ cap; per-task 238–368 µ$ |
| Landing | `main` `c88854d8` → `2c051d9f`, once; `main` is the only bookmark left |
| Review gate | one, `…-r1`, pending, **3 files** (everything that landed) |
| Prefix hashes | one (`e9db4924`) on all three children |

Two things the run corrected in S3's code:

1. **A post-stack diff overstates a task's claim.** `workspaces.stack` rebases a unit onto its predecessor's tip, so a
   live diff from the layer's input would read the predecessor's `api.txt` as `b`'s change: the first real run reported
   `b` escaping `api.txt` *after* the check had correctly passed before the stack. S3 now freezes each task's changed
   paths and escape list at acceptance (`swarm_acceptances`) and `swarm.status` reports the receipt; a scripted test
   with two tasks in one layer pins it.
2. **`runs.children` can answer empty right after a fan-out commits.** ✓ closed in S4 at the cause: `agent.run` forked the whole `follow` loop, row creation included, so a caller that read the tree in the same breath as the start missed the child. `runs.start` now takes `deferDrive`: `agent.run` journals the row in the caller's fiber and forks only the drive, `follow` starts the same id again (which finds the row and kicks it), and recovery drives a row a crash left `queued`. `plugins/runs/test/deferred-child-start.test.ts` pins the visibility; `swarm.start` dropped its 2 s wait and reads the tree with none.

### 5.3 S4's real run (2026-12-08)

One `swarm.start` and two `swarm.land` calls on a scratch home and a scratch jj repository, DeepSeek 4.1 Flash only
(`opencode-go/deepseek-v4.1-flash`, account `opencode-go_mathias`), three tasks of one layer on three disjoint files, one
person-written budget of **$0.30** (`metric costMicros`, `limit 300 000`, `onExceed: deny`, in the installation config),
a one-line executor preset with three file tools (`fs.list`, `fs.read`, `fs.write`), retry policy `attempts: 2`. The
forced failure: a local OpenAI-compatible proxy in front of the gateway answered **401** to the calls of the task whose
prompt carried `FLAKY-SENTINEL`, until a retry's prompt said `attempt 1 failed`; every other call was forwarded to the
real gateway (7 calls: 6 forwarded, 1 refused).

| What | Value |
| ---- | ----- |
| Tasks / agent turns | 3 tasks, **4 turns**: `api` and `b` completed their first attempt, `flaky` failed it |
| Forced failure | `flaky` attempt 1: `ModelError: opencode-go rejected the credentials (InvalidKey)` (the injected 401) |
| Retry | `swarm.land` → `retry-started`: `…/task:flaky/a2`, a **fresh thread** (`76d2f010`) and a fresh workspace off `main`, the failure in its suffix; it completed and the swarm landed |
| Run tree | 4 `agent.turn` children at depth 1 (3 attempts of the first layer + the failed one), one `swarm.run` |
| Claims | each task changed exactly its own file (`api.txt`, `b.txt`, `flaky.txt`), **0 escapes**, 3 accepted |
| Landing | `main` `0a4a30da` → `209a466a`, **once**; one review gate, **3 files**; no bookmark left behind |
| Observed concurrency | peak **2** (three fast turns, staggered) |
| Budget check | layer 0 needed **7 411 µ$** at worst, **300 000 µ$** left, verdict `affordable`, recorded per layer |
| Cost | **251 µ$** ($0.000251) of the 300 000 µ$ cap; 6 calls, per task 72 / 91 / 88 µ$ |
| Tokens | **6 266 input / 5 632 cached (89.9 %)**, 231 output |
| Prefix proof | one hash on all three children (`9a7e9fee`, 626 prefix tokens); the second task's first call **896 / 987 cached (90.8 %)**, passes |

What the run corrected in S4's code: a retried **layer-0** task used to branch from the packet's base *commit*, and
`workspaces.stackLand` then moved a bookmark named after that commit instead of `main`, reporting `baseAdvanced` while the
landing bookmark stayed put. The retry now branches from the landing **bookmark** (the ref the landing moves), the
receipt records the commit `stackLand` reports rather than the pre-move candidate, and
`plugins/swarm/test/budget-and-retry.system.test.ts` pins both.

Not proven here: the N=1 / N=5 gate (§5's arms), a retry beyond one (the policy caps at two attempts), a budget
refusal on a *later* layer (the check is one per layer and the scripted test pins layer 0), and the join under a retry.

### 5.4 S5's measurement (2026-12-08, cachyos)

`verification/bench/swarm` (new, S5) on a scratch home and a scratch jj repository: fifteen disjoint modules under `src/`, each with a
**checked-in test**, a stub that throws and one writing join (`RESULT.md`). A run is a success only when the landed tree
passes every checked-in test (`node --test --test-reporter=tap`), `RESULT.md` exists and no task escaped its claim.
DeepSeek 4.1 Flash only (`opencode-go/deepseek-v4.1-flash`, account `opencode-go_alex`), the swarm's own `executor`
preset and tool list for every arm (so the measured N=1 control is the plan's `1b`; arm 1 with the coordinator's
wide catalog is not part of the gate, O6), the same spec head and join, retry policy `attempts: 2`, one person-written budget of **$3.00** (`costMicros`, `window: total`, `onExceed: deny`), and the arms **interleaved** (`n1`, `n5`, `n15`, repeated).
Wall time runs from `swarm.start` to the `landed` stage (every task turn, the layer stack, the join and the landing; the
runtime boot is outside it); cost and tokens are `usage.thread` over every attempt's thread plus the join's, and the
budget's own `spent` cross-checks them. Measured on cachyos (`Linux 6.18.65-1-cachyos-lts`, 12 cores) while the lander
shared it (load 18–36), so two runs landed 3–4× over their arm's median (236 s for `n1` #1, 176 s for the broken arm's
last run): medians and IQRs, never a single sample. The three invocations spent **342 186 µ$** of the $3.00 cap.

Two scales of the same fixture, so the answer names what it depends on: `small` (one exported function per module,
3 assertions) is the granularity floor, and `medium` (three functions, 9 assertions) is the gate's read. `small` ran the
3 repetitions this slice's brief asks for (a pilot); `medium` ran the plan's 5.

| Fixture | Arm (tasks) | Success | Wall median, IQR | Cost/success median, IQR | Input / cached / output tokens | Cache share | Retries | Escapes | Peak concurrency | Second call cached |
| ------- | ----------- | ------- | ---------------- | ------------------------ | ------------------------------ | ----------- | ------- | ------- | ---------------- | ------------------ |
| small   | n1 (1)  | 3/3 | 64.9 s, 58.4–78.7 | $0.0061, $0.0039–0.0075 | 200 114 / 170 880 / 4 292 | 92 % | 0 | 0 | 1 | — |
| small   | n5 (5)  | 3/3 | 60.9 s, 53.2–92.2 | $0.0061, $0.0058–0.0062 | 320 174 / 306 304 / 5 144 | 96 % | 0 | 0 | 5 | 99.1 % |
| small   | n15 (15) | 3/3 | 99.6 s, 74.8–196.7 | $0.0076, $0.0075–0.0082 | 599 591 / 584 320 / 6 058 | 97 % | 0 | 0 | 5 | 99.3 % |
| small   | n5, prefix control (5) | 3/3 | 70.3 s, 51.3–80.9 | $0.0058, $0.0052–0.0066 | 289 810 / 277 376 / 5 191 | 96 % | 0 | 0 | 5 | 99.1 % |
| medium  | n1 (1)  | 5/5 | 66.8 s, 52.6–69.8 | $0.0062, $0.0052–0.0062 | 181 452 / 165 248 / 4 598 | 91 % | 0 | 0 | 1 | — |
| medium  | n5 (5)  | 5/5 | **52.5 s, 48.8–57.9** | $0.0079, $0.0072–0.0079 | 337 214 / 307 072 / 6 645 | 95 % | 0 | 0 | 5 | 99.1 % |
| medium  | n15 (15) | 5/5 | 112.3 s, 92.8–112.4 | $0.0108, $0.0102–0.0112 | 648 993 / 616 960 / 8 775 | 96 % | 0 | 0 | 6 | 99.3 % |
| medium  | n5, prefix control (5) | 5/5 | 64.3 s, 62.9–176.1 | $0.0077, $0.0072–0.0080 | 367 146 / 349 056 / 6 548 | 95 % | 0 | 0 | 5 | 99.1 % |

The rows are `verification/bench/swarm/results/swarm-bench-2026-12-08T22-44-57-619Z.json` (medium) and
`…T22-11-47-045Z.json` (small); a first medium pilot of 3 repetitions reported 72.8 / 55.5 / 99.0 / 42.9 s at the same
costs and the same verdict, and is not kept as an artifact because its success flags were computed with a stale check.

**The gate (N=5 against N=1, on `medium`).** Wall: **21 % faster** (52.5 s against 66.8 s, needs ≥ 30 %), and the
threshold is 46.8 s, so `n5` fails it at its median and at its lower quartile (48.8 s), though its fastest run reached
45.4 s. Cost: **27.6 % more expensive** per successful run ($0.0079 against $0.0062; the wall branch allows at most
1.1×, and the cost branch needs ≥ 25 % *cheaper*). Success: 5/5 against 5/5, zero retries, zero escapes, both fixtures.
**The go rule is not met: the swarm does not continue as built.** S6 (the panel) is not started, and the plugin stays
off by default (`plugins.builtin.swarm.enabled: false`).

The numbers say why, and each is a measured fact rather than a guess:

1. **A task's fixed cost dominates its work.** One agent turn costs 45–65 s whatever it carries: `n1` writes all fifteen
   files in 66.8 s while one `n5` task writes three in a turn whose share of the 52.5 s is most of it. Splitting saves a
   fraction of one turn, not a multiple of the sequential work.
2. **The stagger serializes the starts.** Observed peak concurrency is **5 of 5** and only **6 of 15**: each start waits
   for the previous task's first call to complete (`releaseOn: 'call-completed'`), so `n15` pays a serial chain of first
   calls (112.3 s, 68 % slower than `n1`, 1.75× its cost).
3. **The stagger does not buy the cache here.** The broken-prefix control (stagger off) still reports the second task's
   first call **99.1 % cached**, the same as with the stagger, so the S2 conclusion that a completed first call is what
   warms the prefix does not hold for a 5-wide burst on this provider: the provider serves the shared prefix anyway. The
   control's wall time did not improve under the same load (64.3 s against 52.5 s; the 3-rep pilot had 42.9 s against
   55.5 s), so removing the stagger is a **candidate**, not a measured win.
4. **Every extra task re-sends the ~7 k-token spec head.** Cache reads are cheap, not free: the fan-out's input goes
   181 k → 337 k → 649 k tokens, which is the whole cost gap (+28 % at `n5`, +75 % at `n15`), even at 95 % cached.

Recorded as `CANDIDATE`, not folded (a second round would measure them at the gate's width): (a) fan out only when each
task's own expected work exceeds the per-task turn cost measured here; (b) drop the completed-call stagger and let a
layer start together, since it does not buy the cache at 5 wide; (c) shrink the spec head, or make one task's suffix
carry more of the shared context, so the per-task copy is not the cost floor.

**Not landable yet, and not S5's own defect.** The line's precheck refuses on `features:check` (`surfaces 131 > 130`,
cap in `verification/features/surfaces-cap.json`): `swarm`'s `retry-budget` feature declares a `cli` surface with no
recording, and the CLI channel it claims is not built — `plugins/swarm/src/exposures.ts` declares only `swarm.plan`, the
generated command table has no `swarm` row (`grep -c swarm apps/cli/src/contributed.gen.ts` → 0), and `notre swarm --help`
answers "the swarm plugin is installed, but its commands are not loaded". Declaring the four operations' CLI exposures
(start, land, status, cancel) and recording one session is S1–S4's fix. The other refusal, a stale
`docs/catalog/best-of.md` entry naming `best-of.staggerMillis`, is fixed in this line's last commit (the setting is
`best-of.stagger`), and `node --run regen -- --check` is green after it.

## 6. Limits

1. A declared claim is **not a sandbox**: an executor can still write outside `own`; the check is after the fact and fails the task, it does not prevent the write. The refusal says which paths escaped and leaves the workspace as evidence. The executor's tool list stays explicit and small, and a path-scoped shell (a pre-write allowlist instead of a post-diff check) is `CANDIDATE`, not assumed.
2. Path-disjoint tasks can still conflict **semantically** (a lockfile both depend on, a generated file nobody reserved); the packet rule makes that a preview refusal, not a merge surprise, but only when the planner listed the file.
3. Wall time is bounded by the DAG's critical path, not by N; a "parallel" task graph with one long task gains nothing, and the join is serial by construction.
4. The shared prefix only pays inside the provider's cache window (about 45 minutes for the measured provider, VISION §27) and DeepSeek caches stable prefixes itself; a 15-way burst that drifts past that window has no prefix to hit. Equal `agent.context.prefix.hash` values prove the tools and system prompt match, not that a sibling's request was served from cache: each call carries `cache: { key: threadId }`, so the cross-child hit is only real if the second child's **first** call reports `cachedTokens > 0` in `usage.requests`. If it does not, the prefix claim is withdrawn and the swarm re-scopes to fewer cold prefixes (batching the burst) before S3.
5. Fifteen children spend one account's quota: `budgets` `quotaPercent`/`quotaShare` is the cap that sees it, and a spent window refuses at the next step rather than mid-call. Calls already in flight in one layer can overshoot by up to one call each; the pre-layer check bounds that, it does not eliminate it.
6. **Each layer barrier costs wall time.** A dependent cannot start until every predecessor in its layer is accepted (D11: claim-checked and stacked) and its input revision exists, so an L-layer packet pays L serialisation points however wide it is. The gate measures one layer only (§5, arm 2); a multi-layer packet will not clear the same speedup, and the planner reports the layer count in `swarm.plan` so the estimate is not read as the single-layer number.

## 7. Should the swarm be part of the workstream?

**Answer: no — the swarm is an execution shape, and the work item is the unit; attach by id, never add a node kind.**
That is option A below. Two Flash seats answered a neutral description of the need (no notrecode names or repository
context) and a light replicate-best covered GitHub, Linear, Devin, Factory and Cursor; their verbatim answers and the
sources are in [swarm-work-items-2026-12-08](../../research/swarm-work-items-2026-12-08.md). All of them converged on
one shape: item first, runs attached many-to-many with a role, the item view a derived rollup, evidence instead of a typed
status, and a person closes.

**The two systems as they are today.**

1. **Backlog** (`plugins/backlog`) is the item store: a SQLite board people and agents share, with columns, claims, and
   `item → thread + jj workspace + agent run → review gate → done`. Several attempts per item are links with
   `relation: attempt` (`plugins/backlog/src/contracts.ts:42`), and each attempt's spend is a receipt from `usage.report`
   (`:151`, read by `backlog.get`). Tracker sync is live and two-way (`backlog.sync`, `:656`), and an approved packet
   dispatches one order at a time (`backlog.dispatchOrder`, `:723`).
2. **Workstream** (`plugins/workstream`) is the repository's work tree: markdown work files (a workstream, phases, plans)
   with ids and checklist items, advanced by `Work-Item` / `Work-Done` trailer lines on landed revisions, with a recap and
   changelog computed from what landed. A thread points at its nodes (`workstream.link`), and the context column's **Work**
   card reads those links (`workstream.thread`, `plugins/workstream/src/ui-metadata.ts:12`). It is read-only over jj
   (`plugins/workstream/src/repo.ts`); its tracker projection (WH28, [workstream-backends](workstream-backends.md)) is
   `PREFERRED` and unbuilt, and a backlog item as a tree node is a later slice
   ([work-hierarchy](work-hierarchy.md) §7 slice 5). Workstream has **no `ask` entity** today: ask-shaped intake is a
   backlog item (`backlog.capture` / `backlog.triage`).

**What the best products do.**

| Product                                                                                                | How a session or fleet attaches to the item                                                                                                             | Take                                                        | Skip                                                     |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------- |
| [GitHub Issues + Projects, Copilot coding agent](https://blog.github.com/changelog/2026-03-26-agent-activity-in-github-issues-and-projects/) | Assigning an agent to an issue puts its session under the assignee with `queued · working · waiting for review · completed`; Projects shows agent sessions in table and board views; several sessions per item | session states on the item row, many sessions per item      | PR-only artifacts, one-session-per-item                  |
| [Linear agent sessions](https://linear.app/developers/agent-best-practices)                             | The issue is the unit; delegation creates a session on it; move to `started` when work begins; states (working, waiting on input, error, finished) and an activity timeline; delegated work in My Issues | item-first, delegate badge, started-on-begin, activity      | agent owns status, free-text truth, auto-close           |
| [Devin × Linear](https://linear.app/integrations/devin)                                                 | Assign, @mention or label an issue; Devin comments a plan with confidence; its session and PRs are auto-linked; several issues at once                   | auto-link, plan-first comment, many-items-per-session        | chat transcript as the record                            |
| [Factory delegations](https://docs.factory.com/delegations/linear)                                       | Assign or @mention Factory on a Linear issue; a Droid session runs under the org Agent Profile, posts progress to the issue, moves backlog → started, attaches the PR, anyone can stop it | per-issue session, started move, stop from the item          | one droid per issue as the only fan-out                  |
| [Cursor background agents](https://linear.app/changelog/2025-08-21-cursor-agent)                         | Assign an issue to Cursor or launch from Linear/GitHub; session states surface in the item list                                                         | launch and states in the item surface                        | a separate agent console as the source of truth          |

**Options.**

| Option | What it would mean                                                                                                                                                                                                                                                                                                                                                              | Verdict     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| A      | **Item stays the unit; the swarm is an execution shape.** The packet names an optional `itemId` (`b:<id>`) and the workstream ids it serves; each task's thread is an `attempt` link on the item and a `workstream.link` to those nodes; the landing's trailers advance the work items; one review gate; `swarm.status` rolls up "N of M tasks" on the item. | `PREFERRED` (pick) |
| B      | **The swarm becomes a workstream node** (a new node kind, or a plan whose items are the tasks, updated live).                                                                                                                                                                                                                                                                   | `REJECTED`: the workstream's state is derived from landed revisions and read-only over jj; live run state would rewrite markdown on every step or need a second database, and WH2 already made backlog the SQLite backend and the tracker path ([work-hierarchy](work-hierarchy.md#2-decisions)). |
| C      | **A swarm layer above items** (a swarm groups N backlog items).                                                                                                                                                                                                                                                                                                                 | `DEFERRED`: not the owner's ask (one task fanned out), and the workstream's plan and phase layers already group items. |
| D      | **Mirror both live** (a backlog item and a workstream node kept in sync).                                                                                                                                                                                                                                                                                                        | `REJECTED`: two systems for one unit (golden rule 15); WH28's two-way mirror was already rejected for needing merge rules per field. |

**What option A means, concretely.**

1. `swarm.plan` and `swarm.start` take `itemId` and `workItems`; `swarm.plan` refuses an id no work file holds, the way `workstream.link` does.
2. The swarm takes the item **once** — one durable claim, one `attempt` link: its run tree is the item's attempt, and the per-task runs show through `runs.children` (`runs/contracts.ts:539`). It does not call `backlog.start` per task (that would claim once more per attempt) nor link every task as its own attempt, which would read as N independent tries at the whole item.
3. The coordinator thread `workstream.link`s `workItems` once, so the Work card names the work with no new node kind and no repeated node (a task thread does not link it again).
4. The landing raises **one** review gate on everything that landed, a writing join included (D7); accepting it moves the item to done through the existing backlog observe on `reviews.accept`; a person accepts, no agent closes.
5. Evidence: `Work-Item` / `Work-Done` trailers on the landing update the recap and changelog; one receipt comment on the item carries the run tree's cost, claim checks and proof links; `backlog.sync` forwards that comment, and never a status the swarm typed itself.
6. `swarm.status` adds the item's state to its own rollup, so the item row answers "what is left?" without opening threads.

**Not building**, so a later reader does not infer it: a new workstream node kind, a swarm board, an ask entity, a second sync, or agent-owned status. Both Flash seats in the separate work-items round independently proposed a per-item proof contract with a signed receipt; it is recorded as `CANDIDATE` in that research doc, not a prerequisite for S1–S5.

## 8. Resume here

| Item                       | State                    | Next                                                                                                                   |
| -------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Inventory (§1)             | ✓ verified at `190c0f28` | Re-grep if a fan-out operation lands elsewhere before S1 starts.                                                       |
| Child start loop (§1.21)   | ✓ `@notrecode/fanout`      | `startChildren` (thread, workspace from a base, message, `agent.run`, `parentRunId`, response-based stagger, abort) plus `makeStagger`/`firstModelResponse`; `bestof.start`, delegation's stagger and the swarm call it. S3 adds the layer's accepted revisions as a dependent's base. |
| S1 `swarm.plan`            | ✓ built; tests and a recorded `notre swarm plan` | S2: the changed-paths read (G10) and the two-child prefix probe — the second child's first call reports `cachedTokens` ≥ `tokens(system + tools + spec)`, with its spec-moved control run inside S2. |
| S2 fan-out + prefix        | ✓ built, real run proven | S3: claims at the merge (`escaped` is reported, refuse the landing), the stack per layer, the join. The prefix is proven: one hash on every child, the second child's first call 98 % cached against a spec-moved control's 38 % (§5.1). |
| S3 claims + landing + join | ✓ built, real run proven | `swarm.land` (one step per call), `SwarmClaimEscaped`, the per-layer stack, the writing/read-only join, one landing and one review gate; S4 next. |
| S4 retries + budget        | ✓ built, real run proven | `retry.attempts` (one policy, max 2) with a fresh attempt per failure, the packet's person-written `budget` checked per layer before it starts, `swarm.cancel`, the 15-agent cap, and G12 fixed in `runs.start`; §5.3 has the numbers, S5 next. |
| S5 measurement             | ✓ measured; the gate fails | `verification/bench/swarm` ran on cachyos: N=1, 5 and 15 over 15 modules at two work scales, plus the prefix control at the winning swarm width, 3 and 5 interleaved repetitions, one $3.00 person budget (spent $0.342). §5.4 holds the table: 21 % faster and 28 % more expensive at N=5, so neither branch of the go rule is met; observed concurrency 5 of 5 and 6 of 15; the stagger does not buy the cache. |
| S6 UI                      | ○                        | Not started: §5's gate failed (§5.4). Reopen only with a measured change to the three candidates (spec head, stagger, per-task work floor). |
| Item link (option A, §7)   | ◐ S1: the packet fields and the read-only refusal | With S2: the `attempt` + `workstream.link` wiring at `swarm.start`, once per swarm, never per task. |

**Resume here:** S1–S4 are built. S1: `swarm.plan`, one read-only operation on every channel, a packet pinned to the
repository, the landing bookmark and its expected commit, `vcs.log` refusing a stale one, `backlog.get` and
`workstream.nodes` validating `itemId` / `workItems` without linking, and the answer is the canonical packet, one SHA-256
digest, the layers, the start order and a token estimate; D12's shared home is `@notrecode/task-graph`. S2: `swarm.start`
starts the first layer — `@notrecode/fanout`'s `startChildren` (the loop lifted from `bestof.start`, `bestof.start` now
calls it), every task on its own thread and workspace branched from the packet's `landing` bookmark, its turn journaled
as a child of one `swarm.run` run with its own thread, spaced on the previous task's **completed** first call, the exact
changed-paths read `workspaces.paths` (G10, rename endpoints kept apart), and `swarm.status` with attempts, claim escapes,
usage, observed concurrency and the prefix proof; the real run (§5.1) proved one prefix hash on every child and the
second child's first call 98 % cached against a spec-moved control's 38 %. S3: `swarm.land` accepts each layer (claim
check against its input revision, then one `workspaces.stack` call on the run's local scratch bookmark), starts the next
layer on the stacked tip, runs the writing join as its own claimed task (a read-only join after the landing), moves the
landing bookmark **once** with `workspaces.stackLand` under `expectedBaseCommit`, drops the scratch bookmarks, records the
landing receipt (`swarm_landings`, the only state outside the run tree) and opens one review gate on everything that
landed; `SwarmClaimEscaped` names the task and paths and lands nothing, and a resumed call answers `already-landed`
instead of moving the base twice. The real run (§5.2) stacked two layers, carried `api.txt`'s content into the dependent's
`docs.txt`, landed once and opened one 3-file review for 852 µ$. S4: one retry policy (`retry.attempts`, default 1, max 2)
whose retry is a **fresh attempt** — its own thread, a fresh workspace branched from the landing bookmark (layer 0) or the
layer's input revision, the failure appended after the suffix, attempt ids `…/task:<key>/a<n>` read back from the run tree
— with a cancellation, a budget refusal (read from budgets' `refused` hold) and a claim escape never retried; the packet's
`budget` (a person's, `budgets.set` refuses an agent) checked against `budgets.status` and the layer's worst case before
every layer and before the join, one verdict per layer in `swarm_budget_checks`; `swarm.cancel` stopping the whole tree and
refusing the landing after it; the `maxAgents` 15 refusal in `swarm.plan` and `swarm.start`; and G12 fixed at its cause —
`runs.start` takes `deferDrive`, `agent.run` journals the row before it forks the drive, and `swarm.start` dropped its 2 s
wait. The real run (§5.3) forced one task's first attempt to fail, retried it as `…/task:flaky/a2` on a fresh thread and
workspace, landed once with one 3-file review for 251 µ$ under the $0.30 cap. S5 measured the gate and it fails: `verification/bench/swarm`
(§5.4) ran the N=1, 5 and 15 arms on cachyos over fifteen modules at two work scales plus the prefix control at the
winning swarm width, 3 and 5 interleaved repetitions, one person-written $3.00 budget (spent $0.342), and checked the
landed tree rather than a self-report: every arm succeeded (3/3, 5/5), zero retries and zero escapes. N=5 against N=1 is
**21 % faster** (needs ≥ 30 %) and **27.6 % more expensive** per successful run, so neither branch of the go rule is met;
N=15 is 68 % slower and 1.75× the cost, with observed concurrency only 6 of 15 because starts wait on each previous
task's completed first call, and that stagger did not buy the cache at all (the prefix control still served 99.1 % of
the second task's first call from cache). The feature therefore stays off by default and S6 is not started; §5.4 names
the three candidates a second round would measure (a work floor per task, the stagger, a smaller spec head).

The bench, its README and the three result files are the artifact: `node verification/bench/swarm/main.ts --fixture medium --reps 5`
reproduces the gate's read, on cachyos only (the M4 never runs a fan-out).

## 9. Council round 2: the Opus seat (2026-12-08)

The Opus council seat read this plan after round 1. Its findings are kept verbatim here, then the amendments they
produced, so a later reader can see what moved the design. Each claim was verified against main `190c0f28` before it was
folded in; the verification line sits in the last column.

### The findings, verbatim

- S2 passes only if the 2nd child's 1st call has cachedTokens ≥ tokens(system+tools+spec), with the spec-moved control
  run inside S2;
- "accepted" means claim-checked and stacked on the scratch bookmark, not landed, and a dependent's claim diff is taken
  against its input revision (add that test to S3);
- the barrier between layers costs wall time (§6.3), and the N=5 gate uses a one-layer graph;
- mark §1.1 and §1.9 "not used, superseded by D2";
- pull G10 (changed-paths read) into S2;
- add an S5 arm where N=1 uses the swarm's short tool list.

### The amendments

| #   | Finding                          | Amended as                                                                                                                                                                                                                                                                                                     | Verified on main `190c0f28`                                                                                                                          |
| --- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| O1  | The cache proof is `> 0`         | D3 and S2: pass only when the second child's first call reports `cachedTokens` ≥ `tokens(system + tools + spec)`, and the spec-moved control runs **inside S2** rather than surviving as a separate S5 arm.                                                                                                      | ✓ `prefix.tokens` is `tokensOf(prompt.system) + toolTokens` only, `agent-loop/src/context-report.ts:109`; `usage.requests` carries per-call `cachedTokens`, `plugins/usage/src/usage-contracts.ts:172`. The spec sits in the first user message, so a hit on system + tools alone can satisfy `> 0`. |
| O2  | "Accepted" was undefined         | New D11 and the S3 test: accepted = claim-checked **and** stacked on the scratch bookmark, never landed; a dependent's claim diff is taken against its input revision.                                                                                                                                         | ✓ `workspaces.stack` builds on a scratch bookmark and never moves the base (`workspace/src/contracts.ts:546`); only `workspaces.stackLand` advances it (`:583`). |
| O3  | The layer barrier is unpaid       | New §6.6: an L-layer packet pays L serialisation points, `swarm.plan` reports the layer count, and the gate is measured on a one-layer graph (five independent tasks) so the barrier is not silently inside the number.                                                                                     | ✓ DAG layers run one after the other by construction (`workflows/README.md`, `plugins/workflows/src/contracts.ts:60`).                               |
| O4  | §1.1 and §1.9 read as reused     | Both items now open with "Not used by the swarm: superseded by D2", kept as the inventory they are.                                                                                                                                                                                                          | ✓ D2's loop is not `agent.delegate`'s (no base, cap 8) and no longer calls `bestof.start` (D12 extracts it).                                          |
| O5  | G10 arrived one slice too late   | G10 moved into S2, and S3 now starts from `swarm.start` already having the changed-paths read; the resume table follows.                                                                                                                                                                                     | ✓ `workspaces.changes` returns a count and `workspaces.diff` a patch cut at `maxBytes` (`workspace/src/contracts.ts:354`, `:397`).                 |
| O6  | Arm 1 is not a fair token baseline | New S5 arm 1b: N=1 with the swarm's short tool list (`executor` preset, deferred catalog); the cost/token branch is read against both 1 and 1b.                                                                                                                                                              | ✓ deferring the catalog changes the offer materially: 13 eager tools ≈ 1 071 tokens against 2 tools ≈ 449 (`agent-loop/README.md:119`).                |

### The owner's rule-15 addition

The owner added, with round 2: **do not keep two systems for the same thing unless they really differ.** D12 states it
for the three pieces this plan borrows (the child-start loop, the ownership rule, the DAG layer planner): each is written
once and moved or called, never copied, and the slices say where (S1 moves the planner and the ownership rule, S2
extracts the start loop). `tooling/plugin-boundaries` refuses a plugin-to-plugin import, so the shared home is a package;
any piece that turns out to differ must name the difference in its slice instead of forking silently.

### The blind council (round 2)

Two seats met this plan cold, as "Harness X" with `plans/`, agent files and screenshots removed and the document
included as a plain file: DeepSeek 4.1 Flash through `flash-seat.sh` (text only, no repository, the document inlined) and
`gpt-6.2-sol` through `codex exec -s read-only` in the snapshot. Full answers: `.tmp/council-r2/q1-flash-retry.out` and
`.tmp/council-r2/q1-sol.out`; scores 7.5/10 and 6/10, both "buildable, premise unproven". Every claim below was checked
on main `190c0f28` before it was folded; the seats' opinions on scope were not folded.

| #   | Seat claim                                                                                                                                     | Verdict on main                                                                                                                                                                                                                                                                                                        | Folded as |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| B1  | Sol: the packet can be stale — it names a `base` with no repository or landing ref, and the dispatch it was modelled on never reads the live tip.      | ✓ `backlog/src/executor-dispatch.ts:169` compares packet fields with the lane's; no live ref read.                                                                                                                                                                                                                | S1: packet v1 binds repository, landing bookmark and expected commit. |
| B2  | Sol: `workstream.link` writes SQLite, so it cannot validate `workItems`; the DAG planner already rejects duplicate ids, unknown dependencies and cycles. | ✓ `workstream.link` is a mutation; `workflows/src/plan.ts:37` is the shape check.                                                                                                                                                                                                                          | S1: read-only lookup; the planner moves, it is not re-derived. |
| B3  | Sol: lifting `bestof.start` leaves `runs.children` empty, because the child API inherits the parent's thread.                                    | ✓ `runs/src/runs-plugin.ts:781` creates the child run with `parent.thread_id`; plain `agent.run` starts a top-level run.                                                                                                                                                                                            | S2: journal each task's run as a child of the swarm run with its own thread. |
| B4  | Sol: the cache probe can fail immediately — workspace-specific instruction paths enter the system prompt.                                       | ✓ the system prompt renders `Instructions from ${document.path}` (`agent-loop/src/context.ts:156`) from documents discovered by absolute path (`instructions/src/discovery.ts:150`), so two children in different workspace directories can hash differently.                                                        | S2: the probe's **first** assertion is that both children report the same `agent.context.prefix.hash`. |
| B5  | Sol: S2 needs an accepted predecessor, but S3 provides claim checks and the stack; the stack refuses mixed bases.                                | ✓ `workspace/src/workspaces.ts:1298` fails a unit whose `project#base` differs from the first unit's.                                                                                                                                                                                                            | S2 ships one layer; D10 and S3 stack per layer. |
| B6  | Sol: G10 overlooks `workspaces.status.files`.                                                                                                  | ✓ `workspace/src/contracts.ts:314` lists every changed file, but as a display summary (`:343` is built from the same status text: net diff, rename endpoints collapsed).                                                                                                                                       | G10 rewritten: S2 reads it, a small exact read only if a rename pair misleads it. |
| B7  | Both: prove the cache premise first, before S1's extraction ("sequencing is backwards for feasibility").                                        | ⚠ not a code claim: the probe needs no swarm code, so it cannot widen S1 by much — but it does not need S1 to run first either.                                                                                                                                                                                    | §8 resume: the probe is a two-child script that can run before S1. |
| B8  | Flash: a declared claim is not a sandbox, so the executor needs a pre-write allowlist in the first executable slice.                            | ✓ true of the design, and D4/§6.1 already say so; the owner has **not** asked for a path-scoped shell, and both seats' cheaper guards (short tool list, after-the-fact refusal) are already in.                                                                                                                    | Not folded: stays `CANDIDATE` (§6.1). |
| B9  | Flash: S1 is oversized (refactor + item links + channels).                                                                                      | ⚠ a scope judgement, not a defect; the item link rides with S1 because §7 needs the packet fields, and rule 15 makes the extraction part of S1's own tests.                                                                                                                                                | Not folded. |

Both seats independently put the cache probe first. The plan already refuses to build S3–S6 below the gate; what changed
is that the probe is now a script that can be written and run before S1, so the premise gets an answer without waiting
for the plugin.
