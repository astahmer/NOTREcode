---
readme: plugins/self-improve/README.md
---

The harness watching itself: records friction (failed and slow calls, rejected approvals, retries, corrections) and session patterns, turns recurring signals into proposals with a proof you can run, and records whether the change helped. On by default, recording only (`notre plugins disable self-improve` turns it off). Model review off by default, and paid for by the plugin's own participant under a daily ceiling when it is on.

## Use cases

1. **Find what keeps going wrong**: `notre improve signals` ranks recurring failures and slow calls; `notre improve patterns` lists reported session patterns such as a wrong landing or a short answer.
2. **Turn friction into a fix**: `improve.review` drafts proposals carrying a before/after proof and their evidence ids; `improve.apply` with confirmation writes one, and refuses a proposal with no proof.
3. **Close the loop**: `improve.verdict` records `helped`/`hurt`/`no-observed-effect`/`confounded`/`rejected` and files the why as a memory note; a `helped` verdict whose key does not fall within `review.watchDays` is demoted to `confounded`.

## Key settings

1. `self-improve.slowMs`: a call slower than this counts as friction.
2. `self-improve.review`: `maxProposals` (3: the rest wait, named in the warnings), `watchDays` (14: the canary window before a `helped` verdict is demoted to `confounded`) and `dailyCeilingMicros` (unset: no automatic retro at all; set, the model half of a review spends up to this many micro-dollars per UTC day, charged to the plugin's own `self-improve:retro` participant and skipped with the reason and the reset time once spent).
