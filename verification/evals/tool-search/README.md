# Tool search eval: lexical vs. the bar for semantic

Measures today's `tools.search` — BM25 over tool ids and descriptions, with `nameWeight` 3 and plural folding — on a
fixed set of 40 requests a person or an agent would type, over the whole catalog a default installation exposes. It
answers [plans/15-inspiration.md](../../../plans/15-inspiration.md) row S3 (`ADAPT`: "Evaluation only: compare lexical
`tools.search` (BM25) with semantic ranking on a fixed large catalog (top-k, prompt bytes, latency)").

The semantic variant is **not built**. This eval states the numbers such a ranker has to beat and lists the requests it
would have to fix; an index, an embedding model and their latency and storage are only worth paying for against a bar
someone measured first. Kody's scorer is not copied (`kody`, commit `1830895e`): its root license carries competing-use
restrictions, so only the idea travels.

## Run

```sh
node --run tool-search:eval     # or: node verification/evals/tool-search/run.ts
```

No key, no model, no tokens: the catalog, the ranking and the timings are local. It boots the `local` profile on a
temporary home (`NOTRECODE_HOME` under the OS temp directory, removed when the run ends), hot plugins off, nothing
configured, no MCP server connected — the catalog a fresh installation's agent sees. It prints the markdown report to
stdout and asserts nothing about a hit rate.

Before scoring, every id in `cases.ts` is checked against `tools.list`: a request that expects a renamed or removed tool
fails the run with `UnknownCaseExpectation` and a hint, instead of quietly counting as a miss. A case's `expect` list may
name several tools when more than one answers the request; the first one found in the results is its rank.

## What it measures

- **top-1 and top-5 hit rate** over the 40 requests, and the mean rank of the first expected tool.
- **prompt bytes**: the JSON of the five returned descriptors (id, kind, short description) against the flat surface —
  `tools.list` with every tool's input and output JSON Schema, which is what a channel without search has to send.
- **latency**: wall-clock per query through `Kernel.invokeEncoded('tools.search', …)`, including the plan cache's first
  call, so mean / median / p95 / max are reported rather than one number.

Not measured here: denial parity and the effect on a model's answer (a search is a step the agent may get wrong, and
that costs tokens to see). Those need a model run and belong to `verification/evals/src/runner.ts`.

## Measured

2026-11-29, this checkout, Linux x86_64 (AMD Ryzen 7 3800X, 16 threads), Node 24.11.1. The catalog is the number a
fresh installation exposes (`tools.list`); it moves whenever a plugin adds an operation, so read the rates against a run
on the same checkout.

### tools.search: lexical ranking over the whole catalog

40 requests from `cases.ts`, typed the way a person or an agent asks for a capability, scored against every tool a default installation exposes.

|                                                                        |                               |
| ---------------------------------------------------------------------- | ----------------------------- |
| exposed tools (`tools.list`)                                           | 264                           |
| top-1 hit (the first result answers the request)                       | 18/40 (45%)                   |
| top-5 hit (one of the five answers it)                                 | 30/40 (75%)                   |
| mean rank of the first hit                                             | 1.77                          |
| latency, ms: mean / median / p95 / max                                 | 14.83 / 13.40 / 28.38 / 30.29 |
| bytes of the 5 returned descriptors: mean / max                        | 903 / 1,141                   |
| bytes of the flat surface, every tool with its input and output schema | 758,942                       |
| one search as a share of the flat surface                              | 0.12%                         |

#### What a semantic ranker has to beat

Lexical `tools.search` puts the right tool first for 18/40 (45%) of these requests and somewhere in the top 5 for 30/40 (75%). A semantic ranker is only worth its index, its embedding latency and its storage if it beats 18/40 (45%) at rank 1 and 30/40 (75%) at rank 5 on this set, while staying inside 903 bytes and 13.40 ms a query (median). The 10 misses below are the requests to fix first; a ranker that only wins the easy ones has not paid for itself.

#### Every request

| #   | request                                            | rank | ms    | descriptor bytes | expects                                           |
| --- | -------------------------------------------------- | ---- | ----- | ---------------- | ------------------------------------------------- |
| 1   | show me what changed on this thread                | miss | 28.38 | 1,051            | threads.diff                                      |
| 2   | find the conversation where we debugged the deploy | miss | 17.35 | 981              | threads.search                                    |
| 3   | branch this conversation to try another approach   | miss | 14.02 | 944              | threads.fork                                      |
| 4   | who else has this thread open right now            | 4    | 13.99 | 1,051            | presence.list, presence.watch                     |
| 5   | start a new conversation                           | miss | 22.47 | 958              | threads.create                                    |
| 6   | delete old threads for good                        | 1    | 29.41 | 841              | threads.purge, threads.purgeable                  |
| 7   | who is on my team                                  | miss | 26.66 | 769              | members.list, orgs.roles.list, orgs.get           |
| 8   | invite a teammate to the organization              | 1    | 18.25 | 1,012            | members.invite, invites.create                    |
| 9   | leave a message for another agent                  | 2    | 16.11 | 947              | agents.send                                       |
| 10  | what did the subagents I started come back with    | 1    | 19.20 | 939              | agent.children                                    |
| 11  | split this work across several agents at once      | miss | 19.78 | 885              | agent.delegate                                    |
| 12  | cancel a run that is stuck                         | 1    | 15.32 | 790              | runs.stop                                         |
| 13  | pause this run and pick it up tomorrow             | 1    | 18.46 | 772              | runs.pause, runs.resume                           |
| 14  | replay a run from its transcript                   | 1    | 30.29 | 1,004            | runs.replay                                       |
| 15  | retry the part of the run that failed              | 1    | 20.13 | 912              | runs.retry, runs.resume                           |
| 16  | search the web for the release notes               | 2    | 9.88  | 821              | web.search                                        |
| 17  | grab that page and give me readable text           | 2    | 13.61 | 1,110            | web.fetch                                         |
| 18  | which web search providers are configured          | 1    | 8.32  | 825              | web.providers                                     |
| 19  | sign a new browser into this server                | 3    | 20.42 | 955              | web.login, web.open                               |
| 20  | log out a browser session                          | 3    | 8.13  | 910              | web.revoke                                        |
| 21  | approve the sign-in request waiting for me         | 1    | 7.59  | 974              | web.approveAccess                                 |
| 22  | store the API key for the model provider           | 5    | 10.93 | 972              | secrets.set                                       |
| 23  | what secrets are configured here                   | 2    | 8.68  | 991              | secrets.list                                      |
| 24  | free up the space old artifacts take               | miss | 16.81 | 817              | artifacts.prune                                   |
| 25  | back up everything in this installation            | miss | 13.18 | 914              | installation.backup                               |
| 26  | restore yesterday’s backup                         | 1    | 11.18 | 948              | installation.restore, installation.restorePreview |
| 27  | check whether this installation is healthy         | 1    | 9.80  | 1,074            | installation.doctor, health.list                  |
| 28  | keep working on this until the goal is done        | 5    | 19.02 | 831              | goals.create, goals.resume, wake.me               |
| 29  | give the goal more rounds                          | 2    | 11.43 | 845              | goals.extend, goals.update                        |
| 30  | run something every morning at nine                | miss | 10.11 | 916              | triggers.create                                   |
| 31  | fire that trigger by hand now                      | 1    | 10.47 | 884              | triggers.fire                                     |
| 32  | what is waiting for me in my inbox                 | miss | 9.87  | 522              | inbox.list, inbox.counts                          |
| 33  | mark all the notices as read                       | 1    | 9.33  | 662              | inbox.markAllRead                                 |
| 34  | snooze this notice for an hour                     | 1    | 8.49  | 750              | inbox.snooze                                      |
| 35  | stop notifications for one category                | 3    | 7.54  | 1,005            | notifications.setPreference, notifications.mute   |
| 36  | what happened in this installation today           | 1    | 11.75 | 1,141            | activity.list                                     |
| 37  | which skills can this agent use                    | 2    | 17.12 | 800              | skills.list                                       |
| 38  | import the skills I use in Claude Code             | 1    | 9.87  | 858              | skills.import, skills.importable                  |
| 39  | write down the plan for this thread step by step   | 1    | 10.69 | 725              | todos.write                                       |
| 40  | why did the guard refuse my last call              | 1    | 9.24  | 1,023            | decisions.recent                                  |

#### Misses (no expected tool in the top 5)

| request                                            | expects                                 | got                                                                                         | why it is hard                                                                    |
| -------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| show me what changed on this thread                | threads.diff                            | installation.restorePreview, agentPresets.show, reviews.changes, wake.me, leftovers.remove  | Names the thing, not the verb.                                                    |
| find the conversation where we debugged the deploy | threads.search                          | skills.import, secrets.backends, threads.side.open, skills.importable, web.sessions         | `conversation` is not a word any description uses; the descriptions say `thread`. |
| branch this conversation to try another approach   | threads.fork                            | web.providers, threads.diff, threads.side.open, threads.unsubscribe, runs.fork              | `branch` never appears in the description, which says `fork`.                     |
| start a new conversation                           | threads.create                          | runs.start, agents.send, threads.import, threads.side.open, runs.kinds                      | The commonest request: should be a short hop.                                     |
| who is on my team                                  | members.list, orgs.roles.list, orgs.get | envelopes.get, members.invitations, compositions.history, web.sessions, threads.access      | Team, member, organization: three vocabularies.                                   |
| split this work across several agents at once      | agent.delegate                          | plans.approve, goals.block, docklayout.get, reviews.list, goals.create                      | Parallelism as an intent: nothing says `delegate`.                                |
| free up the space old artifacts take               | artifacts.prune                         | artifacts.release, threads.purgeable, artifacts.list, artifacts.get, artifacts.remove       | A goal, not an action: `prune` is nowhere in the query.                           |
| back up everything in this installation            | installation.backup                     | participants.set, threads.fork, agent.children, health.dismiss, installation.restorePreview | `back up` against the id `backup`: a spacing-only match.                          |
| run something every morning at nine                | triggers.create                         | tools.call, mcp.servers.refresh, inbox.markAllRead, artifacts.prune, compositions.resolve   | A schedule described as a habit: no `cron`, no `trigger`.                         |
| what is waiting for me in my inbox                 | inbox.list, inbox.counts                | inbox.archive, inbox.unarchive, inbox.markUnread, inbox.snooze, inbox.get                   | Either the list or the count reads as an answer.                                  |

#### Right tool, not first

| request                                     | rank | expects                                         | ranked above it                                        |
| ------------------------------------------- | ---- | ----------------------------------------------- | ------------------------------------------------------ |
| who else has this thread open right now     | 4    | presence.list, presence.watch                   | threads.access, reviews.changes, server.clients        |
| leave a message for another agent           | 2    | agents.send                                     | presence.leave                                         |
| search the web for the release notes        | 2    | web.search                                      | web.providers                                          |
| grab that page and give me readable text    | 2    | web.fetch                                       | artifacts.put                                          |
| sign a new browser into this server         | 3    | web.login, web.open                             | web.servers, invites.create                            |
| log out a browser session                   | 3    | web.revoke                                      | web.extend, web.sessions                               |
| store the API key for the model provider    | 5    | secrets.set                                     | usage.report, threads.model, web.search, web.providers |
| what secrets are configured here            | 2    | secrets.list                                    | secrets.set                                            |
| keep working on this until the goal is done | 5    | goals.create, goals.resume, wake.me             | goals.pause, goals.block, goals.list, goals.get        |
| give the goal more rounds                   | 2    | goals.extend, goals.update                      | goals.pause                                            |
| stop notifications for one category         | 3    | notifications.setPreference, notifications.mute | notifications.categories, notifications.route          |
| which skills can this agent use             | 2    | skills.list                                     | skills.add                                             |

#### Re-run

```sh
node --run tool-search:eval
```

No key and no model: the catalog, the ranking and the timings are local. Numbers move with the catalog, so compare runs made on the same checkout; `README.md` in this folder explains what it measures and what it does not.

## Reading the misses

They are lexical, not a catalog problem. Four shapes, and each one names a fix cheaper than an embedding index:

- **The catalog has a different word for it.** `conversation` where every `threads.*` description says `thread`,
  `branch` where `threads.fork` says `fork`, `changed` where `threads.diff` says `diff`, `team` where `members.*` says
  `members`, `every morning at nine` where `triggers.create` says `when the source emits an event`. This is the gap only
  a semantic ranker closes, and it has to keep rank 1 everywhere lexical already wins to be worth the index.
- **The entry point's description never uses the request's words.** `installation.backup` opens with "Write one archive
  (.tar.gz) of this installation", so `back up`, `back` and `backup` match nothing; `threads.create` opens with "Create a
  thread", so `start a new conversation` matches only `runs.start` ("Starts a durable run"). Two of the ten misses are a
  description written for a human who already knows the tool name.
- **The family is found, not its entry point.** `what is waiting for me in my inbox` returns `inbox.archive`,
  `inbox.unarchive`, `inbox.markUnread`, `inbox.snooze`, `inbox.get` and never `inbox.list`; `free up the space old
  artifacts take` returns `artifacts.release`, `artifacts.list`, `artifacts.get` but not `artifacts.prune`; and under
  `branch this conversation`, `runs.fork` ranks above `threads.fork`. The ids differ by one token; the descriptions do
  not separate them.
- **One word dominates the score.** `thread` is in 25 ids, so `show me what changed on this thread` returns five tools
  that mention a thread (`installation.restorePreview`, `agentPresets.show`, `reviews.changes`, `wake.me`,
  `leftovers.remove`) and none that changes one. Field weighting — an id token matches better than a description word —
  would pay here without any new model.

What would move these numbers without a semantic index: a synonym table next to
[`search.ts`](../../../plugins/mcp/src/search.ts) (`conversation`/`thread`, `branch`/`fork`, `changed`/`diff`,
`team`/`members`), phrase folding (`back up` → `backup`, `log out` → `revoke`), and preferring a family's `list` entry
when the request is a question. Each is measurable here before anything is built.

## Adding a request

Add one `cases` entry in [`cases.ts`](./cases.ts): the request in the words someone would type, every tool that answers
it, and one line on what makes it hard. Keep the set near 40 and mixed — do not add ten requests that name their tool
id, which scores the tokenizer and nothing else.
