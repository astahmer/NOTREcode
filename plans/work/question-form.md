---
work: plan
id: wsqfrma1
workstream: rcjhw814
short: Qform
audience: internal
---
# Question form: one inline batch card, synced surfaces, partial answers

- [ ] Answer every question of a batch inline in the thread with its options visible, never open a side panel from Answer, and keep the thread card, the Questions panel and the inbox in sync the moment one of them answers ^tf0vy60v state:open owner:agent
- [ ] A partly answered question batch must hand the given answers to the agent: when one of three was answered and the rest were withdrawn, the agent said no answers came back and used its own defaults ^as505ds9 state:open owner:agent

Owner asks `^tf0vy60v` and `^as505ds9` (2026-12-21, thread `dc75809d`): a batch of three questions drew a status box plus a
second card with only question 1 and no options; Answer opened the Questions side panel; answering in the panel updated the
status box but the card kept showing question 1 with Answer and Skip; after a message, the other two were withdrawn and the
agent said "No answers came back" although question 1 was answered.

Plan first, then build, in this order: partial answers, then sync across surfaces, then the inline batch card. One revision
per slice, failing test first. Reuse `plugins/agent-loop/src/ui/question-card.ts` and the existing tokens.

## Slices

| Slice | What | Fails first | State |
| ----- | ---- | ----------- | ----- |
| Q3 | A partly answered batch hands the given answers to the agent: `questions.ask` outcome and the CLI runtime's answer map list each question with its answer or `withdrawn` (the run's cancellation path stops returning a blank answer list) | `plugins/agent-loop/test/questions-batch.test.ts` (1-of-3: first answered, rest withdrawn, outcome lists each with its answer or `withdrawn`), `plugins/agent-runtimes/test/protocols.test.ts` (a withdrawn CLI answer renders `withdrawn`), `plugins/agent-runtimes/test/codex-app-server.test.ts` (1-of-3 answered then withdrawn keeps the given answer and names the rest `withdrawn`) | queued 2944 |
| Q2 | Thread card, Questions panel and inbox show the same state the moment any of them answers: the inbox's answer goes through the same optimistic overlay, the panel follows `questions.watch`, and the run card stops lagging | `plugins/agent-loop/test/answer-overlay.test.ts` (answering from the inbox settles the board/pending/batch at once; the panel redraws on a question write it did not make) | queued 2948 |
| Q1 | One inline card in the thread for the whole batch: every question's choices and own-answer field on one card, no pager, the CLI run card says how many questions wait and offers Skip all (never a side panel from Answer), keyboard and phone usable; mock-up shown to the owner before final styling | `plugins/agent-loop/test/question-card.effect.test.ts` (a 3-question batch renders all three prompts, their choices and own-answer fields at once, and a run-card batch answers inline), `plugins/runs/test/run-control.effect.test.ts` (a batch shows the count and Skip all; a single question keeps Skip), `apps/web/test/question-card.system.test.ts` (real browser: batch of 3 at desktop and 390 px, and a single CLI question) | queued |

## Resume here

All three slices built on 2026-12-21 (thread `26e64025`); Q3 and Q2 queued, Q1 requeued after folding its browser test into
`apps/web/test/question-card.system.test.ts` (one session per file, G14).
