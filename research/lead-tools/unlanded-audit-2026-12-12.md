# Unlanded audit — 2026-12-12 (read-only)

Owner question: *"are there other things that never landed & should?"* — sparked by `l-r75-sync` (built 12-08, refused, still not on main).

- Read-only: no workspace edited, nothing queued, nothing deleted. All `jj` ran from `/Users/astahmer/dev/notrecode-threads/agent-web-ux-integ44` with `--ignore-working-copy`; git only read (`log/show/grep/diff`), no checkout.
- Base: `origin/main` = `c95d5e6b chore(repo): stop tracking a helper's scratch handoff under .tmp/` (2026-12-12 23:58). Now = 2026-12-13 00:30 (+01:00), ages below measured from new branches' tip dates.
- Skipped as in flight (landq live batch of 7 on m1-perso + cachyos lane): `l-idle-wait-wake`, `l-guard-capture-hold`, `l-harness-jev`, `l-drop-notrecode-compat`, `l-dsh-cards2`, `l-burst-lint-a`, `l-qs-warm-restart`, `l-main-red-bash32`, `l-ghsync-b2b3` (queued 00:19), `l-ghsync-plan` (cancelled 00:03 by owner), plus the 4 heads in `land-queue.txt` (`l-drop-serve-stop`, `l-main-red-holds`, `l-burst-lint-b`).

## Method

1. Every local+remote bookmark whose tip ∉ `::main@origin`: **721 bookmarks**, `l-*` / `autofix-l-*` / `relay-*` → 646 unique commits (relay mirrors collapse).
2. Per tip: its stack (`git rev-list <tip> ^origin/main`) titles matched against all 8,156 `origin/main` titles (normalised; equal or 25+ char containment). 539/646 tips already have their own commit title on main.
3. Per surviving candidate: added-file presence on main, identifier presence (`git grep -F` on new functions/tests), own diffstat vs fork point, plus the archived patches (`archive/workspaces-2026-12-12/*.patch`, `index.tsv`, `flags-2026-12-12.tsv`) — 121 workspaces, 83 whose titles are all on main.
4. Verdicts cross-checked with 2–3 direct `git grep` probes per feature (e.g. plugins/workstream/src/sync.ts absent, `tooling/cache/test/read-any.system.test.ts` present).

**Correction on the premise:** `l-r75-sync` was **not** refused over a `VISION.md` edit. Its two refusals:
- 12-08 07:36 `gate=map` — "✗ unmapped: `runs.fence` `runs.lease` are registered but the feature map does not list them";
- 12-08 12:10 `gate=regen` — `pnpm-lock: skipped, its inputs and generated file…` (stale lock).

The `CONFLICTS VISION.md` refusals belong to the **swarm** lines (`l-r97-swarm-plan`, `l-r99-swarm-s1`, `l-r104-swarm2`, `l-r108-swarm3`, `l-r110-swarm4`, `l-r116-swarm5`) — and the swarm feature itself landed anyway (12-09, `plugins/swarm` + `packages/task-graph` on main). So reviving sync needs a feature-map row + a regen, not a VISION fight.

## MISSING — real features/fixes not on main (sorted by value, top first)

| # | Candidate | What it is (one line) | Size | Last refusal / status | Age | Revive? | Why |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `l-r75-sync` (`ec6e6b8a`; relay mirror `autofix-l-r75-sync`) | Workstream↔tracker sync engine: read/write GitHub + Linear issues from the work files (plugins/workstream/src/sync.ts, `projection.ts` both absent on main) | 35 commits, 56 files, +7,212/−123 | 12-08 12:10 `gate=regen` (stale pnpm-lock); before that `gate=map` (2 unlisted ops) | 4.9 d | **revive** | Owner priority sync/GitHub; main just gained "the tracker backend seam and a preview-only sync" (`1b686bfc`, 12-12) so the seam is fresh and the rebase is cheap |
| 2 | `r85-models` (workspace removed) | Claude/Codex runtime honesty: a turn whose CLI never printed its result **fails instead of hanging**; keeper-answer + external-turn guards | 7 commits, 717 code lines, 17 files | never queued | ≈5 d | **revive** | Claude/Codex runtime priority; a hung turn wastes a whole thread and is the failure mode most likely to eat an owner session |
| 3 | `r65-tests` + `l-r74-bench` + `l-r74-speed` + `l-r74-split` | Unit-run sharding from one queue, `bench/unit-speed` (absent on main: only `bench/typecheck` exists), remote suites split so the landing gate picks fewer files | 5+8+2+4 commits, ≈10.6k lines combined, 18+19+8+18 files | `l-r74-bench` 12-08 11:11 `gate=tests` (vitest exited 1 unnamed); `l-r74-speed` 12-07 22:41 `gate=lint`; `l-r74-split` 12-08 04:44 `gate=tests` 3 new reds | 5–6 d | **revive** (as one line) | Landing speed is a stated priority and the 3-minute gate budget is already strained; this is the only unlanded work that shortens every future landing |
| 4 | `r93-fleet` (workspace removed) | Fleet setup UX: one failed-step box with title/cause/fix/Retry and one "Add a machine" at a time; join link says what it is | 13 commits, 3,089 code lines, 96 files | never queued | ≈5 d | **revive (narrow)** | Daily driver on several hosts; a fleet step that fails today reads as a raw error. Narrow = the failure box + Retry only |
| 5 | `r110-swarm4` (partial: 5 of 12 commits missing) | Expose the five swarm commands on every channel (CLI, SDK, web, MCP) — `swarm.*` exists in `plugins/swarm` but appears in **no** generated channel table on main | +5,760 lines incl. docs/tests; 5 missing commits on a 68-file branch | 12-09 00:28 `CONFLICTS VISION.md` | 4 d | **revive (channels only)** | Golden rule 3 ("everything exposed is exposed on every channel"); swarm landed without its exposure, so the feature is CLI-invisible today |
| 6 | `vcs-hide-landed` | VCS graph hides the revisions `main` already holds behind a "Show landed" toggle (the phone-row half of the same branch landed via `l-burst-vcs-phone`) | 2 commits, 560 code lines, 25 files | never queued | 1 d | **revive** | Web UI, VCS panel the owner uses; small, fresh, isolated to `plugins/workspace-jj/src/ui/*` |
| 7 | `r93-registry` + `integ59` + `l-r93-registry-1` | One host registry of every process: serve, keepers and fleet workers register; readers ask the registry (`packages/host/src/process-registry/*`, `plugins/process-registry/*` — absent on main) | 14+13+12 commits, 3.2k+2.2k+2.5k lines, 140/99/99 files | `l-r93-registry-1` 12-08 19:53 `CONFLICTS apps/cli/src/command-aliases.ts` (twice) | 5 d | **drop** | Half of it is already covered by main's `plugins/processes` supervisor (57 files, process table + control dir); the rest is a 14-commit rebase with no user-visible feature. Revisit only if a fleet read needs a cross-process view |
| 8 | `r92-guards` + `l-r92-guards` | Share the terminal cell, command lookup, YAML header, page-dialog ask, bridge codec; lint ratchets for shell plugin names, duplicate functions and assumed paths (packages/runtime-contracts/src/terminal.ts still absent on main) | 5 commits 2,256 lines / 114 files; ratchet 1 commit +2,315 lines / 20 files | `l-r92-guards` 12-08 22:52 `gate=regen` | 5 d | **drop** | Pure refactor churn; pieces (`which.ts`, home rule `installationHomeOf`) already landed elsewhere. The lint half is better done as today's `et-*` floor sweep |
| 9 | `et-4`, `et-8`, `et-3`, `et-5`, `et-6`, `et-1` (floor sweep; `et-2` + `et-7` are in flight) | Tree-wide lint gates: `separate-yields-from-the-return`, `no-restricted-properties` (Date.now/Math.random/crypto.randomUUID), `use-named-combinators`, `prefer-effect-array-helpers`, `dispatch-unions-exhaustively`, `use-null-for-a-model-without-state` | 5,852 / 525 / 834 / 68 / 52 / 93 changed lines | never queued (built 12-12, archived tonight) | <1 d | **drop for now** | Two of the eight rules are already carried by `l-burst-lint-a` (in flight: `keep-effect-import-names`, `render-optional-children-with-and`, `use-null-for-a-model-without-state` fixtures). Land that one first; re-open the rest only if the ratchet needs them |
| 10 | `l-r93-dupes` | Duplicate burn-down: share the fuzzy ranker, YAML header, page-dialog ask, bridge codec; stop exporting unused shared helpers (knip) | 7 commits, 127 files, +3,140/−1,186 | 12-08 18:47 `gate=tests` (6 new reds, bundle budget) | 5 d | **drop** | Maintenance only, no user feature, and the 6 reds were budget noise that has since moved twice |
| 11 | `l-ex-t29` | Web: an image link that names no file says so; bracket-pasted text handling | 2 commits, 11 files, +382/−62 | 12-07 12:09 `CONFLICTS apps/web/src/web/shell/thread/attachment-io.ts` + `thread-view-part.ts` | 6 d | **drop** | Small web polish on files rewritten twice since; rebase cost ≈ benefit |
| 12 | `w3-chrome` | Workstream panel's menus open in the top layer (they clip today) | 2 commits (1 missing), 347 code lines, 9 files | `l-w3-work-menus` 12-11 15:54 "READY from the lander with no push" | 2 d | **revive (cheap)** | One-line owner-visible UI fix in the panel they use daily; the branch is 1 commit away |
| 13 | `relay-gu22-trigger-vcs` | Triggers: a `vcs` source that fires on a new commit (main has `commands`, `kernel`, `time` sources only) | 3 commits | never queued | 13 d | **drop** | Old (Nov 30) design; the landing-wake trigger (`l-idle-wait-wake`, in flight) covers the same need |
| 14 | `integ73` (6/7 missing) | Default built-in order names `workstream`; regen of aliases/exposed tables; gate tests | 7 commits, 435 code lines | never queued | 4 d | **drop** | Ordering detail; the plugin is on by default in practice |
| 15 | `integ72` (2/4 missing) | Sentence-case guard holds on today's main | 4 commits, 92 code lines | never queued | 4 d | **drop** | Guard already exists on main (`apps/web/test/sentence-case-guard*`), only the tail commit differs |
| 16 | `l5-8` | `config edit` leaves its temp directory behind (daily-driver litter) | 1 commit, 94 lines | never queued | 1 d | **revive (verify first)** | Tiny daily-driver bug; **unverified** whether today's `config edit` still leaks (needs a run) |
| 17 | `clis` | Record Claude 2.1.346 / Codex 0.177.3 in the CLI fixtures | 1 commit, 43 lines | never queued | 1 d | **drop** | Fixture bump; the versions on main moved again |
| 18 | `l-ex-t7` | Runs: a stop notice names who stopped the run | 2 commits, 19 files, +203/−45 | never queued | 9 d | **drop** | Old, and `runs` error rows were reworked since |
| 19 | `relay-gy13-analytics` | `analytics.operations` exposed as `notre`, tool and MCP | 3 commits | never queued | 13 d | **drop** | Old exposure line; the operations registry has been regenerated many times since |
| 20 | Nov 28–Dec 5 council relays (`relay-r22-int`, `relay-gr8-git`, `relay-ge8-git`, `relay-gq2-print-chat`, `relay-gq85-panel-palette`, `relay-gx11-approval-mode`, `relay-gx13-accounts-quota`, `relay-gv21-find-folded`, `relay-gu16-auto-land`, `relay-g6-error-renderer`) | One-off council outcomes (approval-mode copy, account cards at 390 px, find-vs-folded proof, auto-land, error renderer) | 1–7 commits each | never queued | 12–15 d | **drop** | Pre-rewrite; every named screen has landed again since (accounts cards, find-in-thread, approvals). Side benefit: their folders are exactly what tonight's prune removed |

Revive picks: **8 revive** (#1–6, #12, #16), **12 drop** (#7–11, #13–15, #17–20). If only two lines can move tonight: **#1 sync** and **#2 runtime turn guard**.

## Counts — other two buckets

### LANDED-EQUIVALENT (feature on main under another commit)

- **539 / 646** candidate tips: their own commit title already exists on `origin/main` (e.g. `l-r123-q2r3` → main's `87fdacc2 a calmer Questions list…`; `l-r108-swarm3` → swarm landed 12-09; all `l-codex-ask*` → the 12-11 question-card line).
- **39 / 107** of the tips whose *own* title is missing are stacks whose feature commits all landed and only a tail commit (a `build: size budgets for <bookmark>` or a capture retake) never did.
- **83 / 121** archived workspaces: every commit summary is on main.
- Notable "looked missing, actually landed": `l-vcs-phone` (via `l-burst-vcs-phone`, main's `vcs-history.ts` has the phone rules + `ToggledEmpty`), `l-r78-paths` (`installationHomeOf` home rule on main), `l-r84-update` (host-monitor `status-cpu/memory/disk.ts` on main), `l-r75-cache` (prompt cache-warm landed via `r101-cachettl`/`r104-cachedoc`: `plugins/agent-loop/src/cache-warm.ts` on main), `l-cache-any` (`tooling/cache/test/read-any.system.test.ts` + the exact title `feat(cache): read from any coordinator, write to all` on main), `l-harness-probe`/`harness-s2`/`l6-7` (`plugins/plans/test/probe.test.ts` + the exact title), `l-burst-plans`, `l-d5-composer`, `d9-find`/`l-d9-copy`, `turn-jump`, `nested-deleg`, `ws-questions`, `y1-lists`, `files-tree-resize`, `r85-pickers`/`d6-picker`/`r93-kinds`, `y7-files`, `r81-device`, `r124-landq2`/`r115-landq`, `r92-inbox`/`r95-aliases`.

### SUPERSEDED (main has a different/better implementation — named)

| Candidate | Superseded by |
| --- | --- |
| `r120-hmrb9`, `r102-hmrp3`, `integ58`, `hmr-break5`, `r111-hmrb56` (partial) | landed `r93-hmr-8`/`r93-hmr-9` (12-10: `--hot` memory bound reads RSS, page follows each build's stylesheet) — apps/web/test/served-hot-reload.system.test.ts + `packages/runtime/src/hot-plugins.ts` on main |
| `r104-effect42`, `r100-effectui` | Effect UI **4.2** migration; the repo is pinned to **4.1** (AGENTS.md) — deferred, not lost; re-open when 4.2 is adopted |
| `l-r70-ui`, `l-r86-fix`, `l-r43-platform` | later web rounds + the lint/fmt ratchet (12-09→12-12) |
| `r88-serve`, `r83-serve` | `plugins/web-auth/test/serve-once.system.test.ts` / `serve-running.system.test.ts` on main |
| `r92-inbox`, `r95-aliases` | main's `ca823cae fix(cli): answer a bare group with its declared default, and generate the inbox once` |
| `integ70`, `r128/129/132-workux*`, `l-r113-boardcli*` | main's workstream board/filters/TUI rows (all landed 12-09/10) |
| `vcs-phone` (archive copy) | `l-burst-vcs-phone` (landed) |
| `yumcss-release` | `yumcss` is consumed through the pnpm catalog on main |
| `r102-lazy` | the lazy-builtins measurements retired on 12-11 |
| `relay-gx13-accounts-quota`, `relay-gv21-find-folded` | account cards + find-in-thread landed on main |

## Caveats

- `r85-models`' exact guard string is not greppable on main (no `never printed its result` in code, only skills); the 7 commits and the file list are absent, so the feature is missing, but the *shape* of a revival may need the keeper work that landed 12-11/12 in `plugins/agent-runtimes/src/keeper/*`.
- `l5-8` (config-edit temp dir) is **unverified** — no run, no scratch home.
- 646 tips ≈ 646 title-matched; 107 needed stack checks. The never-queued Nov 28–Dec 5 `relay-*` set (10 rows above) was only title-screened, not probed file by file: they are 12+ days old and every named screen has landed since.

## Evidence

```
jj log -r 'bookmarks() ~ ::main@origin' -T 'commit_id.short(12) ++ "\t" ++ bookmarks'   # 721 rows, 646 unique tips
git log --format='%h\t%ad\t%s' origin/main                                             # 8,156 titles to match
git rev-list --format=%s --no-commit-header <tip> '^origin/main'                       # 0/35 for l-r75-sync
git diff --stat <fork> <tip>  → 56 files, 7212 insertions for l-r75-sync
git grep -F 'read from any coordinator' origin/main   → 48d9ff3ed7 (l-cache-any landed)
git grep -F 'before it spends a round' origin/main    → d9566dca1e (harness probe landed)
git grep -lF 'swarm.run' origin/main                  → plugins/swarm only, no CLI/SDK table
present? plugins/workstream/src/sync.ts → no; plugins/process-registry/* → no; bench/unit-speed/* → no;
         plugins/triggers/src/sources/ → commands, kernel, time (no vcs)
```
