# @notrecode/self-improve

The harness watching itself. Collectors record **friction** as it happens (failed and slow calls, rejected approvals, retried runs, human corrections) into this plugin's own SQLite tables; a reported event may carry a structured `observation`, which lands in a second **session-pattern** ledger (`improve.patterns`); `improve.review` turns recurring signals into **proposals** a human reviews; nothing touches a file without `improve.apply` and `confirm: true`, and a proposal with no proof is never applied. `improve.verdict` records what a landed proposal did. The human+agent procedure around it is the [`self-improve` skill](../../.agents/skills/self-improve/SKILL.md).

Built-in and on by default, recording only: `notre plugins disable self-improve`, its switch in Settings › Plugins or the palette stops it. Nothing here spends tokens or starts an agent until a person sets `review.enabled`, `retro.enabled`, `retroThread` or `signalAdvice`.

## Operations

| Operation           | Kind     | What it does                                                                                                                                                                                                                                                                                                                                |
| ------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `improve.signals`   | query    | Events grouped by key, most hits first; `recurring: true` keeps keys seen in ≥2 threads or ≥3 times. Samples and their event ids are untrusted text.                                                                                                                                                                                        |
| `improve.patterns`  | query    | Reported session patterns (`short-answer`, `wrong-landing`, `git-head-move`, `budget-raise`, `stale-expectation`, `paused-goal`, `failed-gate`, `supervision`, `rework`) by hits and threads. A person, or an agent acting for one, reads it.                                                                                               |
| `improve.record`    | mutation | Record one friction event by hand or from another plugin (`kind: 'reported'`); with an `observation`, the deterministic pattern detector also records a pattern.                                                                                                                                                                            |
| `improve.review`    | mutation | Recurring signals → proposals with a per-target before/after `proof` and the event ids as `evidence`. Deterministic rules always; the review model only when `review.enabled` (off by default, spends money), charged to `self-improve:retro` and skipped past `review.dailyCeilingMicros` with the reason and the reset time in `skipped`. |
| `improve.retro`     | mutation | The loop running unattended: what a trigger fires. One review, only when `retro.enabled`, at most once per `retro.cooldownMinutes`, only after `review.minEvents` new events, and never while the budget `retro.budgetId` names has nothing left. A skip writes its reason and spends nothing.                                              |
| `improve.retros`    | query    | Recent fires and skips, newest first, each with its outcome, proposal count, model and reason.                                                                                                                                                                                                                                              |
| `improve.proposals` | query    | Open proposals, or every status with `status: "all"`.                                                                                                                                                                                                                                                                                       |
| `improve.apply`     | mutation | `confirm: true` (no default). Refuses a proposal with no proof. A patch goes through `fs.applyPatch` (approval guards apply); no patch marks the proposal `accepted` work.                                                                                                                                                                  |
| `improve.dismiss`   | mutation | Dismiss with a reason. The key is proposed again only after `recurring.hits` new events: no new evidence, no new attempt.                                                                                                                                                                                                                   |
| `improve.verdict`   | mutation | `helped` `hurt` `no-observed-effect` `confounded` `rejected` on an applied or accepted proposal, plus a `memory.note` (kind: feedback) when the memory plugin is loaded.                                                                                                                                                                    |

All ten are marked exposed (`tools.exposed`, `improve.apply` as destructive) when the MCP plugin is loaded, so agents, MCP callers, `notre` and the palette reach them from one declaration.

## Running unattended

The loop runs on a trigger, and only when a person says so: recording is free, a retro spends tokens.

1. `.notrecode/triggers/self-improve.json` ships two triggers, both `enabled: false`: **after friction** (`operation` on `improve.record`) and **nightly** (`cron 0 4 * * *`). Enable one with `notre triggers enable 'file:.notrecode/triggers/self-improve.json'` (a project's own triggers load only once it is trusted, `notre trust grant`), then turn the loop on with `plugins.builtin.self-improve.config.retro.enabled`.
2. Every fire goes through `improve.retro`, which is where the bounds live: `retro.enabled` (off), `retro.cooldownMinutes` (60: at most one fire an hour whatever the trigger asks for), and `review.minEvents` (5 new friction events since the last fire). A fire spends nothing until all three pass.
3. **The ceiling.** `retro.budgetId` names a `@notrecode/budgets` definition; `improve.retro` reads `budgets.status` for it and skips while a status has nothing left (`remaining` 0 or `exhausted` — a limit of 0 is a ceiling too). When the id is set and cannot be read, the loop does not spend either: an unbounded fire is worse than a skipped one. `notre budgets set self-improve-retro --metric calls --window day --limit 20` creates one; a `scope: "trigger"` budget on the trigger is the second rail, since `@notrecode/budgets` also guards `triggers.admit`.
4. **Every outcome is a row.** `improve.retros` (`notre improve retros`) lists fires and skips with the reason: `retro.enabled`, `retro.cooldownMinutes`, `review.minEvents`, or the budget's name and what it has left. A skip proposes nothing, and calling the model is not reached. The triggers' own ledger (`triggers.history`) keeps the other half: whether the fire ran at all.

With `review.enabled` left off, a fire still runs the deterministic rules and writes rule proposals for free: that is the intended first step. The two triggers the plan wanted and this change leaves out are recorded in [plans/31-deferred.md](../../plans/31-deferred.md): a wake on a human correction (its dedup key would fire once per repeated complaint) and a verdict on a landing that failed a gate (no landing run kind exists yet).

## Proofs, verdicts and the watch

A proposal carries `proof: { before, after }` and `evidence` (the friction event ids its samples came from, stored because `maxEvents` pruning deletes the events). `before` reproduces the evidence on `main@origin`; `after` is the target's landing gate: `features:check` + `tooling/agents-md` for `agents-md`, `tooling/agents-md` for a skill, `docs:check` for docs, `vitest run plugins` for a test or plugin fix. `improve.apply` refuses a proposal with no proof, which is how a proposal stored before proofs existed stays tracked work instead of changing a file blind.

`improve.verdict` records what happened on an applied or accepted proposal. A `helped` verdict is watched for `review.watchDays` (default 14): the next review counts the key's new events since the proposal, and demotes the verdict to `confounded` when the key did not fall (at least as many events as it started from). With one run and no counterfactual, `confounded` is the honest default. A `deletes` count records the guidance lines an amendment removes, and `improve.review` drops a model patch that restates an existing `AGENTS.md` rule: a rule is amended, never duplicated.

## Collectors

| Collector     | Signal key                                                                      | Mechanism                                                                                                             |
| ------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `failures`    | `failure:<operation>:<error tag>`                                               | `contributeEach` `around` (band `outermost`) on every mutation (queries with `collectors.queries`) except `improve.*` |
| `slow`        | `slow:<operation>`                                                              | the same wrapper; a success slower than `slowMs` (default 30 s, kernel `Clock`, so `TestClock` drives it)             |
| `runs`        | `approval-rejected:runs.reject:<run kind>`, `run-retried:runs.retry:<run kind>` | `around` on `runs.reject` / `runs.retry`, only when the runs plugin is loaded                                         |
| `corrections` | `correction:messages.send:<theme>`                                              | `around` on `messages.send`: a human message right after an agent's, lexical themes on its first 400 chars            |
| (no switch)   | `failure:shell:<kind>`                                                          | `agent-runtimes` reports the shell calls of a CLI turn: the kind only, never the command or its output                |

A shell kind is one of `no-matches-found`, `command-not-found`, `no-such-column`, `unknown-option`, `parse-error` and `no-such-file` (`plugins/agent-runtimes/src/shell-failures.ts`). The first is counted even when the CLI reports success, because a later command of the same line hides it. The calls of a CLI's own subagents are not counted. Switching this plugin off stops the counting.

Collectors are synchronous `around` taps, not `observe`: observers run detached and never see admit denials, so tests could not wait on them without polling. A recording failure is logged and never fails the call. Control-flow errors (`ignoreErrors`, default `RunSuspended`) are not friction. Operations another plugin owns are bound with `contributeEach` by id, so a missing runs/threads/MCP plugin skips the collector instead of rejecting the generation.

`improve.patterns` reads a separate ledger: a `reported` event that carries an `observation` (a wrong landing, a HEAD-moving git command, a short answer that closed nothing) is classified by `src/patterns.ts` and stored as a pattern row, pruned with `maxEvents`. Near misses are not evidence: the detector returns nothing for them, and a legitimately failing test or a request to stop is a documented blind spot of the table.

## Built-in, on by default

`packages/runtime` registers it as the built-in `self-improve` (`notre plugins enable|disable self-improve`, `plugins.builtin.self-improve.config`): recording is on, the model review stays off. The config Schema lives in `src/settings.ts`, which imports `effect` only, so the built-in table never evaluates the plugin; the plugin itself is imported in `load`, and its tables are migrated on the first event or `improve.*` call, not at boot. Dogfooding F4 ([verification/README.md](../../verification/README.md#dogfooding-a-pass)).

Measured with both it and `agent-plan` on (bundle, `hyperfine -N --runs 30`, instructions median because the machine ran at load 30–50, Apple M4): `notre --version` 1163 M → 1162 M instructions, `notre ops` 1806 M → 1818 M (other work landed between the two builds), and a runtime boot (`notre threads list`) 2505 M with both off against 2526 M with both on (+0.8 %).

## Configuration

`SelfImproveOptions` (decoded in `setup`; a change needs a plugin reload): `collectors.{failures,slow,runs,corrections}` (all on), `collectors.queries` (off: a failing query is mostly a probe such as `workspaces.get WorkspaceNotFound`, and unwrapped queries keep the kernel's direct path), `slowMs` (30 000), `maxEvents` (5 000: beyond it the signal with the most events loses its oldest, so a flood of one failure leaves the rare ones in place; the pattern ledger drops its oldest), `recurring.{threads,hits}` (2, 3: at 3 and 10 one person's session never proposed anything), `ignoreErrors` (`['RunSuspended']`), `signalAdvice` (`off`: `decide` asks the review model once per classification that fires, bounded at 30 s, and can only demote a pattern to a near miss — a failed or unreadable answer keeps the classifier's verdict), `review.{enabled,model,maxOutputTokens,maxSignals,maxProposals,watchDays,minEvents,dailyCeilingMicros}` (off; `deepseek/deepseek-chat`, 1 200, 10, 3, 14, 5, unset), `retro.{enabled,cooldownMinutes,budgetId}` (off, 60, unset). `review.maxProposals` bounds the new proposals one review stores (the rest wait, named in `warnings`); `review.watchDays` is the canary window; `review.minEvents` is the retro's threshold, `retro.cooldownMinutes` bounds how often a trigger may fire it and `retro.budgetId` names its ceiling; `review.dailyCeilingMicros` is the retro's own budget, below. A tagged error without a `message` is sampled by its fields (`WorkspaceNotFound: thread=…`), and `improve.review` with nothing recurring says so in `warnings`.

## The retro's own budget

The model half of a review spends money, so it is charged to the plugin's own participant — `self-improve:retro`, a `service` — rather than to the trigger that fired the review or the agent that asked for it. Every surface then agrees on one number: `usage.report` grouped by participant shows the loop's spend, and a `budgets` definition scoped to `participant: self-improve:retro` bounds it from outside without knowing anything about this plugin.

`review.dailyCeilingMicros` is the ceiling the loop carries itself: micro-dollars per UTC day, installation-wide. Unset (the default) there is **no automatic retro** — a trigger, an automation or an agent acting for a person never reaches the model; only a person's own `improve.review` call does. Set it and an automatic retro may spend until the day's total for `self-improve:retro` reaches the ceiling, at which point the retro is skipped. A skip is a recorded fact, not a silent no-op: `improve.review` answers `skipped: { reason, spentMicros, ceilingMicros, resetsAt }` (plus the same sentence in `warnings`, and a line in `notre improve review`), where `resetsAt` is the next UTC midnight. The free half always runs: rules proposals are still stored, so a spent ceiling costs the loop its model refinement, not its output.

## Safety

1. Excerpts are one line, ≤240 characters, redacted for credential shapes (`sk-…`, `AKIA…`, JWTs, `Bearer …`, `token: …`), for both ledgers.
2. The review model sees signal keys, counts and samples only; its answer is decoded once with Effect Schema, keys it was not given are dropped with a warning, and a patch touching anything but `AGENTS.md`, `.agents/skills/**` or `docs/**` is dropped. Code changes stay human-written proposals.
3. `improve.apply` writes into the caller's working copy only: `jj diff` shows it, `jj restore <paths>` reverses it (the resolution says which paths, and the workspace root when one is loaded). The retro loop runs in its own workspace and `tooling/land` remains the only path to `main`; the plugin never creates a workspace or pushes.
4. `improve.patterns` refuses a participant with no person behind it (`ImproveRefused`): a bare automation does not read the session evidence ledger.
5. The retro's model calls are spent under `self-improve:retro`, capped per UTC day by `review.dailyCeilingMicros`, and an unattended retro never runs without a ceiling; a spent ceiling skips the model and records why and when it resets.

## Cost

Loaded, every mutation gains one `around` wrapper (two clock reads); queries stay on the direct path unless `collectors.queries`. Nothing is written unless a call fails or is slow. Not loaded, nothing.

## Provenance

The correction themes, credential patterns and error signature are adapted from the user's dshfiles repository (`scripts/self-improve-mine.ts`, same author, no LICENSE file). The ledger discipline (one open entry per key, re-open only on new evidence, verdicts over percentages) follows dshfiles' `.agents/skills/self-improve`. Capturing per turn instead of mining logs later follows [joelclaw, "The memory system that watches itself"](https://joelclaw.com/memory-that-watches-itself).

## Not built

1. Admit denials (`OperationDenied`, `ApprovalRequired`) never reach `around`/`observe` contributions; only the `DecisionLog` sees them. Recorded as a kernel finding in [plans/14-gap-audit.md](../../plans/14-gap-audit.md).
2. Streaming operations (`models.invoke`, `agent.events`) are not timed; a failed model call is visible through `usage.report`, not here.
3. The web view is Settings › Improve only (`src/ui/improve.ts`): `improve.proposals` with each proposal's evidence and proof, `improve.review`, and a confirmed Apply / Dismiss that says what it changed. A cross-channel `improve.verdict` form, the signals ledger and the pattern ledger are still the CLI's and the palette's; `improve.signals`, `improve.patterns`, `improve.review`, `improve.proposals` and `improve.verdict` have render specs, so `notre improve …` and the palette print text, not JSON.
4. The triggers that fire a review (`si-after-failures`, `si-after-correction`, `si-nightly`) are not built here: this chunk ships the rules, the proof and the verdict, and review runs only when a person or the retro thread calls it. A failure wakes the retro thread; nothing changes unattended.
5. The canary is one review pass per `watchDays`, not a scheduled job, for the same reason.

## Tests

```sh
pnpm exec vitest run plugins/self-improve   # 28 tests: collectors, bounds, redaction, patterns, review (rules, model, model failure, bounds, duplicates), retro ceiling (charge attribution, skip, no ceiling), apply, proof, verdict, contracts
```
