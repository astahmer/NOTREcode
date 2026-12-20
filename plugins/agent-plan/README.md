# @notrecode/agent-plan

An agent's step-by-step plan per thread, readable at a glance: "Step 2 of 3 · Fix the rounding bug · 12s" pinned in the thread header, opening every step with a done / active / pending glyph and how long it took. Ported from [`@dshfiles/agent-plan`](https://github.com/astahmer/dshfiles/tree/main/plugins/%40dshfiles/agent-plan) 0.1.0 (MIT) ([plans/22-dsh-ports.md](../../plans/22-dsh-ports.md) #3).

DSH drew its native `todo_write` tool as a plan card. notrecode had no plan tool, so the write itself is an operation here.

## Operations

| Operation     | Kind     | CLI (generated)                                      | What it does                                                                                                                            |
| ------------- | -------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `todos.write` | mutation | `notre todos write [--thread <id>] --todos '<json>'` | Records the thread's whole plan (≤ 50 steps, `pending` / `in_progress` / `completed`); returns the plan view. Agent tool `todos_write`. |
| `todos.get`   | query    | `notre todos get [--thread <id>]`                    | The current plan: label ("Step 2 of 3", "3 of 3 done", "No plan"), current step, each step's status, start, end and elapsed ms.         |

The thread defaults to the caller's scope (an agent's own thread); otherwise `NoThread` says to pass `--thread`. Recorded output: [apps/cli/artifacts/todos-write.txt](../../apps/cli/artifacts/todos-write.txt), [todos-get.txt](../../apps/cli/artifacts/todos-get.txt).

## UI: the pinned step

A `SlotItem` in `thread.composer.dock` (`contributeUi`, before the goal), source `{ _tag: 'Island', module: '@notrecode/agent-plan/ui/plan' }` ([`src/ui-metadata.ts`](src/ui-metadata.ts)): an Effect UI island the page loads from this package's `./ui/plan` export the first time the dock draws it, so none of it rides the entry chunk. The slot passes `{ threadId }`; `init` runs a `todos.get` Command, and opening the chip runs it again. The chip is a 44 px button with `aria-expanded`; the list is an ordered list with a status label per step for screen readers, and a phone keeps the counter in the pill while the list keeps the steps. It renders nothing while the thread has no plan or the plan is done and closed. Proof: [`apps/web/test/agent-plan-chip.effect.test.ts`](../../apps/web/test/agent-plan-chip.effect.test.ts) and [`apps/web/test/plan-step.system.test.ts`](../../apps/web/test/plan-step.system.test.ts) (screenshots in [`apps/web/artifacts/plan-step/`](../../apps/web/artifacts/plan-step/)).

## UI: the plan card in the transcript

A `SlotItem` at `timeline.card:todos.write` (owner 2026-12-12, `dsh-cards`): DSH's plan card drawn under the plan tool's
own row, so a thread reads the plan where it was written instead of only in a chip. `source: { _tag: 'Island', module:
'@notrecode/agent-plan/ui/plan-card' }`, and the row above it is the card's header — the body has no title, no frame and no
radius, because the part of DSH's `ToolCard` that read as a widget sitting in a conversation was the box.

The body is one row per step: a 14 px status glyph (`StepGlyph`'s check, ring-with-dot and hollow ring as masks), the
step's title, and how long it took on the right (`TextKit.duration`: `12s`, `2m 01s`), with the step in flight in the
foreground and the done ones muted. Done steps use a solid disc whose check is knocked out (DSH's disc, in the muted
foreground); the step in flight keeps the bullseye and a semibold title, and a step nobody started keeps the hollow ring.
A hairline in the strong border colour connects each glyph to the next, so the rows read as one sequence.

The card's own header names the call the way DSH does — "Plan · Step 4 of 4 · Queue green revision and verify landing",
its title truncated to the one line, the count (`3/4`) right-aligned and muted — drawn in the tool row's place: the
tool's generic timeline row is hidden for it (`ToolView.row` is `'hidden'`, the TUI still reads its label), so there is
no band, no frame and no second "Plan" line, and the header is sans.

A plan longer than six steps folds to a six-row window around the step in flight with one "Show all N steps" button
(44 px on a phone); the button reads the plan again when it opens. A step that never started shows no duration rather
than `0ms`. Rows carry `data-status`, `data-current` and an accessible name ("Step 2: Fix it, in progress"), the header
carries `data-plan-header`/`data-plan-count`, and the list is an ordered list labelled "Plan steps". At 390 px a row is a
three-column grid (glyph, title, fixed 52 px time column, no line break in a time) with the glyph on the first title line
and the time baseline-aligned to that same first line when the title wraps; the header's `3/4` stays in its right column.

The card draws the plan **this call wrote**, decoded from the call's own result: the timeline passes a card the call it sits
under (`timeline.card` items get `input`, `output` and `isError`, like a row's body), so a thread that rewrote its plan shows
each write's plan where it happened instead of the latest one repeated under every row. A call with no result yet falls
back to `todos.get` once at mount, and an expand reads it again; it never polls. Two instances are two threads, so one
never shows the other's plan; a thread with no plan draws nothing, and a failed read keeps its seat as a quiet retry that
says why. Proof: [`test/plan-card-rows.test.ts`](test/plan-card-rows.test.ts) pins the rendering model
(the plan → rows, the fold, the empty plan),
[`test/plan-card.effect.test.ts`](test/plan-card.effect.test.ts) draws the island, and
[`test/plan-card.system.test.ts`](test/plan-card.system.test.ts) captures it in the real
transcript at 1280 and 390 px (screenshots in [`artifacts/`](artifacts/)).

## Configuration (`plugins.builtin.agent-plan.config`)

The DSH settings `dshfiles-agent-plan` that still have a target:

| Key            | Default | Meaning                                               |
| -------------- | ------- | ----------------------------------------------------- |
| `stepTiming`   | `true`  | Report how long each step took.                       |
| `pinnedStep`   | `true`  | Contribute the pinned step to the thread header.      |
| `progressChip` | `false` | The plan's "3/7 done" at the start of the top bar.    |
| `historyLimit` | `200`   | Newest writes a plan's timing can reach back through. |

On by default since 2026-11-25, like the todo tool of Claude Code and Codex (`notre plugins disable agent-plan` turns it off): it adds a tool every agent sees and a table. Boot cost with self-improve, both on against both off: +0.8 % instructions on a runtime boot, none on `notre --version` or `notre ops` ([self-improve README](../self-improve/README.md#built-in-on-by-default)).

## Design decisions and deltas from upstream

1. **Progress logic ported verbatim** (`src/progress.ts` from `src/plan-progress.ts`): step N of M, timing from the first write showing a step in progress and the first showing it done, a step that jumped to done timed from the write before, and the plan **lineage** (a plan rewritten across turns keeps its timing; a restarted or unrelated plan starts fresh). The untrusted-argument parser is gone: the operation's Schema decodes the list at the boundary.
2. **Writes are rows** (`agent_plan_writes`), not folded session events: notrecode has no `todo/write` event, and a read takes only the newest `historyLimit` writes.
3. **Times come from the Effect `Clock`**, so tests drive them with `TestClock`; absent times are `null` (JSON) rather than `undefined`.
4. **Not ported** (each needs a seam the web shell owns or a contract that does not exist yet): the live activity strip, the failure card's Retry / Ask to fix (composer contract), and the compaction meter (`agent.context` already reports `window.compactAt`). DSH located a call's write by its time; the card here reads the call's own result instead, which needs no anchor.

## Tests

`pnpm exec vitest run --project unit plugins/agent-plan` (17): the three ported progress tests; write/get with thread from scope, timing from `TestClock`, threads kept apart, restart, `stepTiming: false`; boundary refusals (empty step, 51 steps) through `invokeEncoded`; tool-schema shape; the module loaded through the real docklayout registry and `ui.module`: contributed to `thread.composer.dock`, `init`'s Command reads `todos.get` and fills the State, opening reloads, a foreign message is refused, a lost connection becomes a `Failed` message with a recovery step. Mutation check: with the lineage dropped from `progress` (`timing ? [] : []`), the timing test fails.

## Provenance

`src/progress.ts` ports `src/plan-progress.ts`; `src/ui/plan.ts` reimplements `src/plan-pin.tsx` and `src/plan-steps.tsx` (React) as an Effect UI island; `src/ui/plan-card.ts` reimplements `src/plan-card.tsx` and its `StepTrail` (`@dshfiles/plugin-ui` `components/motion/{step-trail,step-glyph}.tsx`) as the transcript card, flat rows instead of the nested `ToolCard`; `src/contracts.ts` carries the plan shapes. MIT, `@dshfiles/agent-plan` 0.1.0, astahmer/dshfiles. Upstream registers no tools, so its compat import (`dsh-agent-plan`) is an empty plugin and cannot clash.
