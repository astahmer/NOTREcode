# @notrecode/usage

Usage attribution as the `usage` built-in entry and the thread meter: every model call records its tokens and cost against
the thread, agent, participant and account that made it.

## Subscription estimates

Usage → Overview shows, per subscription account, what its calls in the chosen dates would have cost at public API
prices, next to what the plan cost for the same dates. Usage checks the last plan reported by the official CLI
against the [monthly USD list prices](src/subscription-prices.ts). A price entered in Settings
(`usage.subscriptions`, by account id) always wins. For another currency, enter how many dollars one unit buys.
No network lookup runs. The list price excludes tax, annual billing and discounts. When Claude reports Max without a tier,
choose **5× · $100** or **20× · $200** (now called Ultra). This saves the monthly USD price in Settings,
where you can change it later. Other unclear plans offer **Add plan price** and explain why.

The month is prorated to the dates (365 / 12 days), so 7 days of a plan stand against 7 days
of use. `usage.dashboard` answers the same rows under `subscriptions`, for the CLI, tools and the web alike.

The tick marks the cost of the plan for those dates. A full bar means three times that cost. A higher multiple
still shows its number, so even 10× leaves the other bars on the same scale. Hover, focus or tap an account to see
the dollar difference, monthly price and its source, and any exchange rate.

The estimates use the model catalog
(`models.catalog.cost`): cache reads at the cached price, cache writes at 1.25 times the input price, without
long-context surcharges, discounts or tool fees. The row marks partial estimates with ≥ and names the unpriced
models in its details. When no model has a price, the comparison reads `?` instead of counting those calls as free. A call recorded twice counts twice, so a
figure is never exact. Accounts are never added up, and a plan in another currency needs its rate to be compared with
the API prices.

The design follows [ccusage](https://ccusage.com/guide/cost-modes) for recalculation from tokens,
[Cursor](https://cursor.com/docs/account/pricing) for separating included usage from charges,
[Claude](https://support.claude.com/en/articles/9797557-usage-limit-best-practices) for showing the account’s usage window
and [OpenAI](https://help.openai.com/en/articles/20001072-exporting-monthly-usage-details-from-the-api-usage-dashboard) for date filtering.

## What it provides

| Export                                                  | Kind                        | What                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usagePlugin` / `makeUsagePlugin(options)`              | plugin (needs `UsageStore`) | Implements `usage.record`, `usage.report`, `usage.thread`, `usage.watchThread`, `usage.threadTiming`, `usage.threadRoutes`, `usage.requests`, `usage.dashboard`, `usage.quotaRises`, `usage.import`, `usage.archive` and `usage.restore`; the built-in entry provides `sqlUsageStore` as the root `UsageStore` layer. |
| `UsageStore`, `memoryUsageStore`, `sqlUsageStore`       | service + layers            | Swappable usage storage. The SQL layer needs any `effect/sql` `SqlClient` and migrates itself.                                                                                                                                                                                                                        |
| `usage.*` operations (`@notrecode/usage/contracts`)     | operation contracts         | Thread usage and timing, routes, the request log, the dashboard, quota rises, import, archive, restore and the check for calls counted twice. `usage.record`/`usage.report` live in `@notrecode/runtime-contracts/usage`.                                                                                             |
| `UsageDashboards` (`@notrecode/usage`)                  | UI state                    | The Usage page's per-instance filters and open tab.                                                                                                                                                                                                                                                                   |
| `ui/usage`, `ui/thread-meter`, `tui/usage`, `cli/usage` | surfaces                    | The Usage panel, the composer meter line, the TUI screen and `notre usage`.                                                                                                                                                                                                                                           |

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
- **There is a way back**: the replaced rows are kept, and `notre usage put-back 2026-10-05` (or `2026-10` for a month) returns them exactly. A day put back is not filled again. A day that counts other calls by now, or whose month was restored, stays as it is, and the command says why.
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
