# Council: deterministic guards (2026-12-21)

Question: is the reconciler (a triggers `condition` source + `ForEach`/`Decide` steps + `delegation.fill`, with
`Condition` extracted into guards) the right primitive for the sweep's standing orders, and in what order?
Plan: [plans/work/deterministic-guards.md](../plans/work/deterministic-guards.md). Round:
[deterministic-guards-council-2026-12-21/](deterministic-guards-council-2026-12-21/) (`prompt.md`, `*.out`, `round.json`).

| Seat  | Model                    | Score |
| ----- | ------------------------ | ----- |
| opus  | claude-opus-5-5          | 7/10  |
| astra | gpt-6.3-astra            | 8/10  |
| flash | deepseek-v4.1-flash-free | 8/10  |

Median 8. `node --run council:check` → decision, 3 seats.

## Answers

1. Q1, triggers additions vs a new plugin: triggers, unanimous. A new plugin would duplicate dedup, rate limit and
   history. Tag reconcilers `kind: reconciler` for listing.
2. Q2, `delegation.fill` vs template arithmetic: `fill`, unanimous. astra: serialized claims do not serialize
   capacity. Two fills that each see 8 active turns both start 4. `fill` must reserve capacity atomically and recheck
   load at admission.
3. Q3, where the judge sits: never inside the condition. flash: it would break the S0 replay. R2 runs on clauses by
   default. `Decide` is an optional veto step. astra wants it on, with per-run stability and revalidation of the exact
   run before interrupting.
4. Q4, where `Condition` lives: extract it into guards, unanimous. `Judge` reaches `decide` through the operation
   registry, not an import, to avoid a guards ↔ decide cycle.
5. Q5, biggest risk: the capacity read and the ready queue, not the primitive.
   1. Counting `waiting` turns as active over-counts turns parked on a wake or a human question.
   2. An empty ready queue would also have left the band empty overnight.
   3. Ship R1 first, on a plain `timer` driving `fill`.

## Decision

Adopt the reconciler, amended (plan §6 lists the changes). The new order puts the overnight fix first:

1. S0.
2. `maxRunningTurns: 20`.
3. S4.
4. R1 on a timer.

The primitive (S1/S2/S3/S5/S6) follows once R1 has held the band through repeated deficits. Open: pull S9 forward if
S0 shows the ready queue was empty overnight.
