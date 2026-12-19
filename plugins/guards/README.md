# @notrecode/guards

A guard is a "done when" a program decides (plan 32 §6.4): it reads query operations, then holds the kernel's shared
clauses (`@notrecode/kernel/clause`, the triggers' `where` language) against what they returned. It never calls a model.
A goal names one with `{ "_tag": "Guard", "guardId": "…" }` in its `doneWhen`.

## Operations

| Operation       | Kind     | What it does                                                                                  |
| --------------- | -------- | --------------------------------------------------------------------------------------------- |
| `guards.create` | mutation | Stores a guard at revision 1; refused when a read is not a loaded query operation.            |
| `guards.revise` | mutation | Appends the next revision when `expectedRevision` is the latest; old revisions stay readable. |
| `guards.get`    | query    | One guard, latest or at `revision`.                                                           |
| `guards.list`   | query    | Every guard at its latest revision.                                                           |
| `guards.eval`   | query    | Runs the reads and holds the clauses: `met`, `unmet` with the residual, or `unknown`.         |

## Verdict

1. `unknown` when a read failed, returned a further page (`cursor`), or a clause read a missing field: never `met`.
2. `unmet` when a violation was seen, even if another read was incomplete.
3. With `scope`, the clauses read each element as `item`: `satisfies` is `all` (default), `none` or `any`.
4. `olderThan` measures from `evaluatedAt`; `evidenceHash` hashes every read result.
