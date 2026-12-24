# Reads of a long thread

The longest threads hold 60,000 to 70,000 messages. A reader that asks for all of them works on a new thread and is slow a
year later, so `messages.list` answers at most 500 at a time and every reader of more than one page goes through
`MessagePages` (`@notrecode/threads/message-pages`): `upTo` names its bound, `each` and `whole` say why they need the thread.

```sh
node verification/bench/thread-reads/reads.ts [--messages 60000]
node verification/bench/thread-reads/purge.ts
```

## Numbers

60,000 messages, the same script on both revisions, 2026-12-24. The first four rows ran once per revision on emi (a shared
fleet host, 5 repeats); the last two ran three times per revision, alternating, on an Apple M4.

| read                                        | before, median ms  | after, median ms   | messages answered |
| ------------------------------------------- | ------------------ | ------------------ | ----------------- |
| `messages.watch` without `tail` or `cursor` | 903.73             | 6.09               | 60,000 → 50       |
| the same, characters answered               | 32,985,577         | 29,035             |                   |
| `threads.diff` with a fork of half          | 1,712.88           | 785.66             | 50                |
| `threads.export`                            | 1,089.37           | 762.10             | 60,000            |
| one page of 50, 500 repeats                 | 0.21 / 0.22 / 0.30 | 0.34 / 0.22 / 0.28 | 50                |
| a filter that nothing matches               | 25.2 / 22.3 / 26.8 | 25.6 / 23.8 / 39.1 | 0                 |

A fork, 70,000 messages, two runs per revision on an Apple M4, 2026-12-26. Before, a fork copied the messages; since then it
refers to them. The time after is the reading: the fork still reads every message as its caller, to see that none is hidden.

| fork of the whole thread              | before        | after       |
| ------------------------------------- | ------------- | ----------- |
| time, ms                              | 6,991 / 6,988 | 350 / 492   |
| the database grew by, bytes           | 63,320,064    | 0           |
| one page of 50 of the fork, median ms | 0.28 / 0.27   | 0.31 / 0.36 |
| one page of 50 of its source          | 0.28 / 0.28   | 0.31 / 0.36 |

Before, one transaction held the database for 6.7 s of it; after, none was long enough for the log to name it.

A purge (a thread deleted for good), 70,000 messages, `purge.ts` on a scratch database, Apple M4 with other work on it,
2026-12-26. Before, one transaction took the thread; since then it goes in steps of 1,000 messages. "Longest standstill" is
the longest time in which nothing else in the process ran.

| purge of a thread | before, whole and standstill, ms | after, whole, ms | after, longest standstill, ms |
| ----------------- | -------------------------------- | ---------------- | ----------------------------- |
| without a fork    | 801 / 709                        | 1,240 / 1,067    | 100 / 107                     |
| with one fork     | 695 / 663                        | 1,194 / 1,084    | 125 / 106                     |
| with three forks  | 667 / 712                        | 1,106 / 1,141    | 111 / 104                     |

The runs after also emptied the write-ahead log once the thread was filled; the runs before did not. A later run with a timer
around each step took up to 174 ms for the longest. Most steps take about 10 ms, the first few up to 122 ms; why is not known.

The one page shows no difference beyond the noise of the runs. The export still reads the whole thread; why it got faster
was not looked into. The messages of the script are short (one in eight carries 2 KB), so real threads cost more.

## Who reads a thread, and how much

Read in the source on 2026-12-24. Calls are from the owner's server over about 24 hours, where known: 2.38 million
`messages.list` calls in all. "Whole" on 60,000 messages is 120 pages.

| reader                                                                                                    | reads                                                     | calls                               | verdict                                                                 |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------- |
| `messages.watch` (web, `threads tail`, triggers)                                                          | was the whole thread without `tail`                       | 523 opens                           | changed: the newest 50; a resume comes in pages of 500                  |
| `threads.diff`                                                                                            | was both threads whole                                    | unknown                             | changed: page by page, the common prefix and one page each              |
| headless answer (`notre -p`)                                                                              | was the oldest 500, so no answer past them                | one per command                     | fixed: the newest 500                                                   |
| tool time in Thread statistics                                                                            | was the whole thread                                      | unknown                             | changed: the messages of the runs asked for, by their index             |
| the subagent lists (delegation)                                                                           | the turn's messages, newest first with a ceiling          | about 190,000 before `368364027915` | bounded; skipped for a thread without CLI subagents                     |
| closed cards (notreui)                                                                                    | only messages that hold a card                            | 1,918                               | needed; the store filters them                                          |
| the prompt of NOTREcode's own agent                                                                       | whole once per process, then only what is new             | 1,440                               | needed                                                                  |
| the tools a thread has loaded (`agent.tools`: Toolkit, code mode)                                         | the newest 20 on a thread only a CLI answered             | unknown                             | changed: was whole; still whole for our own agent, a fork, an import    |
| the context meter (`agent.context`)                                                                       | the newest 20 once the CLI reported its prompt size       | unknown                             | changed: Codex now reports it; whole once per process for our own agent |
| the prompt of a Claude or Codex turn                                                                      | what others wrote after its last answer                   | unknown                             | needed                                                                  |
| a retry or a fresh session (what it sends again)                                                          | was the thread whole; back to where the last input begins | 14 in 17 hours                      | changed: ends near the end in practice, no ceiling                      |
| messages by id (Send now, a CLI that ended mid-turn)                                                      | was the thread whole; from the end until each is found    | unknown                             | changed: ends near the end in practice, no ceiling                      |
| the summary a new Claude or Codex session gets                                                            | the newest 500 or more, until its quotes are all full     | 1                                   | ends near the end in practice, no ceiling                               |
| the search index of sessions                                                                              | whole, for each thread that changed                       | unknown                             | needed today; an index that appends would not                           |
| handoff brief, `threads.export`, ACP session load                                                         | whole                                                     | when a person asks                  | needed                                                                  |
| `threads.fork`                                                                                            | up to the cut; whole without one; keeps no page           | when a person asks                  | needed, to see that nothing is hidden from the caller                   |
| `threads tail --once --cursor`                                                                            | everything after the cursor                               | when a person asks                  | needed                                                                  |
| a guest's access: files and authors of a thread                                                           | from the start until found, with a page ceiling           | per new file, person                | bounded, remembered once found                                          |
| last own message, last plan, newest CLI marker                                                            | newest first until found, no ceiling                      | per turn                            | ends near the end in practice; the warning names a long one             |
| last model (own agent, `threads.model`)                                                                   | only messages with a model change                         | per turn                            | bounded in messages, not in rows looked at, see below                   |
| catch-up, comments, advisor, artifacts, checkpoints, queue, replay index, digest, a shared thread's reply | newest pages with a ceiling                               | catch-up 1,181                      | bounded                                                                 |
| `threads.turns`                                                                                           | every row of the thread, no message bodies                | per opened thread                   | needed, one light statement                                             |
| the SDK's chat client                                                                                     | what came after the prompt it sent                        | per turn                            | one turn bounds it; its loop is listed in the tree rule                 |
| every other caller                                                                                        | one page, at most 500                                     |                                     | bounded by `messages.list`                                              |

A filter by `extension` that matches nothing still looks at every row of the thread (last row of the numbers). The script's
short messages in warm memory flatter it: on a real thread of 72,193 messages with 6 marks the same walk took 13.7 s cold and
0.3 to 0.5 s warm (measured by another thread on the owner's file, not by this script). It is recorded as `^dbrdft3q` in
[database-speed](../../../plans/work/database-speed.md).

## What keeps it so

1. The store refuses a read without a positive limit, and `messages.list` refuses more than 500.
2. The `thread-reads` tree rule refuses a loop over `messages.list` outside `MessagePages`, and SQL on the messages table
   outside the threads plugin. It does not see a loop whose read sits in a function declared outside it.
3. `plugins/threads/test/bounded-reads.test.ts` reads the query plan of the message statements on a long thread.
4. A caller that walks more than `threads.longReadRows` messages (5,000) without a bound or a reason is named in the server
   log and on a span, `messages long read`, with the work that asked.
