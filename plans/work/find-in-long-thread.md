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
- [ ] A search result opened in a new tab or beside opens at the message found too: today only a plain open does, the other two land at the thread's last line (from bs548vza) ^fndnewtb
- [ ] The mark a jump leaves is easy to find: the whole message for a moment, clear in light and dark, not by colour alone (a line at its side). One shared mark for search, links and the turn rail; it builds on the ring 843ac0ad adds with the Messages list. Pictures: desktop, phone, dark. Our pictures end every animation first, so that ring never shows in them: draw the mark so a picture can hold it. Goes with the new-tab line above, after the search changes land (from bs548vza) ^fndmark6
- [ ] Do agents notice by themselves what the summary left out? Trial of 2026-12-24: 16 tasks, single runs, 6 kept the old rule with the line, 4 without, 5 with a stronger one. That shows no difference, so nobody claims the line helps here; its wording stays. Left: count one-thread searches after a summary once this is live (from bs548vza) ^fndntc4x
- [ ] Not now: keep standing rules in the summary, a short list in the owner's own words that each new summary carries over unchanged. Measure on tasks where one of the owner's rules applies and nobody mentions it, with and without the list, 5 runs or more each: rules kept, tokens, and the list compared word for word after five summaries (from bs548vza) ^fndrkept
- [ ] After steps 1 to 3: search one thread's tool output at search time, no index, only when its messages do not answer; small pages, a limit on bytes and time, a note when it stopped early. Before the handover: time it in our own server on the longest thread while other requests are timed too, and run the 40 questions with agents (38 came from a tool without a limit) (from bs548vza) ^fndtxt5q

## Why no index of tool output

Measured on 2026-12-24 on a copy with 17.7 days of history: a word index of the results alone is 60 to 134 MB, and grows by about 16 MB a day at 1,000 characters a result. Reading without an index took 10.1 s the first time and 1.7 s after on the longest thread, 0.9 and 0.3 s at most on 99 of 100 threads (Python, loaded host). The orchestrator decided against the index the same day.
