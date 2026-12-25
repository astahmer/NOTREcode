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
message questions, 8 of 15 tool output questions), one run on a scratch copy of those threads. Since 2026-12-25 it reads tool calls and results too
when no message holds every word: 37 (23 of 25, 14 of 15) with 66 calls instead of 112, again one run, on threads of 16 MB at most. A thread as large as the
longest real one takes 0.4 to 1.1 s and holds the server 29 ms at most (verification/bench/thread-search).

- [ ] `threads.search` searches one thread and answers message ids; the line under our own summary and in the block of a restarted agent says how, and that tool output is not searched. Close when it is on main (from bs548vza) ^fndmsg2k
- [ ] A search result over all threads opens at the message found: the hit needs that message's id, the jump exists (`timeline.message.reveal`) (from bs548vza) ^fndjmp3w
- [ ] A search result opened in a new tab or beside opens at the message found too: today only a plain open does, the other two land at the thread's last line (from bs548vza) ^fndnewtb
- [ ] The mark a jump leaves is easy to find: the whole message for a moment, clear in light and dark, not by colour alone (a line at its side). One shared mark for search, links and the turn rail; it builds on the ring 843ac0ad adds with the Messages list. Pictures: desktop, phone, dark. Our pictures end every animation first, so that ring never shows in them: draw the mark so a picture can hold it. Goes with the new-tab line above, after the search changes land (from bs548vza) ^fndmark6
- [ ] Do agents notice by themselves what the summary left out? Trial of 2026-12-24: 16 tasks, single runs, 6 kept the old rule with the line, 4 without, 5 with a stronger one. That shows no difference, so nobody claims the line helps here; its wording stays. Left: count one-thread searches after a summary once this is live (from bs548vza) ^fndntc4x
- [ ] Not now: keep standing rules in the summary, a short list in the owner's own words that each new summary carries over unchanged. Measure on tasks where one of the owner's rules applies and nobody mentions it, with and without the list, 5 runs or more each: rules kept, tokens, and the list compared word for word after five summaries (from bs548vza) ^fndrkept
- [ ] After steps 1 to 3: search one thread's tool output at search time, no index, only when its messages do not answer; small pages, a limit on bytes and time, a note when it stopped early. Before the handover: time it in our own server on the longest thread while other requests are timed too, and run the 40 questions with agents (38 came from a tool without a limit) (from bs548vza) ^fndtxt5q
- [ ] One search never holds the server for more than 50 ms: `threads.search` asks in pieces, stops when nobody waits, and matches message text from three letters on. Holds at 67,000 messages (15 to 23 ms). Look again at 300,000: there the commonest words hold it for 56 to 67 ms. Numbers in verification/bench/thread-search (from bs548vza) ^fndstv5p
- [ ] A search for several words over all threads lists the threads that hold them together first, rare words before common ones, the others after them, and a thread with the rare word never stands behind the first twenty places. Decision, references and council below (from bs548vza) ^fndawrds
- [ ] Not now: a mistyped word that happens to be rare leads the list of a search for several words, before the threads that hold the other words together. Look at how often it happens before choosing a cure (from bs548vza) ^fndmstyp
- [ ] Not now: a very long pasted log is one message and holds many words by chance, so its thread can rank high in a search for several words. Choices the council named: split such a message into pieces, or cap the words one message can bring (from bs548vza) ^fndp4st3
- [ ] Once the search order is live and the orchestrator has allowed searches on the live server: take three or four searches the owner would really type and look at the first ten results of each (from bs548vza) ^fndreaws
- [ ] While the index is not ready, `threads.search` says so in its result and the search list shows one quiet line: "Still preparing search; older messages may take a moment". It goes away by itself when the fill ends (from bs548vza) ^fndready
- [ ] Words from pasted rules, tool output and agents' instructions count less in a search than what a person or an agent wrote in the thread. Measure first, read only: about ten searches the owner really made, and `condition guards with codemode`, which on 2026-12-25 left d7146f22, the thread about guards, out of the first ten (from bs548vza) ^fndpaste
- [ ] Click a search result on a scratch server, on desktop and phone: it opens at the message found, and the result shows that message, not only the thread (from bs548vza) ^fndckck2
- [ ] Once `l-442953e3-written-first` is on main and live: repeat the 12 searches, and check that a search holds the server 50 ms at most with the inserted files noted (from bs548vza) ^fndhand3

## Any word or all words

Decided 2026-12-25 (references, two council rounds; the orchestrator asked for it, the owner may veto): any word still counts and nothing is left out, but the order changes. One word: as before. Several words over all threads:

1. The words one message or the title holds together. Each word weighs more the fewer threads hold it.
2. The words the whole thread holds, weighed the same way.
3. How many messages are as good as the best one, three at most; then the last update; then the id.
4. The ten best threads with the rarest word stand within the first twenty places, whatever the common words weigh.

The order does not depend on `limit`, so a longer list continues a shorter one.

- `house xylophone` on the made-up database of verification/bench/thread-search: before, 20 threads, all for `house`, and none of the five that say `xylophone`; now those five lead.
- `backup restore`: a thread that says both in one message comes before one with 40 messages about `backup`, which still follows.

### What a service inserted counts last

Decided 2026-12-25 (the orchestrator's direction, the owner may veto). Measured read only on the real database with 12 searches made from the owner's own messages, because typed searches are not kept: instruction files the server inserts filled 39 of the 120 places in the first ten, nine of ten for one query. They are 118 of about 98,000 entries, each up to 50,000 characters, so each holds nearly every common word.

- A thread where a person or an agent wrote one of the words comes before every thread that holds them only in an inserted file. Those are still found, after the others.
- After: 0 of 120. `condition guards with codemode` moves d7146f22 from beyond 30 to place 17; that thread never says `codemode`, so threads that do stay ahead. The eight searches whose thread was first before still have it first.
- Not changed: mails between agents and briefs copied into several threads count like other text, because an agent wrote them. Tool output is in no search over all threads.

References: Meilisearch ranks by the number of words first and its `frequency` strategy gives up the most common word first; Algolia with optional words ranks by the number of words, then by how close they stand; Elasticsearch asks for a share of the words (`minimum_should_match`). Adopted: all words lead, the common word is the one to miss. Adapted: rarity is added up instead of words counted, because `house garden` in one message would otherwise put about 150 threads before the five with `xylophone`.

Council (GPT Astra, Claude Opus, DeepSeek Flash; no Gemini seat): whole thread first scored 6, 6, 5; one message first with rarity 8, 7.5, 7. Point 4 came after that round, from its main objection, and was not scored again. The price: a thread that holds all words scattered over many messages can come after one that says most of them in one message.

Not taken now: whole words before beginnings, typing mistakes (`fndmstyp`), a "missing: word" note, and very long single messages such as a pasted log (`fndp4st3`).

Not changed: threads shared by another server are matched by the whole query as one phrase and come after ours; inside one thread rare words already weigh more (`bm25`).

## Why no index of tool output

Measured on 2026-12-24 on a copy with 17.7 days of history: a word index of the results alone is 60 to 134 MB, and grows by about 16 MB a day at 1,000 characters a result. Reading without an index took 10.1 s the first time and 1.7 s after on the longest thread, 0.9 and 0.3 s at most on 99 of 100 threads (Python, loaded host). The orchestrator decided against the index the same day.
