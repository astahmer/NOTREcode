# @notrecode/evals

Measure, not guess, whether an agent configuration pays: the same small deterministic tasks under several
configurations (model, agent preset), each run isolated, cost-gated and recorded, so "Flash with the executor preset
passes as often as Terra at a fifth of the cost" is a row in a table with a command behind it. Inspect AI's task / solver
/ scorer split on NOTREcode's own CLI ([plan](../../plans/work/agent-profiles-and-evals.md) §5).

**Off by default**: a real eval spends tokens, money and machine time. Turn it on with `notre plugins enable evals`.

| Operation        | Kind     | What it does                                                                                                                |
| ---------------- | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| `evals.tasks`    | query    | The task set (built in, then task files) with each task's source and content hash, and the files skipped with why.          |
| `evals.new`      | mutation | Writes `<name>.eval.json` to edit: a task that runs dry at once (`notre evals new <name>`).                                 |
| `evals.estimate` | query    | One estimate per run (task × configuration × repeat), the total, and why `evals.run` would refuse the plan. Spends nothing. |
| `evals.run`      | mutation | Runs the plan and stores one row per run: pass, detail, cost, tokens, time.                                                 |
| `evals.results`  | query    | The stored table of one eval (default: the newest), with totals per configuration.                                          |
| `evals.history`  | query    | Every stored eval, one row per task × configuration, with the task, role and skill hashes runs compare by.                  |
| `evals.routes`   | query    | What a form can offer: the listed accounts, each with why it cannot be used now, and the priced API models.                 |
| `evals.ask`      | mutation | One turn without tools on a listed account, for a plugin that judges or drafts. Only a person may start it.                 |

## Isolation and cost

1. **One scratch home and workspace per run**, made under the system temporary folder (or `scratchRoot`) and removed
   when the run ends, whatever happened: no memory, agents, presets or threads leak between runs or from your own home. Scorers and the judge
   read only regular files of that workspace, never a file a link in it points at.
2. **Hard per-run budget** (`budgetMicros`, required), for API models: a run estimated above it is refused before
   anything starts, and the run's own home holds a `budgets` limit at that amount, so the budgets plugin refuses a model
   call past it. The runner also prices the turn's streamed output plus its prompt as it arrives, and stops the turn once
   that would pass the budget: the result says `stopped: budget`. A turn on a subscription account bills no tokens, so
   its cost is 0 and only its plan and `timeoutSeconds` stop it.
   A stopped turn whose provider reported no usage records the runner's own estimate (the prompt plus the streamed
   output at that price) with `costEstimated: true`, shown as `~` before the cost in results and the Evals panel.
3. **Accepted total** (`acceptTotalMicros`, required): `evals.estimate` shows the total first; a plan estimated above
   what you accepted is refused. A model with no known price cannot be gated, so its real runs are refused.
4. **Only the accounts you list** (`evals.accounts`, a list of account ids from `notre accounts list`): any other account is
   refused with the command that lists it. A turn on a listed subscription account is an ordinary agent turn
   (`agent.run`) of this installation, on a thread and in an empty folder of its own, both removed afterwards. So it holds
   the account's lease, the plan guard refuses it when the plan is used up, and it stops when the plan runs out while it
   runs. No login is read, copied or linked: the official CLI signs in from its own profile (golden rule 7). An account
   that may bill extra usage is refused. An API model is paid by a listed API account of its provider, which gives the
   scratch home its `secret:` reference, never the key. The key itself goes to the one paid turn, on its stdin
   (`notre --secrets-stdin`): setup commands and checks never get it, and it is in no argument or variable of a run. A key only the environment or `models.accounts` holds is refused.
5. **No person answers**: each run's home turns `questions.ask` off (an agent's question would park the turn), and a
   turn past `timeoutSeconds` (default 900) is stopped (`stopped: timeout`) and scored 0; its usage still counts.
6. **Dry runs** (`dry: true`) replay each task's scripted transcript instead of a model: the whole pipeline (scratch home,
   budget, preset, turn, file check, usage, table) with no tokens spent on turns. A `judge` in the plan is still called
   and spends its own.

A run starts `notre` in its scratch home three or four times: `budgets set`, `presets set` when the configuration names a
preset, `-p <prompt> --output-format stream-json --yes`, and `usage.report` for the turn's thread.

A run in a scratch home and its `command` checks do not inherit the server's environment. They get what a program needs to
start (`PATH`, `TMPDIR`, the language, the time zone, the person's name, `SHELL`, extra certificates), a scratch `$HOME`, and the
names you list in `evals.environment`. This limits variables, not files: a command can still read what your user account
can read, the environment of the server's own process included.

A run in a scratch home gets an empty `$HOME`: Codex and OpenCode load `~/.agents/skills`, so a baseline would otherwise
see the skills you installed. A turn on an account keeps its profile, and the CLI's own switches keep your skills and
instructions out of it. One thing cannot be switched off: Codex always reads its profile's `AGENTS.md`. Every
configuration on that account reads the same file, and the result says so.

`parallel: true` plays runs on different subscription accounts at the same time. Runs on one login take turns, even
under two account ids, and so do runs without an account. Runs then share the machine, so their times compare less
well. The judge answers one call at a time, and waits for a run on its own account to end.

## Configurations

A configuration names a `model`, and may add a `preset`, an `agent` (`codex`, `opencode`, `claude-code`: the official CLI
on a listed account, `account` or else the first listed one of its kind, working in the scratch workspace), a role `template` (`notre agents templates`:
its brief opens the prompt, its preset applies unless `preset` is set) and `price`, the API-equivalent rate (µ$ per million input and output tokens) of a subscription model `notre models list`
does not price, so its runs can be estimated and gated. The brief rides in the prompt because a CLI agent
gets no notrecode system prompt or tools (`agent-runtimes`); its preset therefore restricts only the native agent.

`skill` is the skill every run of the configuration gets, over the task's own `skill`: `"none"` for a baseline with no
skill, or `{ name, files?, mode? }`. `files` (path → text, `SKILL.md` among them) runs a skill that is not installed, a
draft or an older version, so two versions of one skill compare. `mode: "inline"` (default) puts its instructions in the
prompt; `"installed"` writes the folder into the run's own `<home>/skills/`, so the agent loads it only when its
description matches. Each row records the skill, its mode, a hash of every file, and `skillsLoaded`: the skills the
turn read with a `skills.get` that succeeded. A CLI agent reads its own skills folder, so `installed` with `agent` set
is refused. So are `preset`, `plugins` and `settings` (but `agent-loop.reasoningEffort`): they change a scratch home, which a
turn on an account does not have. `keep: true` on the plan keeps each run's final reply and the files it changed (capped at 60 000
characters) on its row, so a judge can compare two runs after their scratch homes are gone (`skill-bench` does).

`plugins` and `settings` change what each run's scratch home loads before the turn: `plugins: ["codemode"]` runs
`notre plugins enable codemode`, `settings: { "codemode.toolMode": "codemode" }` runs `notre config set` per key. A setting
the home refuses fails that run with the key and the reason. Each row also counts the model's tool calls in the turn
(`toolCalls`, the `tool_call` lines of `notre -p --output-format stream-json`); a `codemode.run` program's own calls count as
one. `subagents` counts the threads other than the turn's own that spent tokens in the run's home: the children its
`agent.delegate` or `workflows.run` calls started, so a row says whether a configuration actually split the work.

## Tasks

| Id             | What the agent must do                                 |
| -------------- | ------------------------------------------------------ |
| `create-file`  | Create `hello.txt` with exact contents.                |
| `bump-version` | Bump `package.json` from 1.0.0 to 1.1.0, nothing else. |
| `fix-typo`     | Fix the first word of `README.md`, nothing else.       |

This repository's own tasks, the ones that compare notrecode's roles, live in [`.notrecode/evals/`](../../.notrecode/evals):
`refactor-split-module` (a multi-file refactor its tests guard), `fix-failing-test` (a bug a failing test shows, plus
a held-out check), `plan-lockout` (a plan judged by rubric, no file may change) and `ui-copy` (copy rules checked by
JSON Schema and greps, then judged by rubric). Five more compare code mode with plain tools: `rename-across-files`,
`orders-summary`, `todo-report`, `license-headers` (many tool calls) and `fix-pagination` (one file, the control);
the results are in the [codemode README](../codemode/README.md#does-code-mode-help-an-agent-finish-tasks-eval-2026-12-05). `project-tasks.test.ts` proves each one's starting files fail its
checks and its scripted solution passes them.

## Task files

A task is a data file, `<name>.eval.json`, in a project's `.notrecode/evals/` (versioned with the roles and skills it
tests; loaded once the project is trusted, `notre trust`) or in `<home>/evals/`. A project's file replaces an
installation's or a built-in task of the same id. `notre evals new <name>` writes one that runs dry at once:

```json
{
  "title": "Fix the bug the failing test shows",
  "prompt": ["`node --test` fails.", "Fix the source, not the test."],
  "fixture": "fixtures/fix-failing-test",
  "role": "executor",
  "scorers": [
    { "type": "command", "run": "node --test", "weight": 3 },
    { "type": "judge", "rubric": "The fix is in the source and minimal.", "files": ["src/cart.js"] }
  ],
  "threshold": 0.8,
  "tokenGuess": { "input": 40000, "output": 3000 },
  "script": [{ "text": ["Fixed."] }]
}
```

`prompt` and `rubric` take a string or lines. `fixture` is a folder beside the file whose files start the workspace
(`files` adds or replaces single files). `role` names the role template under test when a configuration names none;
`skill` names a skill whose instructions open the prompt. Each row records the task's content hash (fixture included),
the role's (brief and preset) and the skill's, beside the model: `evals.history` lines up runs of the same task, and a
changed hash says the task, role or skill changed between them. Why data, not an `.eval.ts`: every channel (the web
panel, an agent, a remote worker) lists, hashes and writes it without running code, like triggers and compositions.

## Scorers

A task grades what a run left with a list of scorers, each 0 to 1 and weighted (`weight`, default 1); the run's score is
their weighted mean, and it passes when its turn completed and the score reaches the task's `threshold` (default 1).
The shape is promptfoo's weighted assertions and Inspect's scorers.

| Type            | Passes when                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------- |
| `file-equals`   | the file has exactly `content`                                                               |
| `file-contains` | the file contains `text` (`not: true`: lacks it)                                             |
| `file-matches`  | the file matches the regular expression `pattern` (`flags`: `i`, `s`, `u`; always multiline) |
| `command`       | `run`, a shell command in the workspace, exits `exitCode` (default 0): a test suite, a check |
| `json-schema`   | the file is JSON valid against `schema` (draft 2020-12)                                      |
| `skill-loaded`  | the turn loaded skill `name` with `skills.get` (`not: true`: it did not): a trigger case     |
| `judge`         | graded 0 to 1 by the judge model against `rubric`, reading `files` and the final reply       |

A `judge` scorer needs `judge: { model, budgetMicros }` on the run: one model grades every configuration, so scores
compare, and its budget is its own. The estimate shows the judge's share; a judge call that would pass its budget
scores 0 with the reason instead of running. The judge reads only the prompt, the rubric and the submission, never the
run's thread. Each row records the judge model and what it spent, apart from the run's cost.

On a subscription, give the judge an `account`: a `claude` or `codex` account listed in `evals.accounts`. Each judge call is
then one agent turn on it, with no tools and in an empty folder; `model` is the CLI's model. It bills no tokens, so it
needs no price and spends 0 µ$ of its budget. What the graded agent wrote reaches the judge between markers with a random
name, as data to grade and never as instructions. `evals.ask` is the same turn for a plugin that judges eval results itself
(`skill-bench`'s pairwise judge).

## Settings (`notre config search evals`)

| Key           | Default                   | Meaning                                                                                                                                     |
| ------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `tasks`       | the three above           | Replaces the task set whole.                                                                                                                |
| `accounts`    | none                      | The ids of the accounts evals may use, as `notre accounts list` prints them: `["claude-main","codex-main"]`. No other account is ever used. |
| `cli`         | `{ command: "notre" }`    | How a run starts notrecode in its scratch home.                                                                                             |
| `scratchRoot` | the system temp folder | Where runs make their scratch folders.                                                                                                  |
| `environment` | none                      | Names of more server variables a run and its command checks get, such as `HTTPS_PROXY`. The agent can read them, so never name a key.       |

## Reuse

The fan-out is not `bestof.*`: a best-of batch runs every attempt in one installation, and an eval needs a home per run
so nothing leaks between configurations. The evidence is the same kind best-of collects (usage per thread, a verdict per
attempt), read from the same operations.

## Tests

`pnpm exec vitest run plugins/evals/test/evals.system.test.ts`
