---
readme: plugins/codex-resets/README.md
---

Announced Codex resets beside your weekly quota, read from the unofficial tracker at codex-resets.com. No account detail leaves the machine, and whether your plan is covered stays unknown until your account reports it. Off by default.

## Use cases

1. **See that a reset is coming**: a Codex account in AI accounts shows the announced time under its weekly quota, with a link to the tracker.
2. **Use what is left before it is refilled**: switch on "Use fully before an announced reset" for one account, and its own maximum steps aside in the last hours before an announced regular reset.
3. **Start something when an announcement changes**: a trigger on `codex-resets.changed` runs when a reset is announced, moved or its time has passed.
4. **Let saved resets be used by themselves**: turn on `savedResets`, then "Use saved resets automatically" on one account, and a saved reset is used when the week is used up or shortly before it expires.

## Key settings

1. `codex-resets.windowHours`: how many hours before the announced time an account may use what is left (12 by default).
2. `codex-resets.pollMinutes`: minutes between two requests to the tracker (30 by default, and never fewer).
