# @notrecode/best-of

Best-of-N: one task, N attempts. Each attempt gets its own thread and its own JJ workspace branched from the same
base, runs its own agent turn, and leaves evidence — a diffstat, a check verdict, its cost and tokens. The harness
ranks the attempts on that evidence and names one; a person decides. Nothing here merges, lands or deletes on its own.

Off by default (`plugins.builtin.best-of.enabled`): a batch spends N model turns and N workspaces on one task.

## Operations

1. `bestof.start` — fan one task out to N attempts (bounded by `maxCandidates`, default 4, hard cap 8), each in its
   own workspace off one base, staggered so each next attempt starts once the previous one's first model response arrived
   and the provider has cached the prefix they share (bounded at 3 s; the one start loop lives in `@notrecode/fanout`).
   One open batch per coordinator thread.
2. `bestof.compare` — every attempt side by side: diffstat, `checks.done` verdict, `usage.report` cost and tokens,
   run state; plus a deterministic ranking with the evidence behind each step and a `recommended` index. Read-only.
3. `bestof.cancel` — cancels every attempt's run and records the cancellation, so nothing it started keeps going.
4. `bestof.discard` — removes the workspaces a batch keeps nothing from, through `workspaces.remove` **without**
   `force`: a workspace still holding an unkept change is refused, per attempt, with the plugin's own recovery.
   `force: true` is the explicit opt-out. Threads and runs stay as evidence.
5. `bestof.get` / `bestof.list` — one batch, or a thread's batches. Read-only.

The same operations are an agent tool, an MCP tool, `notre best-of …` (`start`, `list`, `show`, `compare`, `cancel`,
`discard`) and a web palette action, from one `exposeTools` declaration.

## Settings

1. `maxCandidates` (default 4, max 8): attempts one batch may start.
2. `maxOpenPerThread` (default 1): open batches one coordinator thread may have.
3. `stagger` (`{ enabled, maxWaitMs }`, on by default, bounded at 3 s): each next attempt starts once the previous one's
   first model response arrived, so the provider has cached the prefix they share. The start loop is `@notrecode/fanout`'s,
   the same one `swarm.start` calls.
4. `maxPatchBytes` (default 60000): how much of each attempt's patch the comparison reads.

## What it does not do

It never lands or merges an attempt: the person picks one, then `landing.enqueue` lands it through the queue.
A ranking is evidence, not a decision.

It does not keep turns alive on its own. `agent.run` drives each attempt in the process that started it, so run the
batch where that process outlives the fan-out: an agent turn, `notre serve`, or a served runtime through `--remote`.
A one-shot `notre best-of start` exits as soon as the candidates are created, and the turns it started stop with it;
`bestof.compare` then shows those attempts as `unknown` rather than inventing evidence.
