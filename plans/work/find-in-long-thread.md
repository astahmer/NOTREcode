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

- [ ] “when i look at medias it says there's nothing” (26 Dec 10:20). Check the first read past 10,000 messages and hand over separately when fleet runs 841282b980d53d4a and 2e58a90f1ef4a8d9 finish. ^mdrx7a2k
- [ ] “in the cleanup leftovers of this thread it says 900+ images” (26 Dec 10:20). After the message fix, link Clean-up to paged folder pictures and pages in Media, check guest access, visible thumbnails and desktop and phone captures. ^mdfx7b3k
- [x] `threads.search` returned message ids for one thread. The summary and restart hints explained how to search and that tool output was excluded at the time. Landed in 9e3c50c2ff81b88fac91e846b8df99495b8d1791 (from bs548vza) ^fndmsg2k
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
- Live on 2026-12-25 (9282bc1160e1, the 12 searches, one to four times each): 0 of 120 again, the eight threads still first, 21 to 546 ms a search in the server. `/health`, asked every 5 ms beside them, waited 49 ms at most in 21 of 22 timed searches and 125 ms in one. The same query waited 49 and 14 ms in its other two runs, and the server also paused for 199 and 1,369 ms with none of these searches running, so that one is not traced to a cause. The search code alone, on the same data in its own process, held it 35 ms at most in 60 searches. Not measured: a cold disk. d7146f22 was archived that afternoon, so only a search with archived threads can show it.
- Not changed: mails between agents and briefs copied into several threads count like other text, because an agent wrote them. Tool output is in no search over all threads.

References: Meilisearch ranks by the number of words first and its `frequency` strategy gives up the most common word first; Algolia with optional words ranks by the number of words, then by how close they stand; Elasticsearch asks for a share of the words (`minimum_should_match`). Adopted: all words lead, the common word is the one to miss. Adapted: rarity is added up instead of words counted, because `house garden` in one message would otherwise put about 150 threads before the five with `xylophone`.

Council (GPT Astra, Claude Opus, DeepSeek Flash; no Gemini seat): whole thread first scored 6, 6, 5; one message first with rarity 8, 7.5, 7. Point 4 came after that round, from its main objection, and was not scored again. The price: a thread that holds all words scattered over many messages can come after one that says most of them in one message.

Not taken now: whole words before beginnings, typing mistakes (`fndmstyp`), a "missing: word" note, and very long single messages such as a pasted log (`fndp4st3`).

Not changed: threads shared by another server are matched by the whole query as one phrase and come after ours; inside one thread rare words already weigh more (`bm25`).

## Why no index of tool output

Measured on 2026-12-24 on a copy with 17.7 days of history: a word index of the results alone is 60 to 134 MB, and grows by about 16 MB a day at 1,000 characters a result. Reading without an index took 10.1 s the first time and 1.7 s after on the longest thread, 0.9 and 0.3 s at most on 99 of 100 threads (Python, loaded host). The orchestrator decided against the index the same day.

## The find bar asks the server

Owner ask `kk1a4s0z` (2026-12-28): "searching a word just goes "searching..." for ages on long thread and makes the scrollbar grow more and more so i guess its
going to read & load the whole thread -> not ok … we need to improve that with a different & much faster strategy".

- [x] Find in thread asks the server; the page loads only what stands around the chosen match (ask kk1a4s0z). In a real browser, desktop and phone: first match after 0.4 s, the scrollbar the same height while typing and counting, one page read for the jump (run `6b35dc35b44e4a04`). ^fndsrv28

Measured on eve (12 cores, shared with other runs) on a scratch thread of 100,000 messages, 40,000 with text (21 MB), run `a790cd78750156e5`:

| Way to find any part of a word | Time to the whole answer | Longest hold |
|---|---|---|
| Today: the page reads every page of 80 | 1,250 calls, 75.5 MB, 3.5 s in the server alone (no network, no drawing) | 8 ms |
| `threads.search` | 13 to 28 ms for a rare whole word; part of a word ("destneed") finds nothing after 1.0 to 1.4 s | 58 ms |
| The index's word list, then its words | 143 to 207 ms for the word list alone, which holds the words of every thread; nothing for `=>` | 34 ms |
| The thread's stored text, 500 at a time, newest first | 3 to 7 ms for a common word (stops at 500 messages), 60 to 165 ms for a rare or absent one | 26 ms |

Decision: a new read, `messages.find`, beside `threads.search`, over the text `thread_search_entries` already holds. No new index. `threads.search` ranks messages by
words; the bar counts occurrences of any part of a word in order, so one operation would have two meanings for `query`, `limit` and `matches`. They share the store
reads and the tool-call walk.

One question reads a slice: 10,000 messages with text at most, and for tool calls 30 MB or 500 ms. The answer says where it stopped. For messages the bar asks the
next slice by itself, to the start of the thread or 500 matches, and says that it is still counting; a new letter, Escape or closing the bar stops the rest (the
coordinator, 2026-12-28; the owner may veto). For tool calls it goes further back only when the reader presses. So the bar asks about messages and tool calls in two
separate questions. Only the places and counts of matches go to the page, never the older messages. Target: first answer under 100 ms of server time, under 50 kB, no
hold over 50 ms; a jump is one page.

Built and measured on the same thread (runs `dcccd024cdff28aa` and `e7aa9d92bc9cb1ca`): the first answer about messages is one call of 3 to 92 ms and 16 kB at most,
the whole thread four calls and 208 to 371 ms; tool calls answer first after 1 to 504 ms. Neither run held the server longer than 34 ms. One earlier run on a
busy m1 held it 61 to 112 ms for one question, where the old way held it 104 ms as well. Table: verification/bench/thread-search.

The contract (`plugins/threads/src/contracts.ts`):

- Input: `thread`, `query` (1 to 500 characters), `kinds` (`user`, `agent`, `tools`; not empty), `before?` (seq: only older messages, to go on from `searchedTo`),
  `after?` (seq: only newer messages, for what arrived since).
- Output: `found`, newest first: `{ id, seq, callId, count }`, `callId` `''` for the message's own text, `count` its occurrences; `newest`, the newest seq of the thread
  when it was searched (0 for an empty thread); `searchedTo`, `null` when everything asked for was searched, else the seq from which `before` goes on;
  `toolsHidden`, true when the caller asked for `tools` and may not read them.
- An answer ends once it holds 500 occurrences; the message that passes 500 is whole, so a count is never cut inside a message.
- With text and tools both asked for, `searchedTo` is the newer of the two stops, and `found` holds nothing older than it.
- Matching is that of `FindInThread`: trimmed, case-insensitive, not overlapping; both sides count with the same function.

### Closing the find bar

Decided 2026-12-28 (the coordinator's decision, the owner may veto). It replaces "closing puts the reader back". Closing with a
match current closes the bar only: the window stays around the match, `following` is not switched on, and the way back to the
newest message stays offered while `later` is set. With no match current (nothing found, or the field emptied) and a bar that
moved the reader, closing puts them back at the saved place. A page still loading around the match lands on it with the bar
closed. Pages loaded for the search are let go by the normal bounded trim once the bar is closed, without moving the row the
reader is looking at.
