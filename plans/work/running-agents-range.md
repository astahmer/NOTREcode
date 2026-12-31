---
work: plan
id: rngpq4a7
workstream: rcjhw814
short: AgentPool
audience: internal
---

# Running agents: a pool between a minimum and a maximum

Owner ask (2026-12-26, `yd8exx5m`): "why only 4 agents working right now? we can have at least 10. btw shouldnt we have somth like a slider range to specify a min/max? & semi-deterministic checks to ensure we always have min that amount & max that amount running? somth like that idk. could be composed with the "running" & "waiting" state etc ofc".

Status: `PREFERRED`, 2026-12-26, main `b1b082e2`. **S0 to S4 are built and land as one line of the engine alone** (§13): the count and `maxUncollected`, `runs.pool`, the two settings, the guards, and the loop that starts on events. S5's control was built, reviewed and drawn, and the owner asked for a new look on 2026-12-27: that is redrawn elsewhere from `keep/running-limits-all`, and this line keeps the engine so it can land first. The design was read by a council: Opus 7, Astra 8, Flash 6, median 7, and §12 folds in what they found. It extends [deterministic-guards](deterministic-guards.md) R1/A6/S4 — the band already installed here as `timer 5m → delegation.fill` — with the two numbers a person sets, the band kept on events, and a control that shows it. Related: [09](../09-decisions.md) (a slot counts the whole installation), [15](../15-inspiration.md) GC6/TW3, [runs](../../plugins/runs/README.md), [delegation](../../plugins/delegation/README.md), [backlog](../../plugins/backlog/README.md).

## 0. What main does today (read in source, 2026-12-26)

| Fact | Where |
| --- | --- |
| The maximum is one setting for the whole installation; unset means no cap; a person's message starts at once and still counts; lowering it stops nothing | `plugins/runs/src/settings.ts:20`, `plans/09-decisions.md:444` |
| The line for a slot: `runs.goesFirst` threads first, then oldest, said as "Waiting to start: 5 ahead, 20 of 20 slots taken" | `plugins/runs/src/run-slots.ts:53`, `:76`, `plugins/runs/src/slot-place.ts:27` |
| "running" is a run whose shown state is `running`; a parked, in-line or otherwise waiting thread is not counted, and one status item draws it as `{working} running · {inLine} in line`, re-read on `runs.watchLifecycle`, never on a timer | `plugins/runs/src/status-lines.ts:93`, `plugins/threads/src/facts-contracts.ts:123`, `plugins/runs/src/ui-metadata.ts:93` |
| The first form of a minimum: `delegation.fill` starts the gap to `target`, refusing on load, unknown load or an empty queue; serialized, claims with `backlog.start`, skips items a service created. A turn that stopped with work left is already read (`brokeOff`) and resumed once | `plugins/delegation/src/fill.ts:11`, `plugins/delegation/src/plugin.ts:2639`, `:2656`, `plugins/delegation/src/handback-advice.ts:92` |
| It already runs on a timer here: `trg_76d17e25` "R1 band fill: delegation.fill every 5m", `target 12, loadBelow 14, max 6` | `notre triggers list --json` |
| `delegation.maxChildren` counts children that have not **reported**, not children that run: 26 held a place while about 5 had a running turn, and 6 more were refused under a 20-turn cap | `plugins/delegation/src/plugin.ts:731` |
| The control already exists in the kit: `Slider` takes one thumb per value, emits `Moved`/`Committed`, and stops Home/End at the neighbouring thumb | `@effect/ui-kit` `src/Slider.ts` |

So the four agents the owner saw is not the cap: the cap is 20, the band's target is 12, a lead is refused by a count of *unreported* children, and nothing refills the band when the ready queue is empty — nor says so.

## 1. Decisions, and the best argument against each

| #   | Choice | Best argument against |
| --- | ------ | --------------------- |
| D1  | Two settings on the runs plugin, `runs.minRunningTurns` (unset = off) beside the existing `runs.maxRunningTurns`: one owner for the numbers, the counts and the line. | The minimum starts *work*, which delegation and backlog own; a reader looks for it in delegation's settings. Kept: splitting one range across two plugins is worse. |
| D2  | **Two counts, one definition each.** *Working* (what the minimum keeps up to) = a `runs.list { states: ['running'], kind: 'agent.turn' }` row whose `pendingWait` and `pendingApproval` are null, minus `delegation.fill`'s `exclude` threads. *Occupied* (what the maximum stops) = every turn holding a slot, a parked one included, plus the turns in line and the starts in flight: `slot-place.ts:8` already counts a parked turn. | Two numbers for one pool risks drift; but one number cannot be both, and the council found the plan mixed them (Opus, finding 1). |
| D3  | The minimum starts only what a person asked for, in this order: a child whose turn broke off and that nothing wakes (resume), then ready backlog items a person created (`createdBy.kind === 'person'`), **that carry an inherited ask**, or that link a thread whose `workstream.thread` answer names an `ask` still `open` in `workstream.asks.list` — the two reads that exist today (`plugins/workstream/src/contracts.ts:199`, `:817`, `ThreadNode.kind` holds `ask` at `:115`, `AskState` at `plugins/workstream/src/markdown.ts:87`). The ask a thread works on is stamped on the item at creation, so a descendant keeps it; an item with none shows "needs approval" and a one-click start. | An agent's own items with no ask behind them are its plan; refusing them starves a lead. Answer: it may start them by hand, the inherited stamp covers its descendants, and a workstream plugin that is off leaves only person-created items, which the line says. |
| D4  | `runs.pool` is the one decision: a read-only operation, counts, limits and queue in, `{ start, idle, words }` out, where `start` is the ids to start in the queue's order and never a count, capped by the places the maximum leaves. `planFill` (`plugins/delegation/src/fill.ts:11`) is deleted; `delegation.fill` invokes `runs.pool` and does the starting. | One more operation on a path a timer walks every 5 minutes, and a kernel call where a function would do. Answer: rule 1 and `tooling/plugin-boundaries` leave no shared module to hold it. |
| D5  | Start on events — `runs.watchLifecycle` (a turn settled) and `backlog.watch` (an item became ready) — plus the R1 timer every 5 minutes as a safety net (`0` turns it off). No polling loop. | The event path needs a fiber in delegation following two subscriptions, in a plugin that already runs two (`followLate`, `sweepStalled`). Still cheaper than a new trigger source. |
| D6  | Guards read what exists: load (`machine.metrics.load.one` against `delegation.loadBelow`, unknown load starts nothing), free disk (`disk.availableBytes` against `runs.pool.lowDiskBytes`), and a pause a person flips in one press. **No test-host guard**: nothing a ready item carries says whether its work runs tests, and full hosts are normal here, so the pool starts anyway and `backlog.dispatchOrder` keeps its own worker check (`plugins/backlog/src/contracts.ts:820`). **Dropped by the lead (S4, 2026-12-26): a day's spend is the `budgets` plugin's own refusal and account room is routing's**, so `runs.pool.spendPerDayMicros` left the plan and `accountRoom` with its `accounts` word left the decision: one concern, one system, and a start either system refuses charges no item. | A brake nobody keeps twice, and no guard that promises more than it holds (Astra and Opus, finding 2). |
| D7  | A start that fails is remembered per item, by fault: a **permanent** fault (a bad item, a refused start) waits `runs.pool.retryAfter` (10 min) and blocks the item after `maxFailures` (2); a **shared** fault (load, disk, account, network, a host) pauses the pool without charging any item; a turn that starts and dies without a step counts as one failure. A person's own start clears the count. | Charging every fault to the item blocks work for a bad minute; charging none retries a broken item forever. Answer: the refusal already carries its kind, so the split costs one field. |
| D8  | **Both homes, one stored value.** Settings owns the two numbers and lists them like any other; the popover of the `here` status item, where the count is shown today, draws the same `Slider` as a shortcut beside the count and the reason line, writing through `config.set` on release only. Raising the minimum says in the same press that it starts work, and the popover labels the automatic spend. No new mutation. | Two places to change one number drift apart. Answer: both write the same `config.set` command, so neither has a private copy. |
| D9  | `delegation.maxChildren` counts children that work or wait for a slot (S0, built), and `delegation.maxUncollected` (32) bounds, **as storage**, the results of children that *ended* and nobody collected — a child whose turn still works fills no pile — read from the journal by the rows' own run ids, never from a page of the batch's newest runs; the report delivers them in pages of 8 so one turn reads about 48 000 characters, not 192 000 (each result is already cut at 6 000, `plugins/delegation/src/plugin.ts:1293`). | A page hides a later result the coordinator wanted in one read. Answer: the pile keeps its size and the delivery keeps its cost; a coordinator that needs one asks `agent.children`. |

Given, not chosen (`MUST`): an account's extra usage is never used (`plugins/ai-accounts/src/accounts.ts:1504`), and the minimum ships off; this installation sets 10, the owner's own words ("we can have at least 10"), and every other installation keeps it off (§8).

## 2. Answer 1 — how others keep a pool between a minimum and a maximum

| Reference | What it counts | Flapping | No work | How it shows |
| --------- | -------------- | -------- | ------- | ------------ |
| Kubernetes HPA (`kubernetes.io/docs/concepts/workloads/autoscaling`) | desired replicas from metrics, clamped to `minReplicas`/`maxReplicas` | a 300 s scale-down stabilization window: it acts on the highest desired value seen in it | it never goes under `minReplicas`, and `minReplicas: 0` is an opt-in gate | `kubectl describe hpa`: current/desired/target, and events naming why it did not scale |
| Buildkite agent autoscaler (`github.com/buildkite/buildkite-agent-scaler`) | pending + running jobs against the group's `MinSize`/`MaxSize` | `ScaleInIdlePeriod`: an instance goes only after **all** its agents were idle that long | it returns to `MinSize` and stays; nothing is started to fill a minimum | the scaler's log lines and the queue in Buildkite |
| Sidekiq (`github.com/sidekiq/sidekiq/wiki/Scaling`) | busy threads per process, queue latency | none: concurrency is a constant per process, so nothing oscillates | an idle worker polls its queue and does nothing | the Web UI's Busy / Queued / Latency |
| Gas City (`docs.gascity.com/getting-started/how-gas-city-works`, [15](../15-inspiration.md) GC6) | each pool's `scale_check` query, every tick, clamped to `min_active_sessions`/`max_active_sessions` | a tick interval plus a floor: idle sessions retire, the floor never does | it retires down to the floor and keeps those | the orchestrator's session and pool counts |
| t3code (`~/.references/t3code/docs/user/workflows.md:71-78`, [15](../15-inspiration.md) TW3) | runs per workflow (`concurrency`) and per named pool (`within("builders", { limit: 4 })`) | failed code steps retry after 5, 20, 80 min; a failed agent step pauses for a person | a pool below its limit starts nothing, and the run list says `Queued` in FIFO | **Queued** on the run row, and the pools named in its steps |

Their clamp arithmetic is ours already; their answer to flapping is a window or an idle period, ours is "never start the same item twice inside `retryAfter`". **None of the five starts work to fill a floor** — that part of the ask is new here, and the reason the minimum must ship off and say why it started anything.

## 3. Answer 2 — what counts as running, and where a waiting thread belongs

Running is D2: an `agent.turn` run in state `running` with no `pendingWait` and no `pendingApproval` — in the product's own words, a thread counted `working` (`plugins/threads/src/facts-contracts.ts:123`). Every other place has its own word, so nothing is counted twice and nothing is lost:

| Where the thread waits | Its state | Counted as | Why not running |
| --- | --- | --- | --- |
| for a slot | `queued`, `facts.inLine` | in line | it holds no slot and does no work |
| for a person (approval, question) | `waitingApproval`, `attention` | waiting | it holds a slot but no model works (`status-lines.ts:93`) |
| for a landing, a timer, a background job | `waiting`, `facts.wake.at` | waiting | nothing of it runs |
| for a child it runs inline | `running`, no `pendingWait` | running | it holds a slot, and the max must count it or parent and child wait on each other (`plans/09:444`) |

## 4. Answer 3 — what may start by itself, in which order, and who chose it

1. A child whose turn broke off and that nothing wakes (`HandbackAdvice.brokeOff`, `handback-advice.ts:92`): resuming it posts `goOnText` into its own thread, the words `delegation.report` already uses, once per child as recorded today.
2. Ready backlog items a person created (`plugins/backlog/src/contracts.ts:116`) or that link a thread whose work is an open ask (D3), in `backlog.list`'s own order (priority, then rank), started with `backlog.start`, which already refuses one that is blocked, claimed or has open children (`plugins/backlog/src/contracts.ts:562`).

Nothing else: no item with neither a person's name nor an open ask behind it (D3), no thread nobody asked to continue, no new task. Who chose the work is the item's `createdBy`, the thread's linked ask, or the person who asked for the thread; when the pool is short, the line names which of the three is missing.

## 5. Answer 4 — when it must not start, and how it stops instead of looping

| Guard | Read | Refusal, in words |
| --- | --- | --- |
| maximum reached | D2's count against `runs.maxRunningTurns` | "20 of 20 running: nothing starts over the maximum" |
| host load | `machine.metrics.load.one` ≥ `delegation.loadBelow`, or unreadable | "the machine is loaded (18 of 14): nothing started" |
| free disk | `machine.metrics.disk.availableBytes` < `runs.pool.lowDiskBytes` (5 GB) | "3 GB free on the home volume: nothing started" |
| account room | no enabled account with room past `stopBeforeFullPercent` for the item's agent | "every account is spent until 14:20: nothing started" — extra usage is never used |
| the same item | its failed starts inside `retryAfter`, then `maxFailures` | "b:x2k9 failed twice (exit 1, then a timeout): it waits for you" |

Test hosts are deliberately not here (D6): nothing says whether an item runs tests, and a full test host must not stop a study, a brief or a design. The two places that do know keep their own check — `backlog.dispatchOrder` for a lane bound to a worker, and the landing gates on the fleet.

No loop: the deficit is `minimum − occupied` capped by `maximum − occupied`, `occupied` counting the turns that hold a slot, those in line and the starts in flight, and it is read again before each claim, so a burst of starts never adds up past the floor or into a parked slot (the council found the plan mixed this, Opus finding 1). Starts happen on an event or on the safety timer only; a shared fault pauses the pool without charging an item (D7); a permanent one waits `retryAfter` (10 min) and blocks the item after `maxFailures` (2), with one inbox line naming both errors and the command that clears it. A person's own start clears the count, and nothing retries a start that failed with no new information.

## 6. Answer 5 — how the pool is checked

One read-only operation, `runs.pool`, is the decision: `{ trigger, minimum, maximum, occupied, working, cap, load, loadBelow, paused, diskFreeBytes, lowDiskBytes, items }` in, `{ start, idle, words }` out. Pure: no write, no clock of its own, so a test replays any day of `runs.statusLines` through it. It is invoked on `runs.watchLifecycle` and `backlog.watch` (a turn settled, an item became ready, a person moved a thumb) and by the R1 timer every 5 minutes as the safety net — a slow timer, not a poll: nothing runs between two events. `delegation.fill` starts what the plan names, one at a time, each claim serialized as today.

## 7. Answer 6 — the control

A text sketch, since nothing is drawn yet; `@effect/ui-kit`'s `Slider` with two thumbs is the control (no new widget):

```
 Running here  ⋯          ← the status item (plugins/runs/src/ui-metadata.ts:93); its label already says the count
┌───────────────────────────────────────────────┐
│ Minimum 4 ────●───────────────●──── Maximum 20 │  Slider, value [4, 20], thumbs labelled Minimum / Maximum
│                ▲ 6 running (now)               │  a tick at working/max, plus <output>
│ 6 of 10: nothing is ready to start             │  the pool's own `idle` reason; absent while the band holds
│ [ What a slot is ]   [ Start 2 now ]           │  the second runs `delegation.fill` once, the CLI's command
└───────────────────────────────────────────────┘
```

- Where: the popover of the `here` status item, where the running count is shown today; on a phone the bar folds into its More sheet, so the same popover opens there, thumbs at 44 px. Keyboard: the kit slider's own (Tab between thumbs, arrows step, Shift with arrows or PageUp/Down large step, Home/End stopping at the neighbour), and one line under it while under the minimum, in `runs.pool`'s own words.
- The same two values on every channel: settings `runs.minRunningTurns` / `runs.maxRunningTurns` (Settings › Runs, and `notre config set`, `plugins/config/src/contracts.ts:221`), the read `runs.pool` (`notre runs pool`), the act `delegation.fill` (`notre delegation fill`, already a CLI command and an MCP tool). Each move is one command, and the control writes through `config.set`, so it has no private path.

## 8. Answer 7 — off by default

`runs.minRunningTurns` unset means no minimum: nothing starts by itself, exactly as today, and the control draws one thumb until a person drags the second. This installation sets it to 10 — the owner's own number, "we can have at least 10" — and no other installation inherits it. `runs.maxRunningTurns` keeps its behaviour and its default (no cap). A feature that spends tokens on its own ships off (`AGENTS.md` § Writing plugins 1), and the timer refuses to arm while the minimum is unset, so a stale trigger cannot start work on an installation that never asked.

## 9. Slices (each ≤ a day, each with its own test)

| Slice | State | Scope | Test |
| ----- | ----- | ----- | ---- |
| S0 | ✓ | `delegation.maxChildren` counts children that work or wait for a slot, not children whose result is unread (D9), beside `delegation.maxUncollected`, which counts only children that ended uncollected; both counts read by state and by the rows' own run ids, a failed read refuses and says so; two delegations from one coordinator run one after the other (`src/lock.ts`); the refusal names the limit with both numbers | `plugins/delegation/test/delegate-limits.test.ts` (7 tests) and `test/lock.test.ts` (2), red before the correction, plus `delegation.test.ts`, `isolated-workspaces.test.ts` and `fill.test.ts` kept green: `node --run test:remote -- unit <those five>` |
| S1 | ✓ | `runs.pool` (D4): the pool's one decision as a read-only operation — `trigger`, the minimum and maximum, the two counts (`working`, `occupied`), the load gate, the call's cap and the ready queue in, `{ start, idle, words }` out — `planFill` and `src/fill.ts` deleted, `delegation.fill` reading it and starting what it answers; `idle` is one word per case (`none`, `off`, `atMinimum`, `atMaximum`, `load`, `loadUnknown`, `emptyQueue`, `blocked`) with the line every surface will show. The minimum starts only what a person asked for — an item a person made, or one an open ask stands behind — a call somebody made starts any item this board may start, and a count that could not be read starts nothing and says so. | `plugins/runs/test/pool-plan.test.ts` (11 tests: under, at and over the band, the maximum with a parked place, unknown load, empty queue, blocked, each `idle` word once, an ask behind an item, an ask that closed) and `plugins/delegation/test/fill.test.ts` (its live cases, unchanged) green beside the five delegation files of S0: 6 files, 72 tests, 0 red (`201edff9da766ba6`), whole-repository typecheck green (`fdd3fccc07cb46b8`), and one preflight green on the tip, whose id the handover mail carries. |
| S2 | ✓ | the guards and the per-item failure bound (D7): the pause (`runs.pool.paused`), the disk floor (`runs.pool.lowDiskBytes`, 5 GB, read from the same `machine.metrics` answer as the load), `runs.pool.retryAfterMinutes` (10) and `runs.pool.maxFailures` (2) kept per item in `delegation_pool_items`, and one word per refusal (`paused`, `disk`). An item whose own start fails waits, and after two failures the pool leaves it alone and starts the next; an item that leaves the ready queue forgets its count, so a person's own start clears it. A fault that hit every start (a tracker that does not answer, a budget or routing refusing the turn) charges no item and writes a pause (`delegation_pool_pause`) that holds until a call somebody made lifts it: `itemFaultTags` is the whole rule, so any tag that is not the item's own counts as a fault that hit everything. The two readings this row kept open are **dropped**, not built (D6, the lead's decision of 2026-12-26): a day's spend is `budgets`' and account room is routing's, so `accountRoom` and the `accounts` word are gone from the decision rather than passed `null`. | `plugins/runs/test/pool-guards.test.ts` (the pause said before disk and load, the disk floor in gigabytes, a floor nobody set as no gate, an unreadable disk as no gate, a waiting item taking no place and its own line) red on the pool before the guards (`ef395da25e363079`) and green after (`39cf2893552e2a3e`), beside `plugins/delegation/test/fill.test.ts`: two failures on one item leave it and the next starts, the count clears when it leaves the queue, a tracker fault pauses without charging and a call lifts the pause, a person's pause and a disk under its floor each refuse in their own words (`85e394fb47e5e7b5`), and `plugins/delegation/test/pool-events.test.ts` holds `itemFault`: a budget or routing refusal is shared, an item's own tag is not. |
| S3 | ✓ | `runs.minRunningTurns` (0, off by default) is the floor and `runs.maxRunningTurns` the ceiling of the same band: `delegation.fill`'s `target` is now optional, so an automation that names none follows the installation's minimum, and `fill` passes the minimum, the ceiling, `working` (running, unparked) and `occupied` (a place held or waited for, parked turns included) to `runs.pool`, whose own word is its `refused`. The ceiling itself stays where a turn starts (`RunSlots`, the journal's own), so the pool only refuses to over-claim. The minimum starts what a person asked for and nothing else, and every start is an ordinary turn: visible in `runs.list`, stopped with `runs.cancel`, its place back to the next fill. Built first at the lead's ask, before the guards of S2 (D6, D7), which stay open. | `plugins/delegation/test/fill.test.ts`: off by default and the answer says `off`; a minimum of 10 with 8 working starts the two a person asked for and leaves an agent's own item and a synced one; a restart starts only the deficit and no item twice; a stopped start hands its place back; two fills at once start each item once. Green: 8 files, 87 tests (`b406a2b489305aba`: the six of S1 plus `apps/cli/test/recorded-declarations.test.ts` and `packages/sdk/test/codegen.test.ts`) and one preflight on the final version, whose id the handover mail carries. A setting moves three recorded things besides the code, and `node --run regen` cannot run in this workspace: the schema listing retaken from the failing run's own bytes (`b1-config-schema`) and the two tables (`packages/sdk/src/generated/operations.ts`, `apps/cli/src/exposed/builtin-operations.gen.ts`) set to the one shape the optional `target` and the wider `refused` give, the first proven by the codegen test above and both by the preflight's `generated` step. The line was rebased onto a newer `main@origin` whose map moved under S1's: the resolution is main's `feature-map.md` with `runs.pool` added to the `runs` row and the row's padding trimmed, proved by rebuilding main's 160 rows byte for byte before the one row changed. |
| S4 | ✓ | the event path plus the safety timer (D5), and the way a person turns it on. **The three decisions the lead made**: (1) an automatic start runs as `runs.pool.agent` when set, else the agent a new thread gets by default, read when the start runs, and a start that finds none fails as any other fault does — its account and model are routing's, never a model in the code; (2) arming follows the live setting through `LiveConfig.applied`: a change to `runs.minRunningTurns` starts the loop with no reload and a change back to 0 stops it, so `runs` now declares `minRunningTurns` and `pool` as `liveSettings` and both carry a proof; (3) the two readings of D6 are dropped (see D6). The fiber waits on a tick (`runs.pool.every`, 300 s), on `runs.watchLifecycle` and on `backlog.watch`, and each of them runs one `delegation.fill` — which holds its own lock, so a person's fill and this never overlap. While the band is 0 nothing is subscribed and no timer is armed. A watch that broke or a plugin that is off leaves the timer to decide instead of ending the loop, and a settings read that failed arms nothing and says so. **Built the same day, from the lead's reading of it**: one subscription to `LiveConfig.applied` taken before the first read (`startImmediately`) so a change cannot be lost; a pass outside the race, so a change during it ends the period after it instead of interrupting a claim; one decision per event (`opensGap`, `readiesItem`) and a burst coalesced into one more pass; a source that ends or fails opened again on the next tick (`runs.watchLifecycle` has no `onGenerationChange: 'restart'`); the loop runs as `automation:delegation-pool`, never as the person at the keyboard; and, for a `minimum` pass only, the band is read again before each start after the first — off or paused stops it, the start under way finishes — and the pass stops after the first fault that is nobody's item's own. **Then two more he found.** The loop carries `automation:delegation-pool`, so its claims and threads are an automation's and never the person's; and, a pass no longer interruptible, it stops its remaining starts when a person turns the minimum to 0 or pauses it meanwhile, and after the first fault that is nobody's item's own, the answers saying which. A reload of `runs` rebuilds every built-in and re-forks the loop with it (`packages/runtime/src/profiles.ts`). | `plugins/delegation/test/pool-events.test.ts` (16 cases: the loop's own, the six faults each red on the loop before it, a reload of `runs`, and the pure `itemFault`/`opensGap`/`readiesItem`), red in three passes as the faults were found (`83a16d694a733f02` with arming removed, `5da686d6b308df2f` for the first four, `a2df01275f9eec48` for the automation and the two early stops) and green with them (`6272dc2dac865742`, then `9817f7390f4dec28`); the two live proofs in `packages/runtime/test/live-settings.test.ts`; and the named six files on the final shape: 65 tests (`70120c60c43177f8`), whole-repository typecheck (`aca63410c5bd52fe`). |
| S5 | ○ | the control (D8) in the `here` popover: the kit `Slider`, the reason line, keyboard, 390 px, Settings' two fields; captures and a `replicate-best` round beside HPA's `kubectl describe hpa`, Buildkite's scaler log and t3code's Queued rows. The stop press on a running turn stays a person's own press, as `runs.cancel` is everywhere; the slider only sets the band and shows the pool's reason line. | `plugins/runs/test/pool-range.test.ts` (two panels keep their own value, a key moves one thumb, the line reads the pool's words) plus the captures |

Order: S0 first (built) — it needs no pool and answers the half of the ask the owner feels today. Then S1, then S2 **before** S3: the guards exist before anything can start work by itself (Opus finding 2), then S4, then S5, the first slice a person sees.

## 10. References, and what we do not take

| Item | Source | Verdict |
| ---- | ------ | ------- |
| clamp between a minimum and a maximum, and saying why it did not scale | HPA, Gas City, Buildkite; `kubectl describe hpa` conditions and events | `ADOPT`: our arithmetic is `planFill`'s already, and `runs.pool.idle` is the reason line on every surface |
| damping the start edge | HPA's 300 s stabilization window, Buildkite's `ScaleInIdlePeriod` | `ADAPT`: `retryAfter` per item and per-event starts; we never stop a running turn, so only the start needs damping |
| a floor that starts work by itself | none of the five | `BUILD`: off by default, and only on work a person asked for (D3) |
| a fault that belongs to the item or to the machine | Kubernetes `podFailurePolicy`, SQS `maxReceiveCount` with a dead-letter queue, Celery's exception-specific retries, systemd `StartLimitBurst` (council, Astra and Opus) | `ADAPT`: D7's three kinds, one retry delay and one block after two item faults |
| a bound on what is still owed, not on what runs | RabbitMQ consumer prefetch (council, Astra and Opus) | `ADAPT`: D9's paged report — the pile may stay large, one delivery may not |
| a query per tick that decides demand | Gas City `scale_check` | `REJECT`: our demand is the ready queue and the broken-off children, both operations already; a query language is a second source of truth |
| adopt a live session instead of respawning | Gas City, [15](../15-inspiration.md) GC6 | `REJECT` here: `runs` already resumes a leased turn after a crash (`maxRedrives`), and the pool never replaces a running turn |

## 11. What the council settled, and what is left

- [x] Built S0 to S4, in the order the slices asked for, as one engine line for `yd8exx5m`: S3 `671a057d`, S2 `13b1de1d`, S4 `ec278bfd`, the pool's plain words `48b6f8c7`, the plan `§13`. S5's control is drawn elsewhere (owner's new look, §13). ^yd8exx5m

The five points, as the seats left them: (1) a floor that starts work is worth its tokens **only as an opt-in scheduler over work a person already authorized**, never a search for work — all three seats, against the five references that decline a floor, so it stays off and spends only inside the brake; (2) D3's rule starves a lead whose decomposition loses the ask, so the ask is **inherited** to the item at creation and an unlinked item is manual with one press; (3) two failures for item faults, but a **shared** fault pauses the pool and charges no item, and a permanent one blocks at once; (4) 32 is a storage bound, so the **report pages** what it delivers instead of raising the count; (5) both homes, one value — Settings owns it, the popover is the shortcut.

## 12. Council, round 1 (2026-12-26)

| Seat | Model | Score |
| ---- | ----- | ----- |
| Opus | `claude-opus-5-6` | 7/10 |
| Astra | `gpt-6.3-astra` | 8/10 |
| Flash | `deepseek-v4.1-flash-free` | 6/10 |

Median 7 of three providers; `council:check` counted the round (`.tmp/running-range/2026-12-26/council-r1`, archived as `running-agents-range-2026-12-26`). Folded in: D2's two counts, D3's inherited ask, D6's spend brake, D7's fault kinds, D8's two homes, D9's paged report, the deficit over `occupied`, and S2 before S3. Not taken: Opus's per-day start budget beside the spend brake (one brake, not two), and Astra's "keep 32 provisionally" without paging, which Opus measured at 192 000 characters, about 48 000 tokens, for one turn.

## Open work from the December 7 list

- [ ] **NOT STARTED** A subagent that waits on a person's approval no longer shows above its parent thread's composer (main 0d30cfa43399 dropped that row): decide where the parent thread shows it, and test that place (VISION item 67) ^d0ckappr
- [ ] **WAITS FOR THE OWNER** The Subagents card's tab says "Running 1" over a subagent that only waits. Yes or no: call that tab "Active"? The owner chose the names "Running" and "All" on 2026-12-18, so nothing changes before their answer; the orchestrator puts it on the morning list with `plugins/delegation/artifacts/row-subagents/wide-09-subagents-card.webp` (ask 7ckyd2b4) ^tbrn7q4w
- [ ] **NOT STARTED** A subagent that waits for a fleet test job names the job, not its place in the test queue (ask 7ckyd2b4). Nothing reads a running Claude command's output today: its file is named only in the call's first result, and its last line is often empty (`| tail`). Surer: ask the test queue by run id; its host script already works out the place (`queued-before`). No new operation before both are weighed. Starts after the marker check, step B and the readable wait line ^hvyq3rnm

## 13. The line that lands is the engine (2026-12-27)

The owner read the control and wants a new look, redrawn from 13:36 by another model (ask `yd8exx5m`); what a person taps is that line's, and the engine lands alone first so the scheduler stops waiting on a screen. The whole stack as it stood, drawing included, is kept on the bookmark `keep/running-limits-all` at `f232adf76889`.

What this line is, read against that stack:

| Revision | What it is | Why it is here |
| --- | --- | --- |
| `671a057d` | S3: `runs.minRunningTurns` as the floor of the band, `delegation.fill` reading it when no `target` is named | the setting the owner set to 10 |
| `13b1de1d` | S2: `runs.pool` reading the open ask behind an item, the pause, the disk floor, the per-item failure bound | a floor that starts no unasked work, and stops against a wall |
| `ec278bfd` | S4: the loop that decides on a settled turn, a readied item and the safety tick, armed by the live setting | nothing called `fill`, so a minimum of 10 did nothing |
| `48b6f8c7` | the pool's own sentences in a person's words, from the reviewer's point 4 | one line every surface shows, in words a person reads |
| this revision | the plan, the index row and VISION line 35 | what landed, what is left |

Already on main from the same stack, so copied from it rather than carried: `a2e9be0c1dab` (the plan), `154fce1a6c1b` (S0), `88ccb7780b90` (council verdict), `35a2bcc80c66` (the count read by state), `178c48aa42b8` (the paged report), `fb1f0fe01635` (S1, `runs.pool`) and `cae0b576dc02` (the uncollected limit's live proof). Left out on purpose: the slider `c7409d92`, the `here` popover `57f37f2f`, the same control in Settings `ef5c86a7`, their tests and captures `1a65423f` and `852611fd`, and `8f9715e3` (landed as `cae0b576`). From `f232adf7` only the engine part was taken: with the control gone, its other fixes (`status: null` meaning "not read yet" as well as "failed", the draft cleared before `saved` moves, the heading, the indentation, the joined style classes) belong to the drawing and stay with it.

The two settings work with no control at all: they are ordinary settings of the `runs` plugin, so `notre config set runs.minRunningTurns 10` writes them, `notre runs pool` says what the pool decided and why, and Settings › Runs draws them as the plain number fields every number setting gets (`packages/web-plugin/src/settings-form/shape.ts` turns an `Int` with bounds, and a nullable one, into a number row). Unset stays off: no minimum and no maximum on a new installation.

The two `Effect.sleep('500 millis')` S4's early-stop cases used are gone, and so is a third: each waits on a read the test can see — a change published while the held pass runs wakes one pass that can only begin after that one ended, and its read of the queue is the signal (`plugins/delegation/test/pool-events.test.ts`).

Checks on the engine line: the seven named files green on `eve` and `cascade` (`b6a19fd87757b3a0`, 7 files, 75 tests, on `eve`, `cascade` and `m1`), the same files red with three of the pool's old sentences put back (`b22c5800b8a7709e`, 4 red), and one preflight on the final version, whose id the handover mail carries.

- [x] Land this engine line for `yd8exx5m`: on main as `607a02b5af35` (the pool runs itself while the minimum is set) and `76f697bbb6f6` (the compact track), with the fault repairs in `c77da584a342`; `plugins/delegation/test/pool-events.test.ts` and `plugins/runs/test/pool-range.test.ts` are on main with them. The plan stays until the three open lines above are done or moved. ^end7x4qb

- [x] Redrew the control for `yd8exx5m` in Running here and Settings. The Adobe Spectrum range layout puts the title and live value on one line. The kit keeps both keyboard stops when the rings meet. Fleet run `692be469a6903386` passed the 45 focused tests including the initial bundle budget of 421,900 B gzip. ^kr7x3m2p

- [x] Captured the same screens before (`319fac9fc8ed576c`, revision `f232adf76889`) and after (`ba40f9bcebec4b0f`). The browser verified 66 px on desktop at every setting, 44 px phone targets, Tab, arrows and both drag directions from the shared ring. See `plugins/runs/artifacts/range-*.webp`. The prototype score of 8.25 is provisional pending Opus. ^pg6t4n8z

- [x] Verified the joined line for `yd8exx5m` on engine `1677031d306d`. The Settings alignment test failed before (`de693e10e83c0545`) and passed after (`3f4ade78c32fedb2`) on desktop and phone, light and dark. All 45 focused tests passed (`284f53277d10644d`). Fleet handover `dc2707bb436d713b` was green on `760aaa022858` merged onto `251f61b60607`. ^hr5k3t9w
