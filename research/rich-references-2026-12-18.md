# How should a chat that shows agent replies turn the ids they write into references? (2026-12-18)

Owner, 2026-12-18: rich references with hover cards wherever agent and chat text is drawn, for land numbers (`1702`),
thread short ids (`67cd`), commit ids (`8e4eb474`), jj change ids (`nruytkwv`), ask ids (`^ask00003`) and trigger ids
(`trg_79b3f74c`); bare numbers are ambiguous, so change the pattern if needed and tell agents how to write ids. Ran
`ask-rephrased` (the need described neutrally), `replicate-best`, then `ask-council` with Claude Opus 5.5 and GPT 6.3
Astra (the DeepSeek Flash seat refused: usage limit, then an invalid credential).

## What the best tools do

| Tool   | Reference grammar                                         | Chip text         | Hover                           | Unresolved     |
| ------ | --------------------------------------------------------- | ----------------- | ------------------------------- | -------------- |
| GitHub | `#123`, `owner/repo#123`, `GH-` autolinks, 7+ hex commits | the id as written | hovercard: title, state, author | plain text     |
| Linear | `ENG-42` (team key + number)                              | id, then title    | issue preview                   | plain text     |
| Slack  | `<@U123>`, `<#C123>` encoded at send                      | display name      | profile card                    | "unknown" mark |
| Notion | `@` mention stored as an object                           | page title        | page preview                    | "no access"    |
| DSH    | `jj:<id>`, `b:<id>` typed tokens                          | revision title    | revision graph card             | raw text       |

Taken: a typed `kind:id` grammar (DSH, GitHub autolinks), the id kept as written (GitHub, Linear), a hover card holding
the title and state (GitHub hovercards), and an unresolved id left as plain text (GitHub, Linear). Rejected: sigils such
as `#1702` (they clash with Markdown headings and PR numbers) and bare untyped shapes in prose.

## Council (round 2: Opus 7/10, Astra 8/10)

Both seats agreed: keep the id as written in the chip; require `kind:id` in prose and never link a bare number; skip
fenced code; leave an ambiguous match as text; let a phone tap pin the card. Their further ideas (resolve once at save
time, tell the agent which refs resolved to nothing, mark a rewritten jj change, backlinks, typed `ref` fields in tool
results, at least 6 characters for a thread id) are deferred in plans/31-deferred.md.

## Grammar

`land:1702`, `thread:67cd6304`, `commit:8e4eb474`, `jj:nruytkwv`, `ask:nvcqa71p` (and the ask's own shapes `ask00003`
and `^nvcqa71p`), `trg_79b3f74c`. A bare integer never links.
