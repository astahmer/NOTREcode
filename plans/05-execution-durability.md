# Execution, durability, workflows and distribution

## Durability (`MUST`)

Long-running runs survive process crash, restart, disconnect, deployment and worker loss. Supported: resumable waits, timers, cancellation, retries, deduplication, timeouts, version-aware recovery.

What durability means (T:881–889):

1. Atomic activation of plugin generations.
2. Durable execution: checkpointed run history.
3. Idempotent side effects: idempotency keys, fencing, leases, reconciliation. No exactly-once for arbitrary effects. A shell command interrupted between running and recording its result may run again.

Defaults (`PREFERRED`): durable checkpoints at run/turn/activity boundaries, not persistence of every operation call (T:1932). A local query is never a durable workflow just because workflows exist. Durability backends are plugins: a local SQLite/file journal, Effect Workflow, Cloudflare Durable Objects, or others. Effect Workflow and Cluster ship as stable subpaths (`effect/workflow`, `effect/cluster`) since Effect 4.1; they stay `CANDIDATE` (their APIs are still marked unstable). The retired `poc/durability` spike (now [`plugins/runs`](../plugins/runs/README.md)) ran the same crash/approval/cancel scenarios on both a custom sqlite journal and `effect/workflow`; `effect/workflow` brings timers and compensation but no plan pinning and coarser status. Keep `runs.*` as backend-independent operations. Temporal, Restate and DBOS are references for semantics.

Durable runs pin their resolved operation plan; guards are re-evaluated against the current generation ([01-operations.md](01-operations.md#hot-reload-and-pinning)).

A client attaches to a running turn from its own cursor (`DECIDED`, 2026-11-29, the retired turns-survive-cli plan). Two logs, two cursors, and neither invents a clock: the progress log is the event bus, whose `bus_events` offset every `agent.events` delivery carries, and the journal is `run_events`, whose `RunEvent.cursor` `runs.watch` replays from. `agent.events` takes `after` (the last cursor a client saw) and `EventBus.subscribe` takes the same, so a client that reconnects gets what it missed once and then the turn live, from any process on the home; a range the transport pruned arrives as one `Lagged` and the client re-reads the thread. A page that reconnects does the same by itself (`DECIDED`, 2026-12-23, PR 121): `runs.watch` declares `resume`, so the transport subscribes again after the last `RunEvent.cursor` it received; a watch that had received no event has no cursor, so a view that keeps an answer fresh from one also reads again when the connection is back (`Connection.returns` in `@notrecode/web-plugin/client`). Cancellation is unchanged: the driver that holds the run's lease owns it, an attaching client is a reader whose exit touches no run. Proven by `packages/events-bus/test/bus.test.ts`, `plugins/agent-loop/test/attach.test.ts`, `plugins/agent-loop/test/attach.system.test.ts` (a SIGKILLed driver), `apps/cli/test/attach.system.test.ts` (`notre chat --follow` from a second process), `plugins/cli-chat/test/remote-chat.test.ts` (a second participant following, over `--remote-url`, a turn running on another machine's server: replay once, live tail, resume from the printed cursor) and the periodic `agents/remote-events` check. The merge order of the two sources is not itself journaled, so an attaching client may interleave a lifecycle line differently than the original did; neither log drops or repeats an event.

## Workflows and automations (`MUST`, first-class, T:2922)

`DECIDED` (2026-12-12): a thread waiting for a fleet landing ends its turn, even when its warm CLI still has background work. `wake.me` on `landing` remembers the bookmark’s ledger position at registration and queues the next pushed or refused verdict through `agent.queue.add`. Reuse the trigger supervisor and the queue’s own history, not a held turn or a second ledger.

`DECIDED` (owner, 2026-12-23: "fix the root cause", not a time limit): a one-shot trigger is spent only when its action went through. Its source position is saved after that, never after a refusal or a failure, so the same event is tried again with a doubling wait of at most 5 minutes, by this process or by the next one after a restart, and all tries share one history row and one step journal. A server that is handing its address over fires nothing: the trigger waits until this process serves again or its successor takes it. The CLI runtime a wake was armed on is a snapshot: when the thread's own route names another CLI by the time it fires, the route wins. Proven by `plugins/triggers/test/lost-fire.test.ts` and `plugins/triggers/test/wake.test.ts`. `OPEN`: when a one-shot that keeps failing gives up, and how its thread learns it.

`DECIDED` (orchestrator for the owner, 2026-12-24: subagents "waiting forever", 115 h, 110 h, 32 h): a wait whose target is finished or gone ends itself and tells its thread once. The source decides, because only it knows its target: it sends one `ended` event, and the pipeline switches the trigger off and records why. The limits are mine, not the owner's: an hour of head start for a target that is not there yet, 10 minutes out of the landing queue, and a day (`triggers.quietLimitMillis`) for a one-time poll that sees nothing move. A standing poll and an open pull request never end by time, since both may still fire. Rejected: one age limit for every wake (it would cut a real wait of three days) and hiding old wakes from the waiting state (the thread would never learn that nothing is coming).

`DECIDED` (orchestrator, 2026-12-23; the owner may veto): a wake on "a message" hears agents' mail. Mail is posted by an automation, so `authors` has its own word for it, `mail`, on by default beside `human`. On the thread's own messages the wake is spent by the first one, so the mail that starts a turn also ends it, and it never makes the thread waiting: any message starts an idle thread anyway. On another thread it stays a standing watch. Six such wakes had never fired, each waiting for a person while the answer came as mail.

1. Automation = `WHEN` (event, schedule, signal) + `IF` (composable conditions) + `THEN` (operation or workflow).
2. Trigger sources (T:3663): time, Git/JJ, threads, agents, webhooks, MCP, external services (GitHub, Linear), fleet landings, workers, quotas, resource events.
3. Workflow steps: activities, waits, signals, human approvals, branches, parallel steps, retries, compensations (sagas, not distributed ACID).
4. Human-in-the-loop waits last days without keeping a process or promise alive (T:3812).
5. Trigger delivery is at-least-once with deduplication; loop protection for automations that trigger themselves.
6. The workflow definition is separate from its execution backend (T:3928).
7. Testing: deterministic simulation with fake clocks.
8. Existing dshfiles run control (queue, steer, pause, resume, skip, retry) maps onto these primitives.
9. Optional visual editor; definition format `OPEN`.

Scope note: this makes the harness an embedded alternative to n8n or GitHub Actions for agent work (T:3469). It is a consequence, not a goal on its own.

## Distributed work (`MUST` remote; split runs conditional)

1. A thread can run on a known remote (another Mac, a VPS, a Raspberry Pi) or on a dynamically provisioned worker (boat.dev-style microVMs, local or remote) (T:1113).
2. One logical run may edit on machine A and run tests or builds on B and C, including on-demand test sharding (T:2914). **Only when faster or otherwise better**: the planner chooses local when remote loses. Tiny tasks are never distributed.
3. Workspace sync (T:3048–3067): snapshot uncommitted JJ state, transfer content-addressed deltas, warm dependency caches, run, return artifacts and results. Never assume a shared filesystem. REAPI (Bazel remote execution) is a `CANDIDATE` for hermetic jobs; also look at Nix and sccache.
4. Placement considers transfer cost, data locality, caches, machine capabilities, isolation, trust, cost and expected latency. Decisions are explainable.

## Fleet (`MUST` for provisioning, `PREFERRED` otherwise)

1. `<cli> worker join <url>`: an outbound authenticated connection with a short-lived enrollment credential. No port forwarding, VPN or SSH required (T:1403–1411).
2. Workers advertise architecture, tools, repositories, accelerators and trust.
3. Workers have no direct database access; laptops are not full cluster members.
4. The fleet runs parallel workloads. It does not pool RAM.
5. On-demand provisioning is `MUST` (user 2026-11-25, T:1113, T:1435–1449): a `ComputeProvider` contract with adapter plugins, SSH, Docker, Firecracker, boat.dev-like providers, cloud VMs, gone when done. Provisioned workers join like any other (`worker join`), so nothing about a worker's placement depends on how it was created. Built as [plugins/compute](../plugins/compute/README.md) (L8/L9 `partial` in [14-gap-audit.md](14-gap-audit.md)); the rest of this section's breadth stays `PREFERRED`.

| Status    | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DECIDED` | Run repository system and acceptance tests on Linux through `fleet.exec` from the caller's current jj workspace. Adopt fleet snapshots and streams and pnpm's dependency layout; use SSH only to bootstrap the ephemeral worker. A CI dispatch (see [CONTRIBUTING](../CONTRIBUTING.md#ci)) does not carry an unpushed tree. A raw SSH test command bypasses the operation the run needs to prove. See the [remaining gap](14-gap-audit.md#6-fleet-and-distributed-execution-p06-plan-05-distributed-work--fleet). |

`DECIDED` (2026-12-02, L5): Distinguish an official CLI that reports no quota (`unreported`) from an unreadable or
failed check (`unknown`). A strict bound Vibe turn can use the former only with a positively identified sign-in for its
profile. Exhaustion still holds the account; record `quota: unreported` in the turn's admission journal. Adopt Vibe
3.1.5's sessionless `setup/status` over the existing local/fleet CLI runner. Reject profile-file/key parsing, ambient
keyring sign-in as proof for a named profile, and any prompt-based quota probe.

## Open questions

1. Storage capabilities durability needs: append, CAS, transactions, leases, blobs, indexes. See [07-deployment-storage.md](07-deployment-storage.md).
2. How a planner estimates cost and latency before choosing remote execution.
3. How to validate results from remote or untrusted workers.
4. Version-aware recovery when a run's pinned plan references a plugin that was removed.
