# @notrecode/plans

A plan is an ordered list of steps, each an instruction plus the win condition that makes it done (gap from
`plans/32-plans-as-steps.md`). It runs as one durable `plan.run`, so it survives a restart, waits for a person or an
event without a process holding the thread, and journals every round. On every channel: agent tool, MCP, `notre plans …`
and the web palette, from one declaration (`exposures.ts`).

A goal (`@notrecode/goals`) stays its own plugin: it is the loop with prose as its stop rule, a plan is the loop with a
condition per step and a position in a sequence. A profile enables whichever it wants; nothing aliases one onto the
other.

## Shape

```ts
type Condition =
  | { _tag: 'Checks'; checks?: string[] } // deterministic: checks.run then checks.done
  | { _tag: 'Guard'; guardId: string } // deterministic: guards.eval is met; unmet or unknown runs the round
  | { _tag: 'Judge'; criteria: string; agent?: string } // a separate judgement, through decide.ask
  | { _tag: 'Approval'; reason: ApprovalReason; by?: string[]; note?: string; timeoutHours?: number }
  | { _tag: 'Event'; name: string; where?: WhereClause[]; timeoutHours?: number }

type Step = {
  key: string // stable journal key
  title?: string
  run?: Action[] // declarative work first: the trigger action union
  do?: string // the agent instruction a round follows; empty for a pure gate
  condition: Condition
  needs?: string[] // step keys this step waits for; it starts only once they proved their condition
  probe?: 'first' | 'never' // 'first': ask a Checks or Guard condition before the first round; default 'never'
  loop?: StepLoop // maxRounds (default 20, cap 256), maxCostMicros, timeoutMillis, stallRounds
  onFail?: { repair: string } // one repair round with this instruction, then the loop continues
  after?: Action[] // runs once the condition holds, before the next step
}
```

### A plan can be a graph

A step that declares `needs` starts only once every step it names has proved its own condition; a step whose check never
passes parks on `plan.extend` and holds the steps that need it, while a step of its own layer that needs nothing of it can
still finish. `PlanDefinition.concurrency` (default 1) sets how many steps of one layer run at once, so a plan without
edges runs one step at a time in declaration order, as it always did. An edge naming no step of the plan, a self-loop and
a longer cycle are refused before anything spends. The engine plans with `DagLayers` from `@notrecode/task-graph`, the same
rules a workflow's steps and a swarm's tasks use.

### Declared work is never repeated on a guess

Each action of `run`, `rollback`, `after` and `onComplete` is journaled on its own, so a restart repeats none that
ended, and a cancel stops between two and undoes the step from what is journaled. One the crash cut off runs again only
when that was safe when it started and still is (a query, an `idempotent` operation, a run started under its own id).
Otherwise nobody knows whether it happened, and the plan asks instead of repeating it: a step whose
condition does not hold then parks on `plan.extend`, a rollback stops as `failed` until `runs.compensate`, which runs that action
again (check its effect first), and work declared for after a step or the plan says in the thread where it stopped. An
`Approval` asked after such work opens with that warning on every surface, so nobody approves half-done work unknowingly.

### A plan acts as itself, for whoever started it

Every declared action, round and undo runs as `plan:<id>`, an automation acting for the person or agent who called
`plans.start`, like the actions of an automation. The starter is stored with the plan, so this stays the same after an
approval, a resume, a retry, an undo or a restart: saying go opens the gate and lends no rights to what follows.

The model the start settled for the thread is stored too. A round runs on the thread's own model, and on that one when the
thread keeps none.

An action only a person may do is therefore refused to a plan, also to one a person started. The step then parks and names
the action, why it was refused and the next step, in the Plans panel, `notre plans show` and the run view. The person does
it themselves and continues with `plans.extend`; the plan goes on after that action and repeats none. Only a person continues
such a step. An `after` or `onComplete` action that is refused is named in the thread, with the ones left to do. A refused
undo stops the rollback as `failed`: do it, then `runs.compensate` carries on after it.

An action that fails for any other reason, an operation that checks for a person itself included, leaves the step to its
condition, and is never passed over in silence: an `Approval` opens with it, a step that waits for an event or for more
rounds names it, a turn is told to deal with it, and a step whose condition holds anyway says so in the thread.

### A step asks its guard before it spends a round

By default a step spends one agent round and _then_ checks its condition, so a plan whose work is already done (a
previous run landed it, a person fixed it by hand) pays a model turn to learn nothing. `probe: 'first'` flips that for a
`Checks` or `Guard` step: the check is asked first, and when it already holds the step is done on its receipt with **no agent turn**
and **no declared `run` actions** (the passing check is the proof that work happened; repeating it would double a side
effect). The probe is journaled (`step:<key>:probe-<n>`) whether it passes or fails, so the journal says why a round was
needed. Off by default, and only a `Checks` or `Guard` step may ask for it: a judge needs the round's evidence, a person or an event
is a wait. A `Guard` step passes only on `met`: `unknown` runs the round like `unmet`, never passes on a guess, and a
guard id that does not exist is refused at `plans.start`. Measured plan: [plans/32 §5](../../plans/32-plans-as-steps.md).

Three plans to copy and adapt live in [examples/](examples/): a dependency upgrade, a fix-and-ship and a release.

## Operations

| Operation             | Kind         | What                                                                                                                                                                                                |
| --------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plans.start`         | mutation     | `{ threadId?, plan }` or `{ threadId?, stepsFrom: "todos" }` → the plan's summary. One open plan per thread. Refuses a gate that names no reason, a repeated step key and a step that does nothing. |
| `plans.get`           | query        | The thread's newest plan (or one by `id`): its steps, each step's condition and state, and the run behind it. `plan: null` for a thread with none.                                                  |
| `plans.list`          | query        | Newest first, `threadId` and `limit`; each row names its run's state and current step.                                                                                                              |
| `plans.pause`         | mutation     | Pauses at the next activity boundary.                                                                                                                                                               |
| `plans.resume`        | mutation     | Resumes from the journal. **Persons only.**                                                                                                                                                         |
| `plans.cancel`        | mutation     | A parked plan at once, a running one at its boundary; idempotent, `reason` recorded.                                                                                                                |
| `plans.extend`        | mutation     | `{ rounds: 1–32, justification }` onto a parked step (`plan.extend`), never past 256. A step that waits for a person is continued by a person only.                                                 |
| `plans.approve`       | mutation     | Answers the gate a step waits on. **Persons only**, never whoever did the step's work.                                                                                                              |
| `plans.reject`        | mutation     | Rejects the gate: the step parks instead of failing, so the work is not lost.                                                                                                                       |
| `plans.watch`         | subscription | The thread's plan, then each event of its run.                                                                                                                                                      |
| `plans.previewOrders` | query        | A batch of 1–32 executor orders as inspectable data: refuses ownership that is not exact and disjoint, answers the canonical packet, its count and one stable digest. Starts nothing.               |

```sh
notre plans start <thread> --steps-from todos
notre plans show [thread]          # NOTRE_THREAD_ID inside an agent turn
notre plans list [--thread <id>] | pause <id> | resume <id> | cancel <id> --reason '…'
notre plans approve <id> | reject <id> --reason '…' | extend <id> --rounds 5 --justification '…'
notre plans preview-orders --title 'Batch R12' --landing gr9-12-typed-executor-orders --base <40-hex> --orders '<json>'
```

## Executor orders are data

A planner hands work to executors as orders, and `plans.previewOrders` answers what it agreed to as a typed packet
before anything is dispatched. The input is self-contained — version, title, the named landing bookmark, the full base
commit and 1–32 orders, each with its `key`, its backlog `itemId`, its `title`, its `own` (1–64 exact POSIX files), its
`instructions`, its `agent` and optionally its `model` and `hostHint`. It reads no inventory and no backlog, so a preview
costs nothing and can be run on a draft.

The packet is canonical: each order's `own` comes back sorted, the field order is the Schema's, every optional field is
present (`null` when unnamed), so the same batch always digests to the same value — and the caller's order is kept,
because the Nth order of a batch is part of what was agreed. Two calls that differ only in how the planner typed a
path's list digest the same; two calls with the orders in another order do not.

Refusals, each with the recovery: a path that is absolute, Windows (`C:` or `\`), a glob, a directory, a `.`/`..`
traversal, a control character, non-NFC, or inside `.git`, `.jj` or `.notrecode`; an order that owns no file; two orders on
one key or one backlog item; two orders on one file, one order on both a file and the directory holding it, or two paths
that differ only by case — the collision a case-insensitive filesystem would make real.

`PlanDefinition` stays the runnable contract: a preview is data, never a second plan runner. Deploying the packet —
pinning workspaces, spawning executors, checking each order's changed paths before a landing — is a later slice.

Two things a preview does **not** claim. Disjoint declarations are not sandbox enforcement: an executor's actual changed
paths are still checked before an approved landing. And a `hostHint` is not a promise of placement: it says where the
order is expected to run, nothing more.

## A human gate is rare, and says why

An agent works and decides on its own. It asks a person only for an action it must not take alone, and that is what the
step's `reason` names: `destructive`, `production`, `money`, `secrets`, `permissions`, or `requested-by-user` when the
user asked to review the work. A plan whose `Approval` step names no reason is refused with the list, before anything
starts: a gate without a reason is a rubber stamp.

The approvers of a step are the plan's owner plus the participants the step names in `by`. The agent, bot or service
that did the step's work can never approve it, and neither can an agent at all.

## Storage

One row per plan (`plans`): id, thread, title, run id, owner, creator and timestamps. The run is the state machine and
its journal the evidence; the row only answers which run is a thread's plan. `runs.retention` prunes settled runs, so
leave it off for `plan.run` (or prune by kind): a plan is evidence.

## Status

Chunk A of `plans/32-plans-as-steps.md` ships the data and the operations, with `run-kind.ts` journaling one activity
per step so the projection and the refusals are real. The engine that runs a step's rounds, its conditions, the stall
fingerprint and the `plan.extend` wait is chunk B, on these contracts.
