# @notrecode/usage

Usage attribution as the `usage` built-in entry and the thread meter: every model call records its tokens and cost against
the thread, agent, participant and account that made it.

## What it provides

| Export                                                  | Kind                        | What                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `usagePlugin` / `makeUsagePlugin(options)`              | plugin (needs `UsageStore`) | Implements `usage.record`, `usage.report`, `usage.thread`, `usage.threadTiming`, `usage.threadRoutes`, `usage.requests`, `usage.dashboard`, `usage.quotaRises`, `usage.import`, `usage.archive` and `usage.restore`; the built-in entry provides `sqlUsageStore` as the root `UsageStore` layer. |
| `UsageStore`, `memoryUsageStore`, `sqlUsageStore`       | service + layers            | Swappable usage storage. The SQL layer needs any `effect/sql` `SqlClient` and migrates itself.                                                                                                                                                                                                   |
| `usage.*` operations (`@notrecode/usage/contracts`)     | operation contracts         | Thread usage and timing, routes, the request log, the dashboard, quota rises, import, archive and restore. `usage.record`/`usage.report` live in `@notrecode/runtime-contracts/usage`.                                                                                                           |
| `UsageDashboards` (`@notrecode/usage`)                  | UI state                    | The Usage page's per-instance filters and open tab.                                                                                                                                                                                                                                              |
| `ui/usage`, `ui/thread-meter`, `tui/usage`, `cli/usage` | surfaces                    | The Usage panel, the composer meter line, the TUI screen and `notre usage`.                                                                                                                                                                                                                      |

## Design

1. **Usage records are the ledger.** `usage.record` is the one fact; `usage.report`, budgets and the thread meter read it.
2. **The entry provides its SQL store.** `src/builtin.ts` declares `provides: () => import('./usage-store-sql.ts').sqlUsageStore`, so the runtime names no usage package statically; tests and smokes can still swap `memoryUsageStore`.
3. **`@notrecode/usage/testing`** re-exports the store layers and plugin for benches and smokes, allowed through the package's `notrecode.extends`.
4. **Heavy modules load lazily.** The entry's `load` imports the plugin and rows only when usage is on.
5. **Cache misses name their cause.** A row may carry `cacheMisses`, its misses split into new text, compaction, expired, rewritten, first call, switched and unclassified; `usage.dashboard` sums them for the window and the one before it. A row that names none counts as unclassified, so the causes always add up to the misses. Only Claude Code turns name causes today. The kept hours hold these sums too.
6. **Two-place contract.** `usage.record`/`usage.report` are in `@notrecode/runtime-contracts/usage`, so a hosted profile can record without this plugin; the rest live in `@notrecode/usage/contracts`.
7. **Every hour keeps its sums.** `usage_hours` holds what the calls of an hour add up to, per provider, model, participant, thread, account, project, purpose, outcome and source; a trigger adds each call as it is stored. A report, the Overview and the counts of the request log read whole hours from there, and calls only for an hour the period cuts, a run or a percentile. Calls stored before these sums existed are added up in the background: from five minutes after a start, a small step at a time, only while the server is quiet, and going on after a restart. Until an hour is done, reports count its calls themselves: a little slower, with the same answer. The sums are never cleared.
8. **A long read goes in steps.** `UsageHours.inSteps` reads about 4,000 rows, lets the server answer others, and goes on: a year of usage never holds anyone else up ([numbers](../../verification/bench/usage-reads/README.md)).

## What cannot come back

A call older than 30 days is written to the usage archive and deleted from the database; its hour keeps the sums. So for
those days:

- totals, costs, tokens, failures and average times stay right, by thread, participant, model, provider, account, project and hour;
- the list of requests, the slowest and the typical response times (percentiles) and a report by run start after them, and each says from which day. `notre usage restore <month>` brings the single calls back for the list and the percentiles;
- **which run a call belonged to is lost for good**: the archive never wrote it down;
- days archived before 25 December 2026 kept no thread and no participant in their sums. The archive files still have both; until a restore, a view by thread or participant says from which day it counts.
