# Triage — cachyos/l-* leftovers, 2026-12-11 (d1-lander-2)

Every line below was decided by content, not by title: for each commit the line adds over its merge base with
`main@origin`, every changed file was probed against a clean checkout of main (forward apply = the change is missing,
reverse apply = main already has it, neither = main moved those lines). One line of evidence each.

## Landed tonight (for context)

| bookmark | tip | what |
| --- | --- | --- |
| `l-md-list-enter` | `314787fa` | Markdown list Enter continuation, fmt-wrapped |
| `l-subagents-r4` | `49e5c1c4` | turn subagent list, round 4 (13 commits, 0 deletions) |
| `l-codex-ask22` | `6006738446af` | the Codex question card chain + Opus r13's four fixes, queued |
| `l-styles-gate` | `9802b3e7` | stylesheet hover/pane rules as a tree guard, out of the quarantined build |
| `l-r104-ccache` | `3f651f8f` | compile-cache pruning (one build's entries per home) |
| `l-shot-steps` | `90b0e3f5` | `verify shot --type` types into a search box |

## Superseded or obsolete — do not land

### cachyos/old/* (10 of 13; 3 already on main by title: token-edit-reload, r93-hmr-9, landq-lockowner)

| bookmark | tip | evidence |
| --- | --- | --- |
| `cachyos/old/autofix-r93-hmr-5` | `09399583` | autofix budget commit for a line that landed later; its caps are obsolete against today's measurements (a gate autofixes budgets itself, see `l-md-list-enter` → `314787fa` "build: size budgets …") |
| `cachyos/old/autofix-r87-width` | `214eedd` | same: obsolete budget caps |
| `cachyos/old/autofix-r74-bench` | `320826e8` | same: obsolete budget caps |
| `cachyos/old/autofix-r83-serve` | `7255c63a` | same (a "chore(regen): marketplace" autofix) |
| `cachyos/old/autofix-r78-paths` | `a561e389` | same: obsolete budget caps |
| `cachyos/old/autofix-r93-registry-1` | `df45c74e` | same: obsolete budget caps |
| `cachyos/old/autofix-r70-ui` | `fb4643cb` | same: obsolete budget caps |
| `cachyos/old/questions-park-signal` | `2281c978` | an earlier copy of the codex chain's commit 10 (`refactor(agent-runtimes): park a CLI question on a stored signal…`), superseded by `l-codex-ask22` |
| `cachyos/old/question-answer-skip` | `37b1d78e` | earlier copy of the codex chain's first commit (`feat(runs): a question wait offers Answer and Skip…`), superseded by `l-codex-ask22` |
| `cachyos/old/r84-ui-r2` | `8878c43d` | same stack as `l-r84-ui-r2` (which is rebuilt and queued on today's main) |

### Group (b) — the "build: size budgets for X" autofix tips (list only, never land)

`l-r127-status` `b291352d`, `l-swarm` `0dcf8125`, `l-r116-swarm5` `45e7f5fd`, `l-r100-graph` `6efe5522`,
`l-r92-guards` `57bc0aa9`, `l-r93-hmr-5` `798cf73a`, `l-r75-sync` `fbdd4f88`, `l-r70-ui` `4fd1f645`,
`l-ex-t29` `47affa36`, `l-r93-dupes` `58cdd16e`, `l-r75-cache` `0b586d4a`, `l-r84-update` `57f02bb0`,
`l-r111-hmrb56` `24732b4f`.
Evidence: each is an autofix commit the gate generated for a line that landed later; the caps it writes were measured on
that day's main and are stale now. The gate re-measures and writes its own budget commit on every landing (2026-12-11:
`l-md-list-enter` landed as `314787fa` "build: size budgets for l-md-list-enter on today's main").

### Group (c) — capture retakes superseded by a later round (list only)

`l-r84-ui` `93f3448b`, `l-r94-leftovers` `90be1956`, `l-r85-models` `b9d7771a`, `l-r86-fix` `36f8786f`,
`l-r102-hmrp3` `571b9be7`, `l-r103-hmrr4` `0ce1c1d7`, `l-questions-ui-r5` `6837564d`, `l-questions-ui-r6`
`83ad6598`, `l-questions-ui-r7` `bfcc6a73`, `l-questions-ui-r8` `610f6b04`, `l-questions-ui-r9` `5993e5e5`,
`l-questions-ui-r10` `2484edb3`, `l-questions-ui-r11` `5b3022a9`, `l-questions-ui-r12` `cbbf8f07`.
Evidence: the captures they add are council rounds the later rounds retook (`l-questions-ui-r13` `5155cdee` is on main,
and r13's captures are the ones the Opus seat read tonight).

### Found superseded by content (this round)

| bookmark | tip | evidence |
| --- | --- | --- |
| `l-r113-workux10` | `2bcd79f2` | 97 of its 239 file changes reverse-apply on main and 141 are `CHANGED` (main moved them): the workstream rounds that followed (`l-r113-workux20`/`21`, on main) replaced these; only 1 chunk is still missing |
| `l-r106-verdict` | `d30e16eb` | 13 of its 16 chunks reverse-apply; main's `tooling/test-select/main.ts` already carries the feature (`--advise rank the inputs the unit files read by what rerunning them costs when they change`, lines 36 and 205) |
| `l-check-stack` | `738e2cc2` | all 5 chunks reverse-apply: its fix (`fix(check): read the whole stack since main, not the working copy alone`) is already on main |
| `l-gate-budgets` | `9b82fe78` | superseded by today's autofix machinery: main's `tooling/land-queue/land-git.sh` has no `set_gate_budgets` and does not need it — every landing gets its own measured budget commit from the gate (`l-md-list-enter` → `314787fa` "build: size budgets for l-md-list-enter on today's main", ledger 413) |
| `l-r103-why` | `a620b29f` | superseded by the project-checks restructure: main has no `checks.why` and no `checks.importChain`; it has the `checks.select` operation and `plugins/project-checks/src/test-advise.ts` (`plugins/project-checks/test/test-select-checks.test.ts`), which replaced the rename |
| `l-integ31` | `bf2870c4` | 133 of its chunks reverse-apply and 189 are `CHANGED` (4 still missing): the later integration rounds rewrote these screens and rows |
| `l-integ25` | `2ec2e152` | 135 reverse-apply / 291 `CHANGED` / 10 missing: superseded by the later rounds, which rebuilt the same shell surface |
| `l-r39-column` | `44c542f4` | 24 reverse-apply / 52 `CHANGED` / 1 missing: the context sheet was rewritten by the rounds after it |
| `l-b14-sweep` | `ad37f00b` | 17 reverse-apply / 37 `CHANGED` / 1 missing: the phone header and Share chip were rewritten later |
| `l-r95-doctor-budget` | `b42fb305` | 50 of its chunks reverse-apply (2 missing): main's doctor test already carries the raised budget |
| `l-b11-tui` | `263c186f` | a second copy of `l-keep-tui-thin` (same title, same change); `l-keep-tui-thin` is rebuilt and queued (`4d8ff7b3`) |
| `l-r40-design` | `12cbaa9f` | 29 reverse-apply / 126 `CHANGED`, 0 missing: the design rounds after it rewrote the same shell recipes |
| `l-r43-platform` | `4de45ea0` | 543 of its 609 chunks are missing but the line is the pre-islands plugin-UI plumbing (547 files): the plugin-islands architecture on main replaced it, so landing it would rewrite today's surface |
| `l-r42-port` | `1b3ff3dc` | 16 reverse-apply / 81 `CHANGED` / 5 missing: the shell it ported was rebuilt later |
| `l-r99-tools` | `0d5e5fd4` | 4 `CHANGED` / 1 missing research doc on fleet scripts as plugins; superseded by the fleet-lead work on main |
| `l-r101-narrow` | `ec726c4e` | 7 reverse-apply / 14 `CHANGED` / 1 missing: the narrow test boot it measured was replaced by `checks.select` |
| `l-r106-tuiboot` | `bde34525` | 7 reverse-apply / 6 `CHANGED` / 1 missing: main's TUI boot test already does what it asked |
| `l-r108-hmrmem` | `6c6821e0` | 16 `CHANGED` / 16 missing: a POC correction (`poc/hmr-memory/`) main's later hot-reload work superseded |
| `l-r35-settings` (relay copy) | `5da12e0c` | 65 reverse-apply / 73 `CHANGED` / 4 missing: the canonical line landed, this is a relay duplicate |
| `l-n8-fleet` (relay copy) | `67279184` | 26 reverse-apply / 18 `CHANGED` / 2 missing: relay duplicate of a landed line |
| `l-r45-daily` (relay copy) | `f04ef5b4` | 15 reverse-apply / 32 `CHANGED`, 0 missing: relay duplicate of a landed line |
| `l-f9setup` (relay copy) | `4960381a` | 108 reverse-apply / 55 `CHANGED`, 0 missing: relay duplicate of a landed line |

### Resolved, queued (was blocked)

`l-r84-ui-r2` `4e2280d0db6b`: rebased onto today's main (8 commits), `map --fix` wrote the `notifications.sendTest`
operations cell into the notifications row (144 features / 1067 operations, every evidence path resolves), the operation
tables regenerated, the one real conflict (`plugins/artifacts/test/media-ui.effect.test.ts`, both sides added a test)
resolved by keeping both, the TUI flow-plugins screens retaken; qadd precheck green.

| `l-r93-hmr-7` | `823b77f0` | 30 reverse-apply / 13 `CHANGED` / 2 missing: the hmr rounds that followed rewrote the same island table |
| `l-r93-hmr-8` | `d114c992` | 39 reverse-apply / 16 `CHANGED` / 4 missing: same hmr series, superseded |
| `l-r93-hmr-5` | `798cf73a` | a `build: size budgets` autofix tip (group b), obsolete caps |
| `l-r104-swarm2` | `b89efa1b` | 35 reverse-apply / 42 `CHANGED` / 2 missing: the swarm plan/implementation on main replaced this layer |
| `l-r99-scope` | `e97eb04d` | research doc (1 `CHANGED`, 1 missing); superseded by `checks.select` and the test-advise work |
| `l-r101-cachettl` | `4de38882` | 14 reverse-apply / 11 `CHANGED`, 0 missing: main's prompt-cache settings already carry it |
| `l-r104-measure` | `d76d965d` | research doc, superseded by the land/tests measurement work on main |
| `l-b13-add2` | `3c33665a` | 27 reverse-apply / 29 `CHANGED`: the regenerated placements it added are generated on main today |
| `l-b13-mp9` | `ecdd1044` | 22 reverse-apply / 23 `CHANGED`: the tray/steer round it patched was rewritten |
| `l-n6-dogfix` | `6b8e5be8` | 9 reverse-apply / 22 `CHANGED` / 2 missing: the palette/opener changes landed, this copy is stale |
| `l-r29-chrome` | `7ca831cd` | 23 reverse-apply / 47 `CHANGED` / 2 missing: the thread-list search round it patched was rebuilt |
| `l-r74-speed` | `eab647a2` | 7 chunks missing, but the subject landed another way: main has tooling/land-shard/shard-unit.sh (one queue, longest files first) |
| `l-r74-split` | `6ca84ca3` | its files are gone from main (`apps/cli/test/remote-b3.fixtures.ts`, `remote-b8a.fixtures.ts`): the suites it kept internal were replaced |
| `l-r74-bench` | `628338c3` | its file is gone from main (`bench/unit-speed/queue/imbalance.mjs`): the bench was replaced with the shard tooling |
| `l-r83-serve` | `906be234` | 31 reverse-apply / 11 `CHANGED` / 3 missing: the owner-pipe helper landed under another line |
| `l-main-reds2` | `0c81ce95` | 1 reverse-apply / 2 `CHANGED`: today's quarantine carries a different set of load-flaky cases |
| `l-r113-workux` | `2885f0ff` | 43 reverse-apply / 84 `CHANGED` / 1 missing: workstream rounds 10–21 on main replaced it |
| `l-r100-graph` | `6efe5522` | a `build: size budgets` autofix tip (group b) |
| `l-r78-paths` | `fb61b533` | obsolete: it edits packages/host/src/home.ts, which main no longer has — the home rule moved to the host adapters (`packages/host/src/node.ts` and the platform modules named in AGENTS.md) |
| `l-r65-learn` | `91969cc6` | obsolete: plan bookkeeping (`plans/31-deferred.md`, `plans/work/agent-profiles-and-evals.md`) for "an account on each `models.fallbacks` entry"; the models/accounts work landed since, so the deferred row was superseded |
| `l-n6-vision` | — | no such bookmark (an entry of my earlier rough list): nothing to triage |

## Remaining

Nothing left in group (d): every named line is queued, already on main, or triaged above. Group (b) and (c)
are listed above as decided (list only), and `cachyos/old/*` is in its own section.

## Outcome — w4-triage, 2026-12-11 12:20

Re-checked every row against `main@origin` (it moved to `03a39301d6` at 11:31; nothing in that commit touches these
rows). For each named branch the tip was read with `git ls-remote`, then its `merge-base..tip` diff was reverse- and
forward-applied per file on a clean checkout of today's main (`reverse` = main has the change, `missing` = main lacks
it, `changed` = main rewrote those lines; the per-chunk counts above stay the reference). Every tip is kept in
`lead-tools/deleted-branches-2026-12-11.tsv` (`branch`, `sha`, `reason`) and can be restored with
`git push origin <sha>:refs/heads/<branch>`.

Result: **73 remote branches deleted on origin, 15 named bookmarks already had no remote branch, 1 line rebuilt and
queued, 0 left undecided** (nothing else was missing *and* wanted: the landed rows carry their landing commits and
every other row was already decided superseded/obsolete above; 26 unnamed sibling branches were then removed on the
lead's approval, listed at the end).

### The one line rebuilt

`l-subagents-r4`'s only content missing from today's main is one line of `apps/web/src/web/shell/shell-view.ts`:
`regionExtra` stopped returning `{ runId: threadView.runId }` for `thread.composer.working` when `afd3bbd0ea`
("draw a restored panel as loading until the plugin registry has loaded") reworked that function for an unrelated
reason. The region is declared with `params: ['threadId', 'runId']`
(`packages/runtime-contracts/src/ui.ts:82`) and the delegation line reads `params.runId`
(plugins/delegation/src/ui/subagent-rows.ts), so on main it fell back to its dock mode instead of counting the
running turn's subagents. Restored through `threadRegionExtra` in
`apps/web/src/web/shell/thread/thread-regions.ts` (one owner for both extra params), with a regression test in
`apps/web/test/thread-regions.effect.test.ts`: red before (`TypeError: threadRegionExtra is not a function`), green
after (5/5). Queued as `l-w4-working-runid` (`45536eeb0c95`): 3 files, 0 deletions, lint ratchet within caps, the
focused test green on cachyos.

### Outcome per row

| row | outcome |
| --- | --- |
| `l-md-list-enter` | landed `314787faa7`; `cachyos/md-list-enter` deleted |
| `l-subagents-r4` | landed `49e5c1c46a`; `cachyos/subagents-r4` deleted — its Working-line `runId` was lost by a later landing (see above) |
| `l-codex-ask22` | landed `465b892d91` (question-card chain) |
| `l-styles-gate` | landed `0fa18054d4` |
| `l-r104-ccache` | landed `188da9a0b3` |
| `l-shot-steps` | landed `059072a9f7` |
| `cachyos/old/autofix-r93-hmr-5` | deleted `093995830329` — 16/28 files reverse-apply, 1 missing |
| `cachyos/old/autofix-r87-width` | deleted `214eeddd9cde` — 12/22 files reverse-apply, 0 missing |
| `cachyos/old/autofix-r74-bench` | deleted `320826e8210a` — 0/19 files reverse-apply, 17 missing |
| `cachyos/old/autofix-r83-serve` | deleted `7255c63ad3dd` — 27/42 files reverse-apply, 4 missing |
| `cachyos/old/autofix-r78-paths` | deleted `a561e389d1e8` — 1/76 files reverse-apply, 69 missing |
| `cachyos/old/autofix-r93-registry-1` | deleted `df45c74ea8a0` — 0/98 files reverse-apply, 88 missing |
| `cachyos/old/autofix-r70-ui` | deleted `fb4643cb8433` — 2/39 files reverse-apply, 32 missing |
| `cachyos/old/questions-park-signal` | deleted `2281c9783bb4` — 32/72 files reverse-apply, 0 missing |
| `cachyos/old/question-answer-skip` | deleted `37b1d78e1810` — 23/52 files reverse-apply, 0 missing |
| `cachyos/old/r84-ui-r2` | deleted `8878c43d3985` — 33/42 files reverse-apply, 0 missing |
| `cachyos/old/token-edit-reload` | deleted `014967e6fabd` — 234/265 files reverse-apply, 0 missing |
| `cachyos/old/r93-hmr-9` | deleted `0d51bdd966bd` — 68/85 files reverse-apply, 0 missing |
| `cachyos/old/landq-lockowner` | deleted `3ff72fed64a2` — 43/52 files reverse-apply, 0 missing |
| `l-r127-status` | deleted `b291352d7120` — 15/21 files reverse-apply, 0 missing |
| `l-swarm` | deleted `0dcf81258a70` — 51/64 files reverse-apply, 0 missing |
| `l-r116-swarm5` | deleted `45e7f5fdf373` — 35/73 files reverse-apply, 9 missing |
| `l-r100-graph` | deleted `6efe55223f5a` — 0/13 files reverse-apply, 10 missing |
| `l-r92-guards` | deleted `57bc0aa9685b` — 0/20 files reverse-apply, 18 missing |
| `l-r93-hmr-5` | deleted `798cf73acb6c` — 16/28 files reverse-apply, 0 missing |
| `l-r75-sync` | deleted `fbdd4f88fb1e` — 0/56 files reverse-apply, 39 missing |
| `l-r70-ui` | deleted `4fd1f6452868` — 2/40 files reverse-apply, 32 missing |
| `l-ex-t29` | deleted `47affa36e2a5` — 0/11 files reverse-apply, 3 missing |
| `l-r93-dupes` | deleted `58cdd16e77fd` — 1/127 files reverse-apply, 100 missing |
| `l-r75-cache` | deleted `0b586d4af686` — 0/96 files reverse-apply, 82 missing |
| `l-r84-update` | deleted `57f02bb0a9c5` — 0/52 files reverse-apply, 26 missing |
| `l-r111-hmrb56` | deleted `24732b4ef5df` — 36/80 files reverse-apply, 21 missing |
| `l-r84-ui` | deleted `93f3448b90dd` — 30/53 files reverse-apply, 0 missing |
| `l-r94-leftovers` | deleted `90be195631cc` — 66/82 files reverse-apply, 0 missing |
| `l-r85-models` | deleted `b9d7771ac47e` — 0/23 files reverse-apply, 18 missing |
| `l-r86-fix` | deleted `36f8786f1864` — 0/45 files reverse-apply, 37 missing |
| `l-r102-hmrp3` | deleted `571b9be765bb` — 31/47 files reverse-apply, 1 missing |
| `l-r103-hmrr4` | deleted `0ce1c1d7dd66` — 27/42 files reverse-apply, 1 missing |
| `l-questions-ui-r5` | deleted `6837564d9908` — 106/125 files reverse-apply, 0 missing |
| `l-questions-ui-r6` | deleted `83ad65982ebb` — 129/149 files reverse-apply, 0 missing |
| `l-questions-ui-r7` | deleted `bfcc6a73bf75` — 147/164 files reverse-apply, 0 missing |
| `l-questions-ui-r8` | deleted `610f6b04cf78` — 170/187 files reverse-apply, 0 missing |
| `l-questions-ui-r9` | deleted `5993e5e5f91a` — 195/216 files reverse-apply, 0 missing |
| `l-questions-ui-r10` | deleted `2484edb34a63` — 213/237 files reverse-apply, 2 missing |
| `l-questions-ui-r11` | deleted `5b3022a9b04d` — 309/349 files reverse-apply, 2 missing |
| `l-questions-ui-r12` | deleted `cbbf8f078e7b` — 273/295 files reverse-apply, 2 missing |
| `l-r113-workux10` | deleted `2bcd79f2ecba` — 183/211 files reverse-apply, 0 missing |
| `l-r106-verdict` | deleted `d30e16eb54dc` — 12/14 files reverse-apply, 0 missing |
| `l-check-stack` | landed: all 5 files reverse-apply; branch deleted |
| `l-gate-budgets` | deleted `9b82fe787ec0` — 0/3 files reverse-apply, 2 missing |
| `l-r103-why` | deleted `a620b29f4c1c` — 4/35 files reverse-apply, 17 missing |
| `l-integ31` | deleted `bf2870c43adb` — 157/275 files reverse-apply, 0 missing |
| `l-integ25` | deleted `2ec2e152bb38` — 160/312 files reverse-apply, 2 missing |
| `l-r39-column` | deleted `44c542f4c8cc` — 21/68 files reverse-apply, 1 missing |
| `l-b14-sweep` | deleted `ad37f00b77cd` — 21/52 files reverse-apply, 0 missing |
| `l-r95-doctor-budget` | deleted `b42fb305b7e5` — 45/55 files reverse-apply, 0 missing |
| `l-b11-tui` | deleted `263c186facd2` — 3/8 files reverse-apply, 0 missing |
| `l-r40-design` | deleted `12cbaa9f9e91` — 63/155 files reverse-apply, 0 missing |
| `l-r43-platform` | deleted `4de45ea0d0e3` — 0/551 files reverse-apply, 514 missing |
| `l-r42-port` | deleted `1b3ff3dcce30` — 24/61 files reverse-apply, 1 missing |
| `l-r99-tools` | deleted `0d5e5fd49a04` — 0/5 files reverse-apply, 1 missing |
| `l-r101-narrow` | deleted `ec726c4e6949` — 6/18 files reverse-apply, 1 missing |
| `l-r106-tuiboot` | deleted `bde345250adc` — 6/9 files reverse-apply, 0 missing |
| `l-r108-hmrmem` | deleted `6c6821e0206b` — 0/17 files reverse-apply, 16 missing |
| `l-r35-settings` | no remote branch left (already gone) |
| `l-n8-fleet` | no remote branch left (already gone) |
| `l-r45-daily` | no remote branch left (already gone) |
| `l-f9setup` | no remote branch left (already gone) |
| `l-r84-ui-r2` | landed `e1c8c28234`; bookmark had no remote branch |
| `l-r93-hmr-7` | deleted `823b77f0d2cf` — 27/45 files reverse-apply, 1 missing |
| `l-r93-hmr-8` | deleted `cc6dbd22a09b` — 37/46 files reverse-apply, 0 missing |
| `l-r104-swarm2` | deleted `551bb5f2a261` — 35/62 files reverse-apply, 1 missing |
| `l-r99-scope` | deleted `e97eb04dd1c5` — 0/2 files reverse-apply, 1 missing |
| `l-r101-cachettl` | deleted `4de38882583b` — 14/25 files reverse-apply, 0 missing |
| `l-r104-measure` | deleted `d76d965dab82` — 0/2 files reverse-apply, 1 missing |
| `l-b13-add2` | no remote branch left (already gone) |
| `l-b13-mp9` | no remote branch left (already gone) |
| `l-n6-dogfix` | no remote branch left (already gone) |
| `l-r29-chrome` | no remote branch left (already gone) |
| `l-r74-speed` | deleted `eab647a2af45` — 7 files still missing (another implementation on main) |
| `l-r74-split` | deleted `6ca84ca32632` — 0/17 files reverse-apply, 15 missing |
| `l-r83-serve` | deleted `906be234b0c5` — 27/39 files reverse-apply, 2 missing |
| `l-main-reds2` | deleted `0c81ce95ae86` — 1/3 files reverse-apply, 0 missing |
| `l-r113-workux` | deleted `2885f0ffab93` — 81/111 files reverse-apply, 0 missing |
| `l-r78-paths` | deleted `fb61b5336b34` — 1/76 files reverse-apply, 66 missing |
| `l-r65-learn` | deleted `91969cc65dc4` — 0/34 files reverse-apply, 27 missing |
| `cachyos/md-list-enter` | deleted `ebfc47e8e018` — landed `314787faa7` |
| `cachyos/subagents-r4` | deleted `d56665a241c2` — landed `49e5c1c46a` |

### Also removed after lead approval (2026-12-11 12:4x)

These are siblings this triage does not name (23 stale `autofix-l-*` tips and the three `cachyos/pr*` PR branches). The
lead confirmed the owner's "remove everything else" covers them (the `autofix-l-*` tips belong to lines that landed or
were dropped, and the PRs are on main: landing batches `e1c8c28234` l-pr6, `9170ffa867` l-pr9), so each tip was logged
in `lead-tools/deleted-branches-2026-12-11.tsv` and all 26 were deleted on origin. Caveat recorded in the log: two files
are not on main in the branches' form — `plugins/relay/src/plugin.ts` (`views` in `ToolIds`, pr6) and
`plugins/themes/src/theme/night-sky.ts` (the `cancel()` loop, pr10) — both recoverable from the logged tips:

`autofix-l-ex-t28` `autofix-l-ex-t29` `autofix-l-r38-share` `autofix-l-r43-platform` `autofix-l-r51-lander`
`autofix-l-r65-bridge` `autofix-l-r65-learn` `autofix-l-r70-ui` `autofix-l-r74-bench` `autofix-l-r74-speed`
`autofix-l-r74-split` `autofix-l-r75-asks` `autofix-l-r75-cache` `autofix-l-r75-sync` `autofix-l-r78-paths`
`autofix-l-r83-serve` `autofix-l-r84-update` `autofix-l-r85-models` `autofix-l-r86-fix` `autofix-l-r93-dupes`
`autofix-l-r95-doctor-budget` `autofix-l-r99-swarm-s1` `autofix-l-r99-tools`,
`cachyos/pr6-pr9-plugins`, `cachyos/pr7-models-clean`, `cachyos/pr10-misc`.
