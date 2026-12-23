# land-line

The resolvers behind line staging. `landq.sh stage` ([`landing-staging.ts`](../../plugins/integration-queue/src/landing-staging.ts)) takes one finished line (a helper's stack, named by its tip **commit id**),
puts it on today's `main@origin`, resolves the conflicts every line has, and hands it to the fleet lander.

```sh
bash "$NOTRECODE_FLEET_DIR/landq.sh" stage "$tip" "$bookmark" [--repo <landing workspace>] [--forget-workspace <name>]
```

`--repo` (or `LAND_LINE_REPO`) names the prepared landing workspace; it defaults to the current folder. The scripts in
this folder run from that workspace's own `tooling/land-line`: `jj new` changes the landing workspace while they run.

## What it does, in order

1. **Refuses a bookmark as the tip.** Bookmarks move under you (editor extensions, other workspaces, a fixer's push);
   a missing commit gets two retries for concurrent ref writes. The commit you named is pinned by a private `land-line-<bookmark>` bookmark that only staging's own rewrites move, never followed by change id (a fixer's git rebase keeps jj's change-id header, so its copy of the line looks like the line's newest version).
2. **Forgets the helper's workspace only on request** (`--forget-workspace`), and only when its `@` is empty and no
   process has its folder as working directory (`lsof`). A helper that may still be resumed keeps its workspace
   (plan-and-delegate §10.3).
3. **Rebases** each root of `main@origin..<tip>` onto `main@origin`.
4. **Resolves the routine conflicts**, first commit first, up to twelve rounds. The shared hand-edited files that used to
   conflict at every landing are gone: the research index is generated, capture stamps are one file per group and size
   budgets are set here, never by a helper.

   | Conflicted path                                                                                  | Resolution                                                                                                                                                                                                                                    |
   | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | the four budget files (web, thin TUI graph, docklayout, SDK client)                              | main's side; step 6 sets them from the measured build                                                                                                                                                                                         |
   | `*.png`, `*.webp`, `*.snap`, `apps/web/artifacts/capture-stamps/*`                               | main's side, a deletion included; the line's stamps in that commit go back to main's, so the group reads stale and is retaken                                                                                                                 |
   | `apps/cli/artifacts/render-parity/*`, `apps/tui/test/__screens__/*`                              | the line's side (`jj resolve --tool :theirs`): the gate's tests re-run them on the integrated tree and judge them                                                                                                                             |
   | `packages/ui-scenes/index.json`, `research/README.md`, `*.gen.ts`, `*.gen.json`, `*/generated/*` | main's copy; the lander regenerates it, except `packages/ui-scenes/index.json`, which no regen step writes                                                                                                                                    |
   | `pnpm-lock.yaml`                                                                                 | when it is the only conflict: main's copy, rebuilt from the merged manifests with `pnpm install --lockfile-only` (the lander commits it before its frozen install and names that commit in the verdict); beside another conflict it stays one |
   | every `*.md` (plans, docs, skills, READMEs, `VISION.md`)                                         | the conflict resolver ([`resolve-conflict.ts`](resolve-conflict.ts), below): a keyed union, then oxfmt ([`resolve.ts`](resolve.ts))                                                                                                           |
   | `apps/web/artifacts/capture-stamps.json`                                                         | merge keys only on a still-flat tree; after the split, stop and retake the affected groups                                                                                                                                                    |
   | anything else, or Markdown the resolver refuses                                                  | stops with `UNHANDLED <file>`, and the resolver prints which keys to look at: a real conflict is yours                                                                                                                                        |

5. **Refreshes dependencies** offline if missing or the line changed the lockfile or workspace manifest. The
   [lander](../land-queue/land-git.sh) checks and repairs generated files on the staged batch, not per line.
6. **Sets the size budgets from the integrated build**: the web entry and initial chunks (`apps/web/src/bundle-size.ts`),
   the docklayout eager chunk (`plugins/docklayout/test/print-bundle-size.ts`), the thin TUI import graph and the SDK
   client (their tests print the measurement when they fail). A budget within 60 B of its measurement moves to the next
   hundred above it, in one `build:` commit with a `Budget-Raise:` trailer per number. The step is
   [`set-budgets.ts`](set-budgets.ts); the lander runs the same script once per batch when two stacked lines both moved a
   budget against main alone ([tooling/land-shard](../land-shard/README.md#the-fleet-scripts-that-call-it)).
7. **Leaves stale captures to main.** A line never retakes or refuses for a capture: after each push the queue runs
   [`retake-main.sh`](../land-queue/retake-main.sh), which retakes every group `node --run captures:check` calls stale
   on main and pushes the pictures and stamps as one `test(web): retake … on main` commit.
8. **Pushes** the tip as `<bookmark>` and **enqueues** it (`landq.sh enqueue`, [tooling/land-queue](../land-queue/README.md)),
   through the same ledger intake as `landq.sh enqueue`, then returns: it never waits on the lander. `landq.sh wait <seq>`
   blocks until the verdict.

## Megaland fold

`fold.ts` folds a megaland's lines onto one tip, in order, and records for each row the status and the tip it took:

```sh
node tooling/land-line/fold.ts --repo <jj repo> --lines <lines.tsv> --base <rev> --out <fold.tsv> [--tips <tips.tsv>]
```

Each line is named by its snapshot tip commit id (`<seq>\t<bookmark>\t<tip>`, or a two-column lines file plus `--tips`
mapping bookmark to commit id). Its revisions are selected by change id, never by the snapshot's raw commit ids: an
earlier fold attempt or a branch rewrite leaves those commit ids hidden behind visible copies, and `jj rebase -r` of a
chain whose non-root revisions are hidden rewrites only the root (megaland pass 3: l-summary-briefs-rest's first
revision alone reached main). Every revision must appear in the new head; a line missing one is written as `partial`
with its missing change ids and its operation restored, so the fold tip never carries half a line. A folded row records
`tip=<full commit id>`.

## Exit codes

0 queued, 1 bad tip, 2 conflicts left, 4 push refused, 64 usage.

## One resolver, both sides

`jj` does not read `.gitattributes` merge drivers (jj issue #8071 is open), so a driver would only ever work on the
lander's git side and a person would still resolve the same conflict by hand. One script invoked from every path is what
makes the verdicts agree:

```sh
node tooling/land-line/resolve-conflict.ts <base> <main> <line> <output> <path>
# a person's rebase, in .jj/config or a shell alias (`$left` is the destination, main):
jj resolve --tool 'land-line' --config 'merge-tools.land-line.program="node"' \
  --config 'merge-tools.land-line.merge-args=["tooling/land-line/merge-tool.ts", "$base", "$left", "$right", "$output", "$path"]'
```

Callers: intake (`landq.sh stage` step 4 → [`resolve.ts`](resolve.ts), no manual resolve step), the lander's git rebase
(`tooling/land-queue/land-git.sh` → [`merge-tool.ts`](merge-tool.ts)), and any person's rebase. `merge-tool.ts` keeps
its argv and delegates, so the deployed lander copy keeps working.

Exit codes: `0` resolved (written to `<output>`), `1` a real conflict with nothing written and **three lines** on stdout
(the path, the keys or the region, and the side to look at), `3` take main's content (written) and regenerate it — the
path is one `@notrecode/runtime-contracts/generated-paths` names.

Rules, first match wins:

| Path                                                               | Verdict                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a `@notrecode/runtime-contracts/generated-paths` generated path    | main's copy, then `regen` (exit 3)                                                                                                                                                                                                                                                                |
| `*.png`, `*.webp`, `*.snap`, `apps/web/artifacts/capture-stamps/*` | main's copy (exit 0, nothing to run)                                                                                                                                                                                                                                                              |
| `apps/web/artifacts/capture-stamps.json`                           | keys merged, the line's changed stamp winning                                                                                                                                                                                                                                                     |
| `*.md`                                                             | keyed union: table rows by their first cell, list items and headings by their text; a key both sides changed differently, or a delete against an edit, is a conflict naming it; a number both sides allocated to a new entry is renumbered on the line's side (main's numbering is authoritative) |
| `*.ts`, `*.tsx`                                                    | the `weave-driver` entity merge when it is on `PATH` and `WEAVE` is not `0`, else a conflict naming the file                                                                                                                                                                                      |
| anything else                                                      | a conflict naming the file                                                                                                                                                                                                                                                                        |

A resolution never silently drops content: the merged tree is checked for two values of one key, for a line one side
added that the merge lost, and for one side's in-place edit hidden inside a region the other side rewrote; any of the
three is a refusal. Determinism: no clock, randomness, network or locale comparison (code points only), so the same
triple writes the same bytes on macOS and Linux.

Fixtures: `tooling/land-line/test/fixtures/resolve/` — one directory per real refusal (`landq/ledger.tsv`), with
`base`, `main`, `line`, `expected` when it resolves, and `expect.json` (exit code, rule, named keys, and the ledger row
the case comes from). `tooling/land-line/test/resolve-conflict.test.ts` runs them through the CLI, twice and under
another locale, and with a stub `weave-driver`.

Provenance: ported from the lead's scratch `land1.sh` (2026-12-06). Its two merge resolvers (`union.py` for Markdown
indexes, `stamps3.py` for the capture stamps) came back on 2026-12-07 as [`merge-tool.ts`](merge-tool.ts), a
`jj resolve --tool` merge tool: two lines were refused that night on a plan two lines added to and on the stamps file
of lines built before the split. Machine
paths moved into the environment and the workspace removal became opt-in and guarded.
