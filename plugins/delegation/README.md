# @notrecode/delegation

Coordinator and subagents on the [trigger primitive](../triggers/README.md). A coordinator agent calls `agent.delegate`
with a list of tasks; each task becomes a subagent thread with its own agent turn, started in the background. The
coordinator's turn **ends** (no busy waiting, no polling); one `run` trigger watches the subagents' runs and, when they
finish, posts their results to the coordinator thread and runs the coordinator again. Orca's "the coordinator starts
workers and ends its turn; the runtime wakes it when a worker reports" (OR2), DSH's subagent completion notifications.

## Operations

| Id                          | Kind     | What                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent.delegate`            | mutation | `{ threadId?, tasks: [{ task, title?, agent?, model?, account?, timeLimitMinutes? }] (1–8), workspace?: shared \| isolated, wake?: all \| each }` → `{ children: [{ threadId, runId, agent, title, depth }], triggerId, note }`. Returns at once. A subagent runs as `account`, else as the accounts its agent names, on that agent's harness.                                 |
| `agent.children`            | query    | `{ threadId?, limit?, live? }` → each subagent: `current` (working, waiting, finished, failed), `waitingOn`, `lastStepAt`, `unreadMail`, run state, `reported`, latest result (its last agent message), depth, trigger. `live: true`: only those working or waiting, the longest without a step first.                                                                         |
| `agent.timeLimit`           | mutation | `{ childThreadId, minutes \| null }` → `{ childThreadId, endsAt }`. Sets, changes or takes away the time limit of one subagent that still works or waits; the minutes count from now. A person or a coordinator above it only.                                                                                                                                                 |
| `delegation.report`         | mutation | Internal (the trigger's action): `{ parentThreadId, runIds }` posts one `Subagent results` message (text per subagent + `Extension delegation.results`), disables the trigger once every subagent reported, runs the coordinator.                                                                                                                                              |
| `delegation.settled`        | stream   | `{ threadId, after }` → `Delegated { children }` when the thread has subagents, then one `Woken { runId }` per coordinator turn their reports wake (pulled one at a time), ending once the tree is quiet (no run working, every ended subagent reported or 30 s overdue). `notre -p` follows it so a headless turn waits for its subagents.                                    |
| `delegation.suggestTasks`   | mutation | `{ thread, tasks: [{ title, prompt, folder? }] (1–8) }` → `{ messageId, tasks: [{ id, title, prompt, folder? }] }`. Posts one message holding the `delegation.suggestedTasks` part; starts nothing and spends nothing. Every channel offers it unless `delegation.suggestedTasks.enabled` is off.                                                                              |
| `delegation.startSuggested` | mutation | `{ thread, message, taskIds, where: workspace \| here, base? }` → `{ started: Record<taskId, threadId> }`. Starts each open task on a person's press (`workspace` starts a thread in its own workspace under the thread and sends its prompt there; `here` sends the prompt into the thread as the person's message), skips tasks already started and refuses an agent caller. |
| `delegation.suggestedState` | query    | `{ message }` → `{ started: Record<taskId, threadId> }`: what already started from a suggested task card. Read-only.                                                                                                                                                                                                                                                           |

`agent.delegate` and `agent.children` are exposed tools and in the default agent's allowlist (agent-loop
`optionalDefaultTools`); a configured agent lists them in `tools`.

## Suggested tasks

`delegation.suggestTasks` posts one card of up to eight follow-up tasks in a thread without starting them; the
`timeline.part:delegation.suggestedTasks` island (`plugins/delegation/src/ui/suggested-tasks.ts`) draws one row per task
with Start session, Do it here and Options (Start in its own workspace, Do it here, Copy prompt), plus Start all with two
or more open tasks. `delegation.startSuggested` runs only for a person and records started task ids so a second press does
nothing; a started row links to its thread. `delegation.suggestedTasks.enabled` (default true) turns the suggestTasks tool
off.

## How a delegation runs

1. The coordinator thread is the caller's thread (`threadId` defaults to the invocation's thread scope). The subagent agent
   and model default to the caller's own turn (an agent's tool call carries its run id as correlation id).
2. Per task: `threads.create` (same project; `workspace: 'isolated'` also calls `workspaces.create` for a JJ workspace;
   a shared subagent is recorded to work in its coordinator's folder, so it gets no workspace of its own even where every
   thread gets one),
   `messages.send` (the task, authored by the coordinator agent), and a run id chosen up front (recorded with the row).
3. One trigger, **created before any subagent starts**: `source: { type: 'run', config: { runIds, all: true } }` for
   `wake: 'all'` (one batched event once every subagent is completed, failed or cancelled), or per subagent for `wake: 'each'`;
   action `Invoke delegation.report`. Then each subagent starts with `agent.run { runId }` (forked), so a subagent that finishes
   at once is already watched and its report can disable the trigger. A start that fails disables the trigger; an
   `agent.run` implementation that ignores `runId` gets its own id recorded and the trigger updated.
4. The report posts as the trigger (participant `trigger:<id>`, kind `automation`), so the coordinator reads it as
   input; `agent.run` on a thread with an active turn joins it, so a fast subagent never starts a second coordinator turn.

Bounds: `maxDepth` (2: a coordinator's subagents are depth 1, theirs 2), `maxTasksPerCall` (8 tasks in one call),
`maxChildren` (8 subagents working or queued per thread, so a full call fits) and `maxUncollected` (32 results of ended
subagents that a thread never collected); each refuses with `DelegationRefused`, names the limit it hit and both numbers,
and carries a hint. A subagent that waits for a person, a timer or a landing takes no place, and neither does one that ended
with its result still uncollected: a coordinator can only collect results once its own turn ends, so counting those made it
wait for a report it could not cause (26 held a place while about 5 had a running turn). The pile is counted only in the
second limit, and only over subagents whose run ended — a working subagent fills none. Both counts are read from the journal
by state and by the rows' own run ids, never as a page of the batch's newest runs: a subagent woken many times would push a
sibling's run past any page, and a row left out of one read as a subagent asked for a moment ago, holding a place for ever. A
count that cannot be read refuses the call and says so: read as "nothing works" it would overfill the batch, read as
"everything works" it would refuse work the thread can do. Two delegations from one coordinator run one after the other,
so neither passes a limit the other was about to fill.
The numbers come from [the delegation-limits evals](../../verification/evals/delegation-limits/README.md); the
`coordinator` preset (agent-presets) is the role that delegates instead of editing.

## A time limit on one subagent (off by default)

Most subagents end in minutes and some may take days, so there is no global limit: `timeLimitMinutes` on a task, or
`agent.timeLimit` later, limits that one subagent. The first message names the end in UTC; a change is posted to its
thread and starts no turn.

1. All time counts: waiting in line, for a person, for a quota or for a server that was down. The server looks every 30
   seconds, and one whose time passed while no server ran is stopped at the next look.
2. At the limit its turn stops, gently first and with force 30 seconds later, with every subagent and background command
   below it. Their wakes are turned off, never deleted.
3. Its thread and its workspace stay. The coordinator reads "stopped at its time limit of 2h" in place of "cancelled",
   with the last message, once; in a batch it comes with the batch.
4. Nothing starts it again by itself. A message to it lets it go on, without a limit unless you set one.
5. One that ended before its limit is left alone, and its limit is gone once it was reported. Ended means nothing of it runs, waits for a wake or works in the
   background: a turn that ended with only an open question counts as ended.

## The batch is staggered on the previous subagent's response (`stagger`, on by default)

`stagger: { enabled, maxWaitMs }`. The first subagent of a batch starts at once; each next sibling starts as soon as the
**previous one's first model response arrived** — the provider has just cached the batch's shared prefix, so the sibling
reads that entry warm instead of paying it cold. Byte-identical prompts only get a hit from a request that ran a few
seconds earlier, which is what this is. `maxWaitMs` (default 3000) bounds the wait, so an answer slower than the window,
or a first call that fails, never holds the batch; a sibling whose previous subagent is a singleton never waits. The wait is
interruptible — a cancelled `agent.delegate` stops it and disables the wake trigger, so no run is left half-started.
`enabled: false` starts every subagent at once.

The response is read from a `models.invoke` observer bound by operation id (`packages/fanout/src/stagger.ts`), so delegation carries no
dependency on the models plugin and a kernel without it simply never staggers. Set it with
`plugins.builtin.delegation.config.stagger` (`{ enabled, maxWaitMs }`), or `delegationPlugin({ stagger })`. Runtime
built-in `delegation` (`plugins.builtin.delegation.config`). The supervisor (`triggers.run`) must run for the wake: `notre serve` or
`notre triggers run`.

## A subagent whose program is spent goes on elsewhere (`goesOnWith`, empty by default)

When no account of a subagent's agent CLI has room, the limit sweep (every minute) looks for the first with room inside its
plan: another account of the same program, then the entries of `goesOnWith` (`<program>/<model>`, such as
`claude-code/claude-opus-5-6`). It moves the thread there with `threads.handoff` in mode `continue`: same thread, project
and workspace, a new session that reads the thread's messages as text (not the old program's tool results). The turn that
waited for the reset ends once the new one runs. Moves of one sweep go one after another, spaced like a batch (`stagger`).

- An account or model a person picked stays; one an agent named in `agent.delegate` may move. Who picked it unknown: stays.
- A reset less than 15 minutes away is waited for. A subagent moves once per stop and does not move back after the reset.
- A server that handed its port to a next one sweeps no more, and a move it was refused on its way out is given back: the
  next server makes it. Any other refusal is reported once, with who refused, why and the next step.
- The coordinator reads one message for all subagents of a sweep: moved, failed to move and why, or waiting until when, with
  the full command that moves it (`notre threads handoff …`, and the `threads.handoff` input for an agent).

The rule is `src/spent-children.ts`, the reads and moves `src/spent-sweep.ts`.

## A subagent stopped on a limit says it continues by itself

When a subagent's turn ends on a spend or rate limit and the limit resume will start it again by itself, its one report to
the coordinator says `stopped on a limit, continues by itself on <CLI>` when it moves now to a CLI with room, or
`stopped on a limit, continues by itself at <time>` when it waits for the reset, and never says `failed`. The report
and the sweep share one decision (`src/limit-resume.ts`, `LimitResume.planOf`), so they cannot disagree; with the resume
off or the decision a skip, the report stays `failed` as before.

The report also says that giving the work to another subagent that way cancels the resume: the resume does not start
when the coordinator has since delegated another subagent with the same title (trimmed, case ignored) or whose task names
the stopped subagent's thread (the full id or its first 8 characters), or when the stopped subagent was archived or stopped.
The coordinator is then told once that the stopped subagent was not started again, why, which other subagent took the
work (title and thread id), and that sending the stopped subagent a message starts it. If a promise made by the report
cannot be kept because the resume could not start, the coordinator is told once that the subagent failed after all.
When the resumed turn ends, its report says `went on by itself and finished` so the coordinator reads it as following the
earlier report, not as a second job.

## A finished subagent reaches its coordinator's context (`injectSettled`, off by default)

With `injectSettled` on, every subagent run that reached `completed`, `failed` or `cancelled` becomes one
`agent.context.inject` entry of kind `child-settled` on the coordinator's next model step: key = the subagent run id, text =
`apples — completed: apples: 3` (title, state, one line of the subagent's own answer, at most 300 characters), source
`delegation/child-settled`. The agent loop posts it as a system reminder **after** the cached prompt prefix, once: the
next step of the same turn reads an unchanged snapshot and adds no bytes. So a coordinator woken by `delegation.report`
sees what finished without calling `agent.children`, and a subagent that never answers costs one status line. The
contribution is built with `contributeEach` by operation id (`agent.context.inject` belongs to the agent-loop plugin,
which delegation does not depend on) and only appends: no entry of another plugin is removed or changed.

**Off by default**, because it writes new bytes into every prompt where `delegation.report` already carries the same
results; turn it on with `delegationPlugin({ injectSettled: true })`, and measure the prompt-cache effect before making it
the default ([plugins/agent-loop/README.md](../agent-loop/README.md)).

## Tests

`pnpm exec vitest run plugins/delegation`

## Later briefs

A coordinator that sends its finished subagent more work (`agents.send`, `agent.steer`, `agent.run`, also through the
subagent's queue) is told when that turn ends: the subagent's row follows the new run and the same report trigger is armed for
it, so a restart in between changes nothing. No report comes for mail with `wake: false`, for a turn somebody else
started, or when the subagent ended its turn by mailing the coordinator and that mail reached a turn. A coordinator that
waits for the run (`agent.run` with `wait`) gets none, and one with its own wake on the run gets the message without a
second wake. The end of such a turn never starts another one in the subagent. `plugins/agent-mail/test/delegation-later-briefs.test.ts` proves each.

A subagent that mailed with `wake: false`, or whose mail still waits in a queue at the end of its turn, is reported as well.
A mail handed to a running turn of a CLI is part of that turn. When the turn ends without reading it, the mail goes back to
the subagent's queue, and the turn that reads it then reports like the others, unless the subagent wrote to the coordinator
anywhere in it.
The new turn does not run under the time limit of work that ended and was reported; work that failed keeps its limit.

A turn somebody else started (the subagent's finished background jobs, a person) after the coordinator was told the subagent
failed or was cancelled is reported once when it completes, with its result: `went on by itself and finished`, also after
a server restart. After a report of success such a completed turn stays silent. No second report is added when another
path already reports that run (a brief from the coordinator) or when the subagent told its coordinator itself by mail.

## Open

1. A subagent that needs approval parks in `waitingApproval`; the batch waits for it (the inbox shows the approval). A
   `waitingApproval` wake per subagent is possible with `wake: 'each'` and a custom trigger, not offered by default.
2. A later turn of a subagent that somebody else started (a person, another thread) is reported when it fails or is
   cancelled (`Subagent ended again`), and when it completes after a reported failure (`went on by itself and finished`);
   after a report of success a completed turn like that stays silent. One the coordinator started itself reports like
   the first (see Later briefs).
3. Remote delegation (a subagent on another installation or worker) is not wired: `agent.run` is local.
4. `injectSettled` is a plugin option only: the settings registry key `delegation.injectSettled` needs the field in the
   entry's `DelegationConfig` (`plugins/delegation/src/builtin.ts`), which decides what
   `plugins.builtin.delegation.config` accepts. Until then it is set where the plugin is constructed.

## Find waits that need attention

List visible threads whose only recorded wake can no longer fire. A later message can still start a turn.

```sh
notre ops run threads.atWork '{}' --json | jq '[.groups[].rows[] | select(.detail == "Nothing will wake it: send it a message") | {id,title,since}] | {count:length,threads:.}'
```

For a historical count, run this read-only query on a copy of the installation database.
It counts delegated turns whose last 256 characters mention waiting and whose first observation
after settlement found no enabled trigger or live job. Failed reads are null and excluded.
These are candidates for review. A person or another agent might have promised a reply.

```sql
SELECT child_thread, count(*) AS turns, max(ended_at) AS latest
FROM delegation_turn_waits
WHERE wakes = '[]' AND jobs = '[]' AND lower(ending) LIKE '%waiting%'
GROUP BY child_thread ORDER BY latest DESC;
```
