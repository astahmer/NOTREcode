# @notrecode/guards

A guard is a "done when" a program decides (plan 32 §6.4): it reads query operations, then holds the kernel's shared
clauses (`@notrecode/kernel/clause`, the triggers' `where` language) against what they returned. It never calls a model.
A goal names one with `{ "_tag": "Guard", "guardId": "…" }` in its `doneWhen`.

## Operations

| Operation        | Kind     | What it does                                                                                        |
| ---------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `guards.create`  | mutation | Stores a guard at revision 1; refused when a read is not a loaded query operation.                  |
| `guards.compile` | mutation | One model turn: a sentence to a guard over the named query operations, judged on its own fixtures.  |
| `guards.revise`  | mutation | Appends the next revision when `expectedRevision` is the latest; old revisions stay readable.       |
| `guards.get`     | query    | One guard, latest or at `revision`.                                                                 |
| `guards.list`    | query    | Every guard at its latest revision.                                                                 |
| `guards.eval`    | query    | Runs the reads and holds the clauses: `met`, `unmet` with the residual, or `unknown`.               |
| `guards.review`  | query    | The clauses in words, open fields, the verdict, per-clause hits, two passing items, the boundary.   |
| `guards.approve` | mutation | Owner only: approves the commands and URLs a revision reads, keyed by their argv and URL.           |
| `guards.consult` | query    | For `decide.ask`: the verdict, whether the revision is trusted, and the judge's remembered answer.  |
| `guards.observe` | mutation | For `decide.ask`: journals the judge's answer beside the verdict; returns the tally and a proposal. |

## Verdict

1. `unknown` when a read failed, its `complete` declaration says it is not whole (a further page, a cut list, a count short of the total), a clause read a missing field, or its pattern cannot be run (refused when the guard is saved; an older guard says why here): never `met`.
2. `unmet` when a violation was seen, even if another read was incomplete.
3. With `scope`, the clauses read each element as `item`: `satisfies` is `all` (default), `none`, `any` or `{ atLeast, atMost }`. A verdict a further page could change (`any` with no witness yet, a count short of `atLeast` or under an `atMost`) is `unknown`.
4. `olderThan` measures from `evaluatedAt`; `evidenceHash` hashes every read result.
5. A clause testing the value of an enum field needs `enumCoverage` sorting every value as fine or violating. A value the operation gains later, or one the clauses accept but the coverage calls violating, is `unknown`.
6. A `Checks` read reads the thread's newest check receipt: a failure is `unmet`; a stale receipt, one with no revision to compare or one older than `maxAgeMinutes` is `unknown`. It never runs the checks.
7. A `Command` read runs a pinned read-only `gh`, `jj` or `git` argv (no shell, no global options, a timeout, a 1 MiB cap) only after a person ran `guards.approve` for that exact argv, directory and output form. Unapproved, changed, failed, cut or undecodable output is `unknown`.
8. A `Fetch` read GETs a pinned `https` URL, or `http` to localhost, 127.0.0.1 or [::1], with no credentials, no trace headers and no redirect followed (a timeout, a 1 MiB body cap), under the same approval as a command. A user or password in the URL is refused; unapproved, changed, a status other than 2xx, a cut or undecodable body is `unknown`.
9. `maxAge: { at, minutes }` reads the output's own time: older, missing or not a time is `unknown`.
10. `forEach: "plugins.items"` calls a read's operation once per row of an earlier read (at most 50), with `"$row.<path>"` input strings; one failed row makes it `unknown`.
11. `guards.create` and `guards.revise` refuse an unfinished spec: a `<PLACEHOLDER>` left in a read input, a command argument or a clause value (a `(?<NAME>…)` group in a pattern is not one), and a clause path whose first segment is neither a read name nor `item` under a scope.

## Review

`guards.review` is what a person reads before trusting a guard. It renders the scope and each top-level clause in words,
names every field a clause tests by value that the read's contract leaves open (`Schema.Json`, free text) or does not
declare — only the clause decides those, no enum coverage can — and evaluates the guard now: per clause, how many items
it holds, fails or cannot decide on; two items the guard accepts; and the first item whose outcome alone flips the
verdict. A guard whose boundary item looks wrong is a guard whose clauses are wrong.

## Compile

`guards.compile { objective, operations, model? }` spends one model turn. The compiler sees each named operation's input
and output JSON Schema and the `GuardSpec` schema, and answers a spec, its weakenings (where the guard answers a
narrower question than the objective) and fixtures: worlds the guard must decide, each giving every read's output. The
spec is refused exactly as `guards.create` refuses one, and then nothing is stored.

A stored compiled revision is **trusted** only when the fixtures hold a `positive` (met), a `negative` (unmet), an
`empty` (the compiler says which) and an `incomplete` (unknown) world, each output decodes against the operation's real
output contract, and the guard decides every one as the compiler expected. Otherwise `distrust` says why. Trust belongs
to the compiled revision: `guards.revise` writes one with none, and `guards.review` shows it.

## Shadow journal

`decide.ask { guardId }` asks `guards.consult` first. A trusted (hand-written, or compiled and proven on its fixtures)
`met` or `unmet` answers with no model. An `unknown` or untrusted verdict goes to the judge, and the judge's answer is
journaled with `guards.observe` under the revision, the evaluator version, the `evidenceHash` and a hash of the
question, criteria, evidence and model. The same question at the same evidence is then answered from the journal
(`decidedBy: decide/guard-memo`) with no second turn. A judge `fail` beside `met`, or `pass` beside `unmet`, is a
disagreement; at three, or when a read's output contract drifted, `guards.review` and `guards.observe` propose a
revision. A person revises; nothing rewrites a guard on its own.
