# @notrecode/triggers

The one wake primitive. A **trigger** is a **source** (what can happen) + an optional **where** filter + an **action**
(what to do). Anything can wake an agent or start work: a timer or cron, a run reaching a state, a message in a thread,
a managed process, `tests.run`, any `events.watch` event (MCP server notifications included), a plugin lifecycle outcome
(a version reloaded, kept or reverted), a webhook (GitHub, Linear, generic HMAC), a poll whose output changed, a custom
script's stdout, a GitHub PR, a jj revision or git ref moving. Sources are contributions
(`triggerSource`), so a plugin adds a new "something happened" without touching this one.

Every fire goes through one pipeline — filter → loop check → dedup key → rate limit → action — and every decision is
recorded with its reason (`triggers.history`). Durable: definitions, source cursors and the history live in SQLite; a
restart resumes each source from its cursor, and timers are computed from the trigger's creation, so a `30m` timer
created before a restart fires 30 minutes after it was created.

Inspired by Gas City orders (trigger + formula, GC4/GC5), Orca's coordinator wake (OR2), Paperclip heartbeats as
coalesced wakes (PC3), Symphony's tracker-driven runs (SY1–SY3) and Grok/OpenAI scheduled tasks; see
[plans/15-inspiration.md](../../plans/15-inspiration.md).

## Operations

| Id                                             | Kind         | What                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `triggers.create`                              | mutation     | `{ name, source: { type, config }, where?, action, dedupKey?, rateLimit?, once?, enabled?, id? }`; the source validates its config (`triggers.check`). Idempotent on `id`.                                                                                                                                             |
| `triggers.list` / `triggers.get`               | query        | Definitions with `summary` (what the source watches), `fires`, `lastFiredAt`; filter by `enabled` or by the thread a wake targets. The list holds every trigger that is on or repeats and the newest 100 one-shots that are off (`spentLimit`, up to 1,000).                                                           |
| `triggers.watch`                               | subscription | How many triggers the same filter finds, again on each one armed, changed, ran or disabled (web only: the thread's Automations row, card and count).                                                                                                                                                                   |
| `triggers.update`                              | mutation     | Any field; the source restarts (its cursor resets only when the source changed).                                                                                                                                                                                                                                       |
| `triggers.enable` / `triggers.disable`         | mutation     | Reversible on/off; history stays.                                                                                                                                                                                                                                                                                      |
| `triggers.remove`                              | mutation     | `{ id, confirm: true }` (no default); history stays.                                                                                                                                                                                                                                                                   |
| `triggers.runNow`                              | mutation     | A test event through the same pipeline; `dryRun: true` reports without acting.                                                                                                                                                                                                                                         |
| `triggers.history`                             | query        | Fires newest first: `fired`, `failed`, `deduped`, `rateLimited`, `loop`, `rejected` (webhook signature), `skipped` (a guard on `triggers.admit`, such as a budget, refused it), `ended` (nothing can fire it any more, so it switched itself off), `dryRun`, `firing`; each with `reason`, `event`, `result`, `depth`. |
| `triggers.sources`                             | query        | Registered source types with their config JSON Schema.                                                                                                                                                                                                                                                                 |
| `triggers.run`                                 | subscription | The supervisor: runs every enabled trigger while subscribed and streams fires. One per process; a second subscriber only follows. `notre serve`, the REPL (while open) and `notre triggers run` keep it open.                                                                                                          |
| `triggers.webhook`                             | mutation     | One HTTP delivery (`POST /hooks/<id>` on the server profile): verifies the HMAC with the trigger's `secret:ALIAS`, refuses replays, fires.                                                                                                                                                                             |
| `triggers.admit`                               | query        | Internal, not exposed: asked once per live or test fire, as the trigger's participant, before the action runs. The default admits; a guard (`@notrecode/budgets`) refuses and the fire is `skipped` with its reason.                                                                                                   |
| `triggers.wakeWords`                           | query        | Internal, not exposed: asked by a wake whose words the trigger writes itself (no message, an ended wait, a thread of its own). The default says the trigger’s name and event as they are; `members` leaves a command and what it printed to `triggers.history` once there is an organization.                          |
| `wake.me`                                      | mutation     | Sugar for agents and the CLI: `{ threadId?, on, target?, event?, match?, every?, secret?, message?, agent?, once? }` → a trigger whose action wakes the thread's agent.                                                                                                                                                |
| `triggers.source`, `triggers.check` (internal) | sub./query   | The source registry (an `impl` per type, matched on `type`).                                                                                                                                                                                                                                                           |

Marked as exposed tools (CLI `notre tool`, MCP, agents' catalog) when the mcp plugin is loaded; `wake.me` is in the
default agent's allowlist.

### Sources

| Type        | Config                                                                                                                             | Event key (dedup)                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `timer`     | exactly one of `after` (`30m`), `at` (ISO / epoch ms), `every` (`1h`)                                                              | `timer:<due>`                         |
| `cron`      | `expression`, `tz?` (Effect `Cron`; only the latest missed occurrence fires)                                                       | `timer:<due>`                         |
| `run`       | `runIds?` + `all?` (one batched "all done" event), `kind?`, `threadId?`, `states?` (default terminal)                              | `run:<id>:<state>`, `runs:all:<ids>`  |
| `thread`    | `threadId`, `authors?` (default `human`, `mail`), `match?`, `mention?`                                                             | `message:<id>`                        |
| `process`   | `name`, `on: exit \| output`, `match?` (`processes.follow`)                                                                        | `process:<name>:<startedAt>:<status>` |
| `operation` | `operation`, `outcome?` — any operation call finished (tapped only while watched); no `input` or `output` for a `confidential` one | `op:<id>:<correlation>:<at>`          |
| `tests`     | `outcome?` (`passed`/`failed`/`any`) — `tests.run` finished                                                                        | `tests:<correlation>:<at>`            |
| `event`     | `sources?` (`mcp:*`, `mcp:github`), `types?` — `events.watch`                                                                      | `event:<source>:<at>:<seq>`           |
| `webhook`   | `preset: github \| linear \| generic`, `secret: secret:ALIAS`, `events?`, `toleranceSeconds?`                                      | `delivery:<id>`                       |
| `poll`      | `command` or `operation` (+`input`), `every`, `select?` (JSON path), `match?`, `fireOnStart?`                                      | `poll:<fingerprint>`                  |
| `script`    | `command` (long-running; each stdout line is an event, JSON lines keep `key`/`summary`)                                            | `script:<key>` or none                |
| `github.pr` | `repo`, `number`, `every?`, `events?` (merged, closed, reopened, review, checks, comment, push), `gh?`                             | `pr:<repo>#<n>:<event>:<detail>`      |
| `plugin`    | `on` (`Reloaded`/`Kept`/`Reverted`, at least one), `plugin?` (one plugin id)                                                       | `plugin:<seq>`                        |
| `vcs.ref`   | `ref` (a jj revset naming one revision, or a git ref), `tool?` (`jj` default, `git`), `cwd?`, `every?`, `executable?`              | `vcs:<ref>:<commit>`                  |
| `guard`     | `guardId`, `to?` (`met`/`unmet`), `every?` (`1m`), `stable?` (2..10 agreeing reads, default 2)                                     | `guard:<id>:r<revision>:<at>`         |

`github.pr` names its events in `events?`. A `checks` event is keyed by the head it settled for
(`pr:acme/app#12:checks:b2:passing`), so a push whose checks finish before the next poll fires it even when the result
matches the previous head; a rollup still running (`state: PENDING`, or a `status` other than `COMPLETED`) fires nothing,
and so does a head with no checks yet (`none`) until its first check runs; a legacy commit `StatusContext`
(`state: SUCCESS | FAILURE | ERROR | PENDING`, no `status`/`conclusion`) counts like a check run's `conclusion`. `checks` fires
when the checks have finished, and stays quiet while the pull request has none.
A one-time wait whose pull request is closed without a merge ends and says so; a pull request that is reopened later
needs a new wait.

`github.pr` looks with `gh pr view` every minute by default, or on `every`. With `pullRequestEvents: auto` it also
hears GitHub's pull request events at once through `gh event listen` while the pull request is open on `github.com`
(gh 2.105.0 or later). One listener process
per gh executable, repository and pull request serves every trigger, and the last release stops it. Where gh or the
account cannot listen, the source keeps polling; an event may arrive before `gh pr view` shows the change. A listener
first asks for all six types, including `com.github.pull_request.comment.created.v1`; when gh refuses that one, or the
stream listens and ends at once, it falls back to the five documented types at once, and keeps to them while the stream
works. A run that did not hold waits longer each time, up to an hour. Comments are heard at once where GitHub sends that
event, otherwise at the next look; REST commit statuses still come only from the look, and one real try (gh 2.108.0, 28
Dec 2026) saw the comment event for a pull request comment; the untried points are in
[plans/17 TR3](../../plans/17-verification-debt.md). The subscription gh leaves behind is not deleted because another machine on
the account may share it; GitHub expires it after 24 h. The first look is always
`gh pr view`; with `auto` and while listening a trigger without `every` looks every minute when its wait includes comments
(no `events`, or `comment` among them) while gh does not hear the comment event, and every 5 minutes otherwise (1 minute
when checks are pending or an event asked for a look). Where gh hears the comment event, that event wakes a look at once,
and the 5-minute look stays as the backup. An explicit `every` keeps its interval.

`vcs.ref` reads `jj log --ignore-working-copy --no-graph -r <ref> -T 'commit_id'` (or `git rev-parse --verify
<ref>^{commit}` when `tool: git`) in the local checkout and fires when the commit it names moves; it never fetches, so a
ref another machine pushed fires once a `jj git fetch` or `git fetch` brought it in. A revset that names no revision, or
several, fails with that reason and is observed again next interval.

A `poll` with `match` fires when the output starts to match, an answer already there at the first look included, and again
only after it stopped matching. It tests a command on what it prints, or the `select`ed part. `wake.me` arms it for one
wake and refuses `match` on a source without a text to test.

A `run` with `runIds` answers at once for a state the run stands in, an ended run included. A state the run had left before
the automation was made does not count.

Every source watches as its trigger, on behalf of whoever created it, the way the action runs. A `poll` on an
`operation` takes only a read that is not kept for a person: anything else is refused when the trigger is saved, and
again before each look, where the refusal stands in `triggers.history`.

`guard` runs `guards.eval` (plan 32 G5) and fires when the guard flips between `met` and `unmet`, once `stable` reads in
a row agree. An `unknown` read never fires and breaks the streak, so one failed or stray read cannot fire. The first
finished status is a baseline that only moves the cursor: the trigger fires on a change it saw, not on the state it was
created in. A guard that no longer exists or a guards plugin that is not loaded fails the source with that reason.

### Actions

`Wake { threadId, message?, agent?, model? }` posts the (templated) message as the trigger and runs `agent.run` with the
agent and model of the thread's last turn; a thread with an active turn joins it (the message is read at its next step:
coalescing, PC3). `StartRun { kind, input }`, `Invoke { operation, input }`, `Signal { event, runId?, data? }` (delivers to
a run parked in `awaitEvent`), and `Steps { steps }`: the same four actions in order, inside one fire, where a later step
reads the earlier outputs as `{{steps.<n>.<field>}}` (0-based: `{{steps.0.runId}}`, `{{steps.1.participant}}`). To resume a
turn that stopped or failed (an account spend limit) without posting a message, a timer fires
`Invoke { operation: "agent.run", input: { threadId, agent, retry: true } }`: with nothing pending, the last turn runs again
(without `retry`, agent.run refuses with `NothingToRun`). Strings are
templates: `{{event.summary}}`, `{{event.data.url}}`, `{{trigger.name}}`, `{{steps.<n>.<field>}}`; a string that is
exactly one placeholder keeps the JSON type. `triggers.create` checks every `{{event.…}}` path against the payload its
source declares (`triggers.sources`): a path the source's events do not carry is refused with the paths they do, and a
fire whose event lacks a templated field fails with that same list, so a wrong path names what to write instead of
rendering empty. A hand-fired trigger is checked against the `--data` it is given, so pass the fields its template reads.

### Where

`where` is a list of tests on the event, every one of which must hold: `{ path, equals | in | matches | exists, not? }`
(`path` reads `data.state`, `summary`, …) or a group `{ any: [ … ] }` that holds when one of its conditions does. `not: true`
inverts one condition. `triggers.history` records the first failing test as the reason a fire was filtered, and a test fire
reports what `where` would have skipped.

A `matches` pattern is matched in time that grows with the text only ([re2js](https://github.com/le0pard/re2js)), so no pattern can hold
up the server. In return it cannot look ahead or behind (`(?!…)`, `(?<=…)`) or repeat an earlier group (`\1`): saving one is
refused, naming that part and what to write instead (often a second condition with `not: true`). A leading `(?i)` ignores
case. A trigger saved earlier with such a pattern stays in the list, switched on, with the reason in `problem`: it cannot
fire until its `where` is changed.

## Use

```sh
notre wake <thread> on timer 30m --message 'Check the deploy.'
notre wake <thread> on pr astahmer/notrecode#12 --event merged     # gh pr view every minute; with pullRequestEvents auto also gh event listen
notre wake <thread> on script ./check.sh                         # each stdout line wakes the agent
notre wake <thread> on poll 'gh run view 12' --match 'completed'   # once, when the output matches; without --match, on every change
notre wake <thread> on run <runId>                               # when that run completes/fails
notre wake <thread> on landing <bookmark or commit>              # queue the next verdict of that change
notre wake <thread> on thread <other thread>                     # when a person, that thread's agent or a mail posts there
notre wake <thread> on webhook github --secret secret:GH_HOOK --event pull_request.closed
notre triggers list | show <id> | history [id] | sources | enable | disable | remove <id> --confirm
notre triggers run-now <id> [--data '{…}'] [--dry-run]               # test it through the real pipeline
notre triggers run                                               # the supervisor in the foreground (notre serve runs it)
```

A wake that names no agent or model runs on the CLI that serves the thread, also when the thread's last runs were all that
CLI's own background work. A wake on a run is refused when no run has that id. A pattern (`match`, `where`) may start with
`(?i)` to ignore case.

An agent schedules its own wake with the `wake_me` tool (`{ on: 'timer', target: '30m' }`) and ends its turn. Recorded
session: [plugins/triggers/artifacts/wake.txt](../../plugins/triggers/artifacts/wake.txt).

For a fleet queue line, enable `integration-queue` and configure `integration-queue.fleet` on the server that reads the
ledger. Call `wake.me` with `{ "on": "landing", "target": "l-feature" }` before the verdict. The supervisor checks
`landing.history` every 30 seconds (`every` overrides it). Earlier attempts on the same bookmark do not count. A push
or refusal goes through `agent.queue.add`: an idle thread wakes immediately, a busy one reads it on its next turn.
The wait follows the change, not only the name: `target` may be a commit id, and the commit a bookmark stands for is
kept when the wake is armed. When the change lands inside another line, the thread wakes with the commit on main; while
another open line holds it, the wait goes on. A change that is in no line for 30 minutes (`unqueuedFor`) and not on main
ends the wait with the verdict `unqueued`. A name that no line ever had and that is no branch or commit is refused.
Following needs `integration-queue.fleet.repo`, the checkout the queue lands from.
Cancel with `triggers.disable`.

```ts
import { triggersCreate } from '@notrecode/triggers/contracts'

yield *
  kernel.invoke(triggersCreate, {
    name: 'nightly check',
    source: { type: 'cron', config: { expression: '0 3 * * *', tz: 'Europe/Paris' } },
    action: { _tag: 'StartRun', kind: 'watchtower.weekly', input: {} },
  })
```

Config as data: `.notrecode/triggers/*.json` (one spec or a list) and `.notrecode/triggers.json`, loaded at each generation
start **only when the project is trusted** (`notre trust grant`); file triggers have ids `file:<path>[#n]` and vanish with
their file.

Runtime built-in `triggers` (on by default), `plugins.builtin.triggers.config`: `maxDepth` (3), `reconcileIntervalMillis`
(5000), `restartDelayMillis` (5000), `checkpointIntervalMillis` (5000: how far apart a source's saved positions are while it fires
nothing), `quietLimitMillis` (86400000, a day: how long a one-time wait may see nothing move, or fail to look, before it ends), `supervise` (true: `notre serve` runs `triggers.run`), `pullRequestEvents` (`off`: looks every minute, or on `every`; `auto`: also hears GitHub’s
events through `gh event listen` where gh 2.105.0 or later and the account allow it, and keeps looking besides every minute while a wait
includes comments and every 5 minutes otherwise), `webhooks: { enabled, path }` (on,
`/hooks/`).

## Design

1. **One primitive, extensible sources.** A source is an `impl` of the internal `triggers.source` subscription matched on
   its type (like run kinds), plus `triggers.check` (config decoding, summary, one-shot default) and a `triggers.sources`
   entry. A plugin registers more with `triggerSource({ type, config, describe, events })` from `@notrecode/triggers/source`, and fills a message with `Template` from `@notrecode/triggers/template`: neither loads the plugin.
2. **Supervisor = a subscription.** Nothing runs in one-shot CLI commands; `triggers.run` is opened by long-lived
   entries: `notre serve` (and the web dev server, both on the server profile), the REPL while it is open, `notre triggers run`. A process-wide semaphore keeps one supervisor across generations; the others follow its fires. It reconciles
   on every local change and every `reconcileInterval` (another process's changes), restarts a source that ended or
   failed with exponential backoff (recorded as a `failed` fire), and marks fires a crash left `firing` as failed so
   their dedup key frees. A fire is uninterruptible once it starts, so an action that disables its own trigger still
   records.
3. **Durable cursors.** Each event carries the source's resume point; it is persisted after the event is handled
   (`checkpoint` events only move it: a first observation, skipped messages). A restart resumes from it: messages after
   the last seq, the run journal after the last cursor, the last observed poll value, the last timer instant. The
   `plugin` source resumes by `{ seq, entry }`: `plugins.outcomes` restarts on every generation change and replays its
   recent outcomes, and `plugins.history` (whose entries carry `at`) says which of them predate the trigger, so a first
   start fires for nothing that happened before it was created and a replay never refires. `seq` alone would not do:
   a process numbers its outcomes from 0 again, so the cursor also keeps the history entry it last handled.
4. **At-least-once with dedup.** The fire row is inserted as `firing` under a partial unique index on
   `(trigger, dedupKey)` for live fires; a duplicate key is `deduped`, a failed fire frees the key for a retry. The key
   is the source's (`delivery:<id>`, `message:<id>`, `run:<id>:<state>`) or a template.
5. **Loop protection.** Every fire records the subjects its action produced (`message:<id>`, `run:<id>`, a published
   `event:<at>:<seq>`, its correlation id). An event about something this trigger produced is a `loop`, never a fire; an
   event produced by another trigger fires at `depth + 1`, refused beyond `maxDepth`. The thread source also skips the
   trigger's own posts and hears humans only by default; rate limits (default 30/hour) are the last guard.
6. **Webhooks are verified, not trusted.** GitHub `X-Hub-Signature-256`, Linear `Linear-Signature` + `webhookTimestamp`,
   generic `X-Notrecode-Signature` over `<timestamp>.<body>`; HMAC-SHA256 through WebCrypto (`effect/crypto` `Mac`),
   constant-time compare, outdated timestamps `409`, replayed delivery ids `deduped`. Secrets are `secret:ALIAS`, resolved
   server-side by the runtime's `Secrets`. Rejections are history rows with the reason.
7. **Actions run as the trigger.** Participant `trigger:<id>` (kind `automation`) on behalf of the creator, correlation
   `trigger:<id>:<fireId>`, so guards, approvals and provenance see a trigger, not a person. The trigger stores that
   creator as a participant (`creator`, the whole chain it acted for when it was created, not just its id), so the wake
   turn of a coordinator acts for the human at the root of the chain, and `members` keeps granting the person's rights
   through it; a trigger made before that column existed, or by a file source, falls back to `createdBy`: `local` is a
   person, any other id counts as an agent and follows the approval mode.
8. **Pay only for what you use.** The `operation`/`tests` sources tap operations through `contributeEach` only for the
   operations some trigger watches; creating one refreshes the kernel. No trigger, no supervisor work.
9. **A `Steps` action is in-fire, not durable.** Its steps run in order inside one fire and later steps interpolate earlier
   outputs (`{{steps.<n>…}}`); a failing step names itself and how many steps already ran. Nothing is rolled back and
   nothing is journaled per step. A workflow that must survive a crash or resume where it stopped is a run kind, started
   with `StartRun`: runs have a journal, retries, skips, child runs and compensation.
10. **A wait that nothing can end ends itself.** A source sends one event with `ended: true` once its target is finished
    or gone: a timer whose one instant passed; a `run` trigger whose runs are all over or unknown on two looks a minute
    apart; and, for a one-time (`once`)
    trigger only, a `poll` with the same answer for `quietLimitMillis`, a merged pull request, or a command that failed
    for as long. A target may still be on its way, so a run nothing knows counts only once the trigger is an
    hour old. A `landing` wait does not end this way: its final verdict is an event of its own, marked `last`. The trigger is switched off with an `ended` row that says why; if it never fired, its thread
    is told once: as the wake it waited for while the trigger is younger than the quiet limit, else as a message that
    starts no turn. A standing poll never ends, and an open pull request is waited for however long.
    An archived thread gets neither a turn nor a message: the row says it is archived, and to restore it and arm a new wake.
11. **Arming a command asks what running it asks.** `wake.me`, `triggers.create` and `triggers.update` ask the guards of
    `shell.run` about the command their source holds (`kernel.judge`), and those of the operation an `Invoke` action
    names, as the same caller in the same thread: same mode, same kept approvals, same answer when nobody can approve.
    It is asked once, and the approval says that the command runs again and again, how often, and shows it to its end. A
    trigger that is stored keeps running, and a change that leaves the command alone does not ask. "Allow for this
    thread" given for `shell.run` covers arming a command too. Given for arming one, it covers arming others in that
    thread, and no command run and no plain wake; given for a plain wake it covers no command. Nobody is asked when a
    trigger fires, so an operation that would be stopped there is refused when it is armed, with what to do instead.
12. **Archiving a thread turns its wakes off.** Each is marked `offBy: "archive"` and kept; one a file declares stays as the
    file says. The answer of `threads.archive` says how many (`also`), and the page's toast repeats it. Restoring the
    thread leaves them off and offers them: its line reads "2 triggers disabled", and the Triggers strip above the
    composer turns on each or all, or dismisses one. In a terminal it is `notre triggers enable <id>`, refused while the
    thread is archived. Enabling or disabling one clears its mark. The side chats archived and restored with it
    get the same. Automatic archiving skips a thread an armed trigger will still wake, and says which one.

## Tests

The pull request test uses a stand-in for `gh`. It does not verify a live GitHub account. The event-listener test
(`github-pr-events.test.ts`) uses a fake `gh` that streams events and refuses a call asking for `comment.created`; it
does not verify a live GitHub account either.

`pnpm exec vitest run plugins/triggers`

## Open

1. **One process supervises.** Two processes on one database each running `triggers.run` both fire non-keyed events
   (dedup keys protect keyed ones); a lease (like runs Open 1) is the fix.
2. The `event` source is live-only: the event hub's sequence restarts with the process, so events published while no
   supervisor ran are not replayed.
3. A `run` source without `runIds` starts "from now" on its first start; events between creation and that start are
   missed (runs with `runIds` replay their own journal and miss nothing).
4. `github.pr` looks every minute (or on `every`); with `pullRequestEvents: auto` it also hears events through `gh event listen`
   where gh 2.105.0 or later and the account allow it; `gh event listen`
   is a public preview on github.com only. Comments are heard at once where GitHub sends
   `com.github.pull_request.comment.created.v1`, otherwise at the next look; REST commit statuses still come only from
   the poll. A wait that includes comments looks every minute while gh does not hear that comment event (plans/17 TR3).
   A listener that asks for all six falls back to the five documented types when gh refuses it or its stream ends at
   once. A GitHub webhook trigger with the `github` preset is the push alternative; the subscription gh leaves behind is
   left on purpose, because another machine on the account may share it, and GitHub expires it after 24 h. No Linear
   poller. Listening is off by default; it ran against real GitHub in one try (gh 2.108.0, 28 Dec 2026: event lines for
   a commit, a pull request comment and a close; a look found a commit made during a 20 s cut); reviews, checks, merge
   conflicts as events, a comment by someone else, a longer cut and the 24 h expiry are untried
   ([plans/17 TR3](../../plans/17-verification-debt.md)).
5. The web thread has no wake menu since the DSH-parity composer (2026-12-02): wakes go through the CLI, MCP or an agent until the thread's reminders part lands.
6. The `process` source needs the `processes` capability loaded in the supervising process; untested here (the supervisor
   tests in `plugins/processes` cover `processes.follow`).
7. The `plugin` source judges "old" by `plugins.history`: an outcome that names no history entry (a `Kept` from a reload
   that threw before writing one) is deduped by `seq` alone, so after a process restart the first such outcome may be
   skipped while the new process's `seq` is still below the stored cursor.
8. **A failed `Steps` fire frees its dedup key, so a retried fire re-runs the earlier steps.** Each step is at-least-once
   work with no compensation: a step that must not run twice has to be idempotent on its own input. A durable multi-step
   workflow (resume, retry per step, compensation) is a run kind started with `StartRun` — a durable run kind for a
   trigger-launched saga is an open item.
