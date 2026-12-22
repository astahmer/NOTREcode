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

## Design

1. **Health folds, notifies once, and is reversible.** One row per `source|problem`; `count` grows within a failing streak; the `notifyAfter`-th failure sends one inbox notification (when the inbox is loaded); a `recovered` report ends the streak; `health.dismiss` removes a row. `notifyAfter: 0` still silences it.
2. **Store errors carry their recovery.** `HealthStoreError` names the SQLite database under `NOTRECODE_HOME` and how to fix it.
3. **The catalog rows ride on the entry.** `src/builtin.ts` contributes the harness exposure rows through `withCatalogRows`, importing `health-exposures.ts` dynamically so a boot that keeps health off never evaluates them.

## Tests

`test/health.test.ts` covers folding, notification and recovery; `test/ui-health*.effect.test.ts` and
`test/ui-health-loading.test.ts` cover the Health island and its scenes; `test/otlp-health.test.ts` proves a dead OTLP
collector's failures reach `health.list` across boots.
