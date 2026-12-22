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
5. **Two-place contract.** `usage.record`/`usage.report` are in `@notrecode/runtime-contracts/usage`, so a hosted profile can record without this plugin; the rest live in `@notrecode/usage/contracts`.
