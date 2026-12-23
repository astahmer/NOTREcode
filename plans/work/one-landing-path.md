# One landing path — `plans/work/one-landing-path.md`

## 1. Which path survives and why

**Survives: `plugins/integration-queue`.**
One queue, one state store, one consumer, one public operation family (`landing.*`; `integrations.*` migrates into it and is deleted). The queue owns ordering, locks, batching, bisection, cancellation/retry, notifications, audit, and host dispatch. Gates and tests never run on M4; fleet hosts run the single TypeScript lander. M4 only orchestrates queue/state/host probes and the final conditional push.

Why this one:

- It is the only path already a plugin with operations exposed on every channel from one declaration: agent tool, MCP, generated CLI, palette (`plugins/integration-queue/src/exposures.ts:7-49`, `plugins/integration-queue/src/contracts.ts:411-438`, `:523-536`).
- It already owns durable runs, per-target claim/batch, bisection, receipts, retry/cancel/watch, and queue UI/TUI (`plugins/integration-queue/src/plugin.ts:284-289`, `plugins/integration-queue/README.md`).
- It already contains the fleet execution primitives needed for M4-as-orchestrator: SSH host probes, lanes, gate deadlines, fetch/push CAS, and fleet failover (`plugins/integration-queue/src/landing-hosts.ts:118`, `landing-lane.ts`, `landing-consumer.ts`, `landing-push.ts`).
- The other two paths are walled-off one-shot mechanisms:
  - `node --run land` lands one cwd-bound workspace, holds its own repo lock, and runs the fast gates and unit tests locally (`tooling/land/main.ts:9-22`, `tooling/land/main.ts:205-218`, `tooling/land/queue.ts:5-11`). That bypasses the queue and violates “M4 only orchestrates”.
  - lead-tools landq is still a shell/TS hybrid: `landq.sh` is a launcher and `system-run` still shells to bash (`tooling/land-queue/landq.sh:1-36`), `land-line.sh` prepares a line, pushes a branch, then shells `landq.sh enqueue` (`tooling/land-line/land-line.sh:110-128`), and state lives in external TSV/files. The versioned plugin side currently only reads/edits those files and delegates enqueue back to `qadd.sh` (`plugins/integration-queue/src/landing.ts:150-207`), so it is two queue representations, not one.

**Single public unit:** one landing request names its source:
- `Thread` (the Land button, agents, CLI, reviews/auto-land), or
- `Revision` (commit id + optional fleet bookmark, for staged fleet work).

Both go through the same queue entry, same consumer lock, same gate plan, same CAS push. The current split between `integrations.*` and file-backed `landing.*` is deleted. (Name choice: `landing.*`; keeping `integrations.*` would be a mechanical rename only.)

**M4 boundary:** coordinator may run lightweight queue state, host/lane selection, git fetch/CAS push, and jj/git metadata staging. All build/test/lint/typecheck/regen gates and lander staging run on fleet hosts. The queue’s own lock (single consumer + host lock) serializes lands; enqueue wakes the consumer and callers get status via subscription/query, never by polling.

## 2. What folds in, what gets deleted

| Source | Folds into surviving path | Deleted |
| --- | --- | --- |
| `tooling/land` | Workspace guards, description validation, generated-file restore/regen rule, push verification/CAS, cleanup-after-verified-push, gate selection inputs | Whole `tooling/land/`, `node --run land`, its repo lock and wait queue, `--no-push`/`--keep-workspace`/`--local-heavy` flags |
| lead-tools `qadd.sh/.ts` | Enqueue refusals/precheck into `landing.enqueue` plus shared `tooling/preflight` | `qadd.sh`, `qadd.ts`, `land-queue.txt` direct writes; external copies after cutover |
| lead-tools `land-runner.sh` | Batching/waiting replaced by the plugin consumer; nobody waits on enqueue | `land-runner.sh`, polling loop, `landed.log` as source of truth |
| `tooling/land-queue/*.sh` | Host probe/drift/deploy, lanes, budgets, gate record parsing, post-push hooks, main-check/main-system/retake, orphan sweep, delete-landed | Every `.sh`: `land-git`, `main-check`, `main-system`, `retake-main`, `orphan-sweep`, `precheck`, `delete-landed`, `setup-lander`, `static-steps`, `landq.sh` launcher after CLI parity |
| `tooling/land-line/*.sh` | Staging/conflict rules become one internal staging operation; shared resolver remains TS | `land-line.sh`, `classify.sh`, `resolve.sh`, `set-budgets.sh` after TS ports |
| `tooling/land-shard/*.sh` | One TypeScript shard/rerun implementation used by the lander and remote test runner | `shard-unit.sh`, `rerun-alone.sh` after TS ports |
| `tooling/fleet-lead/sweep-remote.sh` | TS fleet cleanup command | Shell version |
| Plugin duplicate paths | Single plugin storage/queue, one consumer, one operation family | File-backed `landing.*` delegates, `landing-ledger.ts` TSV writer, `landing-fleet.ts` file parser, separate `integrations.*` pump/store surfaces, `landing-config.ts` external-file parser |
| Direct landing triggers | Land chip/turn/palette/TUI, `reviews.accept integrate`, `workspaces.autoLand`, backlog, leftovers, best-of enqueue instead of moving the base | Direct exposed `workspaces.integrate` path; keep implementation internal/non-exposed for the queue/tests only |

External lead-tools copies (`land-line.sh`, resolver copies, `land.sh`, `land-after.sh`, `deploy-lander.ts`) are retired by operator cutover after the repo ports land, not silently rewritten by a repo commit.

## 2a. The default (orchestrator, 2026-12-22)

| # | Decision | Status | Why |
| --- | --- | --- | --- |
| Q1 | `integration-queue` ships `enabledByDefault: true` (it was `false`), so a fresh installation loads the queue; `notre plugins disable integration-queue` turns it off and every surface still boots. | `DECIDED` — orchestrator's decision, the owner may veto (2026-12-22) | R6 (`feat(workspace): make Land enqueue through the one landing operation`) and R7 (`refactor(landing): route reviews, auto-land, backlog and leftovers through landing.enqueue`) send every Land through `landing.enqueue`, and this plugin is its only `impl`. With the entry off, a fresh installation loads no implementation and its Land arrives nowhere: the default would ship a surface that refuses the one action it exists for. The plugin's own defaults make the default safe — `fleet` and `remote` unset means a plain jj project lands locally and pushes nothing, and an idle queue with nothing queued does no recurring work and spawns nothing (measured startup cost in the change that set this). |

## 3. Ordered revisions

Port revisions **P1–P16** in §4 land before **R2**; each P is its own revision. Then:

| # | Conventional Commit title | Files touched | Verified via remote |
| --- | --- | --- | --- |
| R1 | `fix(workspace): count landed copies by source paths and ignore generated outputs` | `plugins/workspace/src/landed-copies.ts`, generated-path predicate from `tooling/regen/generated.ts`/`tooling/land/generated.ts`, `vcs-jj.ts`/`vcs-backend.ts`, `vcs-history.ts`, workspace tests | `node --run test:remote -- unit plugins/workspace/test/landed-copies.test.ts plugins/workspace/test/vcs-history.system.test.ts` |
| R2 | `feat(integration-queue): own fleet hosts, lanes and budgets in plugin settings` | `plugins/integration-queue/src/contracts.ts` options, `landing-config.ts`, `landing-host-steps.ts`, `landing-hosts.ts`, settings/setup tests | `node --run test:remote -- unit plugins/integration-queue/test/fleet-config.test.ts plugins/integration-queue/test/fleet-hosts.test.ts --typecheck` |
| R3a | `refactor(integration-queue): mirror the fleet ledger into plugin storage` | `store.ts` migration `011`: `integration_fleet_events` (one row per ledger line, ordinal = line number, in file order) and the import cursor (lines taken, hash of the last one, the file's stat); `src/landing-ledger-mirror.ts`: a resumable import that checks the cursor's line against the file, replaces every row in one transaction on a truncation or rotation, imports only newline-terminated lines, names a damaged line by ordinal and reason without blocking the rows after it, and writes 1000 lines per transaction with a yield between batches; `landing-fleet.ts`'s one parser learns to report those damaged lines; the two readers (`landing.history` and the verdict by seq in `landing-thread.ts`) catch the import up and answer from the table, `landing.queue` stays on the files; plus the row-for-row comparison and bench R3b and the commit body use | `node --run test:remote -- unit plugins/integration-queue/test/fleet-ledger-mirror.test.ts plugins/integration-queue/test/fleet-thread.test.ts plugins/integration-queue/test/fleet-ledger.test.ts plugins/integration-queue/test/fleet-read-ops.test.ts plugins/integration-queue/test/fleet-consumer.test.ts` |
| R4 | `refactor(integration-queue): unify thread and revision landings under landing.enqueue` | `contracts.ts` (`source` union), `exposures.ts`, `landing-exposures.ts`, `plugin.ts`, queue panel/TUI, generated operation metadata | `node --run test:remote -- unit plugins/integration-queue/test/batch-claim.test.ts plugins/integration-queue/test/fleet-queue.test.ts` and `-- system plugins/integration-queue/test/ui.effect.test.ts` |
| R5a | `feat(integration-queue): land a thread of the fleet's own repo through the fleet ledger` | `landing-thread.ts` (route by origin identity, push the tip to `t-<thread8>`, queue it, settle from the verdict read by seq), `plugin.ts` (hand over on enqueue, settle on the ledger watch, a slow timer and boot, cancel), `store.ts` (`integration_fleet_lines`, kept out of the pump), `contracts.ts` (`fleet.settleSeconds`). R5b (remove the local pump) is dropped: NOTREcode lands work in any project, the pump runs that project's declared checks, and the fleet gates only this repository. Decided by the orchestrator on 2026-12-22; the owner can veto. Gap: after a fleet land the thread's workspace keeps its old commits while main holds the lander's rebased copies (the pump advances the workspace; nothing does here yet). Owner: e387, a follow-up line after R5a. Proposal, not scheduled: the two budget tests in `fleet-lane.test.ts` (lines 333, 483) use real 1 s / 3 s budgets and take 6.2 s of the 10 s root test timeout on cachyos; a signal or a controlled clock would make them independent of host speed. Not scheduled (orchestrator, 2026-12-22): an entry in flight whose seq the ledger no longer has (truncated or rotated) waits silently, since no verdict will ever follow; the settle could park it with a note naming the seq and the command to enqueue it again. | `node --run test:remote -- unit plugins/integration-queue/test/fleet-thread.test.ts plugins/integration-queue/test/fleet-consumer.test.ts` |
| R6 | `feat(workspace): make Land enqueue through the one landing operation` | `ui/workspace-chip.ts:134-155`, `ui-metadata.ts:95-111`, TUI workspaces panel, workspace exposures; remove public exposure of `workspaces.integrate` | `node --run test:remote -- system apps/web/test/workspace-land.system.test.ts` + `node --run test:remote -- unit plugins/workspace/test/exposures.test.ts` |
| R7 | `refactor(landing): route reviews, auto-land, backlog and leftovers through landing.enqueue` | `plugins/reviews/src/reviews-plugin.ts` `integrateIfAsked`, `plugins/workspace/src/landing.ts` auto-land, `plugins/workspace/src/leftover-actions.ts`, `plugins/backlog/src/service.ts` accept + landing settle, `plugins/workspace/src/notification.ts` Auto’s inbox entry, best-of wording; proofs `plugins/workspace/test/landing-enqueue.test.ts` and `auto-announce.test.ts` | `node --run test:remote -- unit plugins/workspace/test/landing-enqueue.test.ts plugins/workspace/test/auto-announce.test.ts plugins/reviews/test plugins/backlog/test plugins/best-of/test` and `-- system plugins/reviews/test/reviews.system.test.ts plugins/workspace/test/landing.system.test.ts plugins/workspace/test/leftovers.system.test.ts` |
| R3b-1 | `refactor(integration-queue): write the fleet ledger into plugin storage` | **Landed** (seq 3100, `9b78fa4d`): `fleet.state: storage` writes each ledger event into `integration_fleet_events` and appends it to `ledger.tsv` as the export in one transaction; `state: files` unchanged | `node --run test:remote -- unit plugins/integration-queue/test/fleet-ledger-stored.test.ts` |
| R3b-2 | `feat(integration-queue): run the fleet consumer inside notre serve` | `landing-server-consumer.ts` (the same consumer under the same `consumer.lock` lease, drains on a generation swap, never self-updates, appends the rows the export lacks on boot), detached gates in `landing-lane.ts` (own process group, files beside the gates folder) so a take-over re-attaches to a gate still running or ended unrecorded and requeues only when the lander says it is gone, `pushVerified` idempotent on an already-landed sha, `paused` holds the server consumer, `landing.refused` and `landing.unlock` operations; the lease names its owner's kind and a take-over signals only a `landq run` owner whose pid still runs that consumer (never a server, never a reused pid); a consumer that lost its lease mid-gate records and pushes nothing; a launch that exits non-zero asks the lander (running or ended → followed, gone → host failure, no answer → host failure and the gate stopped at the next launch there); a follow that ends unanswered (five drops, or no answer, also on a re-attached gate) and a budget stop that does not reach the lander keep the gate in `stop/<host>` the same way; a stop ends the gate's whole process group, and `stop`, `probe` and `watch` act on the pid in `<base>.pid` only while its command still carries `landq-gate <base>` (a reused pid is `gone`, never signalled); a take-over stops the old owner's gates through the pid files whose token names its pid and reads no process environment (`ps eww` and `/proc/*/environ` are gone). Transition (orchestrator review 0820a566): gates the pre-R3b-2 code started have no pid file. The live `landq.sh run` reaches this code only through self-update (`LANDQ_SELF_UPDATE`, on by default and not overridden in the live `landq.conf`): once it sees its checkout behind main@origin it starts no new batch, lets the batches already gating run to their end under the old code (attached, as before) and re-execs only when both lanes are idle, so at the hand-over no old-style gate runs. Only a take-over of a stale pre-R3b-2 owner while its gates still run (its heartbeat stalled during that first transition) finds gates with no pid file: those are left to end alone, holding that lander's `land-git` lock until they do; nothing stops them early. `state: files` starts no server consumer, **but it changes**: the lane code is shared, so the live `landq.sh run` consumer gates detached, re-follows after an ssh drop, kills a budget-ended gate's whole group and takes over under the same checks (orchestrator review 6113e371; ssh proof on cachyos and m1, bash 5.3 and 3.2). `landq.sh run` stays until the canary (DECIDED here: removing it in R3b-2 would break the rollback; it goes in R8) | `node --run test:remote -- unit plugins/integration-queue/test/fleet-consumer.test.ts plugins/integration-queue/test/fleet-lane.test.ts plugins/integration-queue/test/fleet-ledger-stored.test.ts plugins/integration-queue/test/fleet-read-ops.test.ts plugins/integration-queue/test/fleet-stop-owner.test.ts apps/cli/test/ops-ids.test.ts` |
| R3b-3 | `refactor(integration-queue): keep lanes and leases in plugin storage` | `landing-queue-state.ts`: with `state: storage`, `lane<n>` and the local `leases.json` are rows of `integration_fleet_files` (migration 012) with the file written after as the export, newest writer wins on reconcile; `lanes.files` is handed to the picker in memory. `state: files` keeps its files and its queue tests untouched; two named changes: a failed lane write logs a warning instead of nothing, and take() calls a reconcile that is a no-op for files | `node --run test:remote -- unit plugins/integration-queue/test/fleet-lanes.test.ts plugins/integration-queue/test/fleet-consumer.test.ts` |
| R8 | `refactor(cli): remove node --run land and old queue entry points` | delete `tooling/land/**`, `package.json` `land` script, `tooling/land-queue/landq.sh`, plugin legacy `landing.ts`/`landing-ledger-main.ts` launcher, AGENTS/skills/README references; keep only TypeScript lander modules. **R3b moves with this cutover** (decided by the orchestrator on 2026-12-22; the owner can veto): the writers — enqueue/cancel, lane events, `lanes.files`, `lane*`, `consumer.lock` and the local `leases.json` — move into plugin storage, `ledger.tsv` becomes an export for `tooling/land-queue/report.ts` and the `tooling/burst` tally, and the `landing-fleet.ts` file readers and the `landing-ledger-main.ts` file-state path are deleted, because the consumer has no access to plugin storage before it runs inside the server | `node --run test:remote -- unit plugins/integration-queue/test/fleet-launcher.test.ts apps/cli/test/ops-ids.test.ts` + `node --run test:remote -- typecheck` |
| CANDIDATE | `feat(integration-queue): a line's previous reds join its floor on any lander, read from the landing store` | `landing-regate.ts` record store, `landing-store-worker` record route, `land-git.sh` `regate failing` reader | not scheduled (orchestrator, 2026-12-22): today the record and its reader stay per host, so a line refused on one lander and regated on another starts with no previous reds |

Cutover after R3b-3, one host first, each step with its rollback (none run yet):

| Step | Do | Rollback |
| --- | --- | --- |
| a. Freeze | Stop the starters (`queue-loop.sh`, the launchd fleet loop) so nothing restarts `landq.sh run`; let the running gates finish (`landq.sh status` shows every lane idle). The shell consumer reads no `integration-queue.paused`: its freeze is its starters stopped and its lanes idle. Queued lines stay queued. | Start the starters again. |
| b. Back up | Copy `landq/` (ledger, lanes, `consumer.lock`, `refused/`) beside itself with the date. | Nothing to undo. |
| c. Switch | Set `integration-queue.fleet.state: storage` with `paused: true` on the one host; `notre serve` boots, appends the rows the export lacks and compares the table with `ledger.tsv` (a mismatch is logged and stops the switch). | Set `fleet.state: files`; the files were never rewritten. |
| d. Canary | Stop `landq.sh run` once idle, unset `paused`: the server takes the lease, lands one canary line, `landing.wait` reads it pushed. | Set `paused: true` (the server drains: running gates finish and record), then start `landq.sh run`, which takes the lease once the server let it go. |
| e. Back to the shell with lines in flight | Set `paused: true` and wait for every lane idle (the drain), only then `fleet.state: files` and `landq.sh run`. A server that died instead is taken over by `landq.sh run` like any dead consumer: it re-attaches to the gates still running. | — |

Then R8 removes `landq.sh run`, the old entry points and the external lead-tools wrappers.

State (2026-12-22, main `203c38bd`): R1 (`7a855483`), R2 (2858, `f2e2f886`) and R4 (3029, `b287226e` + `bb2323d7`)
landed. R5's first slice (R5a) is queued; R3, R6, R7 and R8 are not on main: `workspaces.integrate` still drives the
workspace chip, reviews and backlog, and `tooling/land/`, `landq.sh` and `land-git.sh` remain. Not in this table: the
shared landing store's S2–S4 (`landing.claim/renew/pushTurn/settle`) landed as 2973 (`0da2600b`).

## 4. `.sh` → TypeScript porting order

One script per revision; add the TS implementation and parity test in that revision, switch callers, delete that `.sh` in the same revision. Leaves first; `land-git.sh` last because it calls most of them.

| # | Script → target | Revision title | Verified via remote |
| --- | --- | --- | --- |
| P1 | `tooling/land-line/classify.sh` → `tooling/land-line/classify.ts` | `refactor(land-line): port classify to TypeScript` | `test:remote -- unit tooling/land-line/test/classify.test.ts` |
| P2 | `tooling/land-line/resolve.sh` → `tooling/land-line/resolve.ts` | `refactor(land-line): port resolve to TypeScript` | `test:remote -- system tooling/land-line/test/resolve.system.test.ts` |
| P3 | `tooling/land-line/set-budgets.sh` → `tooling/land-line/set-budgets.ts` | `refactor(land-line): port set-budgets to TypeScript` | `test:remote -- unit tooling/land-line/test/set-budgets.test.ts` |
| P4 | `tooling/land-queue/orphan-sweep.sh` → `tooling/land-queue/orphan-sweep.ts` | `refactor(landing): port orphan-sweep to TypeScript` | `test:remote -- unit tooling/land-queue/test/orphan-sweep.test.ts` |
| P5 | `tooling/land-queue/delete-landed.sh` → `tooling/land-queue/delete-landed.ts` | `refactor(landing): port delete-landed to TypeScript` | `test:remote -- system tooling/land-queue/test/delete-landed.system.test.ts` |
| P6 | `tooling/land-queue/setup-lander.sh` → `tooling/land-queue/setup-lander.ts` | `refactor(landing): port setup-lander to TypeScript` | `test:remote -- unit tooling/land-queue/test/setup-lander.test.ts` |
| P7 | `tooling/land-queue/precheck.sh` → `tooling/preflight/precheck.ts` | `refactor(preflight): port precheck to TypeScript` | `test:remote -- unit tooling/preflight/test/precheck.test.ts` |
| P8 | `tooling/land-shard/shard-unit.sh` → `tooling/land-shard/shard-unit.ts` | `refactor(land-shard): port shard-unit to TypeScript` | `test:remote -- unit tooling/land-shard/test/shard-unit.test.ts` |
| P9 | `tooling/land-shard/rerun-alone.sh` → `tooling/land-shard/rerun-alone.ts` | `refactor(land-shard): port rerun-alone to TypeScript` | `test:remote -- unit tooling/land-shard/test/rerun-alone.test.ts` |
| P10 | `tooling/land-queue/static-steps.sh` → `tooling/land-queue/static-steps.ts` | `refactor(landing): port static-steps to TypeScript` | `test:remote -- unit tooling/land-queue/test/static-steps.test.ts` |
| P11 | `tooling/land-queue/retake-main.sh` → `tooling/land-queue/retake-main.ts` | `refactor(landing): port retake-main to TypeScript` | `test:remote -- system tooling/land-queue/test/retake-main.system.test.ts` |
| P12 | `tooling/land-queue/main-check.sh` → `tooling/land-queue/main-check.ts` | `refactor(landing): port main-check to TypeScript` | `test:remote -- system tooling/land-queue/test/main-check.system.test.ts` |
| P13 | `tooling/land-queue/main-system.sh` → `tooling/land-queue/main-system.ts` | `refactor(landing): port main-system to TypeScript` | `test:remote -- system tooling/land-queue/test/main-system.system.test.ts` |
| P14 | `tooling/fleet-lead/sweep-remote.sh` → `tooling/fleet-lead/sweep-remote.ts` | `refactor(fleet): port sweep-remote to TypeScript` | `test:remote -- unit tooling/fleet-lead/test/sweep-remote.test.ts` |
| P15 | `tooling/land-line/land-line.sh` → `plugins/integration-queue/src/landing-staging.ts` | `refactor(landing): port line staging into the queue` | `test:remote -- system plugins/integration-queue/test/fleet-intake.system.test.ts` |
| P16 | `tooling/land-queue/land-git.sh` → `plugins/integration-queue/src/lander-main.ts` + lander modules | `refactor(landing): port the fleet lander to TypeScript` | `test:remote -- system tooling/land-queue/test/land-git-batch.system.test.ts` + `plugins/integration-queue/test/fleet-lane.system.test.ts` |

Progress (2026-12-22): P1–P16 done, each TypeScript target on main (`203c38bd`); `landq.sh` and `land-git.sh` remain for R8.

## 5. Landed-copy rule decision

**Adopt path containment plus generated-path exclusion, with guards; not title-only and not whole-tree equality.**

Evidence for the problem: the strict rule (`plugins/workspace/src/landed-copies.ts:19-37`) requires same first line and identical whole-commit change (same paths/object ids, else empty whole `jj interdiff`). Commit `ac00fa3a` records that this still counts 19 revisions on the owner’s 63-revision chain because landed copies folded regenerated files, VISION merges, or fixes.

Proposed rule:

1. Find same-first-line revisions on `::base` (existing).
2. For each candidate, take its own changed source paths, including both rename endpoints and deletions. Exclude generated/derived paths from **one** shared predicate: `tooling/regen/generated.ts` `generatedPaths` plus recorded/evidence paths already listed by `tooling/land/generated.ts` (captures, screenshots/render parity, budget files where land regenerates/measures them).
3. Candidate is landed when a same-title copy has the same change on every candidate source path: per-path blob equality or `jj interdiff` limited to those paths. Extra paths the copy changed (regen folds, other docs merges) are ignored.
4. Guardrails:
   - A generated-only candidate never becomes landed merely because all its paths were excluded; require full equality or keep it pending.
   - A title-only match never counts; a different change on any candidate source path keeps it “to land”.
   - Empty revisions keep their separate rule.
   - Reuse the same generated-path predicate in lander/resolver, not a third list.
5. Limitation: narrowed equality handles copy-only extra paths and regenerated files, but not a copy that added extra lines to a path the candidate also edited (for example a VISION merge in the same file). Test the real 63-chain fixture; if that remains nonzero, add hunk-level containment only for append-only docs/indexes, never for code paths.

Tests: extend `workspaces.system.test.ts` / `vcs-history.system.test.ts` with the 63-chain shape: landed copy with extra regenerated paths and copy-only VISION edits hides (19→0), a different edit on a candidate source path stays visible, generated-only candidate stays pending.

## 6. Open questions for the owner

1. Operation family name: keep `landing.*` (recommended; matches Land button/CLI) or retain `integrations.*`? Design is identical; only generated command names change.
2. Must `tooling/land-queue/report.ts`, `tooling/burst/tally.ts`, and lead logs keep an append-only `ledger.tsv` export, or may they query/export plugin storage? This decides whether TSV survives as an export only.
3. May M4 perform lightweight jj/git staging and the CAS push, with only gates/tests on fleet hosts (recommended), or should even workspace staging happen on a fleet host?
4. For `reviews.accept`, auto-land and backlog “done when integrated”, is enqueue returning immediately the accepted semantic, with the item settling when the queue emits `landed`/`parked`?
5. Keep `workspaces.integrate` as an internal non-exposed primitive used by the queue/tests, or delete it entirely once every caller enqueues?
6. Confirm the generated/derived ignore set should include capture stamps/screenshots and the four size-budget files, not only `regen` outputs.

Verified: read-only `ast-outline`/`rg` inspection → file/line evidence above; no file edits made.  
Unverified: no tests, typecheck, or landing run, per read-only instruction.

## Decisions (owner, 2026-12-16)

Owner delegated these choices; the recommended answers are adopted:

1. Operation family: `landing.*`. `integrations.*` folds into it and is deleted.
2. TSV ledger survives only as an export generated from plugin storage; report.ts / tally.ts read storage.
3. M4 may do lightweight jj/git staging and the CAS push. Every gate, test, lint, typecheck and regen runs on fleet hosts.
4. `reviews.accept`, auto-land and backlog enqueue and return at once; items settle on the queue's `landed` / `parked` event.
5. `workspaces.integrate` stays as an internal, non-exposed primitive for the queue and tests.
6. The generated/derived ignore set includes capture stamps, screenshots and the four size-budget files, not only regen outputs.

Rules for every executor:

1. The M4 Mac only orchestrates: never run vitest, typecheck, regen, lint or `node --run land` locally. Checks run via `node --run test:remote` (AGENTS.md §Toolchain 12).
2. One script / logical change per revision. Conventional Commit title, body says why, no Co-Authored-By.
3. A ported script ships its TS implementation plus a parity/regression test, switches callers, and deletes the `.sh` in the same revision.
4. Land through the current remote land queue. Greens land; fix all reds together in one pass, requeue once. Rely on the queue lock, never poll.
