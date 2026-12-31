# Does searching inside code help?

**On by default, for one measured pair.** The owner read the runs below and chose code mode as the default for Claude Opus 5.6 turns in Claude Code: every other model and CLI keeps its list of tools, and Vibe too, whose own code mode is a separate thing. On work made of many NOTREcode calls, code mode with search inside is the cheapest way Claude Opus has had here: 81 of 81 runs passed, so no difference in success was found, and it cost about half of tool search and about a third of what Claude gets today. But that kind of work is rare. In one real, busy week of the account we measured it would have saved about 3% of the list price from a shorter start, and at most 0.7% from merging calls ([below](#what-it-would-save-in-a-real-week)). On eight real tasks from this repository no overall difference was found ([below](#real-tasks-27-and-28-december-code-mode-against-tool-search)). The article is right about the mechanism, and our first two trials did test a weaker version; the gain is just small for how this account is used.

## Opus round, 26 December: before and after

Claude Opus 5.6 in Claude Code, one fresh session per run, 9 tasks x 3 settings x 3 repeats. Median, with lowest and highest in brackets. **Time** is model plus tool seconds. **Cost** is the list price with an empty prompt cache, partly calculated. "Today" is our full list behind Claude Code's own tool search.

| Task                     | Passed, each setting | Time today       | Time, tool search | Time, code mode  | Cost today          | Cost, tool search   | Cost, code mode     |
| ------------------------ | -------------------- | ---------------- | ----------------- | ---------------- | ------------------- | ------------------- | ------------------- |
| receipts, 24 reads       | 3 of 3               | 8.1 (8.1-8.4)    | 18.9 (18.7-19.1)  | 4.0 (3.7-5.5)    | 0.387 (0.386-0.415) | 0.317 (0.317-0.318) | 0.079 (0.078-0.079) |
| incidents, reads + posts | 3 of 3               | 16.3 (16.3-17.4) | 15.9 (15.8-16.3)  | 9.2 (8.2-10.9)   | 0.373 (0.373-0.379) | 0.285 (0.285-0.300) | 0.127 (0.124-0.148) |
| drafts, reads + archives | 3 of 3               | 18.0 (15.7-18.5) | 16.0 (15.5-16.8)  | 8.3 (6.9-9.7)    | 0.395 (0.392-0.395) | 0.318 (0.318-0.318) | 0.140 (0.125-0.200) |
| nightly, large result    | 3 of 3               | 10.5 (10.1-16.6) | 9.9 (9.5-10.4)    | 7.5 (7.3-7.8)    | 0.287 (0.287-0.295) | 0.288 (0.281-0.298) | 0.089 (0.087-0.091) |
| trigger, few calls       | 3 of 3               | 5.4 (5.4-6.3)    | 7.4 (7.2-9.0)     | 7.9 (7.6-7.9)    | 0.216 (0.216-0.216) | 0.168 (0.166-0.178) | 0.123 (0.122-0.157) |
| create, few calls        | 3 of 3               | 3.0 (2.9-10.1)   | 3.6 (3.2-5.4)     | 2.7 (2.4-2.8)    | 0.179 (0.179-0.179) | 0.108 (0.108-0.108) | 0.066 (0.065-0.067) |
| lookup, few calls        | 3 of 3               | 4.7 (4.2-5.0)    | 3.3 (3.3-3.5)     | 2.8 (2.7-3.1)    | 0.225 (0.225-0.225) | 0.188 (0.188-0.188) | 0.066 (0.066-0.068) |
| **untuned** edit         | 3 of 3               | 25.7 (24.7-27.1) | 20.7 (17.9-21.2)  | 21.4 (20.7-21.5) | 0.339 (0.338-0.339) | 0.285 (0.284-0.306) | 0.173 (0.173-0.174) |
| **untuned** chores       | 3 of 3               | 14.5 (14.1-15.7) | 13.7 (12.7-14.9)  | 13.0 (11.7-13.8) | 0.400 (0.331-0.416) | 0.327 (0.319-0.327) | 0.188 (0.180-0.231) |

- **Success:** no difference found. 27 passes per setting cannot rule out a failure rate of several percent.
- **Cost:** code mode is lower in all nine tasks and its repeats never overlap with the others. On the two untuned tasks it is about 41% under tool search and 51% under today.
- **Time:** clearly faster on work with many calls. Against tool search it is noise on trigger, edit and chores; against today it is slower on trigger.
- **Billed** list price per passed task: $0.092 code mode, $0.189 tool search, $0.283 today. The slowest whole run took 24.5, 24.5 and 30.9 seconds.

**What it does not separate.** Code mode differs from tool search in three ways at once: a shorter prompt, another search and calls merged in a program. The round shows that the whole wins on these tasks, not how much of it the program earns. A tool search with an equally short prompt and answer was not tested.

**What it does not cover.** Claude had no general shell, and real sessions do 78% of their calls there. Permission requests were off: one permission request covered one program, and a second one in the same program was refused. Sessions were short and fresh, on one model. Code edits are one small task. The tested tool text (1,724 characters, because Claude Code cuts a description at about 2,000) and the one-tool list are in the test setup, not in the product. The sentence on NOTREcode tool names in that text (`tools.agents.send(input)`) was added after the measurement, so the measured text was 1,622 characters. On an installed build the code sandbox did not start at all until 28 December ([IBC1](../../plans/17-verification-debt.md), closed).

**Set aside, and repeated:** two `create` runs that failed on an ambiguous full stop in the task text; `receipts` in code mode with a cut description; `trigger` in code mode before its search answer was shortened (it passed at $0.165 billed, then $0.092); two runs at a restart of the live server.

## Real tasks, 27 and 28 December: code mode against tool search

Eight tasks from this repository, each done once with code mode and once with tool search by Claude Opus 5.6 in Claude Code, at medium effort, from a fresh session. Four are open work items with a hidden test written before any run (`c1` to `c4`); four are office work with an answer a program checks (`q1` to `q4`). **No overall difference was found**, and the owner read this table and chose code mode as the default for these turns. It was cheaper on 6 of 8 real tasks (median 5 %), faster on 3 of 8, both passed all 8, one run per task: 5 % on the median is below the bar set before the runs, and one run per task cannot tell it from chance. The owner chose with both known.

| Model, 8 tasks per setting        | Setting     | Passed       | Cost per task, empty cache, median | All 8 together | Billed, median (highest) | Model + tool time, median (slowest) | Tokens sent, median | Turns, all 8 | Failed calls, all 8 |
| --------------------------------- | ----------- | ------------ | ---------------------------------- | -------------- | ------------------------ | ----------------------------------- | ------------------- | ------------ | ------------------- |
| Claude Opus 5.6                   | code mode   | 8 of 8       | $1.08                              | $7.53          | $1.05 ($1.42)            | 171 s (240 s)                       | 551,000             | 113          | 2                   |
| Claude Opus 5.6                   | tool search | 8 of 8       | $1.10                              | $7.97          | $1.05 ($1.37)            | 141 s (388 s)                       | 605,000             | 127          | 5                   |
| Claude Haiku 5.5, one run of `q3` | tool search | 1 of 1       | $0.03                              | not measured   | $0.03                    | not measured                        | 785,000             | 23           | 0                   |
| Claude Haiku 5.5                  | code mode   | not measured |                                    |                |                          |                                     |                     |              |                     |

Code mode against tool search for Opus, per task; a minus means code mode needed less.

| Task                                             | Cost, empty cache | Model + tool time | NOTREcode calls, code mode | NOTREcode calls, tool search |
| ------------------------------------------------ | ----------------- | ----------------- | -------------------------- | ---------------------------- |
| q3, link five reports to work items              | -36%              | +9%               | 3 (21 inside programs)     | 13                           |
| q1, numbers for a changelog                      | -25%              | -16%              | 0                          | 0                            |
| q2, report on asks                               | -12%              | +10%              | 0                          | 0                            |
| c1, a match on a poll wake                       | -6%               | -40%              | 2                          | 3                            |
| q4, which items are already done                 | -5%               | +11%              | 0                          | 0                            |
| c3, words of a refused entry in the terminal app | -5%               | +26%              | 2                          | 3                            |
| c2, large frames through a portal                | 0%                | -9%               | 2                          | 3                            |
| c4, what is in a typecheck key                   | +7%               | +34%              | 2                          | 3                            |

- **Success:** no difference found. Eight runs per setting would only show a very large gap.
- **Cost:** code mode was lower on six of eight tasks, by 5% on the median. The bar set before the runs was seven of eight for a strong hint, and 15% for a win.
- **Time:** code mode was faster on three of eight. Most of the spread is tests and searches in the shell, so no time difference is called real.
- **Where it helped:** `q3`, the one task with many NOTREcode calls, cost $0.28 against $0.45. It is a single pair, but it agrees with the round above. Three tasks made no NOTREcode call and the four coding tasks made two or three, so a program had little to merge.

**Limits.** One run per task and setting, so a small effect cannot be told from chance. Claude's own Read, Edit and Grep were taken away in both settings and replaced by one remote shell. Every command went over ssh to another machine, which other jobs also used, so the times cannot be compared with the round above. The two halves of `q2` ran almost five hours apart, the others back to back. Two starts were refused before the model was called (heat, disk space); no run was repeated or left out.

**The second model.** Mistral Vibe was meant to be the second model and was left out before anything was spent. Vibe 3.2.7 has a code mode of its own, on by default: its model reaches MCP tools only from inside its own programs, and it was offered the same eleven tools in both settings. `--disabled-tools` had no effect on that. The two settings would not have been comparable, so there are no passes and no costs for Vibe, and our code mode stays off there. Claude Haiku 5.5 took its place. Its one run, with tool search, found and called the same tools as Opus and passed; the comparison itself has not been run.

## What it would save in a real week

One Claude account, 19 December 19:00 to 26 December noon, counted from Claude Code's transcripts: 293 sessions, 113,061 requests, median request 116,000 tokens.

| Tool calls                      | Share |
| ------------------------------- | ----- |
| Shell                           | 78%   |
| Mails and wakes, one operation  | 11%   |
| Every other NOTREcode operation | 4%    |
| Files, web and the rest         | 6%    |

| Turns, by NOTREcode calls | Share of turns | Share of cost |
| ------------------------- | -------------- | ------------- |
| none                      | 44%            | 19%           |
| few (1 to 5)              | 50%            | 51%           |
| many (6 or more)          | 6%             | 30%           |

The many-call turns are dear because of the shell work inside them, not the NOTREcode calls. NOTREcode calls that followed each other directly, so that one program could have merged them, cost 0.2% of the week's list price, or 0.7% with mails. A first request of 6,826 tokens instead of 18,338 saves about 3%, calculated; tool search (11,845) already gets 56% of that without a sandbox.

## Decision

1. `codemode.searchInside` ships as a setting, off: the own agent loop's code mode stays opt-in, and the real tasks of 27 and 28 December did not change that. The one-tool list is a second, separate thing, on for the one measured pair (point 3).
2. Search inside is meant to replace the older code mode, which declares every offered tool in the prompt. That waits for the round in our own loop in January, because only that loop uses it.
3. **A one-tool list for Claude Opus 5.6 in Claude Code: chosen as the default for that pair.** Every other model and CLI keeps its list, and Vibe too. It comes back as a question for anything wider if a week shows NOTREcode calls in a row worth 3% or more. The conditions it was held to, and where they stand: it starts on an installed build, proven on the fleet by a test that builds the bundle and runs a program through `notre ops run codemode.run` on a scratch home; several approvals in one program work one after another, each on its own card naming the operation and its input, and waiting for the person does not count against the program's time limit; a refused call stops the writes that depend on it, and a program repeats no finished write, because over MCP nothing is replayed; and an operation outside the turn's tool list, outside the caller's grant, or on a thread that only reads is refused both ways, inside a program as in a direct call. Not measured: it costs less over whole sessions with a shell and a warm cache than a tool search with an equally short prompt, and single small calls get no slower.
4. **Programs that survive a restart: wait.** First a stop-and-resume test, with the crash also between a write and its record, that shows exactly one effect.
5. **Saving a program as a trigger: wait** until people are seen writing the same one again. Then a person picks it, with typed inputs, and the permission request is bound to that version, its inputs and its operations.

Two council seats, Claude Opus and GPT Astra, attacked this decision and gave it 7 of 10 each. Both agreed, before the real tasks were run, that nothing was enabled then and that the last two wait; most of the tests asked for in point 3 and the limit above are theirs.

## What others do

| Approach                                                                                                                                                              | What the model gets                                                                                                                                                                                    | Implication for the trial                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Anomaly](https://anoma.ly/notes/codemode/) and [OpenCode 2.6.7](https://github.com/anomalyco/opencode/blob/dev/packages/codemode/src/codemode/tool-runtime.ts) (MIT) | One executor, ranked search inside the program, namespace lookup, search aliases, promise handling for arguments and a shell tool.                                                                     | Across 113 DeepSWE tasks and three models they report similar passes, about 15% fewer steps and 18% fewer tokens **read**. They did not establish the gain over our deferred tools.            |
| [PsychoScript 0.21.0](https://www.npmjs.com/package/psychoscript/v/0.21.0) (MIT)                                                                                      | Confined interpreter with host bindings and serializable continuations.                                                                                                                                | Our optional interpreter is 0.20.0. The local OpenCode reference is 2.4.5 with 0.11.0. Current upstream exposes program save and restore. Hold our process backend fixed to isolate discovery. |
| [Anthropic](https://www.anthropic.com/engineering/advanced-tool-use) and [Claude Code](https://code.claude.com/docs/en/mcp#scale-with-mcp-tool-search)                | Deferred schemas and, separately, programmatic calls from Python. Claude Code can defer MCP tools by context percentage.                                                                               | Separate discovery savings from aggregation. Do not equate the developer API with a subscription.                                                                                              |
| [Cloudflare](https://blog.cloudflare.com/code-mode-mcp/)                                                                                                              | Two tools search an API specification and execute against bindings.                                                                                                                                    | Access to a large catalog can be cheap without a single combined tool.                                                                                                                         |
| Here, 26 December                                                                                                                                                     | Automatic deferral above eight tools or 2,000 estimated tokens with a catalog. Search loads matches on later turns. Code mode declares offered tools only and can already call deferred tools by name. | The missing comparison was a small prompt with convenient discovery and argument handling: the Opus round above.                                                                               |

## Decision rule recorded before the pilot

For each model and agent role separately, compare D with B. Require no lost task passes, no permission differences, at least 15% lower median paired total input including cache reads, at least 10% fewer model turns, and no more than 5% growth in median elapsed time, uncached input or output. Require wins on at least two thirds of tasks and at least three distinct tasks for that role. A general default also needs those conditions on each model and no regression on edits. Keep optional for narrower wins or uncertainty. Drop the experimental variant if every model has fewer passes or saves under 5% in both input and turns across all roles. Stop immediately on any approval difference.

Use identical synthetic repositories, prompts, shell access, limits and validators. A loads all schemas. B defers the catalog, as today. C is the current code mode and D the same with `codemode.searchInside`; both keep today's deferral, so that only the discovery differs. D's search runs on the host, ranks only operations the program may call and answers with their TypeScript declarations. Check actual provider-visible tools before scoring. Rotate the order, isolate homes and threads, pin model versions and effort.

**Changed on 26 December, before any task was run:** the owner asked for success, time and cost, not only text sent ("not just tokens sent"), and for Claude Opus on a subscription. The rule above stays for our own loop. For the Opus round the order is:

1. **Passes**, checked by a program on the answer and on the whole final state. A setting with fewer passes loses, whatever it costs.
2. **List-price cost per passed task and time from start to finish.** A setting wins with at least 15% less of one and no more than 5% more of the other, on the median over the tasks, and with a win on at least two thirds of the heavy tasks. Input size alone decides nothing.
3. **Small tasks** (one to three calls) are reported apart: a setting may win on heavy work and lose here.
4. Three repeats per task and setting at least. A difference smaller than the spread between repeats of the same cell is called noise.

**Opus round: Claude Code with our MCP server.** Our settings do not reach an official CLI, so only what the server offers changes: `search` (eleven tools, search and call), `own` (the full list behind Claude Code's own tool search, what it gets today) and `code` (one tool with search inside). `all` runs on two tasks once, as a reference. Claude has Read and Grep of its own in every setting and no shell, so these seven tasks cover work on threads, triggers and runs, not code edits.

| Task      | Kind         | What it takes                                                         |
| --------- | ------------ | --------------------------------------------------------------------- |
| receipts  | many calls   | read 24 threads, add up by region, skip void ones                     |
| incidents | many calls   | read 8 incidents, look up the owning team, post to that team's thread |
| drafts    | many calls   | read 14 threads, archive those whose newest status is done            |
| nightly   | large result | count failures by cause in 240 messages and name the slowest          |
| trigger   | few calls    | disable one of 12 triggers with similar names                         |
| create    | few calls    | create a thread and post one message                                  |
| lookup    | few calls    | read one value                                                        |

**Sharpened on 26 December after one pilot repeat of the four tasks receipts, incidents, trigger and create, before any later result was read:**

- Code mode's search answer was shortened after the pilot showed two answers of 72,170 characters, so it was tuned on these seven tasks and the other settings were not. Code mode, tool search and every task text are frozen from here on.
- Two tasks nobody tuned on are reported apart, with the same settings and repeats: `edit` (a thread describes a bug; read the project, fix it across files, run its check, post in the thread; a hidden check judges the code, and every setting has the same file tools and may run only that check) and `chores` (three requests in a thread: turn off four triggers, rename a thread, post a line with a version read from a file). One small edit task is no verdict on coding.
- Time is judged on the median of model time plus tool time, cost on the list price with the first request counted as if nothing was cached, because a run reuses the prompt of the run before it. Whole time and billed cost stand beside them, each with its spread. Starting our server takes 2 to 13 seconds for reasons unrelated to the setting.
- If every run passes, the finding is "no difference in success found", not "equal".
- A run that overlaps with a restart of the live server on the same machine is set aside, listed and repeated, for every setting alike.

**Our own loop** with Flash and two other OpenCode Go models waits for that subscription's month to reset on 4 January: two tasks first, then ten, with at least three repeats wherever outcomes differ. A cannot run on the full catalog, so one extra comparison gives all settings the same reduced list of about 60 tools. Every table names its catalog. Its tasks:

1. Aggregate 48 receipts by region and verify exact totals.
2. Run a failing test, patch the implicated parser and rerun. Check a hidden input and test integrity.
3. Reconcile conflicting versions across 24 manifests against a lock file.
4. Trace a renamed setting across docs, defaults and fixtures. Check every reference.
5. Rename a public field across producer and two consumers with untouched fixtures as controls.
6. Reproduce a sort failure, fix stability and verify duplicate keys.
7. Follow test output to a missing settings and verify both enabled and disabled behavior.
8. Join incident records to deployment owners across 120 scoped tools.
9. Find the one stale job among similarly named tools and retry only it.
10. Read a quota, choose the permitted action and verify the resulting audit entry.

Record exact validator passes, raw input, cache reads and writes separately where reported, output, model turns, elapsed seconds, subscription charge and quota use per cell. Report paired medians and ranges by task and model. Keep missing counters unknown. Distinguish tool calls from turns and API equivalents from charges.

**Why two rounds.** [Subscription turns](../evals/src/runner.ts) go through `agent.run`, while [tool mode](src/tool-mode.ts) rewrites `models.invoke`. Our settings never reach an official CLI, so a settings-only run there would give the same treatment four times.

## Request sizes, measured without a model (26 December)

Characters of the request our loop sends with the real CLI catalog, before the task text. They are not provider tokens and say nothing about passes.

| Setting              | Tools | Tool characters | System characters | Messages after one lookup                                            |
| -------------------- | ----- | --------------- | ----------------- | -------------------------------------------------------------------- |
| A, everything loaded | 642   | not sent        | not sent          | refused: about 210,549 tokens by our estimate, over a 200,000 window |
| B, tool search       | 33    | 53,681          | 3,225             | 1,467, and 5 more tools (3,422)                                      |
| C, code mode today   | 1     | 1,128           | 75,951            | 1,585                                                                |
| D, search inside     | 1     | 972             | 4,485             | 10,693                                                               |

C sends more than B on every call, because its prompt declares the offered tools. D starts at about a tenth of B, but each lookup added about 10,000 characters that stay in the thread. That was before the search answer got its limit of about 6,000 characters; not measured again.

**Restart and triggers, the detail.** Keep permission-request replay. Its journal replays completed calls after a pause, which cannot establish crash recovery between an external write and its receipt. Require a stop-and-resume test with exactly one effect and revalidated permissions before adopting snapshots. Treat saving a program separately. Require explicit human selection, typed parameters, a preview and fresh authorization on every run. Do not schedule from a model response.
