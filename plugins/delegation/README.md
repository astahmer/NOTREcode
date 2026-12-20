# @notrecode/delegation

Coordinator and subagents on the [trigger primitive](../triggers/README.md). A coordinator agent calls `agent.delegate`
with a list of tasks; each task becomes a child thread with its own agent turn, started in the background. The
coordinator's turn **ends** (no busy waiting, no polling); one `run` trigger watches the children's runs and, when they
finish, posts their results to the coordinator thread and runs the coordinator again. Orca's "the coordinator starts
workers and ends its turn; the runtime wakes it when a worker reports" (OR2), DSH's subagent completion notices.

## Operations

| Id                   | Kind     | What                                                                                                                                                                                                                                                                                                                                     |
| -------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.delegate`     | mutation | `{ threadId?, tasks: [{ task, title?, agent?, model? }] (1–8), workspace?: shared \| isolated, wake?: all \| each }` → `{ children: [{ threadId, runId, agent, title, depth }], triggerId, note }`. Returns at once.                                                                                                                     |
| `agent.children`     | query    | `{ threadId? }` → each child: run state, `reported`, latest result (its last agent message), depth, trigger.                                                                                                                                                                                                                             |
| `delegation.report`  | mutation | Internal (the trigger's action): `{ parentThreadId, runIds }` posts one `Subagent results` message (text per child + `Extension delegation.results`), disables the trigger once every child reported, runs the coordinator.                                                                                                              |
| `delegation.settled` | stream   | `{ threadId, after }` → `Delegated { children }` when the thread has subagents, then one `Woken { runId }` per coordinator turn their reports wake (pulled one at a time), ending once the tree is quiet (no run working, every ended child reported or 30 s overdue). `notre -p` follows it so a headless turn waits for its subagents. |

`agent.delegate` and `agent.children` are exposed tools and in the default agent's allowlist (agent-loop
`optionalDefaultTools`); a configured agent lists them in `tools`.

## How a delegation runs

1. The coordinator thread is the caller's thread (`threadId` defaults to the invocation's thread scope). The child agent
   and model default to the caller's own turn (an agent's tool call carries its run id as correlation id).
2. Per task: `threads.create` (same project; `workspace: 'isolated'` also calls `workspaces.create` for a JJ workspace),
   `messages.send` (the task, authored by the coordinator agent), and a run id chosen up front (recorded with the row).
3. One trigger, **created before any child starts**: `source: { type: 'run', config: { runIds, all: true } }` for
   `wake: 'all'` (one batched event once every child is completed, failed or cancelled), or per child for `wake: 'each'`;
   action `Invoke delegation.report`. Then each child starts with `agent.run { runId }` (forked), so a child that finishes
   at once is already watched and its report can disable the trigger. A start that fails disables the trigger; an
   `agent.run` implementation that ignores `runId` gets its own id recorded and the trigger updated.
4. The report posts as the trigger (participant `trigger:<id>`, kind `automation`), so the coordinator reads it as
   input; `agent.run` on a thread with an active turn joins it, so a fast child never starts a second coordinator turn.

Bounds: `maxDepth` (2: a coordinator's children are depth 1, theirs 2), `maxTasksPerCall` (8 tasks in one call) and
`maxChildren` (8 unreported children per thread, so a full call fits); each refuses with `DelegationRefused` and a hint.
The numbers come from [the delegation-limits evals](../../verification/evals/delegation-limits/README.md); the
`coordinator` preset (agent-presets) is the role that delegates instead of editing.

## The batch is staggered on the previous child's response (`stagger`, on by default)

`stagger: { enabled, maxWaitMs }`. The first child of a batch starts at once; each next sibling starts as soon as the
**previous one's first model response arrived** — the provider has just cached the batch's shared prefix, so the sibling
reads that entry warm instead of paying it cold. Byte-identical prompts only get a hit from a request that ran a few
seconds earlier, which is what this is. `maxWaitMs` (default 3000) bounds the wait, so an answer slower than the window,
or a first call that fails, never holds the batch; a sibling whose previous child is a singleton never waits. The wait is
interruptible — a cancelled `agent.delegate` stops it and disables the wake trigger, so no run is left half-started.
`enabled: false` starts every child at once.

The response is read from a `models.invoke` observer bound by operation id (`packages/fanout/src/stagger.ts`), so delegation carries no
dependency on the models plugin and a kernel without it simply never staggers. Set it with
`plugins.builtin.delegation.config.stagger` (`{ enabled, maxWaitMs }`), or `delegationPlugin({ stagger })`. Runtime
built-in `delegation` (`plugins.builtin.delegation.config`). The supervisor (`triggers.run`) must run for the wake: `notre serve` or
`notre triggers run`.

## A settled child reaches its coordinator's context (`injectSettled`, off by default)

With `injectSettled` on, every child run that reached `completed`, `failed` or `cancelled` becomes one
`agent.context.inject` entry of kind `child-settled` on the coordinator's next model step: key = the child run id, text =
`apples — completed: apples: 3` (title, state, one line of the child's own answer, at most 300 characters), source
`delegation/child-settled`. The agent loop posts it as a system reminder **after** the cached prompt prefix, once: the
next step of the same turn reads an unchanged snapshot and adds no bytes. So a coordinator woken by `delegation.report`
sees what settled without calling `agent.children`, and a child that never answers costs one status line. The
contribution is built with `contributeEach` by operation id (`agent.context.inject` belongs to the agent-loop plugin,
which delegation does not depend on) and only appends: no entry of another plugin is removed or changed.

**Off by default**, because it writes new bytes into every prompt where `delegation.report` already carries the same
results; turn it on with `delegationPlugin({ injectSettled: true })`, and measure the prompt-cache effect before making it
the default ([plugins/agent-loop/README.md](../agent-loop/README.md)).

## Tests

`pnpm exec vitest run plugins/delegation`: a scripted coordinator delegates two scripted workers, its first turn
completes without waiting, the batched trigger fires once (`all 2 runs finished (2 completed)`), the coordinator is
woken and its summary contains both results; `agent.children` reports both as reported with their answers; fan-out is
refused past `maxChildren`; with an `around` on `agent.run` that runs each child to completion inside `agent.delegate`,
each child starts with its trigger already in place (fails when the trigger is created after the starts) and the
coordinator is still woken with both results. `test/spawn-cache.test.ts`: the real serialized `models.invoke` requests are
diffed part by part (`test/shared-prefix.ts`), so a child repeats every byte of the coordinator's system prompt and tool
schemas (its lineage is a later `<thread-lineage>` user turn, outside the prefix) while a deliberately different agent is
reported as a real difference and the child's tools are checked to be a subset of the coordinator's (matching never
widened it). `test/stagger.test.ts`, on a virtual clock (`TestClock`): a provider that answers 500 ms in makes three children start at
0, 500 ms and 1 000 ms; a provider slower than the window releases the next sibling at `maxWaitMs` (3 s by default); with
`stagger.enabled: false` every child starts at once; a singleton never waits even with a long window; and a parent
cancelled inside the wait starts no further sibling while the child that did start stays recorded.
`test/child-settled.test.ts`: one coordinator delegates one child and is woken; with `injectSettled` on, the first
coordinator request after the child settled carries `<system-reminder>` naming `child-settled (<run id>)` with
`apples — completed: apples: 3`, the system prompt and every earlier message are byte-identical (the entry lands outside
the cached prefix), the entry is at most 300 characters, and the thread holds exactly one such reminder however many
steps follow; with the plugin's defaults (the setting off) no request names the child at all.

## Open

1. A child that needs approval parks in `waitingApproval`; the batch waits for it (the inbox shows the approval). A
   `waitingApproval` wake per child is possible with `wake: 'each'` and a custom trigger, not offered by default.
2. A child's later runs are reported only when they fail or are cancelled (`Subagent ended again`); a later run that
   completes after the first report is not reported.
3. Remote delegation (a child on another installation or worker) is not wired: `agent.run` is local.
4. `injectSettled` is a plugin option only: the settings registry key `delegation.injectSettled` needs the field in the
   runtime's `DelegationConfig` (`packages/runtime/src/triggers-builtin.ts`), which decides what
   `plugins.builtin.delegation.config` accepts. Until then it is set where the plugin is constructed.
