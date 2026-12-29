---
work: plan
id: 9x05bq4n
workstream: rcjhw814
short: Priorities
audience: internal
---

# Fleet priorities after the 2026-12-01 queue

Status: `DECIDED` by the owner, 2026-12-01. The order the next planning batches follow once the current queue (F1–F21,
P11–P69) has landed. Rule of thumb from the owner: anything that makes the rest of the work faster or cheaper goes first.

## Order

1. **Faster work first.** VISION 16.39 (a change's test set is computed: Vitest `recordDependencies`, `checks.select` on
   every channel) and VISION 11.23 (remote build and test caching).
2. **Every AI account the owner uses in DSH (dshfiles) is set up in notrecode too**, so any model can drive a notrecode
   thread. Accounts go through each provider's official CLI (golden rule 7). **High priority:** quota visibility and
   refresh through those CLIs, including remote accounts, and quota-aware scheduling (VISION 9.6, 9.13 and 9.16).
3. **A real web day.** A quality session on the web UI with one real model account on a real repository: several turns,
   an approval, a review and a landing. Every run so far used the scripted or free model.
4. **See the fleet from anywhere, and build notrecode with notrecode.** VISION 7.18 (one place showing what runs on every
   machine and installation I can reach, visible from any fleet machine) and VISION 15.6 (notrecode is developed through
   notrecode; the 2026-12-01 dogfood showed the executor half still fails on a real worker).
5. **Proof that stays checked.** VISION 16.12 (every UI feature has a screenshot, checked automatically) and VISION
   16.11 (one vocabulary, design tokens only, checked automatically).
6. Then VISION 10.25 / 10.26 (the machine a thread runs on; a processes view), 3.17 / 3.18 (best-of-N; an isolated
   browser per worker), 9.9 / 9.12 (CPU, disk and concurrency budgets; a default effort per model route), 12.10 (move an
   installation from local to cloud), 5.20 (the change graph view).

## Core before UI (owner, 2026-12-01 evening)

The UI should become a thin view over operations, so core, host and server work comes first. After the items above, in
this order, before more UI work:

1. VISION 2.23 profile composition beyond one `extends`; 11.6 and 11.13 every operation on a shared thread works
   remotely, with live updates; 9.6, 9.13 and 9.14 remote accounts, quota through each CLI, Vibe without API credit;
   3.2 one thread on Claude Code or Codex through their official CLIs; 11.19 workers provisioned on demand; 12.11
   rolling upgrades. VISION 11.18 (workers advertise architecture, repositories, accelerators and trust) is a
   semi-priority alongside this core work.
2. VISION 12.3 a real Cloudflare Workers / Durable Objects deployment: worth trying before UI work, deferred if it does
   not work quickly.
3. An audit of Effect requirements (the `R` channel), Layers and type holes across the repository, turned into orders.
4. Deferred until then (UI): every UI region a slot (VISION 1.30), a typed dialog API (10.56), plugin mention providers
   (10.57), a typed SDK for Module plugins and typed panel parameters.
5. Low: plugins in other languages and DSH plugin compatibility (VISION 1.17, 1.20, 1.22).

## Agreed fleet work (owner, 2026-12-01)

`DECIDED`: VISION 9.16 quota-aware scheduling is high priority. Also record VISION 9.17 provider retry and route switching, 5.28 integration queue improvements, 7.19 host-crash recovery, 3.30 planner → executor → lander as a product feature, and 16.42 load-sensitive test detection. VISION 11.18 is a semi-priority alongside these; their relative order is not specified.

## Never started without the owner asking

Jira and Notion sources, Postgres and hosted storage, replicas and failover, UCAN permission chains, end-to-end
encryption on shared servers, OpenCode plugin compatibility, the Promise-based plugin API.

## Left from the default-use proposal (2026-12-24)

From ask j5d3n81e (does work go to my fleet by default). The proposal is in [research](../../research/fleet-default-use-2026-12-24.md).

- [ ] Tests, type checks and lint go to a connected machine by themselves, off until at least 50 real runs per kind of work (time here, time there, how often the result differed) show it pays. The time limits in the proposal are guesses until then, and no council seat has read the points added after round 2. It needs the warm project folder first, and an owner or council yes: two council rounds ended at a median of 7, below the 8 it needs. ^f7dq2wkn

## Open work from the December 7 list

- [ ] **IN FLIGHT** Triage the older cachyos lines one by one — `research/lead-tools/triage-cachyos-2026-12-11.md` written and still waiting on the owner's review; no branch deleted ^sf0jnay0
- [ ] **PARTIAL** The cachyos server stops sleeping while work runs — nixfiles `7edec12f`, `750628ee`, `00f7b06f` (SSH and landq gates under `systemd-inhibit`, `ed21997e`); ⚠ no overnight proof; cachyos answered the lander again on 2026-12-13 00:50 ^fzmnjsn5
- [ ] **NOT STARTED** VNC to cachyos works (owner: not a priority; nixfiles) (checklist row 31) ^2tts2fqh
- [ ] **PARTIAL** Host view defaults to the notrecode filter and shows which threads use the most CPU/memory (r29.6) — default scope `notrecode` at `plugins/host-monitor/src/ui/host.ts:726`; per-thread ranking ⚠ unverified ^00s4jdvs
- [ ] **NOT STARTED** A Windows worker's light reading takes its free memory from the host's own number instead of asking for `vm_stat` and `df`, which Windows lacks (found beside owner ask swr9twz4; it waits because that ask was about the Mac; starts when a Windows worker shows a dash for memory) ^w1nfr33m
- [ ] m1 needs about 61 s to fill the folder of a workspace's first fleet command (about 17,400 files), against 8.9 s for the whole command on cachyos. Find which step takes it (checkout, file clone, install) from the spans of one first command, then shorten it. It waits for a moment when no landing is checked on m1, because the measurement needs the machine calm ^m1fd7rst
- [x] A host the fleet hold.sh keeps (its heat watch, or a landing) is closed on every surface: `test:remote -- ls` names the hold, and runs sent there or waiting there go to an open host, instead of "room for 3 workers" while nothing starts. Landed on 2026-12-29: `held_by` in `tooling/test-remote/host.sh`, checked by the stub part `hold-note` ^hq7ds2wk
- [ ] **NOT STARTED** Polish the Fleet page with what the last two council seats left for later (Opus 8, GPT 8; nobody decided it yet). It waits because the page passed without it; it starts again when the owner has looked at the pictures, or when the page is changed next ^fpgkw7nt
  - In words: a disk that is nearly full, how many machines need attention (in the header), how much work "This machine" takes instead of a dash under Slots, what the Load numbers mean
  - Shorter: the text on what work goes where, the space in the phone cards, one muted note instead of five dashes on a machine that is away, the hardware line on one line. From the round before: tags instead of a cut-off note

## Waiting for fleet runs (2026-12-28)

`DECIDED` (47f91f4a, VISION 11.31). Reuse the small process that already handles `wait <id>` for background commands
that submit a run. Keep interactive cancellation, host labels, recordings, the final exit code and the preflight stamp.
Keep Node for terminals, split runs and callers that need the reports in memory.

- [x] “Continue your paused work where you left it” — finish the light waits in change `rlzkpluu`. Fleet runs `1e622a6fc98a5397` and `5eda690d7c3dbbd7` passed the runner, stamp and process tests, including host labels and split output. ^w7r4m2fx
- [ ] A wake source for a fleet run: `wake_me` can wait for a test:remote run id, so a wait needs no open session at all; today each wait keeps a session and a small process; starts again when the lead orders it. ^k3w8f5nq

Regression evidence — `ae6f06a64a352aa7` failed five cases on the old runner. Before the two repairs, `a5b5e0c5fafae26e` failed only the multiple-run and note cases.
