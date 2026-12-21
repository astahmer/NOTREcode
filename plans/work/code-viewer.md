# Code viewer (working plan)

The owner's 2026-12-20 ask (VISION line "Read any change in a code viewer opened from version control"), decided in
[research/code-viewer-2026-12-20.md](../../research/code-viewer-2026-12-20.md): one read-mostly CodeMirror 6 viewer for
change sets, revisions, ranges, pull requests and files at a revision, with a filterable tree and language-server
navigation pinned to the viewed commit. This plan fixes the shared contracts so four builders work in parallel, each in
its own directories, without talking to each other. Integration branch: `feat/code-viewer`.

## Slices

| #   | Slice                                                                                                                       | Builder   | State                       |
| --- | --------------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------- |
| 0   | Shared contracts (this plan, `vcs-source-contracts.ts`, code-intel navigation contracts, `@notrecode/code-viewer` contracts) | lead      | done                        |
| 1   | `vcs.resolveSource`, `vcs.snapshot` (export, owner, sweep, live reuse, lockfile → partial), `vcs.snapshot.release`, `vcs.source.trust`, default `vcs.pullRequest.refs` | vcs       | integrated on `feat/code-viewer` (2026-12-20); `vcs-source.system` green locally (2026-12-20, `cv/system-tests`), fleet run pending |
| 2   | `code.definition`, `code.references`, `code.hover`, `code.outline`; snapshot server pool capped by count and memory; trust gate | code-intel | integrated on `feat/code-viewer` (2026-12-20); `navigation.system`, `lsp.system` and the other code-intel system files green locally (2026-12-20, `cv/system-tests`), fleet run pending; CLI recording and screenshots are debt L4 |
| 3   | Viewer panel (CM6 lazy island, Shiki decorations, merge view, tree + token filter, keys, phone bar and sheet, URL state); `viewer.open`, `viewer.goto`, `viewer.watch`; "Open in viewer" on every channel | viewer    | integrated on `feat/code-viewer` (2026-12-20), in the standard profile; open-in-viewer entry points built on `cv/entry-points` (2026-12-20: revision and range menus, PR rows, thread header, palette, pinned path opener, `notre viewer open <text>`), Review card action left to slice 4; `viewer-watch.system` drives open, goto and watch across a real `notre serve` (2026-12-20, `cv/system-tests`) |
| 4   | Review panel draws with the viewer's renderer; viewed marks keyed by hunk hash and comment anchors migrate                   | viewer (after 3) | done on `cv/review-renderer`: shared `code-view` kit entry, hunk-hash viewed marks, anchored comments with Outdated, viewer `c`, off-thread Shiki with `code-viewer.highlightMaxBytes`; screenshots not refreshed |
| 5   | `vcs.pullRequest.refs` in the GitHub plugin (refs under `refs/pr/N/{head,base}`, owner, sweep, merge base, fork error)        | github-pr | integrated on `feat/code-viewer` (2026-12-20); the exposure row lives in workspace only; fetches through `@notrecode/workspace/git`; `pull-request-refs.system` green locally (2026-12-20, `cv/system-tests`), fleet run pending |
| 6   | `replicate-best` §4–§5 captures at 1280 and 390, visual council median ≥ 8                                                   | lead      | three rounds run (2026-12-20/21, single-provider Claude council): medians 6, 7, 7, below the bar of 8; captures and scores in `.tmp/code-viewer/2026-12-20/visual-r{1,2,3}` |

Resume here: the review findings pass on `feat/code-viewer` (2026-12-21) is committed: commit trust is decided by
which refs hold the commit (a commit only `refs/pr/*` holds is untrusted by revision, range, file and on a base side),
the viewer asks navigation at the base side's own path and drops answers for a file it left, Back keeps 100 places,
code-intel's snapshot owners no longer race a stopped server's release, the sweep lets go of a threadless owner after a
day, and titles say "Changes of <thread>". Open: slice 6 (visual council at median 7 after three rounds; the round-3
notes list what to fix next), the Review context card's "Open in viewer" action (needs a card-action seam in
`plugins/reviews`), the shared file tree (plans/31), existing comments in the viewer (plans/31), routing `viewer.open`
to the asking person's page (plans/31), workspace-package line numbers from the live checkout (plans/17 L5), an empty
state for `changeset:<thread>` without its own workspace, the fleet run of `vcs-source`, `navigation`, `lsp`,
`pull-request-refs`, `viewer-watch` and `thread-diff` system tests, knip caps for `@notrecode/workspace/git`, then land.

## Contracts (frozen for the batch)

A builder never edits a contract another builder reads. A contract change goes through the lead, who changes it for
everyone in one commit. Adding an optional output field to one's own operation is allowed if no other builder decodes
that output with a closed Schema.

| Contract file                                       | Holds                                                                                                                                                                                                                                                                      | Read by              |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `plugins/workspace/src/vcs-source-contracts.ts`     | `CodeSource` (`ChangeSet`/`Revision`/`Range`/`PullRequest`/`File`), `SourceSide`, `SourceRevision`, `SourceFile`, `PullRequestRefs`, `VcsSnapshot`, `SnapshotOwner`, `SourceError`; ops `vcs.resolveSource`, `vcs.snapshot`, `vcs.snapshot.release`, `vcs.source.trust`, `vcs.pullRequest.refs`; errors `VcsSourceMultiRepo`, `VcsSideMissing`, `VcsSnapshotFailed`, `PullRequestProviderMissing`, `PullRequestNotFound`, `PullRequestUnfetchable`, `PullRequestForgeFailed`. Exported as `@notrecode/workspace/vcs-source-contracts`. | all four             |
| `plugins/code-intel/src/contracts.ts`               | position contract (`source`, `side`, `path`, `line`, `col` in UTF-16), `CodeLocation`, `CodeReferenceFile`, `CodeOutlineSymbol`; ops `code.definition`, `code.references`, `code.hover`, `code.outline` (`codeNavigationOperations`); settings `navigation`             | code-intel, viewer   |
| `plugins/code-viewer/src/contracts.ts`              | `ViewerLocation`, `ViewerPanelId`, `ViewerRequest`; ops `viewer.open`, `viewer.goto`, `viewer.watch`; errors `ViewerPanelNotFound`, `ViewerPanelAmbiguous`, `ViewerNoPage`; page command ids `page.codeviewer.open`, `page.codeviewer.goto`                               | viewer               |

`vcsSourceOperations`, `codeNavigationOperations` and `viewerOperations` are not yet spread into any registered
operation list: each builder moves its own list in together with the implementations, exposure rows and regenerated
tables, so no build serves an operation without an implementation.

## Builders: scope and ownership

Ownership is by path. A builder edits only the paths it owns; everything else is read-only to it. Generated files and
the shared test pins (`apps/cli/src/exposed/builtin-operations.gen.ts`, `packages/sdk/src/generated/operations.ts`,
`apps/cli/test/exposure-audiences.snapshot.json`, `apps/cli/test/command-budget.json`, `apps/web/src/web/plugin-islands.gen.ts`,
`packages/runtime/distribution.json`, `pnpm-lock.yaml`, `VISION.md`, `plans/work/README.md`) are regenerated or edited by
the lead at integration, from the builders' notes: a builder lists the rows it needs in its report instead of editing them.

### vcs (slice 1)

- Owns: `plugins/workspace/src/vcs-source*.ts` (new impl modules, e.g. `vcs-source.ts`, `vcs-snapshot.ts`),
  `plugins/workspace/src/vcs-history.ts`, `plugins/workspace/src/vcs-contracts.ts` (only to spread
  `vcsSourceOperations` into `vcsOperations`), `plugins/workspace/src/exposures.ts`, `plugins/workspace/src/plugin.ts`,
  `plugins/workspace/src/builtin.ts`, `plugins/workspace/src/git.ts`, `plugins/workspace/src/jj.ts`,
  `plugins/workspace/test/vcs-source*`, `plugins/workspace/test/vcs-snapshot*`, `plugins/workspace/README.md`,
  `plugins/workspace/features.json`, `plugins/workspace/package.json` (`cliGroups` summary only).
- Must not touch: `vcs-source-contracts.ts` (frozen), `plugins/leftovers/**` (use `leftovers.own`/`leftovers.disown`,
  or a scan/reap impl inside workspace), code-intel, workstream-github, code-viewer, reviews, annotations.

### code-intel (slice 2)

- Owns: `plugins/code-intel/src/**` except the frozen navigation contracts block, `plugins/code-intel/test/**`
  (including `test/fixtures/fake-lsp.mjs`), `plugins/code-intel/README.md`, `features.json`, `package.json`
  (`cliGroups` summary).
- Must not touch: `plugins/workspace/**`, `plugins/code-viewer/**`, `packages/runtime-contracts/**` (trust reads go
  through `invokeEncoded('trust.status', …)` and `vcs.snapshot`'s `trusted`).

### github-pr (slice 5)

- Owns: `plugins/workstream-github/**` (new modules `src/pull-request-refs.ts`, its tests, its leftovers kind, README,
  features.json, `package.json` dependency on `@notrecode/workspace`).
- Must not touch: `plugins/workspace/**` (the default `vcs.pullRequest.refs` impl is the vcs builder's),
  `plugins/backlog/**` and `plugins/pr-steward/**` (reuse `makeGithubGh` from backlog by import, do not copy it).

### viewer (slice 3)

- Owns: `plugins/code-viewer/**` (package scaffold, island, ui-metadata, impls, scenes, tests, README, features.json,
  artifacts), `packages/web-plugin/src/*tree*` and a new `*.kit.ts` only when the tree moves into the kit.
- Must not touch: `plugins/reviews/**` (slice 4 comes after), `plugins/tools-core/src/ui/files.ts`, the workspace and
  code-intel plugins, `apps/web/src/vite-config.ts` (list the `pageDependencies` rows it needs; the lead adds them).
- Built on `cv/viewer` (2026-12-20). Rows the lead applies at integration: `pageDependencies` for `@codemirror/state`,
  `view`, `merge`, `language`, `search` in `apps/web/src/vite-config.ts`; `@notrecode/code-viewer` in
  `apps/web/package.json`, `packages/runtime/distribution.json`, the default profile and the builtin order lists; the
  regenerated plugin islands (`ui/viewer`, `ui/opener`), CLI and SDK operation tables, exposure-audiences snapshot,
  command budget and bundle budgets; `tooling/ui-scenes/index.json`; the VISION line and feature-map row. The `c`
  comment key and hunk-keyed viewed marks move to slice 4.

## Decisions taken here

| Decision                                                                                                                         | Status  |
| -------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Source, snapshot and PR-seam contracts live in the workspace plugin (`vcs-source-contracts.ts`), a light module code-intel, the GitHub plugin and the viewer import | DECIDED |
| A range's and a change set's base is the fork point (merge base), like a pull request's                                          | DECIDED |
| A multi-repo change set is read one repository at a time: `VcsSourceMultiRepo` lists each `root` to pass                         | DECIDED |
| `vcs.snapshot` is a mutation (idempotent) that writes only notrecode's cache; `vcs.snapshot.release` drops one owner              | DECIDED |
| A fork's head is trusted per head commit with `vcs.source.trust { confirm: true }`; a new push needs trusting again              | DECIDED |
| `vcs.pullRequest.refs` writes only `refs/pr/*`; the workspace's default impl fails with `PullRequestProviderMissing`              | DECIDED |
| Navigation answers report (`note`, `hint`) instead of failing for a missing or untrusted server; source errors still fail         | DECIDED |
| Viewer plugin id `code-viewer`, operations `viewer.*`, page commands `page.codeviewer.*`; a panel counts as open while its `viewer.watch` lives | DECIDED |
