# @notrecode/guards

A guard is a "done when" a program decides (plan 32 §6.4): it reads query operations, then holds the kernel's shared
clauses (`@notrecode/kernel/clause`, the triggers' `where` language) against what they returned. It never calls a model.
A goal names one with `{ "_tag": "Guard", "guardId": "…" }` in its `doneWhen`.

## Operations

| Operation        | Kind     | What it does                                                                                      |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------- |
| `guards.create`  | mutation | Stores a guard at revision 1; refused when a read is not a loaded query operation.                |
| `guards.revise`  | mutation | Appends the next revision when `expectedRevision` is the latest; old revisions stay readable.     |
| `guards.get`     | query    | One guard, latest or at `revision`.                                                               |
| `guards.list`    | query    | Every guard at its latest revision.                                                               |
| `guards.eval`    | query    | Runs the reads and holds the clauses: `met`, `unmet` with the residual, or `unknown`.             |
| `guards.review`  | query    | The clauses in words, open fields, the verdict, per-clause hits, two passing items, the boundary. |
| `guards.approve` | mutation | Owner only: approves the commands a revision runs, keyed by their argv.                           |

## Verdict

1. `unknown` when a read failed, its `complete` declaration says it is not whole (a further page, a cut list, a count short of the total), or a clause read a missing field: never `met`.
2. `unmet` when a violation was seen, even if another read was incomplete.
3. With `scope`, the clauses read each element as `item`: `satisfies` is `all` (default), `none`, `any` or `{ atLeast, atMost }`. A verdict a further page could change (`any` with no witness yet, a count short of `atLeast` or under an `atMost`) is `unknown`.
4. `olderThan` measures from `evaluatedAt`; `evidenceHash` hashes every read result.
5. A clause testing the value of an enum field needs `enumCoverage` sorting every value as fine or violating. A value the operation gains later, or one the clauses accept but the coverage calls violating, is `unknown`.
6. A `Checks` read reads the thread's newest check receipt: a failure is `unmet`; a stale receipt, one with no revision to compare or one older than `maxAgeMinutes` is `unknown`. It never runs the checks.
7. A `Command` read runs a pinned read-only `gh`, `jj` or `git` argv (no shell, no global options, a timeout, a 1 MiB cap) only after a person ran `guards.approve` for that exact argv, directory and output form. Unapproved, changed, failed, cut or undecodable output is `unknown`.
8. `maxAge: { at, minutes }` reads the output's own time: older, missing or not a time is `unknown`.
9. `forEach: "plugins.items"` calls a read's operation once per row of an earlier read (at most 50), with `"$row.<path>"` input strings; one failed row makes it `unknown`.
10. `guards.create` and `guards.revise` refuse an unfinished spec: a `<PLACEHOLDER>` left in a read input, a command argument or a clause value (a `(?<NAME>…)` group in a pattern is not one), and a clause path whose first segment is neither a read name nor `item` under a scope.

## Review

`guards.review` is what a person reads before trusting a guard. It renders the scope and each top-level clause in words,
names every field a clause tests by value that the read's contract leaves open (`Schema.Json`, free text) or does not
declare — only the clause decides those, no enum coverage can — and evaluates the guard now: per clause, how many items
it holds, fails or cannot decide on; two items the guard accepts; and the first item whose outcome alone flips the
verdict. A guard whose boundary item looks wrong is a guard whose clauses are wrong.
