# @notrecode/goals

Long-running goals per thread (gap H11): a goal keeps its thread's agent working across automatic continuation rounds
until it is complete (with evidence), blocked, paused, out of rounds, out of budget or stalled. Durable in SQLite,
continued by a trigger (`@notrecode/triggers`), on every channel (agent tool, MCP, `notre goals …`, web palette, the web
thread header and the TUI status line).

Ported from DSH's goal domain and tools (`@deepseek-ai/dsh-tool-goal` through the
[`@dshfiles/goal-tool`](https://github.com/astahmer/dshfiles/tree/main/plugins/%40dshfiles/goal-tool) fork, MIT) and
[`@dshfiles/goal-stall-guard`](https://github.com/astahmer/dshfiles/tree/main/plugins/%40dshfiles/goal-stall-guard)
(MIT): the phases, the 3-round blocked rule, evidence-based completion, bounded extension (1–32 rounds, 256 total) and
the stall pause; reimplemented against notrecode contracts.

| Web, the Ongoing Goal row paused after a stall (desktop) | Phone, complete                                          |
| -------------------------------------------------------- | -------------------------------------------------------- |
| ![](../../plugins/goals/artifacts/desktop-01-paused.png) | ![](../../plugins/goals/artifacts/phone-04-complete.png) |

Recorded CLI session: [`plugins/goals/artifacts/goals-session.txt`](../../plugins/goals/artifacts/goals-session.txt). TUI status
line: [`apps/tui/test/__screens__/thread-goal-100x30.txt`](../../apps/tui/test/__screens__/thread-goal-100x30.txt).

## Operations

Every operation but the three internal ones is exposed (`exposeTools`): an agent tool (`goals_get`, `goals_complete`, …),
an MCP tool, a `notre goals …` command with a render spec, and a web palette action. `goals.get/list/watch/pause/resume`
are in the runtime's `@default` client exposure (the goal row above the composer, `goals.row`).

| Operation        | Kind         | What                                                                                                                                                                                                                                                                                                                               |
| ---------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `goals.create`   | mutation     | `{ threadId?, objective, maxRounds?, maxCostMicros?, start? }`. One open (active or paused) goal per thread. A person starts round 1 at once (`start: false` waits for a turn to end); an agent continues after its turn.                                                                                                          |
| `goals.get`      | query        | `{ id? \| threadId? }` → `{ goal \| null, events }`: the thread's newest goal (the calling thread by default) and its last 20 history lines.                                                                                                                                                                                       |
| `goals.list`     | query        | Newest first; `threadId`, `phase`, `limit`.                                                                                                                                                                                                                                                                                        |
| `goals.update`   | mutation     | Edit `objective` / `maxRounds` (never below the rounds run); `revision` for compare-and-set. **Persons only.**                                                                                                                                                                                                                     |
| `goals.pause`    | mutation     | Active → paused (`reason`). Anyone, the agent included.                                                                                                                                                                                                                                                                            |
| `goals.resume`   | mutation     | Paused or blocked → active, idle and block counters reset, and the next round starts when no turn runs. **Persons only**; a goal out of rounds needs `goals.extend`.                                                                                                                                                               |
| `goals.complete` | mutation     | `evidence` is required (12–4000 characters): the goal is complete and its trigger stops. An agent completes at once only when the goal has no conditions: with a structured `doneWhen` the engine probes it, and when the objective lists its items in prose (`(1)`, `(2)`, … after "Done when") the evidence must cite every one. |
| `goals.block`    | mutation     | `reason` is required. A person blocks at once. An agent's report is recorded, and the goal blocks only once the agent reported in `blockedAfterRounds` (3) **consecutive rounds**; the output says `reports/needed`.                                                                                                               |
| `goals.extend`   | mutation     | `{ rounds: 1–32, justification }`, never past 256 and never changing the objective. An agent may extend only on its last round or once blocked by the round limit; that reopens the goal and starts a round.                                                                                                                       |
| `goals.watch`    | subscription | The thread's goal, then the goal again on each change (the goal row above the composer, `goals.row`).                                                                                                                                                                                                                              |
| `goals.continue` | mutation     | Internal (the goal trigger's action): account the turn that ended, then start the next round or stop.                                                                                                                                                                                                                              |
| `goals.progress` | query        | Internal seam: `{ fingerprint, signals }` of what a round produced; the default reads the round's agent messages. Another plugin adds a diff or a test run with a `finalize`.                                                                                                                                                      |
| `goals.brief`    | query        | Internal: `{ threadId }` → `{ text \| null }`, the `<goals>` block a turn opens with (its open goal, then its delegated threads') or `null` when none is open. `agent-runtimes` prepends it to every CLI turn's prompt.                                                                                                            |
| `goals.sweep`    | mutation     | Internal: fires the trigger of every active goal whose last round is older than `staleAfterMinutes` and whose thread runs no turn, so an idle lead wakes and continues its goal. The plugin runs it on a timer.                                                                                                                    |

```sh
notre goals create <thread> --objective 'Ship the release notes.' --max-rounds 10
notre goals show [thread]            # NOTRE_THREAD_ID inside an agent turn
notre goals list [--thread <id>] [--phase paused]
notre goals pause <id> --reason '…' | resume <id> | complete <id> --evidence '…'
notre goals block <id> --reason '…' | extend <id> --rounds 5 --justification '…' | update <id> --objective '…'
```

## How a goal runs

1. `goals.create` stores the goal and one trigger, `goal-<id>`, with the `goal.turns` source (contributed here) and the
   action `Invoke goals.continue`. Its history (`notre triggers history goal-<id>`) says why each round ran or not.
2. Whenever an agent turn of the thread ends (completed, failed or cancelled), the trigger fires `goals.continue`: a turn
   a CLI runtime ran (`agent.external.<agent>`) counts too, while its session's background work does not.
   1. a turn already counted, a goal not active, or another turn still running: nothing;
   2. a cancelled turn (a person interrupted): **paused** (`cancelled`);
   3. a failed turn whose reason is a guard refusal (a budget): **paused** (`budget`);
   4. the round's output (`goals.progress`) is compared with the previous round's: nothing, or exactly the same text
      and tool calls, is an idle round; `stallRounds` (3) idle rounds in a row: **paused** (`stalled`) and the owner
      gets an inbox notification — unless `stallAdvice` is `decide` and the judge sees progress on that round, which
      defers the pause by exactly one round (the history line says `deferred`, next to the judge's reason);
   5. all `maxRounds` used: **blocked** (`round-limit`), notification with the `notre goals extend` command;
   6. otherwise the next `<goal_round>` prompt (objective, `Round: n/max`, the tool rules) is posted by the trigger and
      `agent.run` starts the turn with the agent and model of the thread's last turn. A refused `agent.run` pauses
      (`budget`); a round joined to a turn already running uses no round.
3. A person's turn in between counts as engagement: it resets the idle counter and still continues the goal.
4. `goals.create`, `goals.resume` and a reopening `goals.extend` start a round through `triggers.fire` on the goal's own
   trigger, so budgets, the trigger's history and its rate limit see it like any other round.
5. A stale active goal (no round for `staleAfterMinutes`, no turn running on its thread) is woken by the plugin's
   `goals.sweep` timer, through the same trigger: an idle lead gets its next round without waiting for a turn that never
   comes. A paused, blocked or completed goal is never swept, and a goal still waiting on its plan fires once and is
   deduped until a round moves its last-round key.

**Restart.** The goal, its counters and the last turn it accounted are rows; the trigger's cursor is durable. The
`goal.turns` source first looks at the thread's newest turn when it starts, so a turn that ended while no supervisor
ran (a one-shot `notre goals create`, a crash) still continues the goal in the next process; the dedup key
(`run:<id>:<state>`) and `goals.continue`'s own bookkeeping make each turn count once.

**Budgets.** `maxCostMicros` creates a `trigger`-scoped budget `goal-<id8>` on the goal's trigger (window `total`), so
every round (started by the trigger) counts against it; only a person can create one (budgets' rule). Any guard that
refuses a round, at `triggers.admit` (observed here), at `agent.run` or inside the turn, pauses the goal with its reason
instead of letting it silently stop. `maxRounds` is the goal's own round budget.

**Agent tools.** The goal tools are exposed, so the default agent finds them in its deferred catalog; the round prompt
tells it to load them with `tools_search { "query": "select:goals.complete,goals.block,goals.extend,goals.get" }` when
they are not loaded (once per thread: loaded tools stay loaded). An agent with its own `tools` lists them.

## Configuration

`plugins.builtin.goals.config` (built-in `goals`, on by default: two tables are migrated at boot, nothing runs until a
goal exists): `defaultMaxRounds` (20), `blockedAfterRounds` (3, DSH `blockedAfterConsecutiveRounds`), `stallRounds` (3,
goal-stall-guard's `stallThreshold`), `roundsPerHour` (120, the trigger's rate limit), `staleAfterMinutes` (120, how long
a goal may take no round before `goals.brief` calls it `stalled` and the sweep wakes it), `stallAdvice` (`off`),
`staleSweep` (true, the timer that wakes a stale goal; off turns it off).

`stallAdvice: 'decide'` asks `decide.ask` — by operation id, so nothing here depends on the decide plugin — whether
meaningful progress occurred, on the round that first reaches the stall threshold and at most once per stall episode (a
resume resets the count). The judge reads only the objective and how many rounds produced nothing new, never the thread,
so the agent that did the work does not grade itself. A `pass` defers the pause by one round, and the next idle round
stalls anyway: the advice moves a stall, never lifts it, and the round limit still wins when the goal is out of rounds.
A failing, abstaining, refused (budget, timeout) or absent judge leaves the stall rule's result untouched. Off by
default because it spends model tokens on every stall.

## Design decisions

1. **The continuation is a trigger, not a loop in the agent.** DSH's goal-round driver lived inside the session; here a
   round is a trigger fire, so it is durable, rate limited, budget-guarded, visible in `triggers.history`, and the
   agent loop knows nothing about goals.
2. **A dedicated source, not the generic `run` source.** The `run` source starts "from now", so a turn ending before the
   supervisor (re)started was lost (triggers Open 3). `goal.turns` catches up from the goal's own bookkeeping.
3. **Consecutive-round block reports.** DSH only refused `blocked` before round 3. Here an agent's report counts once
   per round and only in consecutive rounds, which is what "the same condition persisted 3 rounds" means; a person is
   trusted at once.
4. **Stall = no new output, including repetition.** goal-stall-guard counted empty rounds only; a model that repeats
   itself burns rounds the same way, so an identical fingerprint is idle too. A tool-only round is progress.
5. **Pause, not block, on stall, budget and interrupt**, as goal-stall-guard argued: the goal and its budget are kept
   and a person decides. Blocked is for reported blocks and the round limit.
6. **Persons resume and edit; agents complete, block (by rule), extend (last round) and pause.** DSH's
   `requireDirectHuman` for create is not ported: notrecode's write ops say "runs only when the user asked", and the
   round budget bounds what an over-eager agent can start.
7. **Stall guard, the rest of `@dshfiles/goal-stall-guard` (2026-11-25).** Its `complete_blocked_goal` rule: an agent
   completes (with evidence) its active goal or one stopped only by the round limit, never one a person paused or
   blocked, nor one paused by a stall, a budget or an interrupt (`GoalRules.agentMayComplete`); a person still can. Its
   "do not re-poll" rule, enforced: an agent cannot `goals.extend` while the last round produced nothing new
   (`idleRounds > 0`); a person can. A stall whose last round failed (an empty provider answer retried into a failure)
   names the failure and says to check the model route. Not ported: its two separate tools (here they are the
   existing `goals.complete` / `goals.extend` with these rules) and its session-event listener (the trigger already
   sees every turn end). An objective that writes its done-when list in prose (`(1)`, `(2)`, … after "Done when") makes
   an agent cite every item as `(k)` or `goals.complete` refuses and names the missing ones, while a person still
   completes at once (design decision 7).
8. **Side effects before watchers.** A transition persists, disables or enables the trigger and notifies the inbox,
   then publishes; whoever sees `paused` also finds the notification.

## Tests

`pnpm exec vitest run plugins/goals` — 29 tests on the local runtime with the scripted model, real SQLite:

1. Rounds continue on each turn end until the agent calls `goals_complete` with evidence (round 3); history, round
   prompts posted by the trigger, trigger disabled after.
2. The round limit blocks at 2/2 with an inbox notification naming `notre goals extend`; resume is refused; extend
   reopens one more round.
3. The blocked rule end to end (three consecutive `goals_block` rounds), one report per round, a person blocks at once.
4. Stall: four identical rounds pause the goal (`stalled`) with a notification; the goal’s own agent can resume it and
   another thread’s is refused; a person can, which starts round 5.
5. A paused goal starts no round when a person's turn ends (`triggers.history`), resuming starts one.
6. Restart: round 1 ends in a process without a supervisor; the next process continues and completes it (fails without
   the source's catch-up).
7. `maxCostMicros`: a trigger budget is created, the spent budget's refusal pauses the goal (`budget`); an agent cannot
   create one.
8. A deferred-tools agent loads the goal tools with `tools_search` and completes.
9. Extension rules and the 256 ceiling; `goals.get` on an unknown id or an empty thread.
10. Stall guard: a round-limited goal whose last round repeated the one before refuses an agent's extension, accepts
    its evidence; a goal a person paused refuses an agent's completion and accepts a person's (fails with the two rules
    removed).
11. `rules.test.ts`: idle counting, block-report counting, who may complete, the stall message, the round prompt, the
    render specs, JSON-Schema inputs.
12. `stall-advice.test.ts`: with `stallAdvice: 'decide'`, a judge that sees progress defers the stall by one round (the
    `idle` history line records its reason) and the goal stalls on the round after; a judge whose answer no verdict can
    be read from, and the default `off`, both stall on time and the second asks nobody; a deferred stall at the round
    limit blocks on `round-limit` instead of running another round.
13. `goals.sweep`: an active goal older than `staleAfterMinutes` with no running turn starts its next round; a fresh goal
    and a paused goal are left alone.

Also `apps/cli/test/goals.test.ts` (recorded session), `plugins/goals/test/goals.system.test.ts` (desktop and phone
screenshots `apps/web/artifacts/{desktop,phone}-goal-*.png`) and the TUI screen `thread-goal`.

## Open

1. `goals.watch` is in-process (a `PubSub`): a watcher on another process sees changes after reconnecting only.
2. Rounds need a supervisor (`notre serve`, the REPL, the web server, `notre triggers run`); a one-shot `notre goals create`
   starts round 1 and the next process continues.
3. `goals.progress` reads messages only; a workspace diff or test-run signal is a `finalize` another plugin can add.
4. The TUI status line reloads the goal when the followed run ends or a thread opens, not on every round.
5. A turn started outside the goal while another is active is accounted only once that one ends.
