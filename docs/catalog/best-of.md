---
readme: plugins/best-of/README.md
---

One task, N attempts: each attempt gets its own thread and its own JJ workspace branched from the same base, runs its own agent turn, and leaves evidence — a diffstat, a check verdict, its cost and tokens. `bestof.compare` shows the attempts side by side and ranks them with the evidence behind each step; a person picks one. Nothing is merged, landed or deleted by the harness on its own.

## Use cases

1. **Two models, one task**: `notre best-of start --task "Fix the flaky parser test" --candidates '{"label":"fast","model":"…"},{"label":"careful","model":"…"}'` runs both attempts in their own workspaces off one base, so the changes are comparable.
2. **Decide with evidence, not vibes**: `notre best-of compare <batch>` prints each attempt's files changed, its `checks.done` verdict and its recorded cost and tokens, then the ranking and why.
3. **Keep one, drop the rest safely**: `notre best-of discard <batch> --keep 0 --confirm` removes the other attempts' workspaces, and refuses any workspace still holding a change nothing else keeps.
4. **Stop a fan-out**: `notre best-of cancel <batch>` cancels every attempt's run and records the cancellation; the threads, runs and evidence stay readable.

## Key settings

1. `best-of.maxCandidates`: attempts one batch may start. Default 4, never more than 8.
2. `best-of.maxOpenPerThread`: open batches one coordinator thread may have at once. Default 1.
3. `best-of.stagger`: how the attempts are spaced: each next one starts once the previous one's first model response arrived, so the provider has cached the prefix they share. On by default, bounded at 3 s.
4. `best-of.maxPatchBytes`: how much of each attempt's patch the comparison reads. Default 60000.
