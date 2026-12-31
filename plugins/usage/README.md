# @notrecode/usage

Usage attribution as the `usage` built-in entry and the thread meter: every model call records its tokens and cost against
the thread, agent, participant and account that made it.

## What it provides

| Export                                                  | Kind                        | What                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usagePlugin` / `makeUsagePlugin(options)`              | plugin (needs `UsageStore`) | Implements `usage.record`, `usage.report`, `usage.thread`, `usage.watchThread`, `usage.threadTiming`, `usage.threadRoutes`, `usage.requests`, `usage.dashboard`, `usage.cacheFalls`, `usage.quotaRises`, `usage.quotaForecast`, `usage.import`, `usage.archive` and `usage.restore`; the built-in entry provides `sqlUsageStore` as the root `UsageStore` layer. |
| `UsageStore`, `memoryUsageStore`, `sqlUsageStore`       | service + layers            | Swappable usage storage. The SQL layer needs any `effect/sql` `SqlClient` and migrates itself.                                                                                                                                                                                                                                                                   |
| `usage.*` operations (`@notrecode/usage/contracts`)     | operation contracts         | Thread usage and timing, routes, the request log, the dashboard, quota rises, the quota forecast (`@notrecode/usage/forecast-contracts`), import, archive, restore and the check for calls counted twice. `usage.record`/`usage.report` live in `@notrecode/runtime-contracts/usage`.                                                                            |
| `UsageDashboards` (`@notrecode/usage`)                  | UI state                    | The Usage page's per-instance filters and open tab.                                                                                                                                                                                                                                                                                                              |
| `ui/usage`, `ui/thread-meter`, `tui/usage`, `cli/usage` | surfaces                    | The Usage panel, the composer meter line, the TUI screen and `notre usage`.                                                                                                                                                                                                                                                                                      |

## Design

1. **Usage records are the ledger.** `usage.record` is the one fact; `usage.report`, budgets and the thread meter read it.
2. **The entry provides its SQL store.** `src/builtin.ts` declares `provides: () => import('./usage-store-sql.ts').sqlUsageStore`, so the runtime names no usage package statically; tests and smokes can still swap `memoryUsageStore`.
3. **`@notrecode/usage/testing`** re-exports the store layers and plugin for benches and smokes, allowed through the package's `notrecode.extends`.
4. **Heavy modules load lazily.** The entry's `load` imports the plugin and rows only when usage is on.
5. **Cache misses name their cause.** A row may carry `cacheMisses`, its misses split into new text, compaction, expired, rewritten, first call, switched and unclassified; `usage.dashboard` sums them for the window and the one before it. A row that names none counts as unclassified, so the causes always add up to the misses. Only Claude Code turns name causes today. The kept hours hold these sums too.
6. **Two-place contract.** `usage.record`/`usage.report` are in `@notrecode/runtime-contracts/usage`, so a hosted profile can record without this plugin; the rest live in `@notrecode/usage/contracts`.
7. **Every hour keeps its sums.** `usage_hours` holds what the calls of an hour add up to, per provider, model, participant, thread, account, project, purpose, outcome and source; a trigger adds each call as it is stored. A report, the Overview and the counts of the request log read whole hours from there, and calls only for an hour the period cuts, a run or a percentile. Calls stored before these sums existed are added up in the background: from five minutes after a start, a small step at a time, only while the server is quiet, and going on after a restart. Until an hour is done, reports count its calls themselves: a little slower, with the same answer. The sums are never cleared.
8. **A long read goes in steps.** `UsageHours.inSteps` reads about 4,000 rows, lets the server answer others, and goes on: a year of usage never holds anyone else up ([numbers](../../verification/bench/usage-reads/README.md)).
9. **The meter line is told, it does not ask.** `usage.watchThread` sends a thread's figures at once and again after each call recorded in it, at most every two seconds. A repeated, imported or restored call sends nothing.
10. **A thread keeps its sums and the times of its ended turns.** `usage_thread_sums` holds one row per thread, carried over from `usage_hours` by triggers; `usage_turns` holds how long each ended turn worked, waited and ran tools, and `usage_turn_totals` their sum. `usage.thread` and `usage.threadTiming` read those, then only what is not in them yet: the runs that changed since the last read (`runs.changedSince`) and the turns still running. The first opening of an old thread measures its turns one at a time and keeps them every 25 runs, so a stopped one goes on from there.

11. **On a phone Usage is a row of the More sheet.** `usagePhonePlace` offers it as a place of the bottom bar too (`shell.phone-bar`), out of the bar until a person adds it in Settings › Page regions.

12. **The quota forecast is an estimate from recorded readings.** `usage.quotaForecast` reads AI accounts' quota history of the last month, starts no CLI and stores nothing. When an account's present reading failed, the last recorded one stands in while it is under a day old. It carries each window forward at the pace of the last day, or at its average since the last reset while the readings reach back less than that; with neither, it says the pace is unknown. Accounts of one service are one pool: each counts as 100%, whatever its plan, because no CLI reports a plan's size, so two accounts are 200%. Their paces add up, and the coming seven days take the work from the free account that resets soonest, since quota left at a reset is lost; an account whose five-hour session is spent is not free until that resets. At its reset an account gives its 100% back and the pace goes on. An account without a reading is named and never counted, so a service it belongs to may last longer than the page says.

## The cache hit

The Usage page's "Cache hit ratio" card draws one line per model over time, whatever the window's split: the four models with the most input tokens in the window; a model with fewer than 20 requests in a bucket has no point there (the bar is a gap). The card's note gives the window's hit to one decimal. Its scale starts a few points under the lowest drawn hit, and its labels are round values (75, 80, 85 %…), which alone say where it starts.

`usage.cacheFalls` judges each model's cache hit for one UTC day (`at`, default now), counting the calls up to `at` only. A day counts for a model with at least `cacheAlert.minCalls` model calls (default 500) and some input. The judged hit is cached tokens over input tokens. Its usual hit is the median of the model's counted days among the seven before the judged day, when there are at least three. Otherwise it is compared with the other model of the same provider that had the most calls on its counted days of those seven days (at least three counted days), and only when the judged model was the most called of its provider that day. A model with neither reads `unknown` and says why nothing was compared; a model with a counted day in the judged day or the two before it still appears, with its last counted day. A model name recorded under two providers is one problem: it is fallen when either row is. A drop of `cacheAlert.dropPoints` (default 1.5) or more reads `fallen`; a drop under half of it reads `steady`; anything between reads `between`. The answer names the named cause that rose most against the baseline, and only when the named causes make up at least half of the judged day's misses (misses nobody named count as unclassified, not as a cause) and the three threads that missed the most tokens that day. The hit alert shows only ratios: no money, no token totals. The expired-text alert below shows token totals, never money.

The expired text is judged next, per model and UTC day, from the expired misses of the same calls (the cache had expired, so the text was paid for again). `usage.cacheFalls` reads the 14 days before the judged day. A day is a candidate when it counts (as above) and at most half of its misses are unclassified. The candidates are read oldest first: with fewer than three usual days so far a candidate is usual; otherwise it is compared with the median of the expired tokens of the last seven usual days. A candidate that reaches `cacheAlert.expiredFactor` times that median, and also exceeds `cacheAlert.expiredTokens`, is risen and is not added to the usual days, so a run of bad days does not become the new usual day; a run longer than the 14 read days is in the end the new usual. The judged day is measured against the usual days left, without the minimum call count. A model reads `risen`, `usual` or `unknown` (fewer than three usual days). The answer gives the tokens, the usual tokens (null when unknown), whether the day before rose, and the three threads with the most expired tokens that day.

The cache alert (health source `usage.cache`) runs once an hour, ten minutes after boot, on the current UTC day, through `usage.cacheFalls`. A fall reports a failed health entry: the model, its hit and usual hit, the comparison (only when it is another model), the largest cause and up to three threads by title (cut at 60 characters; `thread <first 8 characters>` when no title is known), in at most 500 characters. It notifies once while the entry stays open (at most every 30 days). The entry closes only when every row of its model is steady, or has no counted day in the judged day or the two before it; a model still between, or unknown with a recent counted day, keeps it open. The hint points to "Cache hit ratio" and "Cache misses" on the Usage page.

With `cacheAlert.expired` on, a model whose expired text is risen on the judged day gets a second failed health entry, `Much of the cache of <model> expired`, in at most 500 characters: the tokens paid for again that day and the usual tokens for the model (one decimal in millions, or `under 0.1 million`), and up to three threads by title. It notifies once in 30 days like the other entry. It closes only when no row of that model is risen on the judged day or the day before. Switching the setting off closes an open entry on the next look. The two entries never close or open each other: a hit fall and an expired rise on one model are two entries.

Settings, under `usage.cacheAlert`:

- `notre config set usage.cacheAlert.enabled false` stops the hourly look; `usage.cacheFalls` still answers.
- `notre config set usage.cacheAlert.dropPoints 3` sets how many points below the usual a hit must fall (0.1 to 50).
- `notre config set usage.cacheAlert.minCalls 1000` sets how many model calls a day needs before its hit counts.
- `notre config set usage.cacheAlert.expired true` also warns when much text was paid for again because its cache had expired. Off by default until it has been checked on more days.
- `notre config set usage.cacheAlert.expiredFactor 3` sets how many times the usual expired text a day must be to rise (1.1 to 100).
- `notre config set usage.cacheAlert.expiredTokens 10000000` sets how many expired tokens a day must also exceed to rise (1 to 1,000,000,000).

The `usage.cacheAlert` path is the setting's name inside the `usage` built-in's config.

## What cannot come back

A call older than 30 days is written to the usage archive and deleted from the database; its hour keeps the sums. So for
those days:

- totals, costs, tokens, failures and average times stay right, by thread, participant, model, provider, account, project and hour;
- the list of requests, the slowest and the typical response times (percentiles) and a report by run start after them, and each says from which day. `notre usage restore <month>` brings the single calls back for the list and the percentiles;
- **which run a call belonged to is lost for good**: the archive never wrote it down;
- days archived up to the morning of 25 December 2026 (usage from before 25 November) kept no thread and no participant in their sums. The archive files still have both; until a day is filled, a view by thread or participant says from which day it counts.

### Filling the old days

Off until you ask for it: `notre config set usage.archive.refill true` lets the server add those days up again from their archive files, which it only reads. It starts once every stored hour has its sums (point 7), takes a few calls at a time, only while it has nothing else to do, and only with a backup younger than a day, which it waits for and never starts. `notre config set usage.archive.refill false` stops it, also halfway: the days done stay done, and turning it on again goes on with the rest. One log line at the end says how many days were filled, which ones kept their old sums and why, and the longest time it held the server.

- **It replaces stored sums**, only when both agree on calls, tokens, costs and times, by account. A day whose files add up to something else keeps the old ones, and the log names it.
- **There is a way back**: the replaced rows are kept, and `notre usage put-back 2026-10-05` (or `2026-10` for a month) returns them exactly. A day restored is not filled again. A day that counts other calls by now, or whose month was restored, stays as it is, and the command says why.
- **What looks different afterwards**: those days show up by thread and by participant. The oldest ones, whose calls all stood at midnight, show each call in its real hour. Filled days show no tokens per second: the archive does not hold what that needs.

### Calls that count spending twice

Until 26 December 2026 three faults stored a Claude Code session's total as if one call had spent it: after a resume (`resumed-total`), at each turn of a warm process from 11 to 17 December (`running-total`), and with a call that only keeps the prompt cache warm (`keep-warm`). `notre usage check 2026-12-24` (or `2026-12` for a month) lists them and changes nothing.

- **Certainty.** `proven`: the running total a turn keeps beside its call moved by exactly that call, in a session whose CLI reports each turn alone, or a keep-warm call is that total and one more reading of the prompt. `likely`: the amounts fit and one part of the proof is missing. `unclear`: something is odd and nothing tells what the call should say.
- **Speed proves nothing.** A call's time starts at the turn's previous result, so many right calls look too fast for a model, and a wrong one can look slow enough.
- **An archived thread whose messages are in a file is not opened**, because that writes them back. The answer names it, and without its messages nothing in it is proven.
- It reads at most 200 calls or 100 messages at a time, off an index, and only while the server has nothing else to do.

`notre usage correct 2026-12-24` lists the proven ones with the amounts they should have; with `--apply` it changes them, one call per step with a pause after each.

- **All or nothing.** A step changes the call, the sums of its hour and thread, its budget and its backlog receipts in one transaction. A call stays as it is, and the answer says why, when one of these cannot follow, when a pool lease ran at its time, or when it is in the usage archive.
- **Nothing is lost.** `usage_corrections` keeps the old amounts, the fault and the proof. `--put-back --apply` gives a day or month its old amounts again.
- **It can be stopped.** A corrected call is no longer wrong, so the next run finds what is left and a run after that changes nothing.
- **It stops by itself** when one step holds the server longer than 200 ms, and does not start when the backlog has more than 10,000 receipts, which it searches for every call. The list shows both figures.
- `likely` and `unclear` calls are never changed. What caused a corrected call's cache misses is dropped, because it was told for the whole total.
