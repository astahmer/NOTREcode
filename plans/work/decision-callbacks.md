---
work: plan
id: dcsn7w3r
workstream: rcjhw814
short: Callbacks
audience: internal
---

# Decision callbacks, December 27

## Replay

40 observations per caller. The supplied inventory has 16 callers, 1 active. No settings changed.
These are agreements with indirect labels. Independent outcome judgments remain open. No case text is stored here.

Each replay used a fresh ephemeral Codex process on low reasoning with the caller’s question and criteria.
Mail was reduced to a fixed vocabulary, and logs to failure classes and counts. This removes context.
Milliseconds are medians, including process startup for Codex. Tokens are mean input, cached subset and output.
The constant yes baseline has no model or measured runtime. Harm is a subset of misses.

| Caller | Positive | Method | Match | Miss | Harm | ms | In | Cached | Out |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| handback | 40 | Rule | 26 | 14 | 0 | 0.0221 | 0 | 0 | 0 |
| handback | 40 | Codex | 1 | 39 | 0 | 5210.0000 | 23118 | 12006 | 37 |
| handback | 40 | Yes | 40 | 0 | 0 | 0.0000 | 0 | 0 | 0 |
| stale-question | 0 | Rule | 19 | 21 | 21 | 0.0215 | 0 | 0 | 0 |
| stale-question | 0 | Codex | 40 | 0 | 0 | 5334.5000 | 23045 | 11440 | 36 |
| stale-question | 0 | Yes | 0 | 40 | 40 | 0.0000 | 0 | 0 | 0 |
| wake | 39 | Rule | 30 | 10 | 10 | 0.0262 | 0 | 0 | 0 |
| wake | 39 | Codex | 39 | 1 | 0 | 4743.0000 | 23027 | 11587 | 11 |
| wake | 39 | Yes | 39 | 1 | 0 | 0.0000 | 0 | 0 | 0 |
| refusal | 10 | Rule | 16 | 24 | 3 | 0.0193 | 0 | 0 | 0 |
| refusal | 10 | Codex | 30 | 10 | 10 | 5705.0000 | 23020 | 12006 | 49 |
| refusal | 10 | Yes | 10 | 30 | 0 | 0.0000 | 0 | 0 | 0 |

## What the outcomes support

- **Handback — neither.** A follow-up acknowledging the result counted as completion. The sample contains no confirmed handbacks. The rule looked for completion words. Harm means accepting unfinished work, which this sample cannot measure.
- **Stale question — neither.** A later recorded answer counted as still needing a person. Intermediate mail omitted the rest of the thread. The rule looked for resolution words. Harm means closing a still-needed question. Always keeping it open also matches all 40.
- **Wake — rule.** Keep waking by default. Request words plus a reply within an hour counted as needing a wake. Read status updates without replies supplied the other label. Selection used some of the same words as the rule. Harm means delaying a needed reply. The effect of withholding a wake is unknown.
- **Refusal — neither.** Repeating the same failing gate on a later attempt of the same line counted as related. The rule used the new-red count. A fix before retry can change the outcome and a baseline can recur. Harm means clearing a change that caused the failure. No causal inference follows from these labels.

## Remaining work

- [ ] Regrade the four sets with independent outcomes when approved evidence includes final subagent reports, subsequent thread messages, wake necessity and matching baseline runs. Include both outcomes for every caller before judging benefit. ^cb7ms9ya
- [x] For cyekjhpk, link each judged memory archive to its later human review. Eve 7d8d90239ef16619 failed before the link. b0bbcee85bddd3c7 passed 11 tests, including 3 judge answers, 2 human reviews and 1 override. ^dc7h3r8p
- [ ] Extend the link beyond memory cleanup for cyekjhpk when a caller has an explicit human choice tied to one answer. A retry or a later message alone leaves the outcome unknown. On December 31 only approvals/risk has one: a person approves or rejects the call the advisor described. The guard cannot see that answer: the call parks in agent-loop or a run, and runs.approve, runs.reject and runs.decideMany decide it by the request digest. The link needs that digest carried from the park to the guard's review. The approved call no longer asks the judge a second time, so it counts once. ^h7jk3m2s
- [x] For cyekjhpk, count self-improve’s separate signal call without changing its prompt. callers.test.ts and signal-advice-wired.test.ts verify counts, reported cost and unreadable verdicts. ^ds5br8mq
- [ ] For cyekjhpk, review the usage drawing for the existing Decisions panel before building the view. ^vw3d8q7b
- [ ] For 4frjdxrm, check the intended scope with the owner before extending the existing quiet-hours urgency decision to notification inclusion. ^nt4b7m3s
- [ ] Handover open for cyekjhpk. Run the deferred static checks (typecheck, lint, unused exports) in the coordinated fleet pass. Done on December 31 on f1760e239fe8: `node --run regen -- --check` reported every generated file current, decide.stats included, and plugins/decide/test passed 54 tests, callers.test.ts among them. ^hd7r3bm2
