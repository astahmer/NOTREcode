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
- [x] A parent agent run by Claude Code, Codex or another CLI answers its subagent's question or passes it up: `questions.answerSubagent` and `questions.escalate` refused it because its calls arrive through the MCP server; another thread's agent, the asking subagent and a client outside that turn stay refused ^q7ans3mc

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

## Answers sent together (asks `^m8ernfv1`, `^wgps49q2`, 2026-12-24)

| Slice | What | State |
| ----- | ---- | ----- |
| Q4 | The count in the thread's line falls at the press, and comes back for a refused answer | built |
| Q5 | `DECIDED` `questions.answerMany`: each answer is stored on its own, then each asking thread gets one message (an `agent-loop.answers` part plus the text agents read) and one turn. An answer stays owed on its row (`tell_at`, with its send in `tell_send`) until its call or the message brought it, so a resend or a restart tells it once | built |
| Q6 | The answers drawn as their own component (`plugins/agent-loop/src/ui/answers-record.ts`), the old single answers too, ids never shown; references in [research](../../research/answers-record-2026-12-24.md) | built |
| Q7 | `DECIDED` (orchestrator, 2026-12-25) A page's live read finishes, then reads once more; one shared helper in `packages/web-plugin` replaces the five hand-written copies. (1) The follow-up read waits for the settled signal too (150 ms quiet, at most 2 s), never back to back. (2) An answer for an earlier filter, file or thread is never shown. (3) A read that never answers ends at a time limit, counts as failed and keeps the old value on screen. (4) A hidden tab or closed panel does not read, and reads once when shown. (5) Two panels of one view stay independent. After the last change the newest state shows within one read plus 2 s | open |
| Q8 | A list whose refresh failed keeps its rows under an amber strip with a warning icon: “Couldn’t refresh. This list may be old.”, the reason, and Retry; red when there are no rows. The bell and the Notifications panel share it. Reference: GitHub Primer’s degraded experiences. Visual council 2026-12-25: 7 and 9, then 8 and 9 | built |

- [x] One mark for "the agent was not told yet": `tell_at` with the send beside it replaces `answerDue` (asks `^m8ernfv1`, `^wgps49q2`). Rows a live call heard stay out of the message; only a person's answer given after a Stop starts the turn; answers whose server died are told by the next sweep, once. Proof: `plugins/agent-loop/test/questions-after-stop.test.ts` ^q7vd3mhx state:built owner:agent
- [ ] A parent agent's answer to its subagent's question reaches a subagent whose turn is over, or that asked without waiting: `questions.answerSubagent` stores it and tells nobody (found by reading, in the review of `^q7vd3mhx`; not reproduced). Start with a test that fails: subagent stopped, parent answers, the subagent's thread gets one message. ^v8rk5dwn state:open owner:agent
- [ ] Live reads that every change restarts (found through `^m8ernfv1`): build Q7 in four landings: the helper with the bell and notifications panel (after the bell reconnect change is on main); questions panel and card, process rows, the two account reads; budgets, backlog, Files, plans, reminders, settings; the five hand-written copies and the four endless signals (context column after the sync line) ^h5wn2kcz state:decided owner:agent
- [ ] The slower live reads (agents, models, installation route, subagents card, thread work, usage, a thread's model route) get a signal at most every 2 to 30 s, so only a slower read is cancelled. Move one to the Q7 helper when traces show cancelled reads there ^n4xq7hzt state:open owner:agent
- [ ] Once the question changes are live (asks `^m8ernfv1`, `^wgps49q2`), check them on a scratch instance in a browser with a real form of several questions: the count falls as answers are sent; several answers arrive as one message; after one answer the waiting call rests, seen in the server's own records of `questions` reads ^r8tq4bvy state:open owner:agent
- [ ] The Messages list and the turn rail title an answers message with the text the agent reads ("[answer] Question q_…"), ids included (found through `^m8ernfv1`): give them the record's short lines, question → answer, as the terminals have (`QuestionAnswers.linesFor`). Waits: the question changes land first; starts when they are on main ^vw3kzt7c state:open owner:agent
- [x] Withdrawing one question of a form closes only that one: the others stay open and can be answered, and a waiting call returns once none is open. Proof: `plugins/agent-loop/test/questions-batch.test.ts` ^h7mzq4wd state:built owner:agent

## Resume here

All three slices built on 2026-12-21 (thread `26e64025`); Q3 and Q2 queued, Q1 requeued after folding its browser test into
`apps/web/test/question-card.system.test.ts` (one session per file, G14).
