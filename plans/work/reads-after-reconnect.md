---
work: plan
id: rdaftrcn
workstream: rcjhw814
short: Reconnect
audience: internal
---

# Every view reads again after a reconnect

> Status (2026-12-25): **DECIDED** by the orchestrator (mail 3206c54b), from ask n31anv3z. The bell is done
> (`fix(inbox): the bell counts what arrived while the page was cut off`), and so is the shared feed (first commit).

A watch that only signals "something changed" replays nothing. A view that follows one and does not read again once the
connection is back shows an old value until the next change or a reload. Found with the bell's number, proven there by a
browser test; the rest of this list comes from reading the code (2026-12-25), not from a test.

## The list

| After a cut                                              | Views                                                                                                                                                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Stays old                                                | Settings page, settings search, the page's own `web.*` settings, Agents, Models, the model choice (open thread and page), the account chips' settings, the backlog board, Files (open file and folders) |
| Stays old if the last open question was answered meanwhile | the question form in a thread, the Questions panel                                                                                                                                                      |
| Stays old if the view had received no event yet          | budget chip, Budgets, Usage, subagent rows, a turn's progress in the thread list; in the terminal, agent progress                                                                                        |
| Misses inbox changes only                                | branch map                                                                                                                                                                                             |
| Corrects itself by timer                                 | running work (15 s); context cards, thread line, work banner (30 s)                                                                                                                                    |

## What gets built

One shared "something changed, read again" feed in `packages/web-plugin` with the reconnect inside it, so a view cannot
forget it. `changeEvents`, `queryAnswers`, the bell's feed, the account changes, the process rows and the thread's
background jobs move onto it.

- [x] First commit: the shared feed signals a reconnect itself, and waits for a view behind a tab to be shown. Agents, Models, the model choice and the account chips are on it. The `signal-watches` tree rule fails for an unmarked watch and for a view following an "only signals" one directly; the 19 files left are a list that may only get shorter. The "no event yet" group is not free, so it moves to the second commit (ask n31anv3z) ^rcnfeed1
- [x] Second commit: settings page and search, `web.*` settings, backlog, Files, budget chip, Budgets, Usage, subagent rows, turn progress, running work, thread line and work banner are on the shared feed; an edited setting and typed text survive the new read (ask n31anv3z) ^rcnvws2k
- [x] Third commit: the last files of the rule's list. The question form, the Questions panel, the bell feed, the process rows, the thread view's header and the context cards follow the shared feed, so the list is gone and a new direct follow fails at once. A half-answered form survives the new read (`plugins/agent-loop/test/question-live-reads.effect.test.ts`); a hidden tab reads the cards once on return (`apps/web/test/context-cards-live.effect.test.ts`; ask n31anv3z) ^rcnqst3d
- [ ] Terminal: agent progress of a thread that had sent no event yet is right after a reconnect. `agent.events` resumes only from an event it delivered and nothing tells a watcher where the log stood when it subscribed; that start position is a contract change for every resumable watch, so it waits for its own decision. Until then only the live text and tool calls of the step running at the cut are missing; finished messages arrive (read in the code, not tested; ask n31anv3z) ^rcnterm3
- [x] Eleven live watches went deaf when a settings change replaced the plugins: goals, landing queue, comments, accounts, budgets, keepAwake, participants, backlog, watchtower, agents.mail, installation. All eleven failed one shared test first (`plugins/plugin-manager/test/watches-after-swap.test.ts`); each now starts over, and views read again where a watch sends no first value. The `followed-watches` tree rule makes a new watch choose ^gnrdeaf7
- [ ] 31 older subscriptions do not say what a replacement of the plugins does to them, so some may still go deaf (not checked). `triggers.watch` and `annotations.watch` are in the shared test and restart (2026-12-31): both were still heard after a swap, since their changes outlive the plugins, and both open with where things stand. They are the `leftToDecide` list in `tooling/tree-rules/rules/followed-watches.ts`, which may only get shorter. Not urgent: the known ones are repaired. Starts when a view shows an old value after a settings change, or as spare work: add each to the shared test, then choose ^gnrdecd4

## Conditions

1. Only what is on screen reads after a reconnect. A view in a hidden tab is marked old and reads when it is shown.
2. An open draft, an edited setting not yet saved, a half-answered question form and the scroll position survive the new
   read: one test for the settings page and one for the question form.
3. The reads wait the same 150 ms and leave together in the joined call (`5309240f6193`). The branch map and the work
   banner keep their slower pace. The messages after a reconnect are counted before and after, with one thread and with
   several tabs open; a clear rise goes to the orchestrator before landing.

## Order

The bell commit first. Both commits start from main once the restart fix and the bell are on it.
- [x] The reads after a reconnect leave once the open threads have their messages again, or 2 s later. On the live server a settings read took up to 785 ms and the agent list up to 100 ms after pages connected (traces, 2026-12-25), so they no longer stand beside the text ^rcnwa2t1
- [ ] Two subagent reads (`delegation.running`, `delegation.threadSubagents`) leave twice after a reconnect: the message list asks once, the lost connection once. Joining them would delay every normal update by 150 ms, and a test wants the first read at once. Starts again if traces show either over 50 ms after a restart ^rcndbw2x
- [x] A setting written just after a view's first read stayed unseen until the next change (2 of 14 phone openings): on a busy page the view started to listen 200 to 300 ms after its read had left. A view now listens in the same step, before its read leaves, and follows settings on the stream the page already has, so no wait in the line and one request less for each view (`packages/runtime-contracts/test/heard.test.ts`, `packages/web-plugin/test/waiting-line.test.ts`) ^rcnstw4k
- [ ] A smaller gap is left for the other watches (runs, accounts, plans) while a page opens: they are asked right after the reads of their step and may wait for one of the line's twelve places. Read in the code, not seen on a page. Likely repair: a view's watch leaves with its read; that puts more than twelve calls out at once, so measure the first load before. Starts when a view misses a change right after opening ^rcnwt9hm

## A read that keeps failing

**DECIDED** by the orchestrator (mail 81561a1b), from ask 2y70y95w. `LiveRead` tries again after 2 s, 4 s… up to 1 minute,
each try with twice the time, and tells nobody for 30 s. Views that read the same thing share one `LiveTrouble`, so one of
them draws one `staleLine` for all. References: Gmail's "Trying to connect… Try now", Slack's one connection line.

- [x] In a thread: subagents (footers, row above the composer, card), automations and processes; a list with no rows says nothing (`plugins/delegation/test/turn-subagents-page-reads.effect.test.ts`, ask 2y70y95w) ^rcnqz7t2
- [ ] Outside a thread: settings, Files, the board, Budgets, Plans and the branch map retry the same way but still say a lasting failure in their own red words. Each needs its line placed by hand; starts again when one of them is reported or next changed ^rcnqz8t3
- [x] A Retry pressed right after a view gave up on a read joined that lost read, which the connection keeps for 2 s, so it waited again for nothing (seen on the context cards). Every `LiveRead` try now reads where reads let go (`ReadsLetGo` in `@notrecode/transport/client`), so a given-up try ends on the server at once (`packages/transport/test/client-coalesce.test.ts`, `packages/web-plugin/test/live-read.effect.test.ts`) ^rcnrt6y4
- [ ] A page of turns that itself holds a CLI subagent still reads that transcript on every look (300 subagents, 10,000 messages: 187 ms again, against 34 ms without one). Put off on 2026-12-26 because newer turns no longer pay for it (ask 2y70y95w); starts when such a page is reported slow or a trace names `delegation.pageTurnChildren` ^cksbp4rd
