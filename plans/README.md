# notrecode plans

Working source of truth for architecture exploration. Product intent, requirements, accepted directions, constraints and acceptance scenarios — **not** an implementation design. The package layout is the one in the repository (`packages/`, `plugins/`, `apps/`, `deploy/`, `verification/acceptance/`), reviewed in [16-stack-review.md](16-stack-review.md) and the kernel's scope in [packages/kernel/README.md](../packages/kernel/README.md#what-the-kernel-does-not-do).

## Status legend

| Tag         | Meaning                                                                          |
| ----------- | -------------------------------------------------------------------------------- |
| `MUST`      | Non-negotiable product or architectural behavior, stated or ratified by the user |
| `DECIDED`   | Accepted direction; revisit only explicitly                                      |
| `PREFERRED` | Strong preference                                                                |
| `CANDIDATE` | Technology or design to evaluate                                                 |
| `OPEN`      | Unresolved                                                                       |
| `DEFERRED`  | Not a current target; the design must not preclude it                            |
| `REJECTED`  | Approach to avoid                                                                |

An assistant recommendation is not a decision until the user accepts it. Do not silently promote a candidate, or weaken a `MUST` for implementation convenience. When documents conflict, ask the user.

## Documents

1. [00-charter.md](00-charter.md) — vision, north star, users, invariants, non-goals.
2. [01-operations.md](01-operations.md) — universal operations, composition, ordering, scopes, streams, explainability.
3. [02-kernel-plugins.md](02-kernel-plugins.md) — minimal kernel, plugin lifecycle, generation HMR, languages, DSH/Cordis compatibility.
4. [03-harness.md](03-harness.md) — the agent harness product: capability inventory, dshfiles reuse, performance budgets, first milestone.
5. [04-federation-multiplayer.md](04-federation-multiplayer.md) — identity, participants, federation, transport, consistency.
6. [05-execution-durability.md](05-execution-durability.md) — durable runs, workflows, automations, distributed work, fleet.
7. [06-resources.md](06-resources.md) — compute/model capacity sharing and optional economy (plugins).
8. [07-deployment-storage.md](07-deployment-storage.md) — profiles, Alchemy, storage capabilities, runtime.
9. [08-security.md](08-security.md) — deferred; the floor the design must keep possible.
10. [09-decisions.md](09-decisions.md) — decision register: current decisions, the architectural anti-goals, open questions.
11. [10-acceptance-validation.md](10-acceptance-validation.md) — acceptance scenarios and validation spikes.
12. [11-feature-gap.md](11-feature-gap.md) — ranked gaps against orca, opencode, Codex, Claude Code and pi (all `CANDIDATE`).
13. [12-build.md](12-build.md) — build order, milestones and the "Resume here" state.
14. [13-cli.md](13-cli.md) — CLI design survey and command surface.
15. [14-gap-audit.md](14-gap-audit.md) — requirements vs code, principle gaps, waves and the VISION intent-check recommendations.
16. [15-inspiration.md](15-inspiration.md) — ideas from other projects: adopt / adapt / reject.
17. [16-stack-review.md](16-stack-review.md) — dependency and stack review, verdicts and exit criteria.
18. [17-verification-debt.md](17-verification-debt.md) — every claim no test proves, with its test, periodic check or manual command.
19. [19-docs-site.md](19-docs-site.md) — the docs site on Astro Starlight: phases 0–2 built (site, plugin catalog, profile builder, local only); guide split, versions, deploy and previews `CANDIDATE`.
20. [20-build.md](20-build.md) — build step: sources vs rolldown bundles vs per-package builds and turbo, measured; what ships bundled.
21. [22-dsh-ports.md](22-dsh-ports.md) — native ports of the DSH plugins: every dshfiles package ranked by value × cost (ported, port next, covered, compat, drop).
22. [23-dshfiles-review.md](23-dshfiles-review.md) — everything dshfiles has (plugins, apps, tools, skills, CI, docs) and what notrecode takes from it, reviewed 2026-11-25.
23. [23-starwatch.md](23-starwatch.md) — `CANDIDATE` saved-links triage plugin (Starboard source, optional model pass, digest first).
24. [24-star-scout.md](24-star-scout.md) — recently active starred repositories worth adopting, porting or reading, scoped to notrecode.
25. [24-user-preferences.md](24-user-preferences.md) — the user's own software preferences (DSH web profile, Zed/Ghostty configuration, agent instructions), each with its evidence and verdict: default, alex profile, web-shell/TUI handoff, VISION or skip.
26. [25-dshfiles-dx-review.md](25-dshfiles-dx-review.md) — dshfiles' developer experience (lint ratchet, skills index, scripts, CI, hooks, test harness) against notrecode's: adopt / adapt / reject per item, what landed.
27. [29-install-less-sharing.md](29-install-less-sharing.md) — `DEFERRED`: helping with one folder from a browser link (what a tab can do, security model, WebContainer alternatives with licenses); the three reusable pieces that landed.
28. [30-effect-ui.md](30-effect-ui.md) — `DECIDED` 2026-11-26: the web UI migrates from Foldkit to Effect UI (strangler, islands until the full Effect UI shell); Effect UI's own terminal target (OpenTUI) `REJECTED`, our TUI renderer `DECIDED`, Effect UI components on that renderer `CANDIDATE`.
29. [upstream-issues.md](upstream-issues.md) — upstream bugs, how notrecode copes with each, and the draft issue to file.
30. [VISION.md](../VISION.md) — every capability we want, one line each with its status, and the intent check against the original conversation.
31. [31-deferred.md](31-deferred.md) — the index of every deferred, candidate and open item from the plans that had no versioned home (portals, spaces, team space, invites, secrets, runtimes, onboarding, obvious, lazy boot, ui parity, remote visibility, profiles, delta, and the assists, ACP, notifications, sharing, browser UI, features and queue holds).
32. [32-plans-as-steps.md](32-plans-as-steps.md) — `DECIDED` 2026-11-28: a plan is steps with win conditions (checks, an event, a judge through `decide.ask`, or a rare human gate that must name its reason); `goals` stays its own plugin.
33. [33-backlog-harvest.md](33-backlog-harvest.md) — `CANDIDATE` 2026-12-19: every item on the dshfiles backlog (688) checked against notrecode. 120 kept and ranked by area with sources, the top 15 and a suggested order; the done, dropped and not-applicable items each carry a one-line reason.
34. [Working plans](work/README.md) — the roadmap of agreed work not yet done and the working plans that still hold open chunks.
35. [Dropped ideas](dropped/README.md) — every idea the owner or the lead dropped or rejected, one line each with why and when, so the live plans carry current intent only.

## Sources

1. `T:<line>` references point to `full.md`, the full export of the design conversation, kept in version control history at commit `ffcaa5b0` (`jj file show -r ffcaa5b0 full.md`). The same commit holds the earlier `VISION.md` and `SOURCE.md`.
2. [sources/research-hook-composition.md](sources/research-hook-composition.md) — how other harnesses and plugin systems compose hooks.
