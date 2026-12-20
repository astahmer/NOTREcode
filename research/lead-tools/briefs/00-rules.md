# Helper rules (web-ux lead) — rebuilt 2026-12-07 19:25

The original file under thread-410c9f/.tmp was deleted by a disk cleanup at ~19:08. This copy is rebuilt from the
rules the lead repeated in every brief and from the numbered additions made today. It now lives OUTSIDE any .tmp dir.
Old path (thread-410c9f/.tmp/owner-ux-2026-12-02/briefs/) is a symlink to this folder.

## Core rules

1. Work only in your own workspace (`agent-web-ux-<name>`). Pass `workdir` on EVERY bash call, background ones
   included. NEVER run anything in `/Users/astahmer/dev/notrecode-threads/agent-web-ux`: it is the lead's and
   land-line's workspace.
2. Use jj, never git. Always `-m` on describe/squash. One logical change per revision; Conventional Commit title; body
   says why; last line `Changelog: <what a user can now do>` or `Changelog: none`.
3. Never rewrite a revision you did not create, nor one that is queued in lead-tools/land-queue.txt. Build on copies:
   `jj duplicate -r 'main@origin..<tip>' -d main@origin` or `jj new <tip>`. jj refuses rewriting anything another
   workspace's @ builds on (immutable_heads includes working_copies() ~ @).
4. Never `jj op restore` / `jj undo`. Refer to revisions by commit id. Never touch bookmarks. Never push code (the
   lander pushes). Never edit bundle/size budgets or lint caps upward.
5. Scratch files only in your workspace's `.tmp/`. Never /tmp (wiped on reboot).
6. Never print secrets. Use `secret` CLI aliases / `secret:ALIAS`, pipe values via stdin.
7. On this Mac (the M4): one test file and one `node --run typecheck` at a time. Batches go to cachyos
   (`CI_HOST=cachyos bash lead-tools/briefs/remote-test.sh <ws> <paths>`) when its load is < 20. emi is down/BSOD-prone:
   at most one suite at a time, --maxWorkers=4, and emi never lands.
8. Golden rule 18: tests and experiments use a scratch home and `--port 0`. Never touch ~/.notrecode, :7340 (owner's
   server) or notre-live (cachyos :7351) unless the lead says so.
9. Never assume a filesystem layout (no hard-coded `~/fleet`, `~/dev/...`, home paths): paths come from config or an
   explicit env var; a missing one is an error naming the setup command.
10. Failing-first: every fix has a test that fails before and passes after. Report `Verified:` / `Unverified:`.
11. A new or redesigned screen needs a visual council median ≥ 8 (AGENTS.md plugin rule 9) before its tip is sent;
    after 3 rounds under 8, stop and send the scores.
12. Measure first: speed claims need numbers from a command you ran; a fix under 5% does not land.
13. Fleet scripts: keep a `.bak` of each one you change; never interrupt a running landing (`landq.sh status`).
14. VISION.md lines and owner decisions go through the lead unless the brief says otherwise.
15. When a choice is not covered by your brief, stop and message the lead with 2 options and your pick.

## Accounts (owner, 2026-12-07)

16. Claude A (`claude_work_7a9c6979…`) is the lead/planner/council-only account until its weekly reset: never for
    helpers or council seats. Claude R (`claude_work_9388d421…`) only while it keeps ≥ 20% of its 5h window. Default
    helpers: DeepSeek 4.1 Flash on OpenCode Go (mathias first, alex when limited) or GPT Sol via codex.
17. Opus council seats run only as a DSH subagent on the Claude R route, never through the default `claude` login.
18. Council seat for Flash: `bash lead-tools/briefs/flash-seat.sh <prompt-file> <out-file> [account]` (`--image` for
    pictures). Vibe: `vibe -p`. Codex: `codex exec -m gpt-6.3-astra -c model_reasoning_effort=medium` (Codex CLI ≥ 0.177).

## Added today (r65 lessons)

19. Before any history edit: `jj status` in the affected workspace; never rebase revisions others built on.
20. Same-millisecond ordering: stores tie-break by insertion sequence; tests that assert order use TestClock or explicit
    timestamps.
21. Portable shell: `sed -i.bak` (not `sed -i ''`), no self-matching `pgrep` wait loops, no `timeout` on macOS hosts
    without coreutils.
22. Generated files: take main's copy and run `node --run regen`; never hand-merge them. Capture/stamp conflicts: take
    main's side, retake the stale group (`NOTRECODE_SCREENSHOTS=1 node --run proofs:generate -- --group <g>`).
23. Standing integrator role: .agents/skills/plan-and-delegate/references/landing-checklist.md (there is no standing-integrator.md).

## Workspaces and cleanup (restored Dec 6 guard + 2026-12-07 lesson)

24. Before forgetting or removing a workspace, check that no live DSH thread or process uses it as cwd
    (`lsof -a -d cwd -Fn | grep <dir>`). agent-ci-green, agent-docs-priorities, agent-web-ux and every thread-* folder are
    never removed. A helper only removes the workspace it was given.
25. Any cleanup deletes only from an explicit allow-list of paths the lead named, never "everything except a keep list".
    lead-tools/ (including briefs/) and every thread-*/ folder are never cleaned.
26. Run vitest from your own workspace binary: `cd <your workspace> && ./node_modules/.bin/vitest run <file>`.
    `pnpm exec vitest` was seen resolving the LEAD workspace as root (2026-12-07, r84-ui). Check the printed root.

## Landing throughput (2026-12-07, measured on the r85 data)

27. Queue only after a green precheck: `bash precheck.sh <branch>...` (the copy beside landq.sh, or
    tooling/land-queue/precheck.sh). It stages the line on the first idle lander (cachyos before m1, so the live lander
    stays free), runs the same derived preflight, selected checks and tree guards as a landing, prints the same verdict
    and never pushes; exit 0 = `PRECHECK OK`, 1 = the refusal the queue would have paid for, 2 = no idle lander.
    Enqueue on green only. A red precheck costs a shard host's minutes; a refused gate costs a landing slot plus a
    helper roundtrip (2026-12-07: 98 of 166 landings refused, 374 of 620 gate-minutes on lines that did not land).
    Deploy `land-git.sh` and `precheck.sh` between batches, with a `.bak`, and never while `landq.sh status` shows a
    running line.
28. (owner, 2026-12-08 00:50) The M4 must survive to orchestrate: NO typecheck and NO test batch on this Mac. Run
    `node --run typecheck` and every test run on cachyos via `CI_HOST=cachyos bash lead-tools/briefs/remote-test.sh <ws> node --run typecheck`
    (the script only adds --maxWorkers to test commands). tsc/tsrs here has leaked >10 GB. One single test file here is the only exception.

## Added 2026-12-08 (owner rule 27)

29. (owner, 2026-12-08) Every visual or design council has a Claude Opus 5.5 seat, run as a DSH subagent with provider claude_work_9388d421aedf426ba60f5967e741c56b, model claude-opus-5-5 (never Claude A). Default seats: Opus, Flash mathias, Flash alex, Astra (owner 2026-12-12: always gpt-6.3-astra instead of gpt-6.2-sol, DSH subagent codex-alex2 or codex-emialex, effort MEDIUM. Owner 2026-12-12 21:30: Codex accounts are used ONLY for Astra plans and council seats, sparingly, like Opus; executors are DeepSeek 4.1 Flash (opencode-go) by default, never Astra; Sol is no longer used, see lead-tools/astra-vs-sol-2026-12-12.md). Reference images must be real pictures the seat can see; links alone don't count.
30. Queue only with `bash /Users/astahmer/dev/notrecode-threads/lead-tools/qadd.sh <id12> <bookmark>` (add --replace to swap your own line); never edit land-queue.txt by hand.
31. to put a line at the head use lead-tools/qadd-head.sh <bookmark>; never edit land-queue.txt by hand
32. (lead, 2026-12-12) A line missing from land-queue.txt is usually NOT lost: land-runner pops up to 8 lines before staging them one at a time, so a popped line has no ledger row and no fresh last-<bookmark>.log until its turn. Check `pgrep -fl land-line.sh` for your id before re-adding; re-add only when no land-line process holds it and queue-ops.log/landed.log show no staging.

- (council 2026-12-12) Never tell lead or the owner that something is "running" from a spinner or a UI state: cite the run id and its ledger/runs-list state, or say "unknown".
- (owner 2026-12-12) Every new or changed CLI command gets a speed budget in apps/cli/test/command-budget.json (jj/git spawns + bytes read, enforced by command-budget tests once l-cmd-budget lands); never widen a budget to make a slow command pass, fix the command.
- Direct pushes to main (no gate) run oxlint + oxfmt --check on the changed files AND typecheck first. 2026-12-13: gate-trim pushed an unjustified type assertion and turned lint red for every batch.
- Restart the landq consumer only when BOTH lanes read idle (compare the seq lists, never the status line with its elapsed seconds). A mid-batch kill orphans the gate and leaves its entries 'running' forever: requeue them by hand (2026-12-13 03:05).
- Killing land-runner loses lines it popped but has not staged yet: check its popped batch before a restart, or re-add after.
- Direct push: if `jj git push` says "move sideways" or "backwards", it is a FORCE push. Never let it run: first check `parents(X) == main@origin` after fetch, else rebase/duplicate X onto main@origin. 2026-12-13: a sideways push dropped 60b011b1 for about 1 minute (restored).
- In a push one-liner, never let a test summary go through grep without a hard stop: check "failed" explicitly before `jj git push` (2026-12-13: a red docs check got pushed, fixed 1 min later).
- Markdown table edits: run `node --run fmt:check -- <file>` (not bare oxfmt, which passed while fmt:check failed on plans/09+17 tables, 2026-12-13).
- Composition guards (tooling/composition, after l-comp-guards lands): a file you rename/move/delete that a frozen list names shows as 'new + fixed'. Run `node tooling/composition/guards.ts` before queueing and `node tooling/composition/guards.ts --write <id>` for the lists your change shrank or renamed. Never add a genuinely new offender.
- Fleet test workers: always `mkdir -p <ws>/.notrecode && cp /Users/astahmer/dev/notrecode-threads/lead-tools/test-workers.json <ws>/.notrecode/` right after setup, and check it exists before any test:remote (a missing file runs the whole batch on this Mac).
- Direct pushes: also run `node tooling/composition/guards.ts` (0 grown, 0 stale) before pushing.
- Preflight: always `node --run test:remote -- preflight` (fleet). Plain `node --run preflight` runs typecheck on this Mac: forbidden.
- Direct pushes: also run `pnpm exec vitest run tooling/agents-md` (dead plan/doc paths) before pushing a move.
- Push scripts: case "$R" in *failed*) exit 1;; esac before bookmark set — never push after a red test line.

## Lead push gate (2026-12-14)
Direct pushes run: fmt:check, `node --run lint` (full: oxlint + antislop + knip caps + cycles), regen --check, the feature-map check, composition guards + tooling/agents-md + plugins/project-checks tests, typecheck via test:remote pinned to a free host. Check every exit code, never `tail` a summary line. (S3 preflight replaces this once its stamp goes green.)
- (2026-12-14 04:25) "QUEUED" in landed.log ≠ pushed. A line is landed only when main@origin contains it or its ledger row says `pushed`. Three refusal slices sat refused for hours because helpers stopped at QUEUED.
- (2026-12-14 07:15, M4) Direct pushes to main go through the conditional publisher, never `jj bookmark set main` + `jj git push`:
  `node tooling/land-queue/publish.ts --expect "$(git rev-parse origin/main)" --candidate "$(jj log -r @ --no-graph -T commit_id)"` (after the full lead push gate). Exit 3 drift → rebase + gate again; 4 unknown → fetch, retry, never force; 5 not-ff → rebase; 6 refused → fetch + gate again; 7 pushed-but-unproven → fetch and check. `--dry-run` shows the decision.
- Never `jj git push --deleted` (pushes EVERY locally deleted bookmark in the shared repo). Delete remote bookmarks by name: `jj git push -b <name>` after `jj bookmark delete <name>`.
- Run `test:remote -- typecheck` and `test:remote -- unit …` as separate jobs (never `unit … --typecheck`): a snapshot race falls back to running the whole-repo typecheck on the M4.
- After every rebase onto main: `pnpm install --frozen-lockfile` before any test/regen/map. A stale node_modules (new workspace package) boots with plugins silently disabled and fakes main reds (2026-12-14: 'threads.create not registered').
- Right before qadd: `jj git fetch`, rebase onto main@origin if the parent moved, reinstall; a precheck that prints a CONFLICTS note is a no-queue signal, same as a red precheck.
