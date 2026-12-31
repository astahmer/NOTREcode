# @notrecode/activity

What happened recently, as one timeline. `activity.list` fans out over the kinds owners contribute to the internal
`activity.scan` seam, merges them newest first and reports each kind beside the entries. Nothing is stored here and
nothing runs until an operation is called: one call is one bounded read per kind.

## What it provides

| Operation       | Kind  | Notes                                                                                                                            |
| --------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------- |
| `activity.list` | query | The merged timeline, over the configured kinds, with one report per kind: `ok`, `unavailable` (no owner), `failed` or `withheld` |
| `activity.scan` | query | Internal seam: each owner contributes an impl matched on the kind (`matchKey: input => input.kind`)                              |

Defaults: `since` names no window (every row the owners still keep), `kinds` is the configured list, `limit` is 100.
`level` is a minimum (`warn` drops `info`, `error` keeps only errors). `thread` and `project` narrow the merged list;
`activity.list` re-applies every filter after merging, so an owner that over-returns is still narrowed.

## Kinds

Each kind is contributed by the plugin that owns the read, only when that plugin is loaded; a kind with no owner reports
`unavailable`, and a failing owner reports `failed` with its message, so one kind never hides the others.

| Kind       | Owner            | Read               | Persisted                          | Retention            |
| ---------- | ---------------- | ------------------ | ---------------------------------- | -------------------- |
| `run`      | `runs`           | `runs.list`        | SQLite                             | until `runs.prune`   |
| `decision` | `observability`  | `decisions.recent` | SQLite (`sqlDecisionRing`)         | newest 256 rows      |
| `trace`    | `observability`  | `traces.list`      | SQLite (tracing is off by default) | 20 000 spans / 168 h |
| `health`   | `observability`  | `health.list`      | SQLite                             | newest 500 keys      |
| `trigger`  | `triggers`       | `triggers.history` | SQLite                             | not measured         |
| `plugin`   | `plugin-host`    | `plugins.history`  | file history                       | all generations      |
| `session`  | `server-clients` | `server.history`   | SQLite                             | 30 days              |

Config writes and `events.recent` are not kinds: the first is live-only and process-local, the second a 256-entry ring
that lives as long as the process. `usage.report` aggregates only, so a turn row shows the turn, not its tokens.

## Authorization

`activity.list` is one read, but its kinds are not equally restricted: `server.history` is `@admin` today, and
`activity.list` reaches it through a nested `kernel.invoke`, which does not re-check exposure. So each kind declares the
read it needs (`activityKindReads`), and before scanning a kind `activity.list` checks the caller's `CallerGrant`:

1. No grant: the caller is the person at the keyboard of this process, so every kind is scanned.
2. A grant that misses the kind's read: the kind reports `withheld`, contributes no rows, and is never scanned.
3. A kind absent from `activityKindReads`: `withheld` too. A new kind is never readable by a restricted caller by
   forgetting to declare its read.

The `withheld` message names the read and says how to get it: ask an admin, or run `notre activity` on the NOTREcode server.

## Entry shape

`{ id: '<kind>:<key>', kind, at, level: 'info'|'warn'|'error', title, detail, thread, project, inspect }`. Fields are
enumerated, never spread from an owner's row; `title` is cut to 200 characters and `detail` to 500. `inspect` is the
command that digs in (`notre runs inspect <id>`, `notre traces get <id>`), or `null` when the owner has no deeper read.

## Exposure and panel

`src/exposures.ts` holds the data the runtime built-in turns into contributions: `activity.list` as a tool with a text
render (the non-ok kinds print under the entries) for every channel, `activity.scan` as internal, and the `Activity`
panel kind (module `activity.js`, `multiple: true`). They live here, not in the plugin, because this package depends on
`@notrecode/kernel` and `effect` only.

## Tests

`pnpm exec vitest run plugins/activity`
