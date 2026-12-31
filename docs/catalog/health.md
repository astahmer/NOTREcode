---
readme: plugins/health/README.md
recordings: plugins/health/artifacts/health-list.txt
---

Background failures that would otherwise only be logged (a trigger that cannot run, a sync that fails), each with a recovery hint; repeated ones reach the inbox.

## Use cases

1. **Notice a broken background command**: `notre health list` shows what failed while nobody was looking and what to change.
2. **Silence what you already know**: `health.dismiss` clears an entry; it comes back only if the failure happens again.
3. **Hear about a dead trigger before morning**: a nightly trigger whose project folder moved fails on every tick; after `health.notifyAfter` repeats it reaches the inbox with the fix instead of failing silently.

## Key settings

1. `health.notifyAfter`: how many repeats of the same failure before it is raised to the inbox.
