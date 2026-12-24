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
