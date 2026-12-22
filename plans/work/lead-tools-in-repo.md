# Lead-tools: what should live in the repo

Status: `OPEN` — S1 done; the repo's `land-line.sh` became `landq.sh stage`
([instructions](../../tooling/land-line/README.md)). 2026-12-21: the private wrapper stages through `landq.sh stage` and
waits on its seq; the runner and after-land probes look for the staging process; the deployer's probe was already gone.
The 52 retired lead files are deleted, with no archive kept (owner's call). 2026-12-21: S2 rules in `AGENTS.md` (Delegation and recovery 5–8) and `fleet-machine-change`; S3
`docs/incidents/README.md`, the quality-report rule (Plans 8) and the two 12-12 reports moved; S4 and S5 were already
on main. 2026-12-22: S6 — a stale `packed-refs.lock` is the `git-lock` leftovers kind (removed only on a person's
confirm) and a `git-lock` row in `notre doctor`; the lander's untracked package dirs were already repaired by
`tooling/land-queue/land-git.sh`. Resume here: S7 lives in [integration-queue-step2](integration-queue-step2.md), S8 follows it.

`lead-tools` (plus `landq.sh` beside it) is the web-ux lead's private toolkit: ~30
scripts, the helper rules and a pile of reports. Most of it already has a versioned home; what is left is drift. Three
copies of the same resolver (`tooling/land-line/` and lead-tools), two landing queues (`tooling/land-queue/landq.sh` 38 KB
against the lead's 57 KB), a pre-queue precheck implemented twice, and doc habits (QA, recap, incidents, council answers)
with no repo home at all. Each drifted copy is a rule nobody can find and a fix applied in the wrong place.

Rule for every slice: nothing enters the repo that names a host, a home path or a personal account. Machines, paths, ssh
aliases and queue folders come from config (`tooling/fleet-lead/config.ts` is the precedent: "Nothing in this directory
names a machine or a personal path"), accounts from the installation's `ai-accounts`.

## Mapping

| Item (lead-tools) | What it does | Repo already has | Target |
| --- | --- | --- | --- |
| `qadd.sh`, `qadd.ts`, `qadd-head.sh` | only writer of `land-queue.txt`: refusals (unknown id, wip, conflict, already queued) + head insert | `plugins/integration-queue` `landing.enqueue` delegates to the configured `qadd.sh` (`plugins/integration-queue/src/landing.ts:147`), precheck in `tooling/land-queue/precheck.sh` | plugin operation: `landing.enqueue` owns refusals and precheck (step 2); `qadd.sh` becomes a thin wrapper, then dies |
| `precheck-line.ts` | fast pre-queue fmt/regen/map/lint:changed on a shard host | `tooling/land-queue/precheck.sh`, `plugins/project-checks` `checks.select` | repo tooling: precheck is the only copy; delete the `.ts` |
| `land-runner.sh` | one consumer; pops, batches, hands to the lander; bisects a red stack | `tooling/fleet-lead/land-runner.ts` (`landBatches`, `bisectLanding`), `tooling/land-queue/landq.sh run` | repo tooling already, then step 2: the plugin's pump owns the consumer; the lead's script retires with `landq.sh` |
| `land-line.sh`, `land.sh`, `land-after.sh` | rebase line, resolve, push, hand to lander; `land.sh` pins paths/`LAND_LINE_AFTER_LAND`; `land-after.sh` waits for idle | `tooling/land-line/land-line.sh` (versioned, same job) | `land-line.sh` → repo tooling only. `land.sh` stays personal (paths, ssh, `notre-live`). `land-after.sh` → `landing.enqueue { whenIdle }` |
| `classify.sh`, `resolve.sh`, `merge-tool.ts` | conflict policy per path; resolve one file; jj merge driver | `tooling/land-line/` has the renamed feature map and scripted jj flags; merge driver identical | delete the lead's copies; the repo's are the ones `tooling/land-queue/land-git.sh` deploys (`tooling/land-queue/land-git.sh:541`) |
| `stamps-resolve.py`, `stamps-split.py` | resolve the old flat capture-stamps file | stamps are per group now; `proofs:generate`, `tooling/capture-freshness` | delete: obsolete, nothing to port |
| `deploy-lander.sh`, `deploy-lander.ts` | put main's `tooling/land-queue/land-git.sh` on every lander, `--when-idle`, `--drift` | `tooling/land-queue/setup-lander.sh` (first install only), no deploy/drift check | repo tooling: `tooling/land-queue/deploy-lander.ts`, hosts from config; `fleet-machine-change` skill points at it |
| `lock-reaper.sh` | drop a stale `.git/packed-refs.lock` | nothing (`plugins/doctor`-style repair absent) | repo tooling: a `notre doctor` repair op or `plugins/project-checks` guard; repo root from `jj workspace root`, never a literal path |
| `mem-guard.sh` | kill a >3 GB local tsc/tsrs/vitest on the 24 GB Mac | rule already in `AGENTS.md:109` (batches go remote) | stays personal: host policy, no repo code |
| `clean-stale-pkgdirs.sh` | remove untracked package dirs in a lander clone | `plugins/disk`, `plugins/leftovers` (owner-aware cleanup), `tooling/land-queue/setup-lander.sh` | plugin: a `leftovers`/`disk` action over ssh, or fold into the lander setup; not a shell loop |
| `night-shutdown.sh` | stop the runner/consumer/mem-guard at 04:30, log to `queue.md` | `integration-queue.paused` setting and `runs.cancel` | stays personal (schedule); the durable part is "a stop is a setting, not a kill" |
| `remote-test.sh` (briefs) | run typecheck/tests on cachyos/emi under slots and nice | `tooling/test-remote` + `node --run test:remote` (`AGENTS.md:109`, `tooling/test-remote/README.md`) | delete the lead's copy: ssh targets live in `.notrecode/test-workers.json` |
| `flash-seat.sh`, `council-round.sh` | Flash seat via opencode-go; round manifest and median through `council:check` | `.agents/skills/ask-council`, `blind-council`, `tooling/council/main.ts` (`council:check`) | skill references: seats/providers/manifest in the skills; the median check stays repo tooling; accounts (`opencode-go-mathias/alex`) stay personal |
| `briefs/00-rules.md` | helper rules 1–32: workspaces, jj, remote batches, accounts, cleanup | `AGENTS.md`, `.agents/skills/plan-and-delegate` (+ `references/landing-checklist.md`), `verify-notrecode` | split: general rules → `AGENTS.md`/skills; accounts and this fleet's names → stay in `briefs/` |
| `queue.md`, `recap-*.md` | lead's queue log; work recaps | `.agents/skills/work-recap`, `plugins/workstream` (`workstream.board`) | recaps → skill output following the `changelog` skill; the queue log stays personal |
| `daily-driver-checklist-*.md`, `qs-*.md` | audits of main; quality-session reports | `.agents/skills/quality-session`, `verification/quality/` | `verification/quality/<date>-<surface>.md`, rows that need fixing → `plans/17-verification-debt.md` |
| `answers-*.md`, `council/` | council and outside-read answers | `ask-council`, `blind-council`, `research/` | the answers worth keeping → `research/<topic>-<date>.md`; the rest stays personal |
| `incidents/` | postmortems of stuck runs | `plans/17-verification-debt.md`, no incidents home | `docs/incidents/<date>-<slug>.md`, one template; `AGENTS.md` says where a postmortem goes |
| `executors.txt`, `executor-common.txt` | thread ids of executor threads; brief header | `plugins/delegation`, `plugins/workstream`, skill `plan-and-delegate/references/executor-brief.md` | skill/brief template; the id list stays personal |

Duplicates worth deleting before anything else: `classify.sh`/`resolve.sh`/`merge-tool.ts` (repo owns them),
`stamps-*.py` (obsolete), `remote-test.sh` (repo owns it), and a dozen `.bak-*` of `land-line.sh`/`land-queue.txt`.

## Slices, smallest first

S1 — **one landing script and its three siblings.** `DECIDED`: use `tooling/land-line/` as a unit. The private
`land.sh` still calls its sibling and the runner and deployer probe that path. Switch those first; only then retire
`land-line.sh`, `classify.sh`, `resolve.sh` and `merge-tool.ts` outside the repo. Keep a personal README pointing at
this mapping. The repo script now retries transient tip reads and leaves regeneration to the lander; the split tree
no longer dispatches a conflict to a private Python script. Remote test cutover belongs to S4.

S2 — **rules that are general, into `AGENTS.md` and skills.** From `briefs/00-rules.md`: paths from config or an explicit
env var (rule 9); the workspace's own `node_modules` for a batch (rule 26); cleanup only from a named allow-list (rule 25);
never kill a running landing (rule 13); the queue's writer is `qadd` and nobody edits the file (rules 30–32). Accounts,
seat names and this fleet's hostnames (rules 16–18, 29) stay in `briefs/`. Landing and integrator lessons go to
`.agents/skills/plan-and-delegate/references/landing-checklist.md`, fleet ops to `fleet-machine-change`.

S3 — **doc homes.** Add `docs/incidents/README.md` (template + when to write one) and say in `AGENTS.md` that a
quality-session report lands in `verification/quality/` and its open findings in `plans/17`. Move the two most recent
`qs-`/`recap-` reports as the first examples; nothing older moves (history keeps it).

S4 — **`AGENTS.md:109` pointer fixes.** `remote-test.sh`, the "no typecheck or test batch on this Mac" rule and the
`.notrecode/test-workers.json` path already exist in the repo; retire the lead copy and fix any `AGENTS.md` wording that
still describes the script.

S5 — **repo tooling: deploy and drift.** Port `deploy-lander.ts` to `tooling/land-queue/deploy-lander.ts` with hosts from
`landq.conf`/config and the source read from `main@origin`; `--drift` feeds `landq.sh landers`. Tests: a sorted host list
with one unreachable and one busy host, a broken script refused before any host is touched. This closes the real gap the
lead's copy papers over: a lander on an older `tooling/land-queue/land-git.sh` than main's copy runs a gate with the wrong budget
(`tooling/land-queue/landq.sh:184` already tells a caller to deploy main).

S6 — **repo tooling: stale locks and lander hygiene.** A small `tooling/land-queue` repair (stale `packed-refs.lock`
younger-than-N with no `lsof` holder, untracked package dirs in a lander clone) exposed as a `notre doctor` row rather than
two infinite `while` loops. Root from `jj workspace root`, never a literal path. `mem-guard.sh` documents the host policy
and stays out of the repo.

S7 — **step 2 of the landing queue (the big one).** `plans/09-decisions.md:187` already says it: `integration-queue` reads
and writes `land-queue.txt` (step 1, landed) and the shell scripts stay the writer and consumer "until the consumer itself
is a plugin (step 2)". S7 is that step, and it is what retires `landq.sh`, `qadd.sh`, `land-runner.sh` and `land-after.sh`
together: `landing.enqueue` ports `qadd.ts`'s refusals and `precheck-line.ts`'s precheck, the plugin's pump takes
`land-runner.sh`'s batching and bisect (the logic already exists in `tooling/fleet-lead/land-runner.ts`), `landing.*`
serves `status`/`cancel`/`wait`, and `hostLockPath` keeps one landing per host. Order matters: S5/S6 land first because
the deployed `tooling/land-queue/land-git.sh` must keep matching main while the consumer changes. No `plans/work/integration-queue-step2.md`
exists today — this slice should be written as its own plan when it starts, with the resume table `plans/09` asks for.

S8 — **council seats as skill data.** Seat argv (provider, model, effort, image rules) belongs in `ask-council` /
`blind-council` references, not a script with an API key path; `council:check` stays the one validator. Accounts stay
personal. Do this after S7, since a council run during a queue migration is noise.

## What moves to `AGENTS.md` / skills

Durable, project-wide, no fleet specifics:

1. **Paths come from config or a named env var.** A missing one is an error naming the setup command. (00-rules §9)
2. **One landing at a time per host, and never interrupt a running landing**; a stop is a settings change
   (`integration-queue.paused`) or a cancel of a run, not a `pkill`.
3. **Enqueue through the supported operation**, never by editing the queue file; if the operation refuses, fix what it
   names. (00-rules §30–32; lands in `AGENTS.md` with S7, when the operation is the only writer.)
4. **A batch runs from the workspace's own toolchain** (`./node_modules/.bin/...`, check the printed root) and heavy
   batches go remote (`AGENTS.md:109`, already there — make it the only wording).
5. **Cleanup is an allow-list**, never "everything except"; deleting a workspace needs its owner gone (no `lsof` cwd, no
   live thread). (00-rules §24–25; `plan-and-delegate` §10.3)
6. **A QA report has a home**: `verification/quality/`, open rows in `plans/17`. A postmortem has one too:
   `docs/incidents/` with the trigger, the recovery and the rule it changed.
7. **Every fleet script change keeps a `.bak` and names the host it runs on**; hosts and accounts in config, never in
   code. (00-rules §13 + golden rule 6; `fleet-machine-change`)

Stays personal, deliberately: `briefs/` (accounts, seat quotas, this fleet's names, the lead's working rules), `queue.md`,
`executors.txt`, `land.sh`, `mem-guard.sh`, `night-shutdown.sh`, `answers-*.md`. They are one person's operating state, not
the product's behavior.

## Open questions

1. Does the fleet keep `landq.sh` as an escape hatch after S7, or delete it with the plan? (The decision at
   `plans/09-decisions.md:187` implies delete; the lead should confirm before S7.)
2. Where do QA reports whose findings never get fixed go — `plans/17` only, or a per-surface file?
3. `deploy-lander` reads `landq.conf`; config or `.notrecode/land-landers.json`? Pick one before S5.
