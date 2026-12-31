# @notrecode/runs

Durable runs: a run body survives crashes and restarts, skips the activities it already committed, waits for human approvals, timers and named events across processes, can be paused, cancelled and retried, and refuses to resume on different plugins unless asked. Replaces the retired [`poc/durability`](../../poc/README.md#proofs-of-concept) spike (custom journal backend).

## What it provides

| Export                                                                                                                                                           | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runsPlugin(options?)`                                                                                                                                           | The engine plugin (`runs@0.2.0`). Setup requires `SqlClient` and migrates its tables with `migrate({ plugin: 'runs' })`. `pollInterval` (default `1 second`) is how often `runs.watch` re-reads events other processes wrote; this process's writes wake watchers at once. `timerPollInterval` (default `30 seconds`) is the timer fiber's equivalent: how late another process's parked deadline can fire here (a deadline known in this process is slept until exactly). `lease` (ms, default 15 000) and `heartbeat` (ms, default 5000): the cross-process run lease (Design 10). The built-in reads them from `runs.pollIntervalMillis`, `runs.timerPollIntervalMillis`, `runs.leaseMillis`, `runs.heartbeatMillis`. `retention` and `storageWarning`: [Retention and storage](#retention-and-storage).                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `runKind({ kind, description, input, output, run, compensateOn?, timeout?, startOperation? })`                                                                   | Registers a run kind from another plugin's setup (e.g. the agent loop registers `agent.turn`). Returns contributions: an `impl` of the internal `runs.body` matched on the kind, and a `finalize` on `runs.kinds`. `compensateOn` (default `['cancelled']`) lists the states that start the saga on their own: a failed run keeps its committed work so `runs.retry` can finish it; compensate a failure with `runs.compensate`, or opt in with `compensateOn: ['failed', 'cancelled']`. `timeout` is the kind's default run timeout (`runs.start { timeoutMillis }` overrides it); a run past it is cancelled (Design 16). `startOperation` names the operation a caller must be granted to start this kind (`agent.turn` uses `agent.run`, provisioning uses `compute.provision`): `runs.start` sits in `@default`, so without it a paired device or a `@default` token could start a kind that spends the owner's model accounts. Every kind declares it: an operation id, or `null` for a kind that spends nothing and any exposed caller may start. Leaving it out is undeclared, and a caller that reached the installation through a server is refused (fail closed), so a forgotten declaration never makes a kind public. |
| `activity(name, effect, { output, idempotencyKey?, timeout?, retry?, repeatable?, compensate? })`                                                                | A journaled step inside a body. Replays return the committed result; otherwise pending signals apply first, then the effect runs and its result is committed. `effect` may be a function of `{ idempotencyKey, cutOff }` (key default `<runId>/<name>`; `cutOff` is true when an attempt started since the last journaled failure and never ended, so its side effect may already have happened; `repeatable: true`, declared both when it started and now, runs it again instead). `timeout` bounds each attempt (`ActivityTimedOut`); `retry` is an Effect `Schedule` over the attempt's typed failures, each attempt journaled; `compensate(result, { idempotencyKey, cutOff })` is the saga undo, or a list of `{ undo, repeatable? }` run in order, each journaled on its own. A pending `runs.skip` value replaces the effect.                                                                                                                                                                                                                                                                                                                                                                                               |
| `runChild(kind, input, { input, output, key? })`                                                                                                                 | Starts a child run (same pin and thread, `parentRunId` set) and waits for it durably; returns its decoded output or fails with `ChildRunFailed`. A child kind that declares `startOperation` needs that grant too (`OperationDenied`, nothing written): starting a child spends what that kind spends.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `awaitApproval(reason, { key?, onReject? })`                                                                                                                     | Persists an approval wait and suspends the run; `runs.approve` from any process resumes it and this returns `{ by }`. With `onReject: 'return'` a rejection returns `{ _tag: 'Rejected', by, reason? }` and the body keeps running; the decision is journaled, so a replay returns it instead of asking again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `awaitApproval(reason, { key, request, live: true })`                                                                                                            | The same wait and card without leaving the body, for a body holding something an answer cannot outlive (an agent CLI's permission request): the drive keeps its lease and reads the answer itself, `runs.approve` from any process hands it over instead of driving the run again, and the decision (a rejection included) is journaled and returned. A wait whose drive is gone (a restart) fails at recovery, or at the next answer, with `notre runs retry <id>` as the way out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `awaitTimer({ duration } \| { at }, { key? })`                                                                                                                   | Sleeps durably: the deadline is journaled once (`<key>:until`), the run parks in `waiting`, and the runs plugin's timer fiber wakes it in this process or after a restart. Returns `{ firedAt }`; a deadline already past returns without parking.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `awaitEvent(event, { key?, timeout? })`                                                                                                                          | Parks in `waiting` until `runs.signal { event }` (from any process: a trigger, a webhook, another run) and returns `{ _tag: 'Received', by, data, at, person? }` (`person` when a person delivered it themselves), or `{ _tag: 'TimedOut', at }` once `timeout` passes. Journaled under the wait key, so a replay returns the outcome.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `StepRecords.record(name, data)`, `StepRecords.recording`, `StepRecords.outsideReplay(effect)`, `StepRecords.fingerprint(value)`, `activity(…, { replayCheck })` | Run records and replay for bodies ([Replay and run records](#replay-and-run-records)): store what a step depended on, skip computing it when records are off, keep a non-journaled side effect out of `runs.replay`, hash prompts and definitions, and recompute the recorded keys on replay.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `recoverRuns({ concurrency? })`                                                                                                                                  | Calls `runs.recover`; the runtime forks it at boot.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `RunScope`, `RunControl`, schemas and errors                                                                                                                     | Contracts for bodies and transports (`RunSummary`, `RunDetail`, `RunEvent`, `RunState`, `PendingApproval`, `ApprovalDecision`, `RunNotFound`, `UnknownRunKind`, `RunStateConflict`, `RunBodyFailed`, `JournalError`, `StaleEpoch`, …).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

### Operations

| Id                             | Kind         | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs.start`                   | mutation     | `{ kind, input, threadId?, runId?, timeoutMillis? }`; validates the kind against `runs.kinds`, pins the plan, stores the run's deadline and drives until completed, failed or parked. Idempotent on `runId`. `timeoutMillis` (default: its kind's `timeout`) cancels the run once it passed since the start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `runs.resume`                  | mutation     | `{ runId, rePin? }`; after a crash or restart, or to continue a paused run. `PlanDrift` unless `rePin: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `runs.retry`                   | mutation     | `{ runId, rePin? }`; a `failed` run replays: committed activities skip, the failed one runs again, a rejection that failed the run is asked again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `runs.pause`                   | mutation     | Pauses a running run at its next activity boundary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `runs.cancel`                  | mutation     | Parked runs cancel at once; a running one at its next boundary, and a body that watches `stopRequested` (an agent turn's model call) is cut at once. `force: true` claims a running run past its drive's lease (the new epoch refuses the old drive's renewals and writes, a drive in this process ends at once) and cancels it now; a person's to use, an agent's only in full access (`forceStopGuard`). Idempotent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `runs.approve` / `runs.reject` | mutation     | Answer the pending approval (`approval?` defaults to it, `reason?` on reject). One signal per wait, so redelivery returns `recorded: false`. The first answer wins whatever its kind: a later approve or reject returns `recorded: false` with the winner's `decision { kind, by, at }`, and the run card and the palette say "Already approved by <name>" instead of offering the buttons again. The approver is the calling participant. A body that waits with `onReject: 'return'` keeps running after a rejection; otherwise the run fails with the reason.                                                                                                                                                                                                                                                                                                                                                                               |
| `runs.get` / `runs.list`       | query        | Detail (input, output, pin, committed activities) / summaries filtered by states, kind, thread.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `runs.lease`                   | query        | `{ runId }` → `{ state, epoch, owner, leaseUntil }`: the claim epoch a plugin keeping its own state for the run fences its writes on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `runs.fence`                   | mutation     | `{ runId, epoch }` → `{ held }`: one conditional write (`… WHERE epoch = ?`), so of two drives racing only the current claim holder may write its own state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `runs.watch`                   | subscription | Lifecycle and activity events of one run or all runs; `after: <cursor>` resumes without gaps or repeats; `fromNow: true` skips the past.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runs.signal`                  | mutation     | `{ event, runId?, data? }`: delivers a named event to the runs parked in `awaitEvent(event)` (one run or all). One delivery per wait: a redelivery is `recorded: false`; a run not waiting for it is skipped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `runs.kinds`                   | query        | Registered run kinds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `runs.recover`                 | mutation     | Resumes runs left `queued`/`running` until each reaches `maxRedrives` (default 3), then fails it with the reason `runs.get` shows; reports drifted runs instead of re-pinning them, and `leased` runs another live process drives.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `runs.hostHeld`                | mutation     | Internal: asks the host for a process of a held run’s own project; `started`, `busy` (ask again) or `noHost`, also for a project nobody trusts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `runs.takeHeld`                | mutation     | Internal: what that process calls; drives the held run with its project’s settings, or leaves it held.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `runs.handover`                | mutation     | Internal: a `notre serve` that handed its port over, or an older shared server a newer one asked, calls it. Every run this runtime drives finishes the step it is in, then stops at its next step with its lease released and its state still `running`, so another server continues it from the journal. A run whose work goes on outside this process (`detached`, a kept CLI turn) is let go at once; `taker` names the plugins the taking server loads and the kinds that re-pin there: a run that depends on another plugin stays and ends here (`staying`), unless its kind re-pins at the taker, and so does a run whose project has settings that server does not apply. `takeBack` ends the hand-over and answers the runs told to stop whose work here has not ended. Answers the runs it hands over.                                                                                                                                |
| `runs.handedOver`              | query        | Internal: the runs this runtime let go of past `after`, held until there is one, each named only once its lease is free.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runs.takeOver`                | mutation     | Internal: drives exactly the runs named, each under its own row and key. One whose lease somebody still holds is answered as `leased` and left alone, so a run handed over is driven by one server at a time. Asked for no run, it answers the kinds this server continues although a plugin is gone (`repins`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `runs.rested`                  | mutation     | Internal: the engine calls it when a run it continued by itself (a timer, an event, a finished child run, a stalled run it settled, a run taken back from a process that ended) waits again or ended. It changes nothing; a plugin that follows runs observes it, as `inbox` does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `runs.countByKind`             | query        | Internal: `{ threadId }` answers how many runs the thread keeps by kind, whatever their state, from an index alone. `usage.thread` counts turns with it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runs.pool`                    | query        | Internal: `{ trigger, minimum, maximum, occupied, working, cap, load, loadBelow, paused, diskFreeBytes, lowDiskBytes, items }` answers `{ start, idle, words }`: the ids to start, in the queue's order, so the working turns stay between the minimum and the maximum and never past the places the maximum leaves, with the reason word (`none`, `off`, `paused`, `disk`, `atMinimum`, `atMaximum`, `load`, `loadUnknown`, `emptyQueue`, `blocked`) and the line every surface shows. A pause a person set and a disk under its floor each refuse first, with their own word; account room and a day's spend are routing's and `budgets`' own refusals, not the pool's. Read-only: `delegation.fill` reads the counts and the queue, then starts what it answers. The minimum starts only what a person asked for — an item a person made, or one an open ask stands behind — and a count that could not be read starts nothing and says so. |
| `runs.changedSince`            | query        | Internal: `{ threadId, after: { updatedAt, runId }, limit }` answers the runs of a thread that changed after a place, oldest change first, each with its kind, its times and whether it ended. A reader that keeps something per run passes the last run it kept: `usage.threadTiming` keeps the times of ended turns this way.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `runs.compensate`              | mutation     | `{ runId, confirm: true, rePin? }`: runs the saga of a failed, cancelled or completed run (replay, then undos newest first, each journaled once); a repeat continues a failed saga. Destructive; a compensated run cannot be retried.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `runs.skip`                    | mutation     | `{ runId, activity, value }`: a failed run continues with `value` as the failed activity's result, decoded with its output Schema (`SkipRejected` otherwise; the run stays failed).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `runs.children`                | query        | The child tree of a run, depth first (`depth` 1 is a direct child).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `runs.timeline`                | query        | The inspector view: lifecycle states, approvals, activities (attempts, skips, failures), the saga and its steps, waits, signals and child runs, each with offset and duration. `notre runs timeline <run>` renders it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `runs.drive`, `runs.body`      | mutation     | Internal: the pinned drive and the kind registry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `runs.release`                 | mutation     | Internal seam: called before a run past `maxRedrives` is failed. The plugin of its kind stops in a `finalize` what the run left running outside the server, and its notes join the failure reason.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `runs.asked`                   | mutation     | Internal seam: a run that asks inside its own drive (`live: true`) calls it with its summary when its request opens and again when it is gone. The inbox observes it, because `runs.start` returns only once the run ends.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `runs.record`                  | query        | The run record: plugins loaded at start (version and kernel hash), pin, input fingerprint, and per step what it depended on (`StepRecords.record`). `notre runs record <run>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `runs.diffRecords`             | query        | `{ a, b }`: why two runs differ: plugins added, removed or changed (version or hash), kind, input, and per step each differing field with a sentence (a tool definition by name, the system prompt, the model, the workspace revision). `notre runs diff-records --a --b`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `runs.replay`                  | query        | `{ runId, until? }`: replays the run on the current plugins with every step answered from the journal; nothing runs, nothing is written. Outcome `identical`, `diverged` (first divergence and its fields), `stopped` (`until`) or `live-edge` (an unsettled run), plus the plan drift. `notre runs replay <run> [--until n]`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `runs.fork`                    | mutation     | `{ runId, through }`: a "what if" branch: a new run on the current plugins whose first `through` journaled steps are copied (answered from the journal, not repeated) and whose rest runs live. The kind's `fork` hook (`runKind({ fork })`, `runs.forkInput`) decides the new input; an agent turn continues in a `threads.fork` of its thread. `notre runs fork <run> --through n`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `runs.prune`                   | mutation     | `{ runIds? \| olderThanDays? (default 30) + keepLatest? (default 0), confirm: true }`: deletes settled runs (no saga pending) with their journal, records and child runs, keeping the `keepLatest` most recently updated settled ones; refuses a run still live or parked. The artifacts plugin releases what they held. `notre runs prune --older-than-days 30 --keep-latest 100 --yes`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `runs.storage`                 | query        | `{ runs, settled, heldArtifacts, heldBytes }`: run rows (children included), settled top-level runs `runs.prune` could delete, and the artifacts run records hold with their bytes (added by the artifacts plugin's `around`; zero without it). `notre runs storage`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `runs.compactDatabase`         | mutation     | `{ confirm? }`: one full VACUUM that switches the database to `auto_vacuum = INCREMENTAL`; refused while a run is queued or running or below twice the database in free disk (both checked again after the backup), or without a backup younger than a day. Run once, in a quiet window.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `runs.storeLists`              | mutation     | `{ apply?, budgetMillis? }`: whether the plugin and tool lists runs repeat are kept once or in each row (`runs.shareLists`), and how many rows are left; with `apply` it brings the rows to what that setting asks for now, in steps of a few milliseconds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `runs.reclaimSpace`            | mutation     | `{ budgetMillis? (30 000), pagesPerStep? (2048) }`: `PRAGMA incremental_vacuum` in short steps until the free list is empty or the budget runs out; skipped before the switch and while a run is queued or running. The daily retention sweep calls it after the prune.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `runs.simulate`                | query        | `{ workflow, seed, faults? }`: one built-in workflow (`saga`, `deploy`) run against an in-memory journal under virtual time, with the seed deciding the crash or duplicate-signal schedule; returns the trace, the journal and the outcome, the same byte for byte on every call ([below](#simulating-a-workflow-from-a-seed)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `approvals.allowed`            | query        | What a person allowed agents: the changes made after a yes, newest first, and the "Allow for this thread" answers that still hold.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `approvals.takeBack`           | mutation     | `{ id }`: puts one allowed change back to what it replaced, unless something changed it since, or ends an "Allow for this thread" answer. A person only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## Usage

A plugin that only declares run kinds imports `runKind`, `activity`, `awaitApproval`, `awaitEvent`, `awaitTimer`,
`runChild` and `RunScope` from `@notrecode/runs/authoring` and the operations from `@notrecode/runs/contracts`: neither reaches
the engine or XState, so the plugin's bundle chunk stays small (the CLI's `profile` chunk relies on it). The package index
re-exports both plus `runsPlugin`.

```ts
import { layer } from '@notrecode/kernel/kernel'
import { invoke } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { activity, awaitApproval, recoverRuns, runKind, runsPlugin, runsStart } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Layer, Schema } from 'effect'

const deployPlugin = definePlugin({
  id: 'deploy',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'deploy',
      description: 'Builds, asks a human, ships.',
      input: Schema.Struct({ ref: Schema.String }),
      output: Schema.Struct({ url: Schema.String }),
      run: input =>
        Effect.gen(function* () {
          const build = yield* activity('build', ({ idempotencyKey }) => invoke(ciBuild, { ref: input.ref, idempotencyKey }), { output: BuildResult })
          yield* awaitApproval(`ship ${build.artifact}?`)
          return yield* activity('ship', ({ idempotencyKey }) => invoke(ciShip, { artifact: build.artifact, idempotencyKey }), { output: ShipResult })
        }),
    }),
  ),
})

// The SqlClient layer must outlive the kernel: provide it to the kernel layer, not to a one-shot makeKernel effect.
const program = Effect.gen(function* () {
  yield* Effect.forkChild(recoverRuns())
  const run = yield* invoke(runsStart, { kind: 'deploy', input: { ref: 'main' } }) // → waitingApproval
})
program.pipe(Effect.provide(layer([runsPlugin(), deployPlugin]).pipe(Layer.provide(SqlitePlatform.node({ filename: 'notrecode.sqlite' })))))
```

## Design (carried from the retired spike)

1. **XState v6 lifecycle, Effect activities.** `queued → running ⇄ waitingApproval | waiting | paused → completed | failed | cancelled`, with `failed → running` on retry. Each transition restores the actor from the persisted JSON, sends one event, persists and stops. The machine owns legality, so re-applying a signal after a crash is harmless.
2. **Journal on `SqlClient`.** `runs` (snapshot, denormalized state, pin, claim epoch, output), `run_activities`, `run_signals`, `run_events`. Every drive write is fenced on the claim epoch (`… WHERE epoch = ? RETURNING`; no row → `StaleEpoch`). Snapshot + lifecycle event and activity result + `committed` event are each one transaction (limitation 3 from the spike fixed).
3. **Pins from the kernel.** `runs.start` stores `kernel.pin`'s `PinRef`; `runs.drive` is invoked with it, so the kernel refuses with `PlanDrift` before anything runs, and every nested call inherits the pin. `runs.drive`'s version names the machine, so a lifecycle change is drift too; the machine's `migrate` then upgrades a snapshot from the previous version when a bump kept the context shape compatible (v2 → v3 only adds the optional rejection mode to a wait). An explicit resume/retry probes the pin (a pinned `runs.kinds` call) before it changes state.
4. **Registry through the kernel.** A run kind is an `impl` of `runs.body` matched on `matchKey = kind`, so kinds are part of the pinned plan and two plugins registering the same kind is an `ImplConflict`. The body gets its `RunScope` from a fiber reference set by `runs.drive`.
5. **At-least-once activities.** A crash between a side effect and its commit re-runs it with the same idempotency key; side effects must reconcile on it, or read `cutOff` and decline to repeat, as the agent loop's tool calls do (the system test proves `A:reconciled`, no duplicate line).
6. **Signals are rows.** Approve/reject/cancel/pause are recorded with a deterministic id (`approve:<key>:<wait number>`, `cancel`) and applied at activity boundaries, at a wait, or at once when the run is parked. `awaitApproval` drains signals right after persisting the wait, so an approval racing the suspension is not lost. An approval, and a rejection the body asked to handle (`onReject: 'return'`), are journaled as an activity under the wait key: a replay returns the same decision instead of asking again, and a redelivered signal settles nothing twice. A rejection the body did not ask to handle still fails the run, and `runs.retry` asks again.
7. **One driver per run in a process** (a semaphore per run); across processes the claim epoch fences a superseded driver.
   The locks are keyed on the `SqlClient`, not on the plugin instance: a config apply resolves the builtins again and
   builds a new `runsPlugin()`, whose generation must still exclude the previous one's in-flight driver. `runs.start`
   creates the run under its lock. `runs.recover` only resumes a run whose lock is free and whose claim epoch and state
   are unchanged since it listed it; a run driven or started in this process meanwhile is live and left alone (it is in
   no report list). Before this, recovery right after boot could claim a run a fresh turn was driving, and the real
   driver failed with `StaleEpoch`.
8. **Durable waits (machine v4).** `awaitTimer`/`awaitEvent` transition to `waiting` with `pendingWait { key, kind, until,
   event }` and record a `run_waits` row. One timer fiber per generation (driven by `Clock`, so `TestClock` moves it)
   sleeps until the earliest open deadline (or `timerPollInterval`, default 30 seconds, to see waits another process parked), records a `wake`
   signal (`wake:<key>`, one per wait: the first of the deadline and the event wins) and kicks the run; the per-run locks
   are shared across generations so an old and a new timer fiber never drive one run at once. `runs.signal` records the
   same signal with the event's data. The outcome (`Fired`, `Received`, `TimedOut`) is journaled under the wait key, so a
   replay returns it. A v3 snapshot resumes as-is (`pendingWait` is optional), like v2 → v3.
9. **A parked run keeps its generation alive.** `runs.start` holds the kernel `Pin` while the run waits for approval or
   is paused, and releases it when the run moves on (completed, failed, cancelled, or driven again). A hot reload while
   a run waits therefore does not turn its approval into `PlanDrift`: the approval drives it on the plugins it started
   with, and new calls use the new generation. Across a restart the old generation is gone, so `PlanDrift` and
   `runs.resume { rePin: true }` remain the path there. The held pins outlive generations (they belong to the
   `runsPlugin()` value, not to one setup).
10. **A cross-process lease.** A claim writes `owner` (one id per process and database, shared by every generation)
    and `lease_until = now + lease`; the driving process extends it every `heartbeat` (fenced on its epoch) and
    clears it when the drive ends, parks or is interrupted. `runs.recover` skips a run whose live lease belongs to
    another owner (reported under `leased`, checked before drift and again atomically in the claim) and takes it once
    the lease lapsed, so after a crash a stranded run waits at most `lease`. Explicit `runs.resume` / `runs.retry`
    still take a run over (the epoch fences the old driver). A drive whose heartbeat finds a newer claim ends within one
    `heartbeat`, and its body can ask `RunScope.takenOver` before it stops outside work the new drive continues. Tests drive it with milliseconds: `TestClock` for the
    journal, a clock moved ahead for recovery in a second process and after the SIGKILL in `crash.system.test.ts`.

11. **Sagas by replay (D7).** A committed activity that declared `compensate` is flagged in `run_activities.compensable`.
    When a run settles failed or cancelled (and its kind's `compensateOn` includes that state), or on `runs.compensate`,
    the engine drives the body again in **compensate mode** (`runs.drive { mode: 'compensate' }`): committed
    activities return their journaled results and register their undo (with the activity's context), approvals and waits
    return their journaled outcomes, and the first step that never committed ends the replay. The undos then run newest
    first, each journaled as `compensate:<name>` (`compensate:<name>:<n>` for each of a list), so a crash mid-saga continues at boot (`runs.recover` lists runs whose
    `compensation` is `pending`/`running`) without undoing a step twice; an undo the crash cut off learns it as `cutOff` once, and the next `runs.compensate` runs it; one that failed learns why as `failure`. The saga state (`pending → running → done |
    failed`) is a column plus a `Compensation` journal event, not a lifecycle state: the machine and its pins are
    unchanged. Replay was chosen over storing undo closures because closures do not survive a restart and a cancel of a
    parked run never runs the body; it costs the determinism rule bodies already follow. A compensated run refuses
    `runs.retry` (its effects are undone; start a new run).
    An undo runs under the settings of the run's own project, like a drive: a server that stops such a run writes the undo
    down as `pending` with the reason and the command, and starts it in a process of that project when a person trusts it
    (`runs.hostHeld`). One that found no free place there is tried again at the server's next start.
12. **Child runs (D8).** `runChild` names the child `<parentRunId>/child:<n>` (or its `key`), creates it once on the
    parent's pin and thread with `parent_run_id`, and drives it inline under the child's own lock. A parked child parks
    the parent in `waiting` with a `child` wait (`event: run.child:<id>`, a fresh key per wait, no journaled outcome:
    the body reads the child again). A child that settles wakes the parent after its lock is released (so the parent's
    drive can take it again); the parent re-checks the child right after parking, and `runs.recover` redelivers a wake a
    crash lost (`settledChildWaits`). Cancelling a parent cancels its unsettled children; `runs.retry` on a parent
    retries its failed children first; compensating a parent compensates a completed child whose saga has steps.
13. **Skip (D9).** `runs.skip` records a `skip` signal for the failed activity (drains ignore it) and retries; the body
    decodes the value with the activity's own output Schema when it reaches it, so the engine never synthesizes a typed
    result. Accepted: committed with status `skipped`. Rejected: consumed, the run fails again, the operation answers
    `SkipRejected`.
14. **Per-activity timeouts and retries (D10).** Declared on the activity: `timeout` (`Effect.timeoutOrElse`, the attempt
    is interrupted) and `retry` (an Effect `Schedule`). Every attempt journals `started`/`failed` with its number; the
    engine's control flow is never retried; journaling an attempt is a defect, not a retryable failure.
15. **Timeline (D20, data side).** `runs.timeline` is computed from the journal alone (`run_events`, `run_waits`,
    `run_signals`, child rows) in `src/timeline.ts`. Its render spec lives in `plugins/mcp/src/harness-exposures.ts`.
    A 500-activity run journals and reads back every activity in order (`test/timeline.system.test.ts`, plans/17 PS3):
    the inspector stays complete for a long turn, far under the 10 000-event read cap.
16. **Run timeouts.** `runs.start { timeoutMillis }` (or the kind's `timeout`) stores an absolute `deadline_at =
    created_at + timeout_millis`. Two enforcers: the drive races its body against `sleep(deadline - now)` and interrupts
    it (a hung activity with no timeout of its own still ends), and the timer fiber cancels parked runs
    (`queued`/`waiting`/`waitingApproval`/`paused`) past their deadline. A timeout is a cancel: the run is `cancelled`
    with `reason` starting `timed out:` (final, no state machine change, so no `runs.drive` version bump and no drift for
    existing runs), and the saga follows the kind's `compensateOn` (default includes `cancelled`). The deadline survives a
    restart, and the timer path takes it exactly once across processes (`expireDeadline`). `runs.retry` re-arms it to
    `now + timeout_millis`; `runs.resume` does not. Children never inherit the parent's deadline (they get their own
    kind's `timeout`): a parent timeout reaches them through the cancel cascade, which takes over a child left `running`
    by the interrupted inline drive. Tests: `test/timeouts.test.ts`.
17. **Recovery closes crash windows.** A crash between two journal writes can leave a run that no later pass listed, so
    `runs.recover` also drives a parked run (`waiting`/`waitingApproval`/`paused`) that still has an unconsumed signal,
    decides the saga of a settled run that has a committed compensable step and no compensation state, and consumes the
    signals of a run that already settled. Two windows closed in the write order itself: a wait's outcome settles its
    `run_waits` row in the same transaction, and a parked run's timeout records its cancel before it clears the
    deadline. Proven by `test/faults/` (a crash armed before each journal write of the five scenarios
    [Testing faults](#testing-faults) enumerates, one regression per window).
18. **Redrives are capped.** A run that crashes, is redriven at boot and crashes at the same point again would repeat
    that loop on every restart. Each recovery drive counts in the run's own row (`runs.redrives`, migration
    `008-redrive-cap`), so the count survives the restart that resets everything else; past `maxRedrives` (default 3,
    `plugins.builtin.runs.config.maxRedrives` or `runsPlugin({ maxRedrives })`) recovery fails the run instead of driving
    it again, after `runs.release` let the kind's plugin stop what the run left running (an external turn's CLI).
    `runs.get` shows the count and the reason, which names the one next step (`notre runs retry <id>` once what
    stops it is fixed, or a higher cap), and `runs.recover` reports the run under `failed`. Only recovery counts:
    `runs.resume` and `runs.retry` are a person taking over, so they never read the cap. Tests:
    `test/redrive-cap.test.ts` boots one kernel and SQLite connection per simulated restart on one journal: the cap stops
    the loop, a later restart still finds the run failed, and the default is three. A handover (a deploy) spends a
    redrive too unless the run moved since the last one (a committed activity or a new progress step), and a drive that
    re-reads a CLI's lines records each progress event once, so a run hung on one tool call stops at the cap instead of
    being redriven at every deploy. A live approval wait that is handed over spends none: it waits for a person, so it
    cannot have moved (`test/live-approval.test.ts`). Each drive numbers its attempts after the ones earlier drives recorded
    (`test/hung-redrive.test.ts`).
19. **A hung tool call stops its run.** A running run whose tool call (a `started` progress) got no result while it
    reported nothing else for `hungCallMinutes` (default 30, 0 is off; `runsPlugin({ hungCallAfterMillis })`) is failed
    as stalled, with the call in its reason, so the coordinator waiting on it reads which call hung. A call started in
    the background never counts, and one with its own time limit (`timeoutMillis`: a `timeout` field or a coreutils
    `timeout 3500 …` command, read by agent-runtimes) counts only once that limit passed
    (`test/hung-call-watchdog.test.ts`). This watchdog and the stall watchdog count only time the machine was awake
    (`src/awake-time.ts`): a timer that comes much later than it was due says the machine slept, and that gap is left out.
    Time before the process started counts as awake.
20. **A minimum of running turns starts work, and ships off.** `plugins.builtin.runs.config.minRunningTurns` (0, the default) is the other end of the cap below: while fewer agent turns work, `delegation.fill` reads `runs.pool` and starts ready backlog items a person asked for — an item a person made, or one an open ask stands behind — never an agent's own item and never a tracker-synced one, and never past `maxRunningTurns`. Its answer names why nothing started (`off`, `paused`, `disk`, `atMinimum`, `atMaximum`, `load`, `loadUnknown`, `emptyQueue`, `blocked`). Nothing calls that by itself unless somebody sets the minimum: `delegation` forks one loop that waits on a settled turn, on an item becoming ready and on `runs.pool.every` seconds (300, `0` off), runs one `fill` per event — the same serialized call, so a person's fill never overlaps it — and is armed by the setting itself, so going from 0 to 10 starts it with no reload and back to 0 stops it. An automatic start runs as `runs.pool.agent` when set, else the agent a new thread gets by default, read when the start runs; its account and model are routing's choice. A start is an ordinary turn: it shows in `runs.list` and its thread, and `runs.cancel` stops it, which hands its place back to the next fill.
21. **Running agent turns are capped per installation.** `plugins.builtin.runs.config.maxRunningTurns` (unset: no cap)
    bounds how many runs of a kind `agent.run` starts (native and CLI turns, delegated ones and the ones a CLI's
    background work wakes included) run at once. The count is read from the runs table in the statement that takes the
    slot (`Journal.reserveSlot`), so every server on the database shares it and a server on an older build counts
    here, although nothing here can stop that server from starting its own. A turn over the cap stays `queued` (a
    parked one stays parked) with its place as the reason, `Waiting to start: 5 ahead, 20 of 20 slots taken` (`runs.get`, `runs.list`, the
    thread's header and conversation), and starts when a slot frees. All servers stand in one line (`run_line`): the turns
    of a thread marked `runs.goesFirst` (a thread's own setting, for a landing lead or a coordinator) go first and stop no
    running turn, then oldest first. Each server says every second which of its turns still wait; a server that is gone
    loses its places after 10 s, so nobody waits behind it. A turn in line is not running: the status bar counts it apart
    ("20 running · 7 in line", from `threads.counts`). A slot another server freed is seen within the poll interval
    (1 s), so it can stay empty for that long. A
    cancel settles a waiting turn at once. A message a person sent, and a person's own answer, resume or retry, never
    waits; its turn counts for the others. A turn recovery resumes had its slot before the restart: it goes on at once
    and counts, also in the 2 minutes before a server resumes it. A child a run drives inline (`runChild`) counts and
    never waits, because it would wait on its own parent. Lowering the cap stops no running turn. Tests:
    `test/turn-slots.test.ts`, `test/turn-slots-installation.test.ts`.

Tests: `test/sagas.test.ts`: saga newest first and once, a crash inside a list of undos, retry refused after it, a crash mid-saga continued at boot
(the journaled undo is not re-run), cancel of a parked run compensates, the default `compensateOn` keeps failures
retryable until `runs.compensate`; a parent waiting on a child parked on an approval across a restart, a crash with the
child mid-flight recovered at boot (the child wakes the parent), cancel cascade, a compensated parent undoing its child,
a failed child failing the parent and a parent retry retrying it; `runs.skip` rejecting a mistyped value then
completing; a hung first attempt timed out and retried under `TestClock`, an exhausted schedule failing the run. Each
was checked to fail with its feature removed. Recorded CLI output: `plugins/runs/artifacts/runs-inspector-session.txt`.

Tests: `test/waits.test.ts` (`TestClock`): a 30-minute timer parked in one kernel fires in the next one without re-running the committed activity; an event wait resumes from another process with its data and ignores a redelivery; an event wait times out; a cancelled waiting run never fires. `test/runs.test.ts` restarts in-process (new kernel, same sqlite file): skip-committed with boot recovery, approval across restart, reject + retry, a returned rejection that continues the run (with and without a reason, replayed by `runs.retry`), cancel (in flight and parked), pause/resume, PlanDrift/rePin, retry of a failed activity, watch with cursor resume, kind validation and the encoded boundary, epoch fencing. `test/crash.system.test.ts` shares one child process (`test/run-worker.ts`) killed with SIGKILL at two crash points. The removed `poc/durability` spike's scenarios moved here. 11. **Contracts carry no machine.** `RunState`, `PendingApproval`, `PendingWait` and the machine's id and version live in `src/run-schemas.ts`; `run-machine.ts` (XState) and `contracts.ts` both import them, so `@notrecode/runs/contracts` reaches neither XState nor the machine. A browser bundle (the web page, `@notrecode/sdk/client`) imports only Schemas; `packages/sdk/test/browser-entry.test.ts` and `apps/web/test/bundle-budget.test.ts` fail if XState comes back.

## Replay and run records

Closes VT10/VT11 (X2/X14) in [plans/14](../../plans/14-gap-audit.md). Decision row: "Run records and deterministic replay" in [plans/09](../../plans/09-decisions.md).

1. **Records are a side table** (`run_records`, migration `005-records`), never part of the journal: losing one only
   loses evidence. `runs.start` (and a child's creation) stores `run:start` = every loaded plugin with the kernel's
   per-plugin hash (`GenerationInfo.plugins[].hash`: what the plugin defines and contributes directly; cross-cutting
   contributions are left out because they vary with the other plugins loaded, function bodies are not hashed). A body
   stores what a step depended on with `StepRecords.record(name, data)` inside that activity's effect; a retried step replaces
   its entry. `StepRecords.recording` tells the body whether to compute it at all.
   With `runs.shareLists` on, a long `plugins` or `tools` list is stored once in `run_shared_values` and a run's pinned
   plugins once in `run_pins`. Both forms can be in the tables, whatever the setting says now: read a record's data through
   `wholeRecord` and a pin through `sharedPin` (`src/shared-values.ts`), never the bare column. The setting is off by
   default, because a build from before migration `031-run-shared-values` cannot read a moved list. Which build a server
   can go back to, and what to check before turning it on: plans/09, "What runs repeat is stored once".
2. **What the agent loop records per model step** (`plugins/agent-loop/src/step-record.ts`): model, agent, mode,
   `system.hash`, a fingerprint of the messages sent, `tools.fingerprint` and `tools.byName.<tool>` (each definition's
   hash), the operation each tool call resolved to, `through`, plus what a replay cannot recompute: `systemRef` (the
   prompt text as a content-addressed, pinned artifact, stored once per distinct hash per turn, when the artifacts
   plugin is loaded), `params` (cache key and TTL, `maxSteps`, `approvalMode`) and `workspace` (`workspaces.revision`:
   JJ change and commit id of the thread workspace, `null` without one; a workspace that spans repositories adds a `repos`
   entry per member, so the record never hides one repository's work). `workspaces.revision` snapshots the working
   copy first, so a step after a file tool records the commit holding its edit
   (`plugins/workspace/test/agent-revision.system.test.ts`, real `jj`: it recorded the pre-edit commit while the
   read used `--ignore-working-copy`; closes RP2).
3. **Replay** (`src/replay.ts`) invokes `runs.body` on the **current** plugins (not the pin: the point is to see what
   today's code does with yesterday's journal) with a `RunScope` in `mode: 'replay'`. Every `activity`, approval, wait
   and child lookup consumes the next committed step of the journal (commit order from the `Activity` events); a
   different name ends the replay as an `activity` divergence, a missing step past the end of a completed run as
   `past-end`, and of an unsettled run as `live-edge`. Nothing reaches `started`/`commit`/`child` (they die if they
   do), so no effect can run. An activity with `replayCheck` recomputes the recorded keys from its committed result and
   compares them (`inputs` divergence, with one sentence per field). After the body, unvisited steps or a different
   output or failure are an `outcome` divergence. A body's side effects outside activities go through
   `StepRecords.outsideReplay(effect)` (the agent loop's `TurnFinished` events and `markEnded`).
4. **Plan drift** is reported, not refused: the record's plugins (or, without a record, the pin's `id@version` list)
   against the current generation, so a divergence comes with the plugin change that likely caused it.
5. **Cost** (`node plugins/runs/bench/records.ts 200`, best of 3 alternated rounds of 3×200 steps). Measured three
   times, newest first, never on an idle machine; the claim (about 0.5 ms per step) tracks the Apple lines.

   - 2026-12-31, Intel Xeon E3-1245 v5 (4 cores, 8 threads), Linux, Node 24.11.1, load average 18 to 21 over three
     runs, so more than twice its threads. Fingerprint of a ~40 KB prompt 2.1–6.2 ms; a step with records off 765–1509 µs,
     on 3875–6168 µs (**+3.1 to 5.0 ms per step**). The fingerprint alone moved threefold between runs, so this box's
     load, not the code, sets the number; still milliseconds against seconds per model call.
   - 2026-11-29, Apple M1 Pro (MacBookPro18,1, 10 cores), Node 24.21.0, load average 16.71 / 15.94 / 15.46 (1-minute
     at the start of the three rounds). This Mac never dropped below 15 while the batch ran — other agents' processes
     held it up — so an idle machine reads faster; the delta is what the claim is about, and it held. Fingerprint of a ~40 KB
     prompt 288–311 µs; a step with records off 261–302 µs, on 665–728 µs (**+0.40 to 0.43 ms per step**, two
     prompt-sized hashes and one SQLite row). Three earlier rounds at load 18–20 on the same machine read +0.44 to
     +0.56 ms, so load moves the delta by ~0.1 ms and not more.
   - 2026-11-25, Apple M4, load average ≈ 68 during the run: fingerprint 444 µs; a step with records off 337 µs, on
     836 µs (+0.5 ms per step). Kept as history: the M1 Pro at a third of that load reproduces the per-step delta.

   A model call takes seconds, so records stay on by
   default; `plugins.builtin.runs.config.records: false` (or `runsPlugin({ records: false })`) stores nothing and skips
   the hashing. Replay itself costs nothing until called.

6. **Channels**: the three operations are exposed (`plugins/mcp/src/harness-exposures.ts`): agent tools, MCP tools,
   `notre runs record|replay|diff-records` with text renders, palette actions, and listed in the runtime's client
   operations. `notre runs replay` loads the full profile (the run kind's plugin must be there to replay its body).
   Recorded CLI output: [`plugins/runs/artifacts/runs-replay-session.txt`](../../plugins/runs/artifacts/runs-replay-session.txt).

Tests: `test/replay.test.ts` (an identical replay runs zero effects, `until` stops, a changed body path diverges with
the drift naming the changed plugin, a changed recorded input names its field, a parked run stops at its live edge, a
diff names the plugin whose version and hash changed, records off stores nothing);
`plugins/agent-loop/test/replay.test.ts` (a scripted turn replays with zero model and tool calls and the thread's
messages unchanged; a changed tool description is an `inputs` divergence on `tools.byName.fixture_echo`; a diff names
`plugin fixture-echo@1.0.0 changed what it defines: hash …`); `plugins/runs/test/runs-replay.test.ts` (the replays run with
an empty model script, so a model call would fail them). Each was checked to fail with its feature removed (replay
check returning nothing, a version-only plugin hash, a replay lookup that runs the effect).

7. **Forks** (`runs.fork`): the engine copies the first `through` committed steps (results, `committed` events in order,
   their records) into a new run, records `run:fork { from, through }`, and starts it on the current plugins: the
   copied steps replay, the next one runs live. `runs.forkInput` (matched on the kind, from `runKind({ fork })`) maps
   the input; a kind without one reuses input and thread. The agent loop's hook (`plugins/agent-loop/src/turn-fork.ts`) forks the thread at
   the last seq the kept steps saw or wrote (`threads.fork` keeps seqs, so their journaled seqs stay true; the fork is
   linked in `threads.tree`), so the live part never posts into the original thread.
8. **Prompt text lifetime**: a recorded system prompt is stored with `artifacts.put { holder: 'run:<runId>' }`: no own
   retention, kept while a holder exists (`artifact_holders`). `runs.prune` deletes settled runs; the artifacts plugin's
   `around` on it releases `run:<id>` and deletes an artifact nothing else holds (unless pinned or still within its own
   expiry). A fork holds its source's prompts too (`around` on `runs.fork`), so a replay of either run keeps working as
   long as the run exists.

Fork and prune tests: `test/replay.test.ts` (a fork through 1 keeps the first step, runs the changed second live once,
and replays identical; `through` past the journal is refused; prune deletes a settled run and refuses a parked one);
`plugins/agent-loop/test/replay.test.ts` (an agent fork through step 1 reruns the tool and calls the model once in a
forked thread linked in the tree; the original thread's messages are unchanged; pruning the source keeps the prompt
artifact while a full-copy fork holds it, pruning that deletes it). Checked to fail without the turn's fork hook
(branch thread = original), without the inherited hold, and without the delete on release.

9. **A grant covers what it starts.** `runs.start` is in the `@default` exposure group, so every client token and every
   paired device holds it; taking `{ kind, input }` as given would let one start a kind it was never granted. A kind that
   spends the owner's resources declares `startOperation` (`agent.turn` and the external-agent kinds name `agent.run`), and
   an `admit` guard on `runs.start` refuses a caller whose `CallerGrant` lacks it, before any row is written. `runs.fork`
   creates a run too, so it checks the same rule at the row: a restricted caller cannot start a kind by forking one.
   `runs.resume` and `runs.retry` re-drive an existing run, so they read its row's kind and check the same gate: a plain
   client token or paired device cannot resume a parked agent turn the owner started and spend their model accounts
   through it. `runChild` creates a run too, so a body cannot start a gated child kind by asking the engine for one: the
   check runs before the child row exists, and the parent's drive fails with the same denial. A local caller carries no
   grant and stays unrestricted, and a missing run still answers `RunNotFound` rather than a denial about a kind it never
   had.

   The rule is fail closed. Every kind declares `startOperation`: an operation id the caller must hold, or `null` when the
   kind spends nothing and any exposed caller may start it. A kind that declares nothing is undeclared, and a granted
   caller is refused with the recovery for the plugin author, so a forgotten declaration never silently becomes public.
   An undeclared kind still starts for the person at the keyboard. The built-in spending kinds say what a user calls to
   start them: `agent.turn` and the external-agent kinds → `agent.run`, `compute.provision` → `compute.provision`,
   `tests.run` → `tests.run`, `integrations.entry` → `integrations.enqueue`, `federation.spread` → `federation.spread`,
   `watchtower.weekly` → `watchtower.scan` (the scan is what it spends).

   An agent that calls `runs.start` itself is asked by the same declaration: where `startOperation` is an operation that
   asks an agent first, so does the start, and an undeclared kind asks in general words. An operation that asks and then
   starts its own run wraps that call in `StartedKind.startedBy('<its id>')` (`@notrecode/runtime-contracts/started-kind`),
   so one yes covers both. `runs.fork`, `runs.resume` and `runs.retry` by an agent ask like the start of the run's kind,
   except for a run its own turn started or one of its own thread.

   A kind that declares `ownerOnly: true` goes one step further: no grant covers it. Only a caller whose chain is rooted
   at the installation owner starts, forks, resumes, retries or spawns it as a child: the person at the keyboard, the
   owner's own session (`CallerOwner`), or what the owner started — a trigger, an agent, a delegated subagent, a
   scheduled task. A paired device or token granted `runs.start` and the start operation is refused, and so is a guest,
   a peer installation or a delegation acting for one. Every path that starts a run (`runs.start` from the CLI, a trigger
   or a plan step, `runChild`, the re-drive operations) reads the kernel's one `callerRootedAtOwner` check. The external
   agent CLIs' kinds are owner-only, because they run on the owner's subscription logins.

   Tests: `test/start-grant.test.ts` (each branch: start, fork, resume, retry, a child run, an undeclared kind refused for
   a granted caller and allowed for the owner, `null` startable by any exposed caller) and
   `packages/runtime/test/runs-start-grant.system.test.ts` (a real token over the transport).

## A timer that cannot wake its run

A run pinned to plugins that changed since it started cannot be driven (`PlanDrift`), so its due timer fails on every tick. The timer fiber reports it once per process to `health.report` (source `runs.timer`, the inbox hears of it once) with the recovery: `notre runs resume <id> --re-pin`, or `notre runs cancel <id>`. Without the health plugin it logs one line, without a stack. Every other wake failure keeps its warning with the cause. Dogfooding F10.

## Retention and storage

No run is deleted unless asked (lead ruling 2026-11-25): a run record is evidence, and `runs.replay` / `runs.fork`
need it. Two opt-outs of that default, both `plugins.builtin.runs.config` fields (settings `runs.retention`,
`runs.storageWarning`; `src/housekeeping.ts`):

1. **`retention: { olderThanDays?, keepLatest? }`**, unset by default. When set, a fiber of this plugin's generation
   calls `runs.prune { olderThanDays, keepLatest, confirm: true }` a minute after boot, then every day, as participant
   `runs:housekeeping` (through the kernel, so the artifacts plugin releases what the pruned runs held, and guards on
   `runs.prune` apply). `runs.prune` itself never selects a live, parked or saga-pending run. A failed sweep goes to
   `health.report` (`runs.retention`) with the command to run by hand; the next one runs a day later. Unset, no fiber
   exists. A plugin fiber rather than a trigger: a trigger fires only while something holds `triggers.run` (`notre
   serve`, the REPL), and the setting must work wherever the runs plugin loads; a user who wants a cron instead can
   still point a trigger at `runs.prune`.
2. **`storageWarning: { maxRuns?, maxHeldBytes?, checkEvery?, warnEvery? } | false`**, on by default (one `COUNT` and
   one indexed `SUM` a day). The fiber calls `runs.storage` a minute after boot, then every `checkEvery` (1 day); past
   `maxRuns` (10 000 rows) or `maxHeldBytes` (512 MiB, a twentieth of the artifacts store's default 10 GiB total), it reports
   `health.report { source: 'runs.storage', notifyEveryMillis: warnEvery (7 days) }`: the first report notifies the
   inbox at once and a storage still past the threshold notifies again once a window, while `notre health list` shows
   the latest measurement every day. The hint carries the exact command, `notre runs prune --older-than-days 30
   --keep-latest 100 --yes` (the configured retention's values when set), and the `notre config set runs.retention …`
   line. Back under the thresholds, it reports `recovered`. Config: `storageWarning: { enabled, maxRuns,
   maxHeldMegabytes, checkEveryHours, warnEveryDays }`.

Both wait a minute after boot so a one-shot `notre` command never pays for them. Both count from their
last start stored in the database (`repeatPass`, `@notrecode/storage/repeated-pass`): a restart within the day waits for
the rest of it, changed options run at once, and a failed pass is not written down. Tests: `test/retention.test.ts`
(`TestClock`: sweeps on days 1 to 6 prune nothing, day 7 prunes the old completed run and keeps the newest settled one
(`keepLatest: 1`), a parked approval and a run waiting on a timer survive every sweep; unset, nothing is pruned after
400 days; checked to fail with the daily repeat removed), `plugins/health/test/run-storage.test.ts` (the real
health plugin: one notification at the first check past `maxRuns`, none for six daily checks, one a week later, the
prune command in the hint and the body, `recovered` after a prune; checked to fail without the check and without
`notifyEveryMillis`), `plugins/inbox/test/run-storage.test.ts` (runs + health + the real inbox: the local human's inbox
gets one row with the prune command, none more within the week, a second one a week later),
`plugins/artifacts/test/artifacts.test.ts` (`runs.storage` counts each held artifact once).
Recorded CLI output: `notre runs storage` before and after `notre runs prune --older-than-days 0 --keep-latest 1 --yes` in
[`plugins/runs/artifacts/runs-replay-session.txt`](../../plugins/runs/artifacts/runs-replay-session.txt).

## Design: the Runs panel

GitHub Actions' run row: a state glyph, the thread's title or the run's kind as the line, the state word (Temporal's
vocabulary), kind and short id muted, duration and age at the end, and the whole row opens the trace. Inngest's
server-side state filter (All / Running / Failed), the first error line visible without opening, running runs first,
and "No update for 14m" on a running run quiet for ten minutes.

## Design: Rights and changes

One panel (`/rights` in the terminal) for everything agents may do because a person said yes, after GitHub's Authorized apps:
one row per thing allowed, who asked, in which thread and when, what it replaced, and Take back at its end. The changes come
from `ApprovedChanges` (`@notrecode/runtime-contracts/approved-changes`), the standing answers from `approval_grants`. The list shows what the caller may see,
and Take back needs a person who could make that change themselves ([members](../members/README.md#enforcement)).

## Testing faults

`test/faults/` drives one real durable run through simulated process lifetimes on one scratch SQLite file: a crash armed
before a journal write (the test's own `Statement.CurrentTransformer` counts the writes and interrupts the process
there), recovery at each boot, a lapsed lease, and a ledger of the side effects the run really made. No production path
knows about it: `sql-faults.ts` is the injection, `harness.ts` is the driver with invariants I1–I6, and the tests read
the run back through the journal and `runs.timeline`.

The claim is the enumerated one, not "a crash anywhere":

- **The writes:** a crash armed before each write of the crashed lifetime of five named scenarios — `cancel-parked`,
  `timer-wakes`, `run-timeout`, `duplicate-signals`, `cancel-after-restart` — from the scenario's first write (1, or 2
  for `cancel-after-restart`, whose write 1 loses the caller's request by design and is pinned by its own test) up to the
  first write past which the lifetime has no more writes. Each scenario must reach at least 15 crash points, and the
  `KNOWN` list must still name exactly the windows that break an invariant (empty since B1–B4): a window that appears or
  heals fails the sweep until the list is updated.
- **The seed:** 240 schedules drawn from `FAULTS_SEED` (`notrecode-faults-1`), not every schedule there is. A different
  seed is a different run; a falsification prints its seed and `Replay:` token.
- **The harness:** the process is interrupted through its SQL statements, not SIGKILL'd (`test/crash.system.test.ts`
  kills a real child at two points), and other processes' timers are out of scope (the harness parks
  `timerPollInterval` at one day and jumps the clock).

1. **In `pnpm test`:** `recovery.test.ts` keeps one regression per crash window (B1–B4, plan §1) and
   `crash-schedule.system.test.ts` runs a small fixed-seed property run. `injection.test.ts` covers the faults that are
   not a crash: a SQLite busy error on a journal write, an activity that fails N times, and a lease stolen mid-activity.
2. **The exhaustive sweep and the wide property run need a variable,** because they take minutes: `FAULTS_SWEEP=1` runs
   `crash-sweep.system.test.ts`'s five scenarios (a crash before each journal write of each, ~40 s), and `FAULTS_RUNS`
   sets how many generated schedules the property test checks (default 8; a schedule is ~0.3 s). `FAULTS_SEED` (default
   `notrecode-faults-1`) is the generator's seed, and `FAULTS_RUNS=300` is the plan's high-seed run on an idle machine.
3. **`pnpm run verify:periodic --only runs/fault-sweep`** runs both as one slow periodic check (~2 min, inside the
   runner's 5 min cap): the exhaustive sweep with `FAULTS_SWEEP=1`, then 240 schedules from that one seed. `--skip-slow`
   leaves it out of `--all`; the check is `verification/src/checks/runs.ts`.
4. **A falsification prints** the seed, the shrunk schedule, the writes before each crash, the broken invariant and
   Effect's own `Replay:` token: pass the token back as `Arbitrary.checkEffect(…, { replay })` to reproduce the shrink
   path exactly. Shrinking is Effect's `Arbitrary` (a port of fast-check's shrinkers), not a second test engine.

## Simulating a workflow from a seed

`runs.simulate` asks the fault suite's question of a model of the journal instead of a real one: one built-in workflow
run against an in-memory journal, no kernel boot, no database, no clock. Virtual time starts at zero and each step
advances it (an activity's scripted duration, a timer's wait, a signal's arrival), so the answer is data and it costs
milliseconds — a person can paste a seed into a report and an agent re-runs it byte for byte.

- **The workflows** are data: `saga` is the fault suite's own scenario below (two activities around the named event `go`,
  then two timers), `deploy` is provision, cool down, smoke test, promote.
- **The seed** decides the schedule and nothing else does: which journal write never happens (`crash`, drawn from the
  run's own activity commits — the windows where a crash can repeat or lose a side effect), when each named event
  arrives, and, for `signal`, that every signal arrives twice (at-least-once delivery).
- **The lifecycle is the real one**: every transition goes through `RunLifecycle` (the XState machine of
  `src/run-machine.ts`), and the run's output is computed from the journal, never from the simulator's memory. A crash
  ends a lifetime and the next one boots from the persisted snapshot, so the interrupted activity executes again with
  its idempotency key, reconciles, and commits once — the trace names it `reconciled` and the journal holds one commit.
- **What a caller reads**: `trace` (virtual millis, lifetime, kind, name, outcome), `journal` (every write in order),
  `crashes` (the write that never landed), `signals` (deliveries, duplicates marked `delivered: false`), the run's
  `state`, `reason` and `output`, and `virtualMillis`. A crash costs the re-run of the step it interrupted, so a
  recovered run's virtual time is never shorter than the crash-free one's; its end and its writes are identical.
- **`plugins/runs/test/simulate.test.ts`** proves the three claims: one seed's trace is identical byte for byte, seeds 7
  and 8 crash before different commits and both end exactly like the run without faults, and a duplicate signal wakes
  the run once (the second wake is refused).

`runs.replay` remains the other half: a real run, from its real journal, with every step answered from it.

## Runs a short command leaves to the server

A process says what it is with `HostLifetime.takesRuns`. A server (`true`: `notre serve`, the shared terminal server)
registers itself in `run_takers` once a minute and listens on the `runs.leftToServer` topic. A command (`false`) that finds
a live server at boot never claims a run: `claim` in `src/runs-plugin.ts` is the one place every drive, recovery and stop
passes through, and it refuses there. The command writes the run down with `handed_over` set, or records the answer or the
stop, tells the server, and follows the run if it waits for it. A run whose notice no server heard is taken by the next
server's recovery as its first drive, so it spends no redrive. A command with no live server drives what it starts.

A process that says nothing (an embedded kernel, the REPL, the TUI, a turn `placement` kept here) drives the runs it
created, and only those, while a server is live: its timer wakes, times out and settles no other run, and an approval, a
wake or a stop for another run goes to the server that drives it. A run whose project has settings no live server applies
(see below), or that needs a plugin none of them loads, is answered where the person is. A person's explicit `runs.resume` or `runs.retry` still runs where they
asked. When such a command ends in the middle of its run, the run's lease is released, or lapses if the process was
killed, and the server continues it from the journal, or holds it when its settings differ from that project's.

A short command looks for the live server once, when it boots; the others look again each time.

An answer (`runs.approve`, `runs.reject`, `runs.decideMany`) is used up once it is recorded, so it is recorded only where
somebody can act on it. Each generation of a server writes the plugins it runs on in its `run_takers` row, and `answer`
compares them with the ones the run pinned, by the rule a drive follows (`driftDecision`). When no live server can continue
the run, the answer is refused, names the missing plugins and records nothing. A server that is still booting has not
written its plugins yet: the command waits for them, 3 seconds at most, then leaves the answer to it. The command's own plugins do not matter for a
run it leaves to a server. A wake or an event is recorded all the same: it is kept until a server can apply it.

### A run waits for the settings of its own project

A process applies the approvals, trust, tools and sandbox of the project it booted for. Before a drive claims a run,
`claimToDrive` compares them with those of the run's project, and of its thread's project, through the runtime's
`DrivingSettings` service (`packages/runtime/src/driving-settings.ts`). The run is held, not claimed, when that project

1. has a `.notrecode/config.json` that is not trusted, or changed since it was trusted,
2. is trusted and brings plugins or hooks of its own,
3. is trusted and its `approvals.mode` or any `plugins.builtin.<id>` (the sandbox is one of `tools`) comes out different, or
4. could not be compared.

A project that sets nothing of its own is held too when this process got a plugin setting or a looser approval mode from
its own project; otherwise it is driven like any other. A held run keeps its state and spends no redrive;
`runs.get` answers the reason with the command that runs it (`cd '<project>' && notre runs resume <id>`), `runs.recover`
lists it under `parked`, and stopping it works from anywhere. The lapse sweep passes it by. A command started in such a
project finds no server that would take its runs, so it drives them itself. A turn it only writes down first (`deferDrive`)
carries the reason from that moment until its own claim, so a command that ends in between leaves no silent run; one that
ends mid-drive is held by the server's next lapse sweep. A kernel without a runtime compares nothing.

A difference and a check that failed (the thread or the settings could not be read) are not the same hold:

1. **The settings differ.** `held_again_at` stays null: the run waits for a person and the command its reason names.
2. **The check failed.** The run is checked again by itself (`takeDueHolds`): after 1 s, then twice as long each time, at
   most every 5 minutes, for as long as it takes. The count and the next time are in the journal, so a restarted server goes
   on from them, and one process takes each check. A short command checks only its own runs. The reason shows meanwhile; a
   start that waits for its result follows the first 15 s of it.

**A trusted project's turn starts by itself in a process of that project.** When the settings differ, a person trusts the
project as it is now, and the run would move on alone (it is queued or was cut mid-turn, or an answer, a wake or a request to
ask again waits for it), a server asks its host for a process there (`runs.hostHeld`). `notre serve` answers with `notre
server drive-held <runId>` (`apps/cli/src/held-runs.ts`): booted in the project, it applies that project's settings, takes the
run (`runs.takeHeld`), drives it and what it starts, and ends. Its log is `logs/held-runs.log` in the installation home. The
hold is written down as usual and checked again like one of the second kind, so a process that dies before it took the run is
started again; people are told only after the third check, or at once when no process could be started. At most
`plugins.builtin.runs.config.hostedRuns` run at once (default 4, 0 is off). A run that waits for a free place is looked at every second, shows that it waits and
never counts as waiting for a person; a process whose turn waits for an approval keeps its place. An untrusted project, unreadable settings, a
parked run somebody resumed by name and a server whose host starts no processes wait for a person, as above.

A due timer whose run may not be driven here is looked at again after `timerPollInterval`. `runs resume` in the project
applies an answer or a timer written down while the run was held.

A hold is told, never drawn as work. `held_shown` in the journal says how far (`takeHoldsToShow`, each step told once):

1. **0, nothing yet:** a command wrote its own run down and is about to drive it. If the command ends first, the server's
   lapse sweep tells the hold after one lease.
2. **1, the reason:** the check failed and is made again by itself. The thread and its row say so; nobody is asked anything.
3. **2, waits for a person:** the settings differ, or five checks failed in a row (about half a minute).

From 1 on, `RunSummary.held` and the run's `Lifecycle` event carry `{ needsYou, why, command, project, untrusted }`: the card above
the composer shows the reason in plain words and the project's folder, and at 2 the command with Copy command. When the
project is only not trusted yet (`untrusted`), the card's Trust project… asks in the page dialog, which names the folder and
what trusting it allows; only a person can answer it, and only its Trust calls `trust.grant`. Once that
succeeded, the runs held for it are checked again at once. At 2 the run also counts as waiting for you in the thread list,
`threads.facts` (`waitingOn: 'held'`) and the inbox (through `runs.asked`). The claim that takes the run, or its end, clears it
everywhere. Proof: `test/held-turn.system.test.ts`.

## Open

1. **Leases bound recovery, not explicit takeovers.** After a crash someone must resume (`recoverRuns` at boot), at the earliest once the lease lapsed (Design 10). `runs.resume` still takes over a `running` run another live process drives; fencing stops the old driver from committing, not from performing its in-flight side effect.
2. **Pin covers every plugin.** Adding a guard-only or test plugin is drift (the tests boot the same plugin set on both sides of a restart). Kernel change wanted: guards (or plugins marked `guardOnly`) out of the pinned identity.
3. Cancellation and pause are cooperative at activity boundaries; an in-flight activity is not interrupted, unless its body watches `stopRequested` (an agent turn cuts its model call and its running command).
4. A signal for a parked run that arrives while another call in this process holds the run's lock waits for that call (e.g. a cancel racing an approve-triggered drive).
5. `approve` on drifted plugins records the approval, moves the run to `running` and fails with `PlanDrift`; `runs.resume { rePin: true }` (or reinstalling the pinned versions) continues it.
6. `runs.skip` needs the body to reach the skipped activity again: a body that fails earlier on retry leaves the skip pending.
7. Bodies are expected to be sequential and deterministic (approval keys default to call order). Parallel activities in one body run when each wait names its own step (`awaitApproval(reason, { key })`), and `plugins/runs/test/parallel-activities.test.ts` proves two `Effect.all` steps park on `approval:alpha` and `approval:beta`, each key naming the step that asked rather than the order the body called in, each answered by its own approver, both appends in flight at once. Such a body does not replay: a replay answers the journal in commit order, and a replay resolves both approvals at once, so it cannot reproduce the order the two suspensions journaled. Measured 2026-11-29 on that completed parallel run, `runs.replay` returns `outcome: "diverged"` with a divergence of kind `activity` at position 2 (`step:alpha` where the journal committed `approval:beta`), the same report on every attempt. A replay that tolerates parallel steps — consume journaled steps by name and diverge only on one the journal never committed — is the fix wanted; [plans/17](../../plans/17-verification-debt.md) R4 holds it.
8. `runs.watch` sees other processes' events by polling; the per-run lock map is never pruned; `runs.recover` reads at most 1000 stranded runs per call.
9. `effect/workflow` stays the `CANDIDATE` backend from the retired spike. A wait cannot be paused (cancel works). A timed-out run is cancelled (final): start a new one with a larger `timeoutMillis`. Grandchildren of a timed-out parent are cancelled by the same cascade. A cancelled child is final, so a parent retry with a cancelled child fails again. A saga's undo runs once; an undo that fails stops the saga (`failed`) and `runs.compensate` continues from it, it is not retried on a schedule.
10. An event delivered before the run parks on it is not buffered: `runs.signal` reaches runs already waiting. Deliver through a trigger (which retries per its source) or wait first, then signal.
