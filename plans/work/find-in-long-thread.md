---
work: plan
id: fndpan7k
workstream: rcjhw814
short: Findthread
audience: internal
---

# Finding back what was said earlier in a long thread

Owner ask `bs548vza` (2026-12-24): "should we summarize stuff or give the 1st line of each message or have key moments or nudge the agent to
search the history or w/e? megacook this". Verdict (three research steps and a council, the orchestrator approved the build, the owner may veto): keep the
summary for carrying on, and tell the agent in one plain line how to search the thread. No first lines, no key moments. The decision is in
[09-decisions](../09-decisions.md).

Measured with 40 questions about facts from random places in 5 past threads: summary alone 7 right, key moments 2, first lines 17, a search in
messages 25, a search in messages and tool output 38, the same with a strong order to search first 37. The built message search: 29 (21 of 25
message questions, 8 of 15 tool output questions), one run on a scratch copy of those threads.

- [ ] `threads.search` searches one thread and answers message ids; the line under our own summary and in the block of a restarted agent says how, and that tool output is not searched. Close when it is on main (from bs548vza) ^fndmsg2k
- [ ] A search result over all threads opens at the message found: the hit needs that message's id, the jump exists (`timeline.message.reveal`) (from bs548vza) ^fndjmp3w
- [ ] Do agents notice by themselves that the summary left something out? Count one-thread searches after a summary, then tasks where an earlier rule matters and nobody mentions it. Comes before any stronger wording of the line (from bs548vza) ^fndntc4x
- [ ] Tool output in the search: not decided. All of it at 2,000 characters a result is about 305 MB (calculated), refused by the orchestrator on 2026-12-24. Measure on the storage thread's copy, in one read-only pass: results only, the last 14 and 30 days, 1,000 characters, and the best mix, each in MB and right answers of 40. If none comes near 38 for about 100 MB, time reading one thread's output without an index. Then one table and one advice; no code before a decision (from bs548vza) ^fndtxt5q
