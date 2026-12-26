# @notrecode/budgets

Budgets that refuse before spending: limits on cost, tokens, model calls, a run tree's wall time or a subscription's
quota, per installation, project, thread, agent, participant, trigger or run tree (delegated children included). An
alert reaches the inbox once per window, running runs pause at the next step once a budget is spent, and a person
raises the limit, lets one call through, or resumes what the budget held. Adapted from Paperclip's budgets and peons'
"refuse before spending" ([plans/15-inspiration.md](../../plans/15-inspiration.md) PC1, PE1); covers gap R5.

| Settings › Budgets (desktop)                                         | Phone: the header chip at 84 % (alert)                           |
| -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| ![](../../plugins/budgets/artifacts/budgets-desktop-02-settings.png) | ![](../../plugins/budgets/artifacts/budgets-phone-01-header.png) |

Typing "resume" in the web palette lists "Resume runs held by `<id>`" for each budget holding runs (`page.budgets.resume`
reads `budgets.status` through `PageCommand.rows`, only then):
[desktop](../../apps/web/artifacts/budgets-desktop-03-palette-resume.png),
[phone](../../apps/web/artifacts/budgets-phone-03-palette-resume.png).

Recorded CLI session: [`plugins/budgets/artifacts/budgets-session.txt`](../../plugins/budgets/artifacts/budgets-session.txt).

## Operations

Every operation is an agent tool and an MCP tool (`exposeTools`), a `notre budgets …` command, and in the runtime's client
exposure (web). Writes refuse a caller that is not a person (`BudgetsRefused`), with one exception: an agent may ask for a
higher limit of one budget you listed in `budgets.askUpTo`, up to the limit you set there. The card shows the old limit, the
new one and what is already spent; your yes raises it once. A budget that can cover extra usage or paid API credit, or an
account where that is unknown, can never be raised this way, which is checked when it is asked and again when it is saved.

| Operation                                                                   | Kind     | What                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `budgets.list`                                                              | query    | Every definition, `source: config \| stored`.                                                                                                                                                                                                                         |
| `budgets.get { id }`                                                        | query    | One definition and its status per subject.                                                                                                                                                                                                                            |
| `budgets.status { id?, thread? }`                                           | query    | Spent, remaining, percent, `ok \| alert \| exhausted`, window, forecast, held runs, unused overrides; fullest first. `thread` keeps what a call on that thread counts against.                                                                                        |
| `budgets.set { budget, resume?, wait? }`                                    | mutation | Creates or replaces a stored budget (shadows a config one with the same id). Resumes the runs it held whose subject is now under the limit.                                                                                                                           |
| `budgets.remove { id, confirm: true }`                                      | mutation | Deletes a stored budget; its spend history stays. A config budget says to edit config.                                                                                                                                                                                |
| `budgets.override { id, scope?, subject?, calls?, runId?, resume?, wait? }` | mutation | `scope: 'call'` (default) lets `calls` (default 1) refused calls through; `scope: 'run'` lets every call of a run tree through until it ends (`runId`, or each held run), and its spend never pauses it. Then resumes held runs. The approval path: no limit changes. |
| `budgets.resume { id, subject?, wait? }`                                    | mutation | Paused runs continue (`runs.resume`), refused ones retry (`runs.retry`); their next call is checked again.                                                                                                                                                            |

`wait: true` drives the resumed runs before answering and reports the ones that could not resume (a `PlanDrift`, …);
the CLI always waits, since its process ends with the command. The default resumes in the background. Every resume
reads the budgets again first, so a limit another process raised (`notre budgets set --no-resume` beside a server) counts
for the resumed call instead of the definitions the server cached (`cacheMillis`, 5 s).

`notre budgets [status] [--id] [--thread]`, `list`, `show <id>`, `set <id> [--scope --subject --metric --window
--rolling-minutes --limit --alert --pause --on-exceed --account --quota-window --notify --disable|--enable
--no-resume]` (flags override the current definition, so `notre budgets set daily --limit 9000` only raises it),
`remove <id> --confirm`, `override <id> [--scope call|run] [--subject] [--calls] [--run]`, `resume <id> [--subject]`.
`notre budgets set` turns the built-in on first when it is off (`enabled budgets` in its output).

## A budget

```json
{
  "id": "daily-cost",
  "scope": "thread",
  "metric": "costMicros",
  "window": "day",
  "limit": 5000000,
  "alertPercent": 80,
  "pausePercent": 100,
  "onExceed": "deny"
}
```

1. `scope` + optional `subject`: without a subject each project, thread, agent, participant, trigger or root run gets its own limit; with one, only it.
2. `metric`: `costMicros`, `tokens` (in + out), `calls`, `wallMillis` (a run tree's elapsed time, window `run` only), `quotaPercent` (with `account` and optional `quotaWindow`: an ai-accounts account's used percent), `quotaShare` (with `account`, `quotaWindow` and `from`: the percent points of that window spent since `from`, carried across resets from a stored baseline; the CLI defaults `--from` to now). `windows: N` (1–52) on either quota metric ends the rule at the Nth reset after `from`, the window current at `from` counting as the first; `budgets.status` reports the computed `until` and `windows { seen, of }`.
3. `window`: `run` (per run tree), `day`, `week` (Monday), `month` (all UTC), `rolling` (with `rollingMinutes`), `total`.
4. `alertPercent` (80) publishes one neutral notification per window (`budgets.threshold` at severity `ready`, `budgets.exceeded` at `failed` for a pause or a refusal) addressed to one participant, so a producer never imports the inbox and nothing is stored without a receiver; `pausePercent` (100) pauses running runs in scope at their next activity boundary, once per window; `onExceed` (`deny`) or `ask` decides what a call that would go over gets. An installation or project budget alerts both the person behind the call and the installation's owner; `config.alertRecipients` narrows that (`caller`, `owner` or `both`, default), and a budget scoped to one participant, agent, trigger, thread or run alerts only its person.
5. Incoherent combinations are refused at the boundary with what to change (`a rolling window needs rollingMinutes`, …).

Config: `plugins.builtin.budgets` — `enabled` (unset: on as soon as `config.budgets` defines one; `false` keeps it off), `config.budgets` (definitions), `config.operations`
(guarded operations, default `models.invoke`, `agent.run`, `codemode.run`, `triggers.admit`), `config.maxOutputTokens` (4096),
`config.cacheMillis` (5000, for definitions and prices), `config.alertRecipients` (`caller`, `owner` or `both` (default):
who gets an alert for an installation or project budget; a scoped budget always alerts its own person only).

## Removing a budget

`budgets.remove` resumes the runs the budget held (paused ones with `runs.resume`, refused ones with `runs.retry`) unless `resume: false`; `budgets.resume` still releases the holds of a removed budget. `notre budgets set/remove/override/resume` boot the full CLI profile, so the resumed run finds the plugins it was pinned to (the core profile answered `PlanDrift`). Dogfooding F11.

## How it works

1. **Spend is a projection of `usage.record` facts.** A `finalize` on `usage.record` appends one row to `budget_spend`
   with what a budget needs and the usage store does not keep: the run tree's root, the trigger, the project, the agent.
   The usage store stays the source of truth for reports. Spend recorded before the plugin was enabled is not in it.
2. **Run trees and triggers.** A `prepare` on `runs.start` links each run to the run (or trigger fire) whose call started
   it, before the run is driven: a delegated child's calls count against its coordinator's root, a run a trigger started
   (and its children) against the trigger. Spend recorded before a link moves with it.
3. **Refuse before spending.** The `admit` guard estimates the next call: a model call's prompt at four characters per
   token plus the largest output an earlier call to the same model wrote in this process, at the model's `models.list`
   price. The output ceiling (`maxOutputTokens` of the request, else the config's) bounds that expectation and is
   reserved in full only on a model's first call: reserving it every time refused the last calls of runs that would
   have ended well under a tight cap. A call that writes more than expected can land past the limit by at most its
   ceiling; the pause alert records the overshoot, and the next call is refused. A call that would go over is refused (or asked) with the spend, the estimate and the three recovery commands;
   nothing reaches the provider and nothing is recorded. Starting a turn, a code program or a trigger fire adds nothing
   itself, so it is refused only once the budget is spent, and it never uses an override: the model call it leads to does.
4. **Running totals, validated by correctness.** Totals per subject and window are cached and bumped by each recorded
   row; one primary-key lookup (`MAX(seq)`) tells whether another writer (another process, a run pinned to an older
   generation of this plugin) added spend, and only then is the sum read again. Rolling windows are summed each time.
   `node plugins/budgets/bench/admit.ts` (Apple M4, Node 24.11.1, 20 000 recorded calls, two runs): no guard 1–2 µs,
   this guard 17–23 µs, the retired `usage.report`-per-call guard 4 165–4 675 µs per call.
5. **At 100 %** the runs that spent under the subject in the window (or the whole run tree) get `runs.pause`: the model
   step that crossed the line commits, the next step parks the run as `paused`, and the hold is recorded. A call refused
   inside a run fails it (`OperationDenied: budget …` as the run's reason); that hold is `refused` and resumes with
   `runs.retry`.
6. **Triggers.** The triggers plugin asks `triggers.admit` (a new internal seam) as the trigger's participant before a
   fire's action; the guard refuses a trigger over its budget and the fire is recorded as `skipped` with the reason.
7. **Subscriptions.** A `finalize` on `accounts.quota`, `accounts.observeRateLimits`, `accounts.list` and
   `accounts.refresh` caches each account's windows; a `quotaPercent` budget reads the fullest plan window (or the one it
   names). No CLI runs for it. A reading over the alert or pause percent alerts or pauses like spend does.
8. Contributions to other plugins' operations are `contributeEach`, so budgets boot without runs, usage or ai-accounts.

## Design decisions

1. **A new plugin, not observability's guard.** Budgets pause runs, notify, read prices and quotas, and own tables;
   observability stays the low-level usage/tracing layer with no dependency on runs or the inbox. The old
   `budgetsPlugin({ operations, budgets })` (participant/thread, `usage.report` per call) is removed; the `budgets`
   built-in now loads this plugin, still off by default. Its config shape changed (`budgets: Budget[]`).
2. **Mechanism over policy.** Thresholds and the over-limit verdict are fields of each budget; another plugin can
   replace the guard (`budgets/spend`) or add actions by observing `budgets.*` and `runs.pause`.
3. **An override is a one-shot approval on the budget, not a kernel grant.** A kernel `ApprovalGrant` covers one exact
   input; a retried model step has a new prompt, so the allowance is counted per budget and subject instead. The model
   call that uses it spends it whatever its estimate: a subscription's quota and a run tree's clock cannot be sized, and
   the call still spends the allowance. Starting a turn or a program only checks that one exists, and the model call it
   leads to spends it.
4. **Fail closed.** If spend cannot be read the guard denies with a recovery hint.
5. **Defining a budget is the opt-in.** A built-in may declare `enabledWhen(config)` (`@notrecode/runtime`); budgets is
   on when its config defines a budget, and `notre budgets set` enables it before storing the first one. An explicit
   `enabled` still wins. Nothing loads, migrates or guards until a budget exists.
6. **A run-scoped override is per run tree.** `scope: 'run'` records the root run; every guarded call attributed to
   that tree passes the budget and the pause skips it, so a long turn a person approved finishes instead of stopping
   after one call. Another run is still refused.

## Tests

`pnpm exec vitest run plugins/budgets` (scripted models at a fake price of 1 µ$ per token):

1. A model call whose estimate would exceed is refused before the provider runs (no usage recorded, the script's next
   answer is still there); one alert at 81 % even though spend stayed in the alert range for another call; an override
   lets exactly one call through.
2. A run pauses at its next step once its thread budget is spent (notification with the paused run and the recovery
   commands); `budgets.set` with a higher limit resumes it and the turn completes.
3. A refused call fails its run with the budget reason; an override retries it and the turn completes.
4. A delegated child's calls count against the coordinator's run tree; the trigger-started wake counts against its trigger.
5. A trigger over its budget is `skipped` with the reason; its action never runs.
6. A `quotaPercent` budget reads windows ai-accounts observed and refuses once the plan window passes its limit.
   A `quotaShare` budget counts the share spent since `from` across a reset and keeps it over a restart; a `windows: 2`
   rule stops holding at its 2nd reset.
7. Definitions: incoherent combinations refused with the fix; UTC calendar windows; only a person changes budgets; a
   stored budget shadows a config one; config budgets are not removable.
8. Alert recipients: an installation budget crossed by a token participant (`me`) files the row in both `me`'s and the
   installation owner's (`local`) inbox, one row when they are the same person, only the caller with `alertRecipients:
   'caller'`, and only its own participant for a participant-scoped budget. The pilot for the neutral notification contract (`test/notification.test.ts`) proves the events reach a capture
   receiver with no inbox loaded, one per recipient, and that a second crossing in the same window publishes nothing new.

Also `plugins/budgets/test/budgets-cli.test.ts` (recorded session) and `apps/web/test/budgets.system.test.ts` (desktop and phone
screenshots: `budgets-{desktop,phone}-{01-header,02-settings}.png`).

## Open

1. Concurrent calls can each pass the guard before either records: the estimate bounds one call's overshoot, not N in flight.
2. The `ask` verdict inside an agent turn fails the run like `deny` (the agent loop asks only for tool calls); `ask`
   helps direct callers that hold an approval issuer.
3. Wall time is per run tree only; CPU, disk and concurrency budgets (R5) are not built.
4. External agent turns are refused at `agent.run` and counted through the usage they report; a turn already running is
   not cut mid-turn (it pauses at its next activity).
5. Spend recorded before the plugin was enabled is not in the ledger; seeding from `usage.report` would cover
   participant and thread budgets only.
6. The web header shows the installation and thread budgets; project, agent, trigger and run budgets show in Settings.
