# @notrecode/health

Background failures that used to be only logged, as a built-in entry (`health`): `health.list`, `health.dismiss` and the
internal `health.report` fold each `source|problem` into one row with a recovery hint, and a repeating failure notifies
the configured participant's inbox once (`health.finding`).

## What it provides

| Export                                                       | Kind                       | What                                                                                                                     |
| ------------------------------------------------------------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `healthPlugin({ notifyAfter?, participant?, maxEntries? })`  | plugin (needs `SqlClient`) | `health.report`, `health.list`, `health.dismiss`; the `notifyAfter`-th failure of a streak sends one inbox notification. |
| `reportHealth` (`@notrecode/health/contracts`)               | helper                     | What a plugin calls where it used to only log a swallowed failure; never fails.                                          |
| `healthNotificationKinds` (`@notrecode/health/notification`) | notification kinds         | The `health.finding` kind and its owner, registered by whoever composes it with the notification center.                 |
| `health.list`, `health.dismiss`, `health.report`             | operation contracts        | The background failure rows: list, dismiss and report.                                                                   |

## Operations

1. `health.list` `{ source?, includeRecovered?, limit? }` → `{ entries: [{ key, source, problem, hint, state, count, firstAt, lastAt, lastError, notifiedAt }] }`, newest first.
2. `health.dismiss` `{ key }` → `{ removed }`.
3. `health.report` (internal) folds a failure into its `source|problem` row; with `notifyEveryMillis` (a check that measured a condition, not a transient failure) the first report notifies at once and a streak still failing notifies again once per window.
4. `health.startThread` takes the `key` of one failing row or the `check` of one doctor warning or failure. It returns the thread id, title, suggested text and whether the thread already existed. Creating the thread sends no message and starts no run.
5. `health.threads` lists the open threads for those rows and checks. When the threads plugin is off, it reports `available: false`.

Both thread actions require access to `health.list`. Starting a thread also requires permission to create one. The list includes a link only when the caller can read its thread through `threads.get`.

In Settings > Health, choose **Start a thread** to open the suggested text in the composer. Review and edit it before sending. Leaving without sending keeps the empty thread. **Open thread** returns to it with your edits. Archiving the thread lets you start another one.

## Design

The server labels an unresolved failure **Unconfirmed** if its last report predates this process and one full
reporting interval has elapsed since startup. A scheduled check gives its interval in `expectedEveryMillis`,
independently of its notification window. Without an interval the last report must be more than 24 hours old.
Reloading a plugin does not restart this clock. A local command without a server start time keeps the recorded state.
The list still includes unconfirmed entries, and the doctor counts them separately. Only a recovery closes the streak.

1. **Health folds, notifies once, and is reversible.** One row per `source|problem`; `count` grows within a failing streak; the `notifyAfter`-th failure sends one inbox notification (when the inbox is loaded); a `recovered` report ends the streak; `health.dismiss` removes a row. `notifyAfter: 0` still silences it.
2. **Store errors carry their recovery.** `HealthStoreError` names the SQLite database under `NOTRECODE_HOME` and how to fix it.
3. **The catalog rows ride on the entry.** `src/builtin.ts` contributes the harness exposure rows through `withCatalogRows`, importing `health-exposures.ts` dynamically so a boot that keeps health off never evaluates them.

## Tests

`pnpm exec vitest run plugins/health/test`
