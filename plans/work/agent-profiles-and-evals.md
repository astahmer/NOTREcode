---
work: plan
id: agprfev7
workstream: rcjhw814
short: AgentProfiles
audience: internal
---

> Status (2026-12-05): **Validated by the notrecode lead; steps 1–5 built** (presets with call rules, role templates, the
> evals plugin with task files, weighted scorers, a budgeted judge, history and the Evals panel). Owner round 17 item 11.
> Resume here: repeats for variance (§12, open items), then the role's brief reaching a CLI-backed agent (§8).

# Plan: agent templates mapped to routes, and an eval plugin to prove them

## 1. What the owner asked

Recommend agent profiles by model strength (designer on Claude, executor on DeepSeek 4.1 Flash or Terra, planner on
Sol, Opus or Terra, cheap executor on GPT Luna…) with restricted tool presets; say whether they are a plugin of their
own or part of `agents`. Then a benchmark plugin: the same task with and without a profile, on another model, at
another effort, and combinations, isolated (no memories unless memory is what is measured). Research, validate with
the notrecode lead, build only if it is worth it.

## 2. What exists (main@origin + this branch)

1. **Agents** (`plugins/agents`, `agent-loop.agents`): handle, brief, model, reasoning effort, tool preset, on/off. On
   this branch an agent also has an account and ordered fallbacks, each switchable (`ModelRequest.fallbacks`).
2. **Presets** (`plugins/agent-presets`): role prompt, model, tool policy (`allow`/`deny` patterns), approvals,
   `maxSteps`; built-ins `reviewer` and `planner` (read-only tools). A preset only narrows tools, never adds.
3. **Runtimes** (`plugins/agent-runtimes`): Claude Code, Codex, OpenCode, Copilot, Vibe CLIs as external agents, one
   profile per account (golden rule 7). The native loop calls API-key providers (`opencode-go/deepseek-v4.1-flash`).
4. **Best-of-N** (`plugins/best-of`): one task, N candidates in their own workspaces from one pinned base, each
   with its own agent and model, evidence per candidate (diffstat, checks, cost, tokens), a person picks.
5. **Usage and traces**: every model call records tokens and cost (`usage.record`), every turn has spans, route
   attempts are recorded per step (`step:<n>:routes`).

## 3. How others do it

| Tool | Profile = | Tools | Model | Taken |
| ---- | --------- | ----- | ----- | ----- |
| Claude Code subagents ([docs](https://code.claude.com/docs/en/sub-agents)) | Markdown file + frontmatter: description, tools / disallowedTools, model, permissionMode, maxTurns, skills | allow or deny list; omitted = inherit | per agent, `inherit` allowed | description drives auto-delegation; deny-list form |
| opencode agents ([docs](https://opencode.ai/docs/agents/)) | `mode: primary / subagent / all`, model, temperature, tools map, permission | `{ write: false }` toggles | per agent | primary vs subagent split; built-in `build` / `plan` / `general` |
| Codex profiles ([guide](https://aicoding-guide.com/en/posts/codex-config-toml/)) | `[profiles.x]` in config.toml: model, reasoning effort, approval policy, sandbox | sandbox mode, not a tool list | per profile | effort + sandbox per profile |
| Cursor custom modes ([changelog](https://cursor.com/changelog/0-48-x)) | name, icon, shortcut, model, tool toggles, instructions | checkbox per tool | per mode | compact editor, model per mode |
| Inspect AI ([docs](https://inspect.aisi.org.uk/)) | task = dataset + solver + scorer, sandbox per sample | sandboxed `bash()` | `--model` per run | task / solver / scorer split, sandbox per sample, logs |

notrecode already has every piece of a "profile": agent = identity + routes + effort + preset, preset = tools + role.
So templates are **agents created from a template**, not a third concept.

## 4. Recommended templates

Route names are as the owner gave them; exact ids come from `notre models list` and `notre agents list` on the owner's
install (open question 1). "Routes" = the agent's ordered model list (this branch): first runs, next take over on a
rate limit or outage.

| Template | Job | Routes (first → fallbacks) | Effort | Preset (tools) | Why this model |
| -------- | --- | -------------------------- | ------ | -------------- | -------------- |
| `designer` | UI, copy, visual polish from screenshots | Claude Opus (Claude Code profile) → GPT-6.1 Terra | high | `designer`: read + edit web files, browser screenshots, no `jj` history edits, no installs | strongest taste and vision; Terra as a second eye |
| `planner` | read-only plan: goal, chunks, failing-first tests | Sol → Opus → Terra | high | built-in `planner` (read-only, 30 steps) | long-context reasoning; never edits |
| `executor` | carry out a written plan chunk | DeepSeek 4.1 Flash → Terra | high | `executor`: fs, shell (scoped), tests, `jj` describe/new, no push, no config writes | cheap, 1M context, good at mechanical plans |
| `cheap-executor` | one small mechanical chunk, a rename, a regen | GPT-6 Luna → DeepSeek 4.1 Flash | medium | `executor` + `maxSteps: 40` | cheapest route that follows a precise plan |
| `reviewer` | rank findings in a diff | Opus → Terra | high | built-in `reviewer` (read-only, `approvals: ask`) | finds what the executor missed; read-only |
| `researcher` | compare references, read docs, write a note | Terra → DeepSeek 4.1 Flash | medium | `researcher`: read, web fetch/search, `memory.search`, writes only under `plans/` | cheap broad reading |

Presets to add next to the two built-ins: `designer`, `executor`, `researcher` (tool policies above). Keep them as
**built-in presets with no model**, and the templates as **agents** that name a preset and routes, because a route is
an account the user has and a preset is not.

### Where they live

1. Presets: `plugins/agent-presets/src/builtin-presets.ts` (three entries; pinned-list tests update).
2. Templates: a `templates` list in `plugins/agents` and one operation `agents.templates` (query: the templates with the
   routes this install can actually call, from `models.list` + `accounts.list`) plus `agents.save { from: <template> }`.
   The Agents panel's New agent becomes a split button: blank, or one of the templates (DSH's agent start dialog,
   Raycast's "Create from template"). No separate plugin: a template is an agent draft, so `agents` owns it.
3. Off by default nothing: a template creates nothing until the person picks it.

Not built now: the routes are account-specific and the preset tool lists need the lead's yes (they decide what an
executor may do). Building both is about one revision each (presets ~60 lines + pinned lists; templates op + panel
split button ~200 lines + tests).

## 5. Eval plugin design (`plugins/evals`, waits for the lead)

### Goal

Measure, not guess, whether a profile pays: the same task × (profile on / off) × model × effort, with the cost and the
time each took, on isolated homes, so "Flash executor with preset X is as good as Terra at a fifth of the cost" is a
number with a command behind it (AGENTS.md "Performance: measure first", writing-plugins rule 1).

### Shape (Inspect's task / solver / scorer split, on notrecode operations)

1. **Suite** (data, `.notrecode/evals/<suite>.json` or a plugin's config): cases, each = `{ id, task (prompt), fixture
   (a repo snapshot: a jj revision or a tarball artifact), checks (commands that must pass), rubric (optional) }`.
2. **Matrix**: `{ agents | templates, models, efforts, presets: [on, off], memory: off | seeded, repeats }`. The cross
   product is capped (`maxRuns`, default 24) and the call states its estimated cost before it starts.
3. **Run** (`evals.run`, mutation, durable workflow so a crash resumes without repeating finished cells, golden rule 14):
   each cell gets a **scratch home** (`NOTRECODE_HOME` under the run's directory, the verify-notrecode scratch pattern), a
   **workspace** from the fixture (`workspaces.create`, like best-of-N), memory **off** unless the matrix says
   `seeded` (then the seed notes are loaded and nothing else), no access to the user's home or other threads. The
   cell runs `agent.run` and waits for the turn to settle, with a wall-clock and a step budget.
4. **Score** (contributions, so a plugin adds a scorer): `checks` (each command's exit code, the default), `diff`
   (diffstat, files outside the allowed paths), `rubric` (a reviewer agent grades against the rubric: opt-in, it
   spends tokens), `trace` (steps, tool errors, route failovers from `step:<n>:routes`). Cost and time come from
   `usage.report` and the run's spans, never from wall-clock assertions.
5. **Report** (`evals.report`, query; `notre evals report`, web panel): a table per case of cells × (pass, score, cost,
   tokens, time, steps), the Pareto front (best score per cost), and the diff between two runs of the same suite.
6. **Cleanup** (golden rule 13): every scratch home and workspace names the eval run as owner and is removed when the
   run is archived; a failed cell keeps its workspace until the person looks.

### Isolation rules

1. One scratch home per cell; no shared memory, presets, skills or agents beyond what the cell names.
2. The fixture is pinned by content hash; the result records it.
3. External CLIs run on their own per-account profile copies (never the user's live profile), or the cell is skipped
   with the reason.
4. Model calls go through the normal routes, so cost lands in `usage` under the eval run's correlation id.

### Cost control

Off by default (spends tokens). A run states its estimate (`models.list` prices × a per-case token guess) and needs
`confirm: true` above a threshold (`evals.maxCostMicros`). `repeats` defaults to 1; variance needs 3.

### Reuse

Best-of-N already creates N workspaces from one base with one agent each and gathers evidence: an eval run is a
best-of-N batch per case with the matrix as its candidate list, plus isolated homes and scorers. Build `evals` on
`bestof.*` once that lands rather than a second fan-out.

## 6. Steps if the lead says yes

1. Presets `designer`, `executor`, `researcher` (failing-first: `agentPresets.list` lists them; a `designer` turn
   cannot call `jj.push`).
2. `agents.templates` + `agents.save { from }` + the panel's New agent split button (failing-first: a template's
   routes drop the ones this install cannot call).
3. `plugins/evals`: suite schema and `evals.run` over one case, one cell, `checks` scorer (failing-first: a fixture whose
   check fails scores 0).
4. Matrix, isolation (scratch home per cell), cost estimate and confirm.
5. Report panel and CLI; Pareto front; run-to-run diff.
6. First suite: five notrecode chunks from past plans with known-good diffs (the executor briefs), run on Flash, Terra,
   Luna × preset on/off × effort medium/high.

## 7. Decisions

| Decision | Status |
| -------- | ------ |
| Templates are agent drafts owned by `agents` (`agents.templates`, `agents.save { from }`), not a new plugin. | DECIDED |
| Each template is a role + a preferred route list; the first callable route is the model, the rest fallbacks, never one hardcoded model. | DECIDED |
| Presets stay model-free; restrictions are `tools.rules` call rules whose refusal names how to grant the call. | DECIDED |
| Executors: no push, no config/plugin/account writes, no installs, no secret reads; file tools stay inside the workspace, a shell is held to it by `tools.sandbox` mode `enforce`. | DECIDED |
| Planner routes: Opus, then GPT-6.2 Sol on each Codex account, then Terra. Cheap executor: DeepSeek 4.1 Flash on every account, Luna last. | DECIDED (owner) |
| A template's Sol route is the newest Sol each account's CLI lists (`{ account, prefer: [6.2, 6.1, 6] }`), 6.2 when nothing lists that account's models. | DECIDED (notrecode lead, 2026-12-05) |
| Roles `qa-tester` (drives the app like a user, writes findings, never product code) and `lead` (plans, delegates, integrates, lands; host-default tools). | DECIDED (owner) |
| `evals` is a plugin, off by default, cost-gated per run and per eval, one scratch home + workspace per run, results in a stored table. | DECIDED |
| An eval task is a data file `<name>.eval.json` (a trusted project's `.notrecode/evals/`, or `<home>/evals/`) with a fixture directory, weighted scorers and a threshold; not an `.eval.ts`. | DECIDED (2026-12-05, §12) |
| The judge is one model per eval for every configuration, with its own budget; it reads only the prompt, the rubric and the submission. | DECIDED (2026-12-05, §12) |
| No person answers in an eval: each run turns `questions.ask` off and stops a turn at `timeoutSeconds`. | DECIDED (2026-12-05, §12) |
| A route's `account` is omitted (any usable account, best first), an id (that one only) or `{ ids, order: listed\|best, then: stop\|any }`; an agent's model and fallbacks, and `models.fallbacks` entries, all take it ([ai-accounts README](../../plugins/ai-accounts/README.md); council 2 rounds: Opus 8, Sol 8.5, Flash 8). | DECIDED (owner ask, 2026-12-07) |
| `models.routes` expands routes into one call per (model, account), each pair once, from `models.payers` (ai-accounts ranks by quota and skips signed-out, spent and turned-off accounts); a spent or signed-out account moves the chain on and is not asked again in that call. | DECIDED (2026-12-07) |
| An agent's fallback may name the CLI `harness` that runs it. At a turn's start `models.routes` plans its API and CLI routes as one list and the first call with room decides; a CLI's accounts are planned by the same rules as API keys. The thread keeps its agent, so its next turn looks at every route again, and its model line names the account taken and why the earlier ones were skipped. A route a person or a call named stays exact. | DECIDED (owner asks h9f7052q and sfp94rvk, 2026-12-24) |
| The models of an agent are shown as a list to read, not a form: a row has the model, who pays, and the CLI only when it is not NOTREcode; its state is a word; a click opens one row in place, with every action in it. Only a fallback names its own CLI, so one that runs in a CLI cannot move to the first place, and its row says so. Sources and the two rejected drawings: [research](../../research/ordered-fallback-list-2026-12-24.md). | DECIDED (owner ask 7cr8f3wa, 2026-12-24) |
| An agent's models are put in order by dragging a row's grip, with a pointer or a finger, next to the row's Move up and Move down and Alt+↑/↓. The drag is the shared one of `@notrecode/web-plugin` (`row-drag.ts`), which the message queue uses too; the shared model list (`fallback-list.ts`) draws it, so the title model setting has it as well. Only the grip starts a drag, so a finger on the rest of the row scrolls. A drop is one change of the draft, stored by the form's Save like every other field; Escape puts the row back. A place that would put a fallback with its own CLI first is refused while the row is over it, with the reason. | DECIDED (owner, 2026-12-27: "its a shame that there is no drag&drop here to re order") |
| No compact string grammar (`a>b`, `a\|b>*`) for account choices: shell quoting and id delimiters; the CLI takes the JSON the Schema generates. | REJECTED (council 2026-12-07) |
| Skill evals: a `skill-bench` plugin on top of `evals.run` (no second runner) with lint, lift over no skill, trigger accuracy, a blind pairwise A-versus-B judged in both orders, an Elo leaderboard and an Arena panel; tasks hand-written or drafted from the skill as files a person reviews (§14). | DECIDED (owner, 2026-12-19) |
| A `skill-eval-builder` role launched from a button next to a skill with no evals. | CANDIDATE |
| A `role-maker` role (a button on every role, itself included) that tunes a role's tools, skills, MCP servers, instructions, model and effort from its eval results. | CANDIDATE |
| The CLI-as-model bridge (dshfiles' shape: `claude -p --tools ''` with the harness's loop and its tools over a bridge MCP server) | CANDIDATE |

Narrowed by two seats over two rounds ([research/cli-as-model-bridge-2026-12-07.md](../../research/cli-as-model-bridge-2026-12-07.md)): t3code is *not* the bridge —
it runs the CLI as the agent through the Claude Agent SDK and the Codex app-server — and dshfiles is the only bridge in
our references. Both seats say the useful half is the **MCP bridge inside agent mode** (which the runtimes already have,
ranks 1, 2 and 5 of the daily-driver note), not a second loop: `claude -p` is still an agent loop, so `--tools ''` buys
tool execution, not turn boundaries. So: (1) keep CLI-as-agent the default; (2) a PoC of the full bridge only behind a
setting, Claude Code first, killed unless 29/30 scripted tasks pass with no duplicate side effect, under 25 % p95 latency
overhead, at a `cache_read` share of at least 70 % and under 1.5× the cost per task; (3) no Codex or OpenCode parity
promise, no subagents or checkpoints in its scope; (4) the subscription-terms question is recorded **unknown** — neither
seat found a clause that separates the two modes, and the real exposure (leasing one subscription across people) exists
in agent mode already. `PREFERRED` needs a vendor-supported model-only mode or a PoC that passes the kill test.

### Other lists a person puts in order (looked through 2026-12-27)

Already on the shared row drag, or moved to it in the same line: the message queue, an agent's models, the title
models, the phone's Quick actions. The Status bar items popover takes it in its own line. Left for later:

- [ ] Drag the accounts of a model's "Paid by" list into order: its rows are drawn in the accounts' own order with a rank number beside each, so the list has to be drawn in the chosen order first; starts when that list is next changed ^payrank7
- [ ] Drag the account chips of the status bar into order, next to their Move left and Move right: the chips sit side by side and the shared drag only knows rows under each other; starts when it learns a horizontal list ^acctchp4
- [ ] Lists that drag with a mouse but not with a finger (ordered lists in Settings, AI accounts, the integration queue, Workstreams, the context column, the rail's organize view, the backlog board, project bubbles): they use the browser's own drag, which touch screens do not start; each moves to the shared row drag when it is next changed, unless its rows can also be dropped outside the list ^htmdrag5
- [ ] Scroll a long list while a row is held at its edge: on a phone a row cannot reach the far end of a list longer than the screen by drag, only by its menu or the keyboard; comes with the account cards of the usage popover, whose thread adds it to `row-drag.ts` for every list ^edgescr6

## 8. Deferred from the first evals slice

| Item | Status | Why |
| ---- | ------ | --- |
| Real-model runs: give each scratch home the accounts its configuration needs (per-account profile copies, never the live profile) | DONE (2026-12-05) | Replaced 2026-12-23: no login is copied any more, a run on a listed account is an ordinary agent turn (§14, Accounts). First real eval below (§11). |
| A template's brief and preset reach a CLI-backed agent | OPEN (gap) | `agent-runtimes` gives an external agent no notrecode system prompt and no tools (`infoOf`: `systemPrompt: ''`, `tools: []`), so on a subscription route a role is only its model. Fix: pass the brief as the CLI's system or appended prompt, and map the preset to the CLI's allowed-tools flags where it has them (Claude Code `--append-system-prompt`, `--allowedTools`). Evals put the brief in the prompt until then. |
| DeepSeek 4.1 Flash configurations in the real eval | DONE (2026-12-05) | The OpenCode credential files on the Mac (`~/.local/share/opencode`, `bb-ai-accounts/opencode/*`) are stale copies the gateway refuses; DSH's working Go keys live in DSH's own account store. Run from the DSH accounts import (`accounts.importFrom { source: 'dsh' }`, not landed then): `evals.accounts` registers `opencode-go-alex` in each run by its `secret:` reference, resolved read-only at call time (§11). |
| Estimates for CLI-backed agents | OPEN | Task token guesses (15–20k in) fit the native loop; a Codex CLI turn read 17–88k (mostly cached), so the uncached API-equivalent upper bound was 2.5× the estimate. A budget does not stop a CLI turn either (no `models.invoke` call). Next: an overhead per agent in the estimate, and the cached tokens in each row. |
| Reasoning effort as a configuration axis | DEFERRED | `notre chat` has no effort flag; it needs one, or the run sets the agent's effort in its home first. |
| Rubric scorer (a judge grades against a rubric), run-to-run comparison, web panel | DONE (2026-12-05) | §12: `judge` scorer on its own budget, `evals.history` by content hash, the Evals panel. |
| Pareto front | DEFERRED | The history rows answer score against cost per configuration; a chart waits for more than one model per role. |
| Concurrent runs | DEFERRED | Sequential runs keep wall times comparable; a `concurrency` knob once runs are real and slow. |

## 9. Open questions

1. The exact route ids for Opus, Sol, Terra, Luna and DeepSeek 4.1 Flash on the owner's install, and which account
   pays each (`notre models list`, `notre agents list`).
2. What an `executor` may do without asking: shell commands, `jj new/describe/squash`, installs? (proposed: no push,
   no config writes, no installs.)
3. Should the eval's rubric grader be a fixed model (Opus) so scores compare across runs?

## 10. Candidates: skill evals and the role-maker

Recorded, not built (`CANDIDATE`, the notrecode lead's guards, 2026-12-04):

1. **Skill eval sets** live next to the skill and are versioned with it.
2. **`skill-eval-builder`** (a button next to a skill with no evals): its edits come out as a revision for review; a hard
   budget per run is shown before it starts; it stops after 3 iterations without improvement; held-out scenarios the
   builder never sees decide whether it improved.
3. **`role-maker`** (a button on every role, itself included): it applies a change to a role's tools, skills, MCP
   servers, instructions, model or effort only when the held-out A/B beats the current role on pass rate at equal or
   lower cost **and** the owner approves through a person-only approval card.
4. Also candidates, indexed in [31-deferred](../31-deferred.md#agent-roles-and-evals): eval-driven model order inside the
   owner's tier rules, periodic regression evals, a last-run badge, and a content hash per eval run.

## 11. First real eval (2026-12-05)

### Codex CLI, account `codex-alex2` by copy

The templates' own fallback routes, run first while Flash had no account (§8). Brief in the prompt, preset applied (native
tools only), effort not passed. Hard budget shown first: estimate 72 050 µ$ + 48 000 µ$ API-equivalent, accepted
exactly; 100 000 µ$ per run. Spent: subscription quota, 0 $ cash.

| Config | Model | Tasks | Pass | Tokens in / out | Time (with ~15 s setup per run) | API-equivalent, uncached upper bound |
| ------ | ----- | ----- | ---- | --------------- | ------------------------------- | ------------------------------------ |
| executor | gpt-6.1-terra | 3 | 3/3 | 243 534 / 1 609 | 218 s (73 s per run) | 0.25 $ |
| cheap-executor | gpt-6-luna | 3 | 3/3 | 149 476 / 771 | 175 s (58 s per run) | 0.015 $ |
| planner | gpt-6.2-sol | 1 | refused (CLI 0.159.2 too old, see below) | 0 | 37 s | 0 |
| planner | gpt-6.1-sol | 1 | 0/1, by role | 16 849 / 187 | 45 s | 0.036 $ |

Reading: on one-file tasks the cheap executor passes as often as the executor at about a sixteenth of the
API-equivalent cost and a fifth less time, so these tasks do not separate the two; harder tasks will. The planner
left `package.json` untouched, as its brief says ("plan, do not build"), so its file check fails by design. No
instruction or preset change was warranted, so nothing was rerun.

**Corrected 2026-12-05:** the `gpt-6.2-sol` refusal (`model_not_in_accessible_catalog`) is the CLI's version, not the
account. The Codex server filters each CLI's catalog by its client version; the eval spawned `codex` from `PATH`, the
Nix profile's `codex-cli 0.159.2`. Proof, one `model/list` on `codex app-server` with only a copy of `codex-alex2`'s
`auth.json` in a scratch `CODEX_HOME`: 0.159.2 lists `gpt-6.1-terra, gpt-6.1-sol, gpt-6-astra, gpt-6-sol, gpt-6-luna,
gpt-5.6-luna` (its `models_cache.json` records `client_version: 0.159.2`); 0.174.0 (npm latest) lists `gpt-6.2-sol` and
`gpt-6.2-astra` first, same file. The live profile `~/.codex-dshx/codex-alex2` gives the same answer as the bare copy, so
the per-run copy (no `config.toml`, no cache) is not the cause. DSH serves `gpt-6.2-sol` on `codex-emialex` and
`codex-alex2` (77 and 74 successful records in its serving store). Fixes: update Codex in the Nix setup; a Codex
refusal of this kind now names `codex --version` and the update as the next step; and the templates pick each
account's Sol from what its CLI lists, so an old CLI falls to 6.1 Sol instead of losing the route.

### DeepSeek 4.1 Flash, native agent loop, account `opencode-go-alex` by reference

The templates' first route. Brief in the prompt, preset applied (the native loop honours it), effort not passed. Hard
budget shown first: estimate 19 020 µ$, accepted exactly; 20 000 µ$ per run, held by the budgets plugin in each run's
home. Spent: 9 410 µ$.

| Config | Tasks | Pass | Cost | Tokens in / out | Time (with ~10 s setup per run) |
| ------ | ----- | ---- | ---- | --------------- | ------------------------------- |
| executor (Flash) | 3 | 3/3 | 4 905 µ$ | 143 068 / 2 611 | 83 s (28 s per run) |
| cheap-executor (Flash) | 3 | 3/3 | 4 505 µ$ | 96 297 / 872 | 70 s (23 s per run) |

Reading: Flash passes every task under both roles at under a cent for six runs, about 2.5× faster than the Codex CLI
routes. The cheap executor's shorter brief used a third fewer input tokens and a third of the output for the same
result. Nothing failed, so no brief or preset changed and nothing was rerun; the next eval needs harder tasks (a
multi-file change, a failing test to fix) to separate the roles.

## 12. Eval tasks as files, scorers and the role evals (2026-12-05)

Owner: "make it easy to benchmark a new task: given an input prompt we need X output, determined by a judge or whatever,
with scores", and "were the roles and skills improved by evals?" Before this, no: three one-file tasks passed under every
configuration, so nothing could be changed on evidence.

### How others define a task (research log, adopt-from-reference)

| Item | Source (accessed 2026-12-05) | Verdict | Why | Where it lands |
| ---- | ---------------------------- | ------- | --- | -------------- |
| Weighted assertions and a pass threshold on the weighted score | [promptfoo assertions](https://www.promptfoo.dev/docs/configuration/expected-outputs/), [llm-rubric](https://www.promptfoo.dev/docs/configuration/expected-outputs/model-graded/llm-rubric/) | adopt | The exact shape the owner asked for: checks and a rubric in one list, `weight`, `threshold`. | `scorers`, `weight`, `threshold` in the task file |
| Task = dataset + solver + scorer; one sandbox per sample; a score with an explanation; `model_graded_qa` | [Inspect AI](https://inspect.aisi.org.uk/), [scorer reference](https://inspect.aisi.org.uk/reference/inspect_ai.scorer.html) | adapt | The solver is the configuration (role, model, agent); the sandbox is the scratch home per run, already built; each scorer line keeps a reason. | `evals.run` configurations, score lines |
| A registry of YAML eval specs and JSONL samples; model-graded specs mapping choices to scores | [openai/evals registry](https://github.com/openai/evals/blob/main/evals/registry/evals/test-modelgraded.yaml) | adapt / reject | The rubric judge is kept; the registry of eval classes (code to add an eval type) is rejected: one file per task, no code. | `judge` scorer |
| `Eval(name, { data, task, scores })` in a TS file; scores 0–1 with metadata; experiments compared | [Braintrust autoevals](https://www.braintrust.dev/docs/evaluate/autoevals) | adapt | 0–1 scores and run comparison kept; a code file per eval rejected (see below). | score lines, `evals.history` |
| Evaluators return `{ key, score, comment }`; LLM-as-judge templates write a comment | [LangSmith evaluators](https://docs.langchain.com/langsmith/evaluators) | adopt | Same as a score line: what was checked, the score, why. | `ScoreLine` |
| A repo at a base commit, FAIL_TO_PASS and PASS_TO_PASS test lists run in a container | [SWE-bench harness](https://www.swebench.com/SWE-bench/api/harness/) | adapt | A fixture directory is the repo state; `command` scorers run the failing test and a held-out check. Per-instance images rejected: the scratch workspace suffices until a task needs a toolchain. | `fixture`, `command` scorer |
| `decide.ask` (notrecode's judge seam) | `plugins/decide/src/contracts.ts` | reject for scores | It answers pass or fail; a rubric needs a graded score. A `score` field on `decide.ask` is a candidate. | `plugins/evals/src/judge.ts` |

**Why a data file, not `verification/evals/<name>.eval.ts`:** a task is listed, hashed and written by every channel (the CLI, an agent,
the web panel, a remote worker) without running code, and a project versions its tasks with the roles and skills they test,
like triggers and compositions under `.notrecode/`. A task's scorers do run shell commands, so a project's tasks load only once
it is trusted (`notre trust`).

### The format and the commands

```json
{
  "title": "Fix the bug a failing test shows, without touching the test",
  "prompt": ["`node --test` fails. Find the bug in the source and fix it.", "Do not edit the tests."],
  "fixture": "fixtures/fix-failing-test",
  "role": "executor",
  "scorers": [
    { "type": "command", "run": "node --test", "weight": 3 },
    { "type": "file-equals", "path": "test/cart.test.js", "content": "…", "weight": 2 },
    { "type": "judge", "rubric": "The fix is in the source and minimal.", "files": ["src/cart.js"] }
  ],
  "threshold": 1,
  "tokenGuess": { "input": 50000, "output": 3000 },
  "script": [{ "toolCalls": [{ "id": "c1", "name": "shell_run", "params": { "command": "…" } }] }, { "text": ["Fixed."] }]
}
```

Scorers: `file-equals`, `file-contains` (`not`), `file-matches`, `command` (exit code), `json-schema` (draft 2020-12),
`judge` (rubric, files, the final reply). `notre evals new <name>` writes one that runs dry at once; `notre evals estimate`
prints the total (runs plus judge) first; `notre evals run … --judge.model <m> --judge.budget-micros <n>
--accept-total-micros <total>` runs it; `notre evals history` lines runs up by task, role and skill content hash beside the
model. The Evals panel lists tasks and results and has **New eval**.

### The four tasks (`.notrecode/evals/`)

`refactor-split-module` (split a module into four files, move the tests, `node --test` and six structure checks),
`fix-failing-test` (a percentage discount subtracted as an amount; the test file must stay byte for byte, plus a held-out
check), `plan-lockout` (a plan judged on five rubric points; no file may change), `ui-copy` (JSON Schema, greps for
`!` and "please", then a five-point rubric). `project-tasks.test.ts` proves each task's starting files fail its checks and
its scripted solution passes them; all four pass dry under the executor at 0 µ$.

### Results

Budget printed first and accepted exactly: 728 480 µ$ for the first run (judge 7 080 µ$ of its 20 000), then 51 570 +
129 845 µ$ and 31 845 + 9 645 µ$ for the reruns. Spent: 96 139 µ$ cash on DeepSeek 4.1 Flash (runs and judge; the Flash
planner run killed by hand recorded no usage, ⚠ unknown but small), plus about
730 000 µ$ API-equivalent of Codex subscription quota for GPT-6.1 Sol (uncached upper bound at 2 $/M in, 16 $/M out; its
runs record no cost of their own): about 0.83 $ API-equivalent in all. One run per cell: a difference under about 0.05 in score is noise.

Run 1 found two harness bugs before it found anything about roles: the Flash planner called `questions.ask` and parked
ten minutes until killed by hand (fixed: runs turn questions off and stop a turn at `timeoutSeconds`), and the Flash judge
answered reasoning and no score under its 400-token cap (fixed: low effort, 2 000 tokens). The judged tasks were rerun.

Score / pass / cost (µ$) / time, judge spend apart; code tasks from run 1, judged tasks from run 2:

| Task | executor (Flash) | cheap-executor (Flash) | planner (Flash) | planner (Sol, Codex CLI) |
| ---- | ---------------- | ---------------------- | --------------- | ------------------------ |
| refactor-split-module | 1.00 ✓ 5 301, 75 s | 1.00 ✓ 4 740, 68 s | — (asked, killed) | 0.33 ✗ 79k/2k tok, 90 s |
| fix-failing-test | 1.00 ✓ 2 365, 41 s | 1.00 ✓ 2 162, 42 s | 0.29 ✗ 2 186, 51 s | 0.29 ✗ 77k/0.7k tok, 51 s |
| plan-lockout | 0.97 ✓ 3 010, 83 s | 1.00 ✓ 4 539, 82 s | 0.97 ✓ 4 043, 99 s | 0.93 ✓ 56k/0.9k tok, 62 s |
| ui-copy | 0.91 ✓ 8 611, 103 s | 0.78 ✓ 3 086, 41 s | 0.22 ✗ 3 943, 86 s | — (not rerun; budget) |
| **pass, cost** | **4/4, 19 287** | **4/4, 14 527** | 1/3 | 1/3 |

Reading: the tasks now separate the roles. Planners plan and never edit, on Flash and on Sol, so they fail the three edit
tasks by role and pass the plan; that holds on a CLI agent too, where the preset does not reach the tool list and only the
brief in the prompt keeps it read-only. On edit tasks the cheap executor passes as often for 25 % less, but its copy scores
lowest (0.78: no consequence in the confirmation, "1 members"). The executor spent 4–10× the cheap executor's tokens on
`ui-copy` (380k input in run 1, 187k in run 2, against 37k and 46k).

### What changed in the roles, and the rerun

Root cause, from one turn replayed by hand and its thread export: told "failing test first, one described revision per
change", the executor ran `jj status` in a workspace with no repository and wrote `tests/copy.test.mjs` for a copy change
(11 tool calls, 137k input). Its brief and the `executor` preset now write the failing test first **when the change has
behaviour a test can pin**, make revisions **in a jj repository**, and **touch only what the chunk names**. The planner
brief now asks for each test's call and expectation (the Sol plan's markdown) and for open questions **written in the plan,
not asked** (the Flash planner's question).

| executor (Flash) | refactor | fix | ui-copy | total |
| ---------------- | -------- | --- | ------- | ----- |
| before | 1.00, 5 301 µ$, 152k in, 75 s | 1.00, 2 365 µ$, 64k in, 41 s | 0.91, 8 611 µ$, 187k in, 103 s | 16 277 µ$, 219 s |
| after | 1.00, 3 905 µ$, 96k in, 49 s | 1.00, 2 118 µ$, 55k in, 30 s | 0.91, 3 191 µ$, 55k in, 55 s | **9 214 µ$ (−43 %), 133 s (−39 %)** |

The Flash planner on `plan-lockout` went from 0.97 to 0.93 at 4 043 → 3 063 µ$: within one run's noise, so no claim either
way. The Sol planner was rerun after its brief changed (eval `mxae2efa-j6lm`, one run each; no score fell within 0.05 of its
threshold, so none was repeated). Estimate printed and accepted first: 277 845 µ$ under a 300 000 µ$ cap. Measured
API-equivalent: 310 750 µ$ plus 739 µ$ for the judge. That is 12 % over the estimate and 4 % over the cap: a CLI turn is
not stopped by the budget (§8).

| planner (Sol, Codex CLI) | plan-lockout | fix-failing-test |
| ------------------------ | ------------ | ---------------- |
| before | 0.93 ✓, 56k/0.9k tok, 62 s | 0.29 ✗ (plans, does not edit), 77k/0.7k tok, 51 s |
| after | 0.96 ✓, 56k/0.9k tok, 65 s | 0.29 ✗ (plans, does not edit), 80k/1.6k tok, 60 s |

Reading: the plan score rose by 0.03. That is inside one run's noise, so it does not prove the brief helped. The judge no
longer marks the tests down for missing calls and expectations; it notes only that the README chunk's test would not fail
first. On the bug task the planner still plans instead of fixing, as its role says.

### Open

| Item | Status | Why |
| ---- | ------ | --- |
| `repeats: 3` for the role suite, so a 0.05 difference means something | OPEN | Every cell above is one run. |
| Keep a failed run's thread export beside its row | OPEN | The executor's cost had to be reproduced by hand to see its tool calls. |
| A CLI-backed agent's API-equivalent cost in its row | OPEN | Sol rows record tokens and 0 µ$; the cost above is computed from `price` by hand. |
| A `score` on `decide.ask`, so the judge is one seam | CANDIDATE | Today the eval judge is its own model call (§12 research log). |
| YAML task files and an editor JSON Schema for `.eval.json` | DEFERRED | JSON with line arrays reads well enough; YAML would add a parser to the loader. |

## 13. Code mode against plain tools, on Flash (2026-12-05)

The owner asked whether code mode, and its pre-started sandbox, makes agents finish real tasks better. A configuration
can now enable plugins and set settings in each run's home (`plugins`, `settings`), and each row counts the turn's tool
calls. Five new tasks (four with many tool calls, one control), four configurations, two repeats, DeepSeek 4.1 Flash on
`opencode-go-alex` by reference. Budget printed first: estimate 379 200 µ$, accepted exactly, 25 000 µ$ per run (1 $
ceiling for 40 runs). Spent 223 990 µ$. Eval `mxanpegj-iyzo`.

| Config        | Pass  | Score | Cost (µ$) | Time (median per run) | Tool calls |
| ------------- | ----- | ----- | --------- | --------------------- | ---------- |
| tools         | 10/10 | 1.00  | 39 822    | 414 s (40 s)          | 121        |
| codemode-cold | 10/10 | 1.00  | 54 181    | 670 s (52 s)          | 78         |
| codemode-warm | 10/10 | 1.00  | 63 504    | 788 s (56 s)          | 116        |
| psycho-warm   | 10/10 | 1.00  | 66 483    | 869 s (81 s)          | 107        |

Reading: no configuration passed more; code mode cost 36–67 % more and took 62–110 % longer, because each step carries
the typed API (input tokens +60–130 %) and Flash already batches with `sed`. The pre-started child's ≈0.1 s per program
is invisible against 30–160 s turns. Decision below; per-task table in [the codemode README](../../plugins/codemode/README.md#does-code-mode-help-an-agent-finish-tasks-eval-2026-12-05).

| Item | Status | Why |
| ---- | ------ | --- |
| `codemode.prestart` stays off by default | DECIDED (2026-12-05) | 10× faster program start in the bench, no gain at the turn level in the eval; plugin rule 1. |
| Code mode stays an opt-in plugin, `toolMode: tools` | DECIDED (2026-12-05) | Same eval: same passes, more cost and time on Flash. |
| Re-run without a shell and with a task of dozens of reads | DONE (2026-12-05) | Below. |
| A call-heavy model (not Flash) against code mode | OPEN | Flash batches on its own; a model that makes many small calls is untested. |
| An eval run's budget leaves room for the guard's pre-call reservation (≈ prompt at list price + 4 096 output tokens) | FIXED (2026-12-05) | The budgets guard now reserves a call at the largest output an earlier call to the model wrote (the 4 096 ceiling only until one was seen); the eval's streaming guard stays the hard ceiling, and the overshoot is recorded in the pause alert and the row's detail. |
| A run's scratch home is removed after its process supervisor stops writing | FIXED (2026-12-05) | The home's supervisor and what it ran outlived the turn and kept writing during the removal; each run now runs `notre processes shutdown` in its home (when one was started) before the scratch directory goes. |

### Without a shell (second eval)

`shell.*` denied by a `no-shell` preset in each run's home. Spent 148 338 µ$ in all (estimates 107 100 + 34 200 µ$
printed first; an earlier attempt with a 9 375 µ$ per-run cap was discarded because the budget guard refused calls
mid-turn, 80 598 µ$ of the total).

| Task (2 runs each) | tools | codemode-cold | codemode-warm |
| ------------------ | ----- | ------------- | ------------- |
| team-credits (48 reads) | 2/2, 5 900 µ$, 46 s, 31.5 calls | 2/2, 2 947 µ$, 31 s, 4.0 calls | 2/2, 3 147 µ$, 29 s, 4.0 calls |
| license-headers (12 edits) | 2/2, 4 953 µ$, 44 s, 32.5 calls | 2/2, 7 569 µ$, 96 s, 21.0 calls | 0/2 budget-stopped (files correct), 9 355 µ$, 122 s, 18.5 calls |

Reading: with many reads and no shell, code mode halves cost and cuts calls 8×; with many edits it costs 50–90 % more.
The warm sandbox changes nothing measurable. Decisions above stand; `codemode.agents` is the switch for read-heavy agents.

### Hybrid: tools plus `code_run` for batches (third eval)

`codemode.toolMode: hybrid` keeps the agent's tools and adds `code_run` with a one-paragraph note (more than 5
independent reads or queries go in one program; no typed API). Six tasks, `shell.*` denied (`agent-presets.presets` +
`agent-presets.preset` settings per run home), two repeats, Flash on `opencode-go-alex` (DSH key by `secret:`
reference). Eval `mxas4cda-c0qa`; estimate 317 700 µ$ printed first and accepted, 11 000 µ$ cap per run (≤ 396 000 µ$);
spent 134 403 µ$.

| Task (2 runs each) | tools | codemode | hybrid |
| ------------------ | ----- | -------- | ------ |
| team-credits | 4 274 µ$, 9.0 calls | 3 296 µ$, 4.0 calls | 3 510 µ$, 5.5 calls |
| orders-summary | 3 656 µ$, 19.0 calls | 3 311 µ$, 4.0 calls | 3 195 µ$, 5.5 calls |
| rename-across-files | 4 447 µ$, 35.0 calls | 6 473 µ$, 17.0 calls | 4 408 µ$, 22.0 calls |
| license-headers | 3 805 µ$, 27.0 calls | 5 656 µ$, 11.5 calls | 6 129 µ$, 18.0 calls |
| todo-report | 1 589 µ$, 6.5 calls | 3 643 µ$, 6.0 calls | 3 680 µ$, 6.5 calls |
| fix-pagination | 1 936 µ$, 7.0 calls | 1 785 µ$, 5.0 calls | 2 413 µ$, 8.5 calls |
| **total (12/12 pass each)** | **39 411 µ$, 0.92 M in** | **48 326 µ$, 1.46 M in** | **46 666 µ$, 1.08 M in** |

Reading: hybrid is as cheap as code mode on reads and as tools on the rename, but on edits and small tasks Flash still
reaches for `code_run` and pays code mode's price; +18 % over tools in total, −3 % under code mode, 26 % fewer input
tokens than code mode (the declarations' share). It does not match the best of both.

| Item | Status | Why |
| ---- | ------ | --- |
| `codemode.toolMode: hybrid` (tools + `code_run`, a batching note, no typed API) | DECIDED (2026-12-05) | Built and measured above; the cheapest way to offer code mode next to tools. |
| Switch to code mode when a turn's plan shows many reads | DEFERRED (2026-12-05) | No plan exists before a turn's first model call; a classifier call costs more than the note it would replace. |
| A stronger note (edits never in `code_run`) re-measured on all six tasks | DONE (2026-12-05) | Below: the edit gap closed; 36 993 µ$ spent. |
| Is psychoscript the weak part? `team-credits` under `process`, `psychoscript` and a new `quickjs` backend (eval `mxau5muf-bgcr`, estimate 55 800 µ$ printed first, spent 17 529 µ$) | DONE (2026-12-05) | 6/6 pass; 2 941 / 2 381 / 3 443 µ$ mean, inside model variance; a pre-started program starts in 9–15 ms on each. `quickjs` stays opt-in; numbers in the codemode README. |

### Hybrid with a stricter note (fourth eval)

The note and `code_run`'s description now say: only batch independent reads or queries in `code_run`, never edit files
inside it. Same six tasks (hashes identical to `mxas4cda-c0qa`), shell denied, Flash, two repeats, `hybrid` only; the
`tools` and `codemode` columns are reused from `mxas4cda-c0qa`. Account `opencode-go_mathias` by `secret:` reference
(the third eval used `opencode-go-alex`). One `evals run` per task (`mxay7z01-p5d8`, `mxay9bqc-3m6b`,
`mxayak0d-89m7`, `mxaybxbz-9g5s`, `mxaye7j9-ss3t`, `mxayg8ka-tz2w`); estimates printed first (105 900 µ$ in all),
11 000 µ$ cap per run, stopping before 80 000 µ$; spent 36 993 µ$.

| Task (2 runs each) | tools (reused) | codemode (reused) | hybrid, first note | hybrid, strict |
| ------------------ | -------------- | ----------------- | ------------------ | -------------- |
| team-credits | 4 274 µ$, 9.0 calls | 3 296 µ$, 4.0 calls | 3 510 µ$, 5.5 calls | 4 322 µ$, 9.5 calls |
| orders-summary | 3 656 µ$, 19.0 calls | 3 311 µ$, 4.0 calls | 3 195 µ$, 5.5 calls | 2 517 µ$, 5.5 calls |
| rename-across-files | 4 447 µ$, 35.0 calls | 6 473 µ$, 17.0 calls | 4 408 µ$, 22.0 calls | 2 904 µ$, 11.0 calls |
| license-headers | 3 805 µ$, 27.0 calls | 5 656 µ$, 11.5 calls | 6 129 µ$, 18.0 calls | 3 814 µ$, 18.5 calls |
| todo-report | 1 589 µ$, 6.5 calls | 3 643 µ$, 6.0 calls | 3 680 µ$, 6.5 calls | 2 579 µ$, 7.0 calls |
| fix-pagination | 1 936 µ$, 7.0 calls | 1 785 µ$, 5.0 calls | 2 413 µ$, 8.5 calls | 2 362 µ$, 7.5 calls |
| **total (12/12 pass each)** | **39 411 µ$, 0.92 M in** | **48 326 µ$, 1.46 M in** | **46 666 µ$, 1.08 M in** | **36 993 µ$, 0.97 M in** |

Reading: the edit gap is closed (`license-headers` at tools' cost, was +61 %; `rename-across-files` cheapest of all).
In total strict hybrid is 6 % under tools (inside the ≈10 % noise, so it matches) and 23 % under code mode; the sum of
the cheaper of tools and code mode per task is 18 233 µ$ against its 18 498, 1.5 % apart. It still loses on
`todo-report` (+62 % over tools) and batches less on `team-credits`. It matches the best of both in total.

| Item | Status | Why |
| ---- | ------ | --- |
| `hybrid` note: only batch independent reads or queries in `code_run`, never edit files inside it | DECIDED (2026-12-05) | Closed the edit gap in the fourth eval at no loss elsewhere in total. |
| A call-heavy model (not Flash) on strict hybrid | OPEN | Flash batches on its own; `hybrid` stays opt-in (owner 2026-12-06, [dropped](../dropped/agents-and-evals.md)) until another model is measured. |

## 14. Skill bench (owner, 2026-12-19)

The owner asked for a plugin that says whether a skill is good, and pits two skills against each other. Choices made
with the owner: a new plugin over `evals` (golden rule 15: one runner), all four measures, tasks hand-written plus
drafted, operations, CLI and a web Arena panel in the first landing.

### Seams added to `evals`

1. `EvalConfig.skill`: `"none"` (no skill, a baseline) or `{ name, files?, mode? }`; it overrides the task's `skill`.
   `files` (path → text) is a skill that is not installed (a draft, an older version), so two versions of one skill
   compare; the skill bench reads the folder and passes its files.
   `mode: "inline"` (default) puts the instructions in the prompt, the way the task's `skill` always did; `"installed"`
   copies the folder into the run's scratch home, so the agent must find it through its description (`skills.get`).
2. The skill hash covers every file of the folder, not only the instructions.
3. Each row records `skillsLoaded`: the skills the turn read with `skills.get`, from the turn's `tool_call` lines.
4. Scorer `skill-loaded` (`{ name, not? }`): passes when the turn loaded that skill (or did not): a trigger case is an
   ordinary task with this scorer and a small timeout.
5. `keep: true` keeps each run's final reply and the files it changed (capped) on its row, so a judge can compare two
   runs after their scratch directories are gone.

### The plugin

| Operation | Kind | What it does |
| --- | --- | --- |
| `skillbench.lint` | query | Free static checks of a skill folder: front matter, description length and trigger words, size in tokens, files it names that do not exist. |
| `skillbench.draft` | mutation | One model call drafts task files and trigger cases from SKILL.md into `.notrecode/evals/`, validated against the task Schema, for a person to edit before a paid run. |
| `skillbench.estimate` | query | The plan `skillbench.run` would hand `evals.run`, and its cost, judge included. |
| `skillbench.run` | mutation | A match: skill A against B (another skill, another version, or `none`), on the same tasks with repeats; then a blind pairwise judge per task and attempt, in both orders. Stores the match. |
| `skillbench.matches` / `skillbench.match` | query | Stored matches; one match with lift, win rate, a bootstrap confidence interval and a verdict. |
| `skillbench.leaderboard` | query | Elo over every stored pairwise verdict, per skill version (name and hash). |

A match's verdict is `a`, `b` or `unclear`. Each side's evidence is read on its own: the 95 % bootstrap interval of the
paired score difference (seeded, 2000 resamples; under three pairs it is [-1, 1], so nothing is decided) and the Wilson
interval of A's pairwise win rate (a tie counts half). A side wins when an interval clears chance on its side and the
other does not point the other way; when they disagree, or neither clears chance, the verdict is `unclear`.

Each pair is judged twice, the side shown first drawn at random and then swapped. A judge that picks the same position
both times disagrees with itself across orders, and that pair is a tie (position bias, the MT-Bench and Chatbot Arena
practice). A task graded only by `skill-loaded` scorers is a trigger case: it counts toward recall (should load) and
specificity (should stay out), never toward a pair.

Both sides sit in one seat: the run installs either side's files under one name (A's, or B's when A is `none`). Trigger
cases then name one skill for both, routing reads only each side's description, and the judge never sees which side is
which. A player is `name@hash8`, so two versions of one skill rank apart.

Storage is one table, `skillbench_matches`: the columns a list filters by and the match whole as JSON (its pairs with
it). The leaderboard is Elo (start 1000, K 32) over every stored pair, oldest first: the judge's winner, else the higher
score, so a match played without a judge still ranks. Dry matches stay off the board unless `includeDry`.

### Contests (owner, 2026-12-22)

The owner asked to bench several skills that do the same job at the same time.

| Item | Status | Why |
| --- | --- | --- |
| `Plan.more` adds one to four players to `a` and `b`, on the same `skillbench.run` | DECIDED | One runner and one store (golden rule 15): a second operation would repeat the plan, the estimate and the refusals. |
| Each player runs once; every two players are then judged in both orders | DECIDED | Runs cost most and grow with the players; only the judging grows with the duels (3, 6, 10, 15). |
| Each duel is stored as an ordinary match that carries the same ranking | DECIDED | The match card, the list and the Elo board read a contest without a special case. |
| Rank by share of points over all duels, then by mean score; name a winner only when it beat every other player beyond chance | DECIDED | A leader with one undecided duel is a leader, not a winner, and the summary names the open duel. |
| At most eight seats (players times agents) | DECIDED | The limit `evals.run` puts on the configurations of one run. |
| Runs take turns unless `parallel` is set; then one lane per login plays at the same time (owner, 2026-12-22) | DECIDED | Two CLI turns on one login can race its token refresh and sign it out, so a lane is keyed by the login (the profile folder), not the account id. Off by default: runs that share the machine have less comparable times. |
| Runs without an account share one lane | DECIDED | Each has a scratch home that signs in no subscription, so none can meet a login another lane plays on. |
| The judge answers one call at a time, and never on a login a run is using | DECIDED | Its budget stays exact, each run is charged only its own calls, and the wait is left out of the run's time. |

### The live board across processes (owner, 2026-12-22)

The owner asked that a match started by the CLI shows live in the Skill arena.

| Item | Status | Why |
| --- | --- | --- |
| The process that plays a match says each step on the event bus (`skill-bench.live`); every process's `skillbench.live` follows it | DECIDED | One path for a match of the server and of a shell. No new table: the finished match is stored already. |
| Not `cli.server`, which would send the call to the running server | REJECTED | A match lasts twenty minutes or more, past the HTTP client's five-minute header timeout, and a server restart would end it. |
| A match in play repeats its board every 5 s; after 30 s of silence it shows as failed | DECIDED | A server started mid-match catches up, and a killed command never leaves a board on "playing". A board that speaks again comes back. |

### Accounts, guards and who starts a match (owner, 2026-12-23)

The owner asked for a rework before the merge: only listed accounts, the judge on the normal agent path, no login file
copied, moved or linked.

| Item | Status | Why |
| --- | --- | --- |
| `evals.accounts` is a list of account ids; any other account is refused with the command that lists it | DECIDED (owner) | Nobody else's plan is spent by a form that offers every account. |
| An API key found in the environment, or only in `models.accounts`, is refused until it is an AI account listed in `evals.accounts`; the scripted model needs no key | DECIDED (orchestrator) | A key nobody listed would otherwise pay. |
| A run in a scratch home and its command checks get a short list of the server's variables and the names in `evals.environment`; the key that pays goes to the turn alone, on its stdin | DECIDED (lead; the owner may veto) | A plugin or a shell in the run could otherwise read or spend any key the server holds. |
| A contestant, a judge and a draft on an account are each one `agent.run` turn, on a throwaway thread and folder | DECIDED (owner) | The lease, the plan guard and the mid-turn stop of every agent turn then apply, and the CLI signs in from its own profile: nothing is copied. |
| An account that may bill extra usage, or whose plan is used up, is refused before the start | DECIDED (owner) | A match never spends paid extra usage. |
| Only a person starts a match, a draft or `evals.ask`; an agent, an automation or a trigger is refused, a dry run too | DECIDED | It spends tokens. |
| A contestant's text reaches the judge as marked data, and the judge has no tools and an empty folder | DECIDED | A contestant could otherwise write the verdict. |
| The profile's own skills and instructions are kept out with the CLI's own switches; Codex still reads its profile's `AGENTS.md`, so the result page and the command output say so | DECIDED (orchestrator; the owner may veto) | Both sides play the same account, so the file is the same for both. |
| `installed` mode and trigger cases are left out on an account | DEFERRED | It needs the skill placed in the CLI's own profile, or a per-turn skill folder. |

### Open

1. Installed mode reaches the native agent loop only: a CLI agent (`claude-code`, `codex`) reads its own skills folder,
   not notrecode's, so `evals.estimate` refuses an installed skill with an `agent` rather than scoring it. Placing the
   folder where each CLI reads its skills would lift that.
2. One real match has run (2026-12-21, `replicate-best` against `none`, three pairs, inline). No real match has used
   trigger cases. One real contest has run (2026-12-22, four players, inline): no skill beat every other beyond chance.
