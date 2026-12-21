# Goals that bind on CLI-runtime threads

Owner, 2026-12-20: "how come u didnt respect the goals.. again.. these almost seem useless". Three active goals sat at
round 0/30, 0/30 and 1/60 for 16–28 hours while their threads ran 61–203 turns each.

## Diagnosis (live DB, `mode=ro`, 2026-12-20 ~16:40)

1. The goals live on the three lead threads the orchestrator `ae2be877` delegated (`delegations.parent_thread`):
   `a668fabc` (composition, round 1/60), `b6b03aff` (landing, 0/30), `c73cb484` (web sync, 0/30). The Goals panel is
   `goals.list` over every thread, so it shows them from any thread.
2. **Rounds never advance.** A round is `goals.continue`, fired by the goal's `goal.turns` trigger when one of the
   thread's turns ends. The source keeps only runs of kind `agent.turn` (`plugins/goals/src/source.ts`, live filter
   and the catch-up `runsList({ kind: 'agent.turn' })`); `activeTurn` in `plugin.ts` filters the same way. Every turn
   on those threads is `agent.external.claude-code` (346 since the goals were created). `trigger_fires`: zero fires for
   `goal-2ac19a20` and `goal-d88a9397`, one for `goal-ce909f2a` — the `start` at creation (round 1 → the turn that
   created it, `3f0a83a6`), nothing after.
3. **So nothing else runs either.** The done-when probe, the stall rule, the round-limit block and the `<goal_round>`
   prompt all live in `goals.continue`; none of them ran.
4. **The goal never reaches the CLI's prompt.** Goals reach an agent only through a posted `<goal_round>` message
   (the native loop also force-loads `goals_complete/goals_block`, `agent-loop/src/goal-tools.ts`, which a CLI never
   gets). No round posted, so the leads and the orchestrator never saw the goals after creation.
5. **Free-text "Done when" is checked by nobody.** Two of the three goals write their done-when list in the
   objective (`done_when` column empty); `goals.complete` accepts an agent's evidence on such a goal without looking
   at the list (`plugin.ts`, the `doneWhen === undefined` branch).

## Fix, in slices

### S1 — a CLI turn is a goal turn (the root cause)

1. One predicate, local to goals: a turn is `agent.turn` or `agent.external.<id>` but not `…background` (the same
   rule as `threads/src/thread-sections.ts`).
2. `goal.turns` live filter and catch-up (list the thread's newest runs without a kind filter, take the newest turn),
   and `activeTurn`, use it.
3. Red test (`plugins/goals/test/external-turns.test.ts`): a goal created with `start: false`; a run of kind
   `agent.external.test` on its thread starts and completes through `runs.*`; the goal reaches round 1 with a `round`
   event. A running external turn makes `goals.continue` wait. Fails on `main` (round stays 0).

Effect once deployed: the catch-up fires each live goal on its thread's newest ended turn, so all three resume.

S1b, owner 2026-12-20: **only a turn the goal started consumes a round.** Every turn end (mail, wake, sweep, a
person's, the goal's) still refreshes the goal: done-when probe, idle reset, staleness. A lead never reaches the round
limit because it is busy. Today `goals.continue` counts a round as soon as `agent.run` answers, even when it answers
with a turn that was already running (`ce909f2a` round 1 was the turn that created the goal). The rule: a round is
used only when `agent.run` started a new run for the round (`createdAt` at or after the round prompt); a joined turn
leaves `rounds` unchanged and is journaled as joined. Test: a goal whose round joins a running turn keeps `rounds`,
and a burst of non-goal turn ends never moves `rounds` past the goal-started ones.

### S2 — every CLI turn opens with its goals

1. `goals.brief { threadId } → { text | null }` (internal query): the thread's open goal and the open goals of the
   threads it delegated to (`agent.children`, called by id, optional). Per goal: objective, `round n/max`, the time
   since its last round, the done-when residual of the last probe, and `stalled` when no round ran for
   `staleAfterMinutes` (default 120). A pure rule decides staleness.
2. `agent-runtimes` prepends the brief to an external turn's prompt (by operation id, as `agent-loop` reads
   `goals.get`; a failing read leaves the prompt as is). Wakes, mails and sweeps all become turns, so all carry it.
3. Red tests: the rule (stale at 2h, not at 1h59) and a fake-CLI turn whose prompt holds the brief.

### S3 — a free-text done-when list must be ticked

1. Pure parser: the numbered items `(1)…(n)` after "Done when" in an objective.
2. An agent's `goals.complete` on a goal with such a list and no structured `doneWhen` is refused unless the evidence
   names every item (`(k)`); the refusal lists the missing ones. A person still completes at once.
3. The S2 brief prints the item count. Red tests: the parser, and a refused then accepted completion.

## Status against `main` (2026-12-21, `main` = `f680f472`)

| Slice | Revision on `l-goals-bind`                                  | On `main` | Proof                                                                                   |
| ----- | ----------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------- |
| S1    | `fix(goals): count a CLI runtime's turns as goal turns`     | ✓ (main's own fix: turn kinds from the run-kind registry) | `external-turns.test.ts`, queued with this line            |
| S1b   | `fix(goals): only a turn the goal started uses a round`     | queued    | `external-turns.test.ts` joined-turn case, `rules.test.ts` `roundUsed`                  |
| S2    | `feat(goals): open every CLI-runtime turn with the thread's goals` | queued    | `brief.test.ts`, `external.system.test.ts` "a claude-code turn opens with the thread's goals" |
| S3    | `feat(goals): an agent cites every done-when item before it completes a goal` | queued    | `rules.test.ts` parser cases, `goals.test.ts` refused-then-accepted completion          |
| S3.3  | `feat(goals): the brief counts the done-when items to cite` | queued    | `rules.test.ts` "counts the own goal's done-when items", red then green on the fleet    |

Two `external.system.test.ts` cases time out at 20 s with and without S2 (a baseline, not this line). The goal row UI
(`41aec47d`) landed on `main` with megaland pass 2, outside this line.

## Not now

1. Structured done-when (checks, guards, judge) already exists; converting free text into it is a later step.
2. A staleness sweep outside the agent loop that wakes an idle lead (both megacook seats proposed it): the S2 brief
   reaches the coordinator on its own turns, which covers it for now.
3. Counting only rounds that produced an artifact (seat B) and "goal-blind turn" metrics (seat A).

## Megacook round 1 (`.tmp/megacook/2026-12-20/`)

Seats: Copilot (seat A), Vibe DeepSeek Flash (seat B); Astra unavailable to child routing. Both named Kubernetes
controllers and Temporal; seat A added Linear project updates and SLO burn budgets, seat B GitHub required checks and
OKR check-ins. Both converge on S2 (inject the goal block in code on every turn, whatever woke it), S1/S1b (the harness
counts rounds, not the agent) and S3 (no close while a condition lacks evidence).
