# What should a browser code viewer for change sets, PRs and revision ranges look like, with a filterable tree and language-server navigation on any revision? (2026-12-20)

**Answer.** Build one read-mostly code viewer on CodeMirror 6 (merge view for diffs), not Monaco, and make it the
single diff and code renderer: the Review panel switches to it. Copy GitHub's "Files changed" tree (status letters,
Viewed that resets when the file changes, `t` finder), Sourcegraph's revision-pinned navigation (hover card, definition,
references grouped by file, a "partial" badge when results are approximate) and Gerrit's keyboard flow (`j/k` file,
`n/N` hunk). Language-server navigation runs on a read-only export of the viewed commit, owned and swept, with the live
workspace reused when the commit is the working copy. Departures: Shiki stays the only highlighter (applied as
CodeMirror decorations, one-implementation rule), no minimap and no tree-sitter in v1, and code from an untrusted author
gets no language server until a person trusts it.

Owner ask, 2026-12-20: "un plugin genre monaco editor … l'ouvrir via vcs … consulter une PR, une diff ou whatever via
un éditeur … un système de filtre tree sur le côté et naviguer de fonction en fonction via le LSP". This reverses the
`editor` REJECT of [plans/23](../plans/23-dshfiles-review.md) ("Not an IDE"): the viewer stays read-mostly, editing is
out of scope. Chain: `megacook` (ask-rephrased → replicate-best → ask-council), 2026-12-20.

## The question

A person supervising agents reads change sets several times a day (a thread's change set, a PR, a range A..B, a file
at a revision) and today cannot follow the code: no go to definition, no references, no outline, no next function,
unless they check the revision out in an IDE. What viewer, opened from any VCS context, gives IDE-grade navigation on
the viewed revision, both diff sides included, without becoming an IDE, and works at 390 px and by keyboard?

Constraints: every capability is an operation on every channel; one implementation per concern (one diff renderer,
one highlighter); every snapshot and server process names its owner and is swept; nothing costs at startup; phone
390 px with 44 px targets.

## Seats

Only the Claude provider was signed in on this machine (no OpenCode Go account, no Codex or OpenCode CLI): seats were
Claude Opus 5.5 and Claude Fable 5.2, owner-approved ("Claude seulement") as a single-provider council. Answers
verbatim in `.tmp/megacook/2026-12-20/r{1,2,3}/`. Not validated by `council:check` (it refuses one provider).

| Round                      | Opus | Fable |
| -------------------------- | ---- | ----- |
| 1 (neutral need, no score) | —    | —     |
| 2 (our default)            | 7    | 7     |
| 3 (folded default)         | 7    | 8     |

## References

| Reference                                                                  | Kind                    | Proposed by | How we know                         |
| -------------------------------------------------------------------------- | ----------------------- | ----------- | ----------------------------------- |
| GitHub PR "Files changed" + code view                                      | leader (review)         | Opus, Fable | _(recall)_; docs to capture         |
| Sourcegraph                                                                | leader (navigation)     | Opus, Fable | _(recall)_; docs to capture         |
| Gerrit                                                                     | leader (keyboard)       | Fable       | _(recall)_                          |
| github.dev / vscode.dev                                                    | open source (Monaco)    | Opus, Fable | _(recall)_                          |
| Google Critique + Kythe                                                    | other domain (internal) | Opus        | _(recall)_, published papers        |
| CodeMirror 6 + `@codemirror/merge`                                         | open source (component) | Opus, Fable | _(recall)_; check installed version |
| LSP 3.17 (definition, references, hover, documentSymbol, UTF-16 positions) | standard                | —           | _(recall)_                          |
| WAI-ARIA APG tree view                                                     | standard (tree)         | —           | _(recall)_                          |

Couldn't check: every value above is from the seats' and our recall; the replica slice captures each reference's
screens and reads CodeMirror's installed types before it depends on any value (golden rule 19).

## Findings → verdict

| Finding                                                                                                                                                                                                       | Who                         | Constraint that makes it work                           | notrecode today                                | Verdict                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------- |
| CodeMirror 6 over Monaco (~150 kB vs ~2 MB, touch, lazy modules)                                                                                                                                              | both seats, every round     | Read-mostly, phone, entry budget                        | no editor; Shiki in chat                       | copy                                                                       |
| One renderer: the viewer replaces the Review panel's diff renderer                                                                                                                                            | Fable r2                    | One concern, one implementation                         | Review panel draws its own unified/split diff  | copy                                                                       |
| Shiki as CodeMirror decorations, in a worker, viewport first, plain text over a size cap                                                                                                                      | Opus r2, both r3            | One highlighter app-wide; Shiki is not incremental      | Shiki in chat                                  | adapt                                                                      |
| Lezer grammars for a free syntax tree (outline fallback, fold)                                                                                                                                                | Fable r2                    | Incremental editing                                     | —                                              | skip: second highlighter; fold by indentation, outline from documentSymbol |
| Revision-pinned URL holding source + path + line + side                                                                                                                                                       | both                        | Shareable navigation                                    | typed URL-state API exists                     | copy                                                                       |
| `vcs.resolveSource` (change set / revision / range / PR / file → base, head, files)                                                                                                                           | Fable r2                    | One operation for viewer, agent, CLI                    | `vcs.diff`, `vcs.file`, `reviews.threadDiff`   | copy                                                                       |
| Snapshot = plain export by commit id, not `jj workspace add`; live workspace reused when commit = working copy                                                                                                | both r2                     | Op log stays clean; cleanup is `rm`                     | none                                           | copy                                                                       |
| Dependency folders linked read-only; `partial` when the lockfile differs; per-owner server cache dir                                                                                                          | both r2–r3                  | Servers need `node_modules`/`target`; they write caches | —                                              | copy                                                                       |
| Snapshot servers capped by memory (default 2), head warm, base lazy, idle kill 10 min                                                                                                                         | both r2                     | rust-analyzer weighs GBs                                | lazy pool per workspace root                   | copy                                                                       |
| Untrusted code: no language server on a snapshot whose author is not trusted (fork PR) until a person trusts it                                                                                               | Fable r3                    | build.rs, proc macros, npm scripts run inside servers   | project trust exists                           | copy                                                                       |
| Position contract `{source, side, path, line, col}`, col in UTF-16, results carry commit id and `partial`                                                                                                     | Opus r2–r3, Fable r3        | Two sides of one path differ; LSP counts UTF-16         | `code.renamePreview` already UTF-16            | copy                                                                       |
| `gd` outside the change set opens that file at the same revision, pushes history                                                                                                                              | Fable r3                    | Navigation never leaves the revision                    | —                                              | copy                                                                       |
| Token filter bar (`status: lang: path: is:unviewed changed:only generated:`) + chips, URL state, folder counts, single-child folders collapsed                                                                | both                        | GitHub/Linear query habits                              | Review tree, no filter                         | copy                                                                       |
| Viewed keyed by the hunks' hash (goes stale when the diff changes); comments re-anchored by (change id or commit id, path, line, side, line hash), "Outdated" otherwise                                       | Opus r3, Fable r2–r3        | jj rewrites commit ids on amend                         | `reviews.markViewed` fingerprints; annotations | copy; existing marks and comments migrate in the same change (pre-release) |
| PR refs under `refs/pr/N/{head,base}`, owned by the GitHub plugin, swept after crash or close; diff from merge-base; a fork that cannot be fetched gets a typed error with a hint                             | both                        | Base tip ≠ what the PR changes                          | GitHub plugin syncs issues only                | copy                                                                       |
| Phone: unified diff forced (no `s`), bottom bar 44 px (file, hunk, viewed, outline), tree and filter as a drawer, tap a symbol opens the hover/definition/references sheet, long-press stays native selection | both r2–r3                  | 390 px, no keys                                         | Review panel one column at 390                 | copy                                                                       |
| Keys `j/k n/N ]/[ gd gr K o t v u c s ?`, Alt-← back through browser history; no Ctrl-o (browser owns it); keys stop in the comment box                                                                       | Opus, Fable, Gerrit         | Keyboard-only use                                       | `n`/`N` in Review                              | copy                                                                       |
| Viewer navigation (`open`, `goto`) are operations; they target a panel instance id, open one when none is open, else a typed error                                                                            | Opus r3, Fable r2           | Agents drive the UI through commands                    | page commands exist                            | copy                                                                       |
| Blast radius: callers of changed symbols outside the diff; callee-first file order                                                                                                                            | Opus r1, Fable r1           | Agent changes a signature, misses a caller              | —                                              | defer, off by default (spends server time)                                 |
| Minimap                                                                                                                                                                                                       | Monaco/vscode.dev           | Long files on desktop                                   | —                                              | skip v1                                                                    |
| Tree-sitter fallback                                                                                                                                                                                          | both r1, dropped by both r2 | Instant outline                                         | —                                              | skip v1                                                                    |
| Sourcegraph cross-repo search, precomputed SCIP index                                                                                                                                                         | Sourcegraph                 | Many repositories                                       | —                                              | skip                                                                       |

## Slices

1. `vcs.resolveSource` and `vcs.snapshot` (export, owner, sweep, live reuse, lockfile → partial).
2. `code.definition`, `code.references`, `code.hover`, `code.outline` on the position contract, snapshot pool capped by
   memory, trust gate for untrusted authors.
3. The viewer panel (CodeMirror 6 lazy island, Shiki worker decorations, merge view, tree with token filter, keys,
   phone bar and sheet, URL state), "Open in viewer" on revisions, ranges, change sets and PRs on every channel.
4. The Review panel switches to the viewer's renderer; viewed marks and comment anchors migrate.
5. PR source in the GitHub plugin (refs, sweep, merge-base, fork error).
6. `replicate-best` §4–§5: captures next to GitHub and Sourcegraph at 1280 and 390, visual council to median ≥ 8.

Budgets to measure before slice 3 lands (none set yet): first paint of a 5k-line file on a phone-class CPU, memory per
snapshot server, first hover after open.

## Visual council (slice 6)

Three rounds compared the viewer's screens with GitHub's and Sourcegraph's at 1280 and 390 px, each side scored 1–10
on layout, density, type, states and polish. The bar is a median of 8; no round reached it.

| Round | Date       | Build       | Pairs | Our median (Opus / Fable / overall) | Reference median | Passed |
| ----- | ---------- | ----------- | ----- | ----------------------------------- | ---------------- | ------ |
| 1     | 2026-12-20 | `841ed4ee3` | 12    | 5 / 6 / 6                           | 8                | no     |
| 2     | 2026-12-21 | `c2e10e78e` | 12    | 7 / 7 / 7                           | 7                | no     |
| 3     | 2026-12-21 | `84a33e5ff` | 13    | 7 / 7.5 / 7                         | 7                | no     |

Caveats, so the scores are read for what they are:

- Single-provider council: Claude Opus 5.5 and Claude Fable 5.2 only, owner-approved for this run, so
  `node --run council:check` does not validate it.
- Blinding was broken in round 1 (both seats told our side by its chrome) and partial after it (chrome cropped, sides
  shuffled per pair in round 3).
- The reference images were reused from one round to the next, so a reference's score moved with the seats, not with
  the reference.
- Both seats answered in the caveman style their global instructions ask for; the scores were read from the answers.
- Round 3 has no untrusted-source capture (the trust banner needs a fork pull request on a GitHub remote) and dropped
  the no-workspace capture: `changeset:<thread>` for a thread without its own workspace shows the project checkout's
  changes instead of an empty state.

Prompts, answers, pairs and unblinding are in `.tmp/code-viewer/2026-12-20/visual-r{1,2,3}` (round 2's prompt is
`council-r2-prompt.txt`). The open claim is row L6 of plans/17.
