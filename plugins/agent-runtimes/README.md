# @notrecode/agent-runtimes

Drive an external agent CLI as a notrecode runtime: the same thread, the same isolated workspace, the same durable run
and the same interrupt. Claude Code, OpenAI Codex, Command Code, OpenCode, Copilot, Vibe, pi and Google Antigravity are built in; the spawn/parse core is
generic over a CLI protocol ([plans/09-decisions.md](../../plans/09-decisions.md) "Agent runtimes",
[plans/11-feature-gap.md](../../plans/11-feature-gap.md) G15).

The contract lives in [`@notrecode/agent-runtime-contracts`](../../packages/agent-runtime-contracts/README.md): the operations, the
option Schemas, the turn and event types and the `ExternalProtocol` port. This package is the protocol adapters (Claude
Code, Codex, OpenCode, Copilot, Vibe, pi, Antigravity) and the runtime that drives them, so a team with its own CLI imports the contract and
registers a protocol instead of forking this package: its protocol joins the `Protocols` layer, its runtime names the id,
and the turns then run like any other — `test/third-party.protocol.test.ts` proves it with a CLI this repository does not
ship.

The native `agent-run` loop is one implementation of `agent.run`. This plugin adds more implementations without forking
it: `agent.run`'s `matchKey` is the agent id, so `claude-code` and `codex` are separate `impl` contributions at
`strength: 'normal'` over the native `'default'` one.

## What it provides

| Export (`@notrecode/agent-runtimes`)                                                                                                                  | What                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claudeCodeRuntime(options?)`                                                                                                                         | Plugin: `agent.run` for agent id `claude-code` through `claude -p` (+ `--resume`), plus an `agents.list`/`agents.get` entry.                                                                                                                                |
| `codexRuntime(options?)`                                                                                                                              | Plugin: `agent.run` for agent id `codex` through `codex exec --json` (+ `exec resume`), plus an `agents.list`/`agents.get` entry.                                                                                                                           |
| `commandcodeRuntime(options?)`                                                                                                                        | Plugin: `agent.run` for agent id `commandcode` through `cmd -p --output-format json` (+ `--resume`), plus the `api/commandcode` key lease it needs (see [Command Code](#command-code-cmd-keyed)).                                                           |
| `piRuntime(options?)`                                                                                                                                 | Plugin: `agent.run` for agent id `pi` through `pi --mode json` (+ `--session`); a thread that is not full-access gets only pi's read-only tools (`--tools read,grep,find,ls`).                                                                              |
| `antigravityRuntime(options?)`                                                                                                                        | Plugin: `agent.run` for agent id `antigravity` through `agy --print <prompt> --output-format stream-json` (+ `--conversation`); only a full-access thread passes `--dangerously-skip-permissions`, otherwise headless agy denies a tool it would ask about. |
| `externalAgentPlugin(definition, { protocols? })`                                                                                                     | The generic runtime: any agent id, a protocol id it resolves, its own binary and extra args. The protocols it may name are the `Protocols` layer's; `protocols` adds to them for this runtime alone.                                                        |
| `protocolsLayer`, `withProtocols(extra)`                                                                                                              | The layer a provider supplies its protocol through, `withProtocols([mine])` on top of the built-ins; a boot that provides none still resolves the built-ins.                                                                                                |
| `ExternalRuntimeOptions`, `ExternalAgentDefinition`, `ExternalProtocol`                                                                               | Config schemas/types: `binary`, `args`, `model` usage label, `resume` (default true).                                                                                                                                                                       |
| `antigravityProtocol`, `claudeCodeProtocol`, `codexProtocol`, `copilotProtocol`, `opencodeProtocol`, `piProtocol`, `vibeProtocol`, `builtinProtocols` | The CLI protocols themselves; useful for tests and for another adapter without spawning.                                                                                                                                                                    |
| `commandcodeAgentId`                                                                                                                                  | Command Code's agent id (its default model and key variables stay inside `src/protocol-commandcode.ts`).                                                                                                                                                    |
| `externalTurnKindOf`, `claudeCodeAgentId`, `codexAgentId`, `sessionMarkerKind`, `ExternalAgentFailure`, `ExternalTurnInput`, `ExternalTurnOutput`     | Constants and schemas: the durable run kind of an agent (`agent.external.<agent id>`, e.g. `agent.external.claude-code`), agent ids, the thread marker kind, the run failure and its input/output.                                                          |

### Operations it defines or extends

| Operation                      | Phase                                                | What                                                                                                                                                             |
| ------------------------------ | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent.run`                    | `impl`                                               | Matched on the runtime's agent id, strength `normal`. Starts (or joins) one `agent.external.<id>` run on the thread's pending messages.                          |
| `runs.body`                    | `impl`                                               | The `agent.external.<id>` run body: one journaled process activity, then a cancellation boundary.                                                                |
| `runs.release`                 | `finalize`                                           | A run past its redrive cap: stops the CLI it left with an unfinished turn through its keeper, and says so in the failure.                                        |
| `runs.kinds`                   | `finalize`                                           | Registers `agent.external.<id>`, one kind per agent, so several runtimes load side by side.                                                                      |
| `agents.list`                  | `finalize`                                           | Adds the external agent (empty tool list: the CLI runs its own tools).                                                                                           |
| `agents.get`                   | `around`                                             | Serves the external agent; delegates other ids to the native loop.                                                                                               |
| `agent.interrupt`              | `around`                                             | For its own `agent.external.<id>` runs: `runs.cancel`, then kills the CLI's process group. Other runs fall through.                                              |
| `agent.steer`                  | `around`                                             | For its own runs: `next-step` posts the message and starts the follow-up turn (same CLI session) once this one settles; `now` fails `SteerUnsupported`.          |
| `notifications.terminal`       | call                                                 | Terminal notification escapes (OSC 9/99/777) on the CLI's stdout/stderr, stripped before parsing, recorded as source `agent`/<id> in the thread.                 |
| `usage.record`                 | call                                                 | Each usage line the CLI reports is recorded as the external agent, in the thread, `measured: true`.                                                              |
| `agent.external.account`       | call (defined here, registered by an account plugin) | Before each CLI process: which account and profile environment the turn runs as. Skipped while no plugin registers it.                                           |
| `agent.external.accountFailed` | call                                                 | After a quota or sign-in refusal: records it; with no output yet, `retry: true` runs the turn again on the next account.                                         |
| `agent.external.rateLimits`    | call (defined here, registered by an account plugin) | Each Claude Code `rate_limit_event` of a leased turn: its windows, for the account. Dropped while no plugin registers it.                                        |
| `agent.external.planCheck`     | call (defined here, registered by an account plugin) | Asked while a leased turn runs, at its start, after each rate-limit report and every `nextCheckMs`: `stop` ends the CLI. Not asked while no plugin registers it. |
| `agent.external.room`          | call (defined here, registered by an account plugin) | Asked while a turn waits for a refill: until when Send now would wait too. Nothing is claimed while no plugin registers it.                                      |

## Use

```ts
import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { builtin, local } from '@notrecode/runtime'
import { claudeCodeRuntime, codexRuntime } from '@notrecode/agent-runtimes'
import { Layer, Schema } from 'effect'

const runtime = local({
  builtins: distribution => [
    ...distribution,
    builtin({ id: 'agent-loop', description: 'Native loop', enabledByDefault: true, config: Schema.Struct({}), plugins: () => [agentLoopPlugin()] }),
    // A workspace plugin or tools-core must contribute `workspace.root`; the CLI runs there.
  ],
  plugins: [claudeCodeRuntime(), codexRuntime({ binary: '/opt/homebrew/bin/codex', args: ['-c', 'model="gpt-5"'] })],
}).pipe(Layer.provide(NodeServices.layer))
```

Then call the normal contract, with `agent: 'claude-code'` or `agent: 'codex'`:

```ts
const { runId } = yield * kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
kernel.stream(runsWatch, { runId }) // follow the durable run
kernel.invoke(agentInterrupt, { runId }) // kills the CLI process group, run ends cancelled
kernel.invoke(agentRun, { threadId, agent: 'claude-code', freshSession: true }) // the stored CLI session is gone: start a new one
kernel.invoke(agentRun, { threadId, agent: 'claude-code', retry: true }) // the turn stopped (spend limit): resume the session, send the last input again
```

Options (all optional): `binary` (default `claude`/`codex` on PATH), `args` (extra args before the protocol's own),
`model` (usage label when the CLI reports none, shown by `agents.list`), `resume` (default true; false always starts a new
CLI session). `resume` is the per-runtime switch; to start one new session without changing the runtime, pass
`freshSession: true` to `agent.run`.

Documents plugins add to `instructions.resolve` (NOTREui's paragraph, attached references, pinned pages) reach every CLI;
the instruction files (`AGENTS.md`, `CLAUDE.md`, rules) do not, because each CLI reads those itself
(`src/contributed-instructions.ts`). A new session gets them in the CLI's own system prompt where it appends to one
(`appendsInstructions`: Claude Code and pi `--append-system-prompt`, Codex `developer_instructions`), else, or above
48,000 bytes, at the head of its first message. The session's marker keeps that text and what the session was told: a
resume launches with the same bytes, so the provider's cached prefix and a warm process stay valid, and a document that
changed or went away is told once, in the next message. A CLI that compacts its own history can lose what a message told it.

A turn's reasoning effort reaches each CLI as it names one: Claude Code and Antigravity `--effort`, Codex
`model_reasoning_effort`, OpenCode the model's variant (`--model opencode-go/kimi-k3#max`), Vibe `--thinking` (Vibe 3.2),
which it takes on a new session only, so a changed level opens one. A level the model does not take runs at the nearest it
does, by the levels `agent.external.models` lists for it, else by the protocol's own `efforts`: none for a Vibe or OpenCode
model nobody lists levels for.

The level is the first one set: the effort `agent.run { reasoningEffort }` names for the turn, then the `effort` of the
route (the turn's, else the thread's), the thread's own `agent-loop.reasoningEffort`, the saved agent's `reasoningEffort`,
then that setting for the project and the installation only for a turn with no route at all. A route whose `effort` is
`null` names none, so the next one applies. With none set, the CLI keeps its own default. A follow-up after a spent plan
repeats only the effort the caller named (`agent.run { reasoningEffort }`, or the `effort` of a route the call stated that
is not the thread's stored route), so the thread's stored route, setting and saved agent are read again when it runs.

Vibe's `auth` is `oidc` through the built-in (`agent-runtimes`), the subscription's browser login, which drops
`MISTRAL_API_KEY` from the turn; `vibeRuntime()` called directly defaults to `cli`, which preserves the CLI's existing
login and environment. An API-key login needs `cli`: `notre config set agent-runtimes.auth cli` (or
`vibeRuntime({ auth: 'cli' })`). For the subscription, sign in first with `VIBE_CLI_OIDC_ENABLED=1 vibe --setup` and
choose browser sign-in. Under `oidc` one lease may still bring a key: the one that names
`VIBE_AUTH_MECHANISM=api_key`, which `@notrecode/ai-accounts` sends once the subscription is spent and the Mistral
account allows it (`spendCredit`). Any other key in a lease is dropped.

## How one turn works

1. `agent.run` resolves the agent's id, joins an active `agent.external.<id>` run for that agent and thread, or claims one
   under a per-thread lock. It refuses when no non-agent message waits (`NothingToRun`).
2. The claimed run's input is the thread id, the agent, the calling participant, `after` (highest seq the agent itself
   wrote), `through` (highest pending seq) and the stored CLI session id. No prompt text is journaled; the body re-reads
   the thread between those seqs.
3. The body asks `workspace.root` for the directory, spawns the CLI there with `effect/process` `ChildProcess` (detached,
   so a kill takes the process group), writes the prompt as one `user` stream-json line (Claude) or as an argument
   (Codex), and closes stdin.
4. Each stdout line is decoded once with an Effect Schema into normalized events:
   - assistant text → a `Text` part on a message authored as `agent:<id>`; reasoning → `Extension agent.reasoning`;
   - every message the turn posts carries `Extension agent.step { runId, step, promptThrough, model }` naming the model the
     CLI reported (else the profile's `model`, else the protocol's default), so a long thread names its model on each of
     its messages and not only on the one that changed it; `threads.model` still records the change itself once, as
     `agent.model`;
   - a Claude Code turn (`--permission-prompt-tool stdio`, stdin kept open until the turn's last result) and a Codex
     app-server turn on a thread that is not full-access ask (the `codex` runtime runs a local text turn whose mode asks on
     the app-server, pictures as `localImage` parts, because `codex exec` cannot ask mid-turn; such a turn on a worker is
     refused before it starts, naming a local account as the way out); the app-server's other requests are never left waiting: a
     sandbox escalation (`item/permissions/requestApproval`) asks on the same card and grants `{ permissions, scope: 'turn' }`,
     a NOTREcode call that a Codex or Claude Code turn made over MCP and that needs a person asks on it too, for that one call only,
     `request_user_input` and an MCP server's one-field form become notrecode questions on the thread (a secret question is
     left unanswered rather than stored) while the run waits on its own approval card (`waitingApproval`, back to `running`
     once the question is answered; deciding the card withdraws the question), and a method notrecode does not know gets a JSON-RPC error the person about each call the CLI asks about, on the run's own approval card (`awaitApproval(…, { live: true })` in `@notrecode/runs`): the run
     shows `waitingApproval`, the server waits, and `runs.approve` / `runs.reject` answers that process; `ask` mode opens
     the thread `untrusted` and read-only, `auto-edit` `on-request` and writable (t3code's mapping);
   - a form an MCP server asks for in a Claude Code turn (`elicitation`, which the CLI waits on without an end) is answered in
     every mode: one field becomes a notrecode question on the thread, and a form with more fields, a link, or a turn that
     can ask no question declines it at once. Its answer fills the form and approves nothing;
   - a Claude Code subagent (its `Agent` tool, run in the background): the subagent's tool calls become rows, its
     narration and thinking are not posted as the agent's answer, and the `Agent` call's answer is the subagent's
     outcome (`task_notification`: status and summary), never the launch metadata the CLI says not to quote;
   - each protocol declares its CLI's tool rows as data (`toolViews`: `Write a.ts`, `Run pnpm test`, grouped as "Ran 2
     commands" with NOTREcode's own tools); a tool it does not declare reads generically;
   - tool use → a `ToolCall` part; tool result / command output / file change → a `ToolResult` part. These are
     informational: **the external CLI executes its own tools**; notrecode does not re-run them and does not apply
     approvals to them.
   - `session_id` / `thread_id` → `Extension agent.external.session { agent, sessionId }` (written only when it changes),
     so the next turn can `--resume` / `resume`;
   - `result.usage` / `turn.completed.usage` (and Claude's `total_cost_usd`) → `usage.record`, attributed to the agent,
     with `measured: true`. Codex reports no cost, so its micro-dollar cost is 0.
   - Claude's `rate_limit_event` (the binding window and its `unifiedWindows`: 0–1 utilization, epoch-second resets,
     `allowed` / `allowed_warning` / `rejected`) → `agent.external.rateLimits` for the leased account. `codex exec --json`
     reports no rate limits.
5. The process activity commits its outcome (exit code, signal, bounded stderr, unhandled-line count). A following
   `settle` activity is the cancellation boundary: a cancel that arrived while the CLI ran applies here, so the run ends
   `cancelled` instead of `failed`. A CLI failure (non-zero exit, `is_error`, `turn.failed`, `error`) fails the run with
   the CLI's own error and a hint to authenticate it, or — when the CLI says its session is gone — to run the turn again
   with `freshSession: true`. A report that carries Vibe's own normalized gateway diagnostic (`Vibe provider temporarily
   unavailable (HTTP 502); …` or the malformed-HTML one, `protocol-vibe.ts`) becomes the run's whole reason: that report
   already dropped the gateway's page, and the CLI's stderr for it is the page itself, so nothing is appended and nothing
   is retried. Every other reported failure keeps its existing message. A Claude Code turn whose CLI exits cleanly before
   printing its `result` line, or a `codex exec` turn before its `turn.completed` line (`ExternalProtocol.resultLine`),
   fails with the way out instead of completing with no answer: a signal or a non-zero exit keeps its own outcome.

**Forks.** A copied thread never resumes the session of the thread it came from. Its first turn continues in a copy the CLI
makes itself, cut at the last step the copied messages hold, and later turns resume that copy:

| CLI                          | How                                                                                                                                  | Falls back to the messages when                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code                  | `--resume <id> --fork-session --resume-session-at <message>`                                                                         | the session no longer holds that message                                                                                                                          |
| Codex                        | the app-server's `thread/fork` with `lastTurnId`, for that one turn also under `codex exec`, whose `fork` copies whole sessions only | the profile has no `CODEX_HOME`, the account lives on a worker, or the fork is not taken after a completed turn (mid-turn, or at a message before the turn's end) |
| The others, and every import | no copy                                                                                                                              | always                                                                                                                                                            |

A stored session that names no thread (written before that field) counts as the source's when it is older than the thread that
holds it, so a fork never writes into it, also after its source was deleted for good.

A fork that falls back costs one uncached read of the conversation and loses nothing else. Codex names a turn in the session's
rollout, whose last 256 kB are read after each turn; the name and the session's total ride in the hidden spend marker, so a
fork counts only its own tokens.

Measured 2026-12-24. Cache: one live Claude fork of a short thread, seconds after the parent's turn and on the same account,
read 99.9% of its input from cache (31,517 of 31,543 tokens). An expired cache, another account and a long thread with tool
calls are not measured. Codex 0.179.0 against a scripted API sent the same instructions, tools and earlier input as its
parent, under a cache key of its own; the share a real fork reads from cache through this path is not measured. Disk
(claude 2.1.354): a fork holds what follows the parent's last compaction, 175 kB for a 25.4 MB parent, but a parent that never
compacted is copied whole (1.2 MB for 1.2 MB). Codex wrote 28 kB for a two-turn parent of 107 kB; a long one is not measured.
Test: `test/fork-session.system.test.ts`.

The session marker is the only extra thread state: no new storage. A thread moved between processes keeps resuming the
same CLI session.

## The keeper: a CLI turn outlives its server

A local CLI turn on an installation with a home (the built-in entry gives it one) runs under a keeper
(`src/keeper/keeper-main.ts`; `notre __keeper` from a bundle or a binary), so `notre serve --restart` does not wait for it
(plans/03-harness.md, zero-downtime restart):

1. The turn starts one small detached process per run and hands it the CLI's command, directory and whole environment
   on its stdin (credentials never touch a file). The keeper listens on a loopback port and writes
   `<home>/agent-runtimes/keepers/<run>.json` (pid, port, a token, the account, then the CLI's pid), readable by its
   owner only. It starts the CLI only when an attached server sends `Launch` (which carries the CLI's first stdin, so no
   crash can leave a launched CLI without its prompt; later lines go as `Write` frames from the newest attached server,
   and `EndInput` closes it: a CLI that asks before a call gets each answer that way) (after the turn committed an
   `external-launch` row, so a run without one provably ran no CLI), then numbers every stdout line from 1 and keeps
   them: a server that gave up waiting for its keeper (`keeperAttachTimeoutMs`, default 2 min, for a loaded host) never
   launches it, and that keeper exits without running the CLI instead of answering nobody.
   A keeper that exits before it listens fails the turn at once, with the reason its exit code names.
   Stop on a warm Claude Code session only interrupts its turn: Claude ends the command of its running step itself, and
   the CLI and its background commands go on. Force stop, and Stop on any other CLI, end the CLI and the commands it runs,
   although each has a process group of its own: the keeper notes the groups below the CLI right before it asks the CLI to
   end, and ends those left once it is gone (`tool-groups.ts`). Force stop names on the thread the background commands it
   ended, as on our own loop. A process started outside the CLI (a named
   process, a dev server) is not among them. A CLI without a keeper has no such look.
2. The server attaches with the token and reads the lines in order; it acknowledges each one once it applied it (posted
   the message, recorded usage), and a line is applied uninterruptibly, so a server that leaves stops between two lines.
   Each message a keeper line posts is keyed by run, line and position (its correlation id, as the native loop's
   `postOnce`), so a line applied again after a crash between its post and its acknowledgement posts nothing twice.
3. Turn-end delivery: the keeper appends every line, acknowledgement and the CLI's end to
   `<home>/agent-runtimes/keepers/<run>.spool.jsonl` before any server sees them. The CLI's end does not finish the
   keeper: the turn stores its receipt first, then tells the keeper `Done` (`KeeperClient.finish`), which removes the
   spool and exits. A server that dies before that leaves the keeper running, and a keeper that then gives up (or
   dies) leaves its spool: the next drive re-attaches to the keeper or settles the turn from the spool, applying only
   the unacknowledged lines. A dead session's spool may serve several turns (the one it was answering, and the wakes
   of its background tasks): the last of them to settle removes it. A turn whose keeper dies under it notices within
   `keeperLostMs` (default 5 s), also while it waits on a person, stops what is left of the CLI and withdraws the ask.
   A spool without the CLI's end settles the turn as "delivery uncertain". After `runs.recover`, a boot sweep removes
   the spools of runs that already settled.
   The keeper holds only the newest lines in memory (5,000, or 8 MB); a server further behind gets the older ones from
   the spool, a piece at a time. A line leaves memory only once it is written: while the disk refuses (full, or the
   folder is gone), lines stay in memory without a limit and still reach the server, writing is tried again every 5
   seconds, and the thread says so at the first refusal, each time the amount doubled (from 32 MB on) and once all is
   written. A keeper whose unwritten lines no server has stops its CLI at its usual limits, or when the session is killed,
   but stays itself: a turn that attaches reads the lines and goes on in the session with a new CLI. It leaves once they
   are written or read, or once the installation's folder is gone. A spool somebody removed is put back from the open
   file, never over another file of that name; one somebody cut is continued with what memory still holds, and the
   lines that are gone are said in their place. A read that fails is tried again and never counts as a lost line.
4. A server that hands its port over calls `agent.external.handover`: its keeper turns detach instead of stopping their
   CLI, and the drain stops waiting for them, so the old server exits at once. The successor's `runs.recover` drives
   the run again; the turn finds the keeper's record and re-attaches instead of starting a CLI. It replays the lines
   the old server acknowledged without posting, publishing or recording anything (that rebuilds the session, the step
   count and the model), then applies the rest live. A stop that is not a handover
   still goes through the keeper: Stop interrupts the turn of a warm Claude Code session and leaves its CLI running;
   Force stop, and Stop on any other CLI, end the CLI.
   An older shared server does the same for a newer `notre serve` (`runs.takeOver`), and `takeBack: true` makes it drive
   its keeper turns again when that server is gone. A CLI a keeper already holds keeps the environment it was started
   with; one started after the move gets the new server's.
5. Golden rule 13: a keeper is titled `notre keeper <run> for <home>`, exits once its CLI ended and a server said it is
   done (after the turn's receipt), and stops its CLI and exits when no server attached for `keeperAttachTimeoutMs`; it removes its record and the
   directories the turn handed it (pictures, a long message, an instructions scope). The CLI ledger never records a keeper's CLI, so
   the next boot re-attaches to it rather than stopping it.

**A native keeper, off by default.** `native/` holds the same keeper written in Blood, a language that compiles to a small
program. Name a built one with `notre config set agent-runtimes.keeperProgram <path>` and local turns run under it; when it
does not listen within 5 seconds the turn uses the built-in one and the log says why. Nothing ran before that, so the
turn loses nothing. A program of another version is recognised at its first session, reported once, and not started again
until the server restarts. OpenCode and Antigravity turns stay under the built-in one: the first has a server of its own started beside
it, the second is watched for a command left running, and the native keeper does neither. It is not in our releases: [native/README.md](native/README.md) says how it is built, compared
and what is not proven.

- **A message of any length.** Claude Code, OpenCode and Codex's app-server read the message on a pipe. The other CLIs take it as
  a launch argument, which Linux refuses at 128 KiB: past 100,000 bytes the message is written whole to
  `.tmp/notrecode-prompt/<run>/message.md` in the thread's folder, the CLI is told to read that file, and the file goes with the
  turn (`src/long-prompt.ts`). A worker cannot read it, so such a turn is refused there before it starts, with what to do.

### Claude Code's tools and token diet

A notrecode-driven `claude-code` turn runs Claude Code's own tools, with defaults that keep its prompt cache stable
and small:

- **Its built-in `Agent`/`Task` subagents are off** (`--disallowedTools Agent,Task`). Those subagents run inside Claude
  Code on a 5-minute prompt cache and carried 81 % of native Claude tokens: an idle gap of 5 minutes or more rewrites
  their 300–500k-token prompt. Delegation goes through notrecode's `agent.delegate` MCP tool instead (served by the MCP
  gateway, on by default), which starts a child thread on the native executor and reports cache use per step. Opt in to
  Claude Code's subagents with `notre config set agent-runtimes.claudeBuiltinSubagents true`.
- **Tools that cannot work in a headless turn are removed** (`ScheduleWakeup`, `CronCreate`, `CronDelete`, `CronList`,
  `ReportFindings`): their wakeups and schedules live in a CLI process that ends with the turn, and findings need a host
  that draws them. They cost about 1,900 prompt tokens on every request. Keep them with
  `notre config set agent-runtimes.claudePruneTools false`.
- **Nonessential traffic is off**: the CLI starts with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and
  `DISABLE_AUTOUPDATER=1` (no update checks, telemetry or error reporting). Restore the CLI's own behaviour with
  `notre config set agent-runtimes.claudeNonessentialTraffic true`.
- **A keep-warm wait survives a server restart** by reading its calls from the `usage` plugin's rows, and a restored call is skipped for a thread that moved on to another account or whose plan is spent; with `usage` switched off, the waits do not survive a restart (they are lost, and no call is sent without a row to count from).
- **A pattern that matches no file reaches the command**, as in bash. Claude Code's shell on a Mac is zsh, which refuses
  the command instead (`no matches found`), so an unquoted `grep --include=*.ts` never ran and the rest of the line
  answered without it. A turn on this machine starts with `CLAUDE_ENV_FILE` naming `shell/claude-env.sh` under the
  NOTREcode home, which sets zsh's `NO_NOMATCH`; a `CLAUDE_ENV_FILE` you set yourself is kept instead. Restore zsh's own
  behaviour with `notre config set agent-runtimes.claudePassUnmatchedGlobs false`.
- **It compacts against a 200k window** (`CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000`). The CLI's own window is 400k on Opus
  and compacts at ~367k, so every call of a long thread re-read 200–370k cached tokens; at 200k it compacts at ~167k.
  Replayed over the claude-code threads of 2026-12-14..17 that is 54 % fewer prompt tokens (838M → 387M) for 30 more
  compactions. Pick another window with `notre config set agent-runtimes.claudeCompactWindow 300000`, or `auto` for the
  CLI's own.
- **Two windows can be compared.** `notre config set agent-runtimes.claudeCompactWindowTrial
  '{"model":"claude-opus-5-6","windows":[200000,233000]}'` gives each new session on that model one of the windows at
  random. The session keeps it for its whole life, and its session marker records it as `compactWindow`, so the two groups
  can be counted later. Sessions already open, and other models, follow `claudeCompactWindow`. Unset it to end the trial:
  a session that has a window keeps it. Off by default.
- **Each turn records what caused its cache misses.** A request is compared with the session's request before it, by its
  size, the time since, the account and the model (`src/cache-misses.ts`), and the sums go to `usage.record`. The last
  request is kept in the session marker, so a session resumed by another server is still compared with its own. A
  subagent's requests are not split: they count as unclassified.

The user's own Claude settings stay in effect, so a main session keeps its 1 h prompt-cache retention.

### A long command does not hold the turn (`agent-runtimes.claudeDetachAfterMs`, default 30 s)

A command Claude Code runs in the foreground moves to the background after 30 s: the same process keeps running, the
agent gets its id and the output so far, and its end wakes the thread. Without it, a message sent during an hour-long
merge stayed unread for the hour. The CLI does the move itself (`CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS`), and it says in
the result that a `cd` inside a moved command does not carry over.

An unattended Claude Code stops a background command after 30 min, so `BASH_DEFAULT_TIMEOUT_MS` is raised to
`claudeBackgroundPinMs` (4 h) with it. That one is left alone with `claudeBuiltinSubagents` on: the CLI does not move the
commands of its own subagents, and one could then hold for hours. `notre config set agent-runtimes.claudeDetachAfterMs 0`
leaves both to the CLI: a command then holds the turn until its own timeout (2 min by default, 10 min at most).

A person's message does not wait the 30 s: once it has waited 2 s behind a command of a warm session, the CLI is asked to
move that command (its `background_tasks` control request, the same as Ctrl+B), and again while it still holds the message. A CLI too old for that request is asked once per message, and the thread says once why the message waits and how to update.
"Send now", and a message a person steers in with `now` (Alt+Enter or ⌘/Ctrl+Enter in the composer), ask at once. With no
command to move the turn is interrupted as soon as the CLI says so; after a move only when the message still waits 2 s later. A message from another agent
or an automation waits for the command. With the setting at 0 nothing is moved, and "Send now" interrupts.

Codex returns from a running command by itself, and polls it, and OpenCode moves one to the background after 2 min.
Copilot and Vibe are not covered.

### A Claude Code compaction summary can be held to a number of words (`agent-runtimes.claudeSummaryWords`, default 0 = off)

When a Claude Code session nears its context limit, the CLI writes a summary and continues from it, and that summary is
paid for three times: written as output, written again into the cache, and carried until the next compaction. With the
setting at 300 to 10000, a `PreCompact` hook adds "at most about N words" to the summary's instructions, with the
rules to keep first: the request not answered yet, every rule, limit and permission that still holds (each with who set
it), and the state of the work. The hook prints its text through `/bin/sh` as an argument, so the text is never part of a
script, and a failing hook never stops a compaction. It joins the one `--settings` a turn passes, so the shell guard's
hooks and the reading hold are unchanged. `0` (or unset) leaves the arguments exactly as they were.

It is off until it has been measured on real threads: the comparison is summary length, output per compaction and
whether any rule was lost. A thread sets its own value, and a thread's value wins over the installation's, so one thread
can be held while the rest stay as they are:

```sh
notre config set agent-runtimes.claudeSummaryWords 1500 --thread <id>   # this thread only
notre config set agent-runtimes.claudeSummaryWords 1500                 # every Claude Code turn, the installation's value
```

A thread set to `0` is off even when the installation holds every turn to a number. Each turn reads the value when it
starts, so a change counts from the next turn. With warm sessions (`agent-runtimes.claudeSessions`) the hook is a launch
argument of the CLI process: a turn that starts an idle session takes the new value, while a turn that joins a session
still answering or running background work keeps the value that session started with until it goes idle. For
`isolation: 'no-tools'` the hook still goes in (its `--settings` is still written).

### The claude.ai skills are listed by name only (`agent-runtimes.claudeAiSkillsByName`, default on)

The fifteen skills that come from claude.ai (`anthropic-skills:*`) reach Claude Code as a `skillOverrides` entry each,
`name-only`, in the turn's one `--settings`. Claude Code's prompt lists every skill by name and description; with `name-only`
it lists these fifteen by name only, so every prompt is shorter. A skill's body loads only when it is used, with or without
this setting. The price: Claude Code sees only the name when it decides by itself whether a skill fits, so it may pick one
of these less often. Naming the skill still loads it. Our own skills are not changed, and an isolated turn leaves its
skills out already (`--safe-mode`), so it gets no entries.

The setting is yes or no. A thread sets its own value, and a thread's value wins over the installation's:

```sh
notre config set agent-runtimes.claudeAiSkillsByName false --thread <id>   # this thread only, listed as before
notre config set agent-runtimes.claudeAiSkillsByName false                 # every Claude Code turn, the installation's value
```

A session that opens now takes the value of its turn. A session that already exists keeps the value it was opened with,
also after a restart: the value is stored in its session marker, and a session with no stored value was opened before the
setting, so it stays as it was. Changing the arguments of a running session would write its whole prompt cache again. The
keep-warm ping of a session names the same skills its session did (the value is in its keep-warm facts).

Measured once on a start (not on a fleet): about 6 % of a restart's prompt is not loaded. Its check in the running version
is open (`plans/work/account-budgets.md` names it).

### A long Bash result can be cut to its start and its end (`agent-runtimes.claudeOutputCap`, default 0 = off)

A Bash result in a Claude Code turn can run to many thousands of characters, and the CLI sends all of it back to the model.
With the setting at 4000 to 30000, a `PostToolUse` hook on Bash cuts a result longer than the cap: the first three eighths
and the last five eighths of the cap are kept, cut at line ends, with one marker line between them that gives the true
count of characters and lines left out, and the path of the full text. The full text is written to a 0600 file in the
thread's folder (see below), before the cut is given. A result that fits, an image, a result whose command
already names that folder, and a failed write are all passed through unchanged. The hook is a shell check on the size of
the result, so a result under the cap starts no Node process; the cut itself runs the bundled CLI
(`notre agent-runtimes output-cap`), the same program the shell guard's fallback runs.

The folder is one of the directories Claude Code may read (`--add-dir`), so the model can search or read the full text.
The counts are kept as numbers only, one letter per event in `output-cap/counts.log` under the installation home: `c` for a
result cut, `r` for a Bash or Read call that names the folder, counted once per full-text file. Two settings say when the
trial stops: `agent-runtimes.claudeOutputCapTrialMinCuts` (default 50) is the number of cut results before the check, and
`agent-runtimes.claudeOutputCapTrialReadShare` (default 35) is the share of those cut results that were read again, in
percent. Once both are reached, the trial stops: no new draw is made, and every session goes back to no cap at its next
CLI start, since a kept value counts only while the trial runs. Removing `agent-runtimes.claudeOutputCapTrial` ends the
trial the same way. The thread gets one notice per installation: all sessions go back to no cap, removing the trial ends
it, and `claudeOutputCap 0` on one thread turns the cap off there. The counts stay after a stop, so a new trial starts
only after `output-cap/counts.log` and `output-cap/stopped-notice` under the installation home are removed.

It is off until it has been measured on real threads. A thread sets its own value, and a thread's value wins over the
installation's:

```sh
notre config set agent-runtimes.claudeOutputCap 8000 --thread <id>   # this thread only
notre config set agent-runtimes.claudeOutputCap 8000                 # every Claude Code turn, the installation's value
notre config set agent-runtimes.claudeOutputCap 0                    # off again
```

`agent-runtimes.claudeOutputCapTrial` is a list of caps; each new session draws one of them, keeps it for life (its marker
holds it), and an unset trial ends the draw. A thread's own value still wins over the draw. The folder is per thread
(`output-cap/<thread id>` under the keeper's home), so a later turn of the thread can read a full text an earlier turn
wrote. Nothing removes that folder when a thread is deleted yet; it stays until it is removed by hand (open item).
Remote turns (a worker runs the CLI) run with the cap off: the worker has no folder of full texts here. An isolated turn
(`isolation`) gets no hook and no folder. A read-only turn gets the folder and the hook too, since it only reads the full text.

### A command that hangs does not hold a Pi turn for good (`agent-runtimes.piCommandLimitMs`, default 30 min)

Pi has no background to move a command to, and gives one no end unless the agent names a `timeout`. A turn on this machine
starts with a small Pi extension (`--extension <home>/shell/pi-command-limit-<seconds>.ts`) that names one for it: past
30 min the command is stopped, and the agent reads its output so far and how to ask for longer. A `timeout` the agent named
is kept, however long. `notre config set agent-runtimes.piCommandLimitMs 0` leaves commands without an end. A person's
message still waits for the running command; stopping the turn is the way in. A turn on a worker has no limit.

### A command Antigravity left running does not hold its answer back for good (`agent-runtimes.antigravityWaitMs`, default 30 min)

Antigravity moves a command to the background after 10 s, but prints nothing more, its answer included, until that command
ends. Once its agent is done the thread says "A command left running after the answer", with the time. On this machine
NOTREcode stops the command 30 min after that, and the answer comes out; if Antigravity has still not ended 30 s later, the
turn fails with the reason, and the next message goes on in the same conversation. The time counts from the agent's end, so
no work of the agent is cut. `notre config set agent-runtimes.antigravityWaitMs 0` waits for as long as the command runs. A
turn on a worker has no limit. The words agy prints come from two public reports (1.2.7 to 1.6.1), not from a turn of ours.

### Warm Claude Code sessions (`agent-runtimes.claudeSessions`, on by default)

Warm sessions answer a thread's Claude Code turns on one `claude -p --input-format stream-json` kept under its own
keeper between turns, instead of starting one CLI per turn; set `agent-runtimes.claudeSessions false` for a CLI per turn.
Its keeper is named by the thread, the account and the CLI's arguments (a resumed session aside): another
signature is another generation. A turn writes each pending message as its own stream-json line named by the message
id, and settles at the `result` whose `user_message_uuids` lists them all. The keeper stops the session once nobody
used it for `claudeIdleMs` (default 10 min), never while a background task runs unless that lasts past
`claudeBackgroundPinMs` (default 4 h); the next turn then starts a claude that resumes the session. A claude that
waits for an answer (a permission, a question) with nobody attached for `claudeUnansweredMs` (default 15 min) is stopped
too, since only a server can answer it and none comes back while this plugin is off. That time counts from its request
when it asks after the last server left. Until then neither a shorter `claudeIdleMs` nor a server making room closes it,
and it counts towards the cap. One that still works is left to finish. The keeper's end log names the reason, `unanswered`.
A claude that ends by itself before the result line of its turn (a crash, an out-of-memory kill) is resumed once by the
same run, on the same account: the new claude gets the messages it had not answered, or is asked to go on when its
session already holds them. A second such end fails the run, and one somebody asked for (Stop, Kill) is never resumed.
The run of a background task's report waits for the turn claude started, however long a tool stays silent; when claude
starts none, it completes with no answer after `claudeWakeIdleMs` (default 10 min). A message sent into that wait is
answered at once, and the run then completes within seconds unless claude starts its turn for the report after all.
Before the session is resumed, the keeper ends the commands the dead claude left running, and the new claude is told that
its last tool call may already have run. A steer still on its way goes to the new claude, with its pictures. The run fails
instead of resuming when warm sessions were turned off meanwhile, and the run of a report gives way to a newer message.
`maxWarmIdleSessions` bounds only idle sessions (default one per 2 GB of memory, at most 16): over it, the least
recently used idle one stops before a new one starts, and a running turn is never refused or delayed. A message sent to a running
warm turn (`agent.steer`) is posted and written to the CLI's live stdin named by its message id: `next-step` as
`priority: "next"`, which joins the turn at its next tool boundary or becomes the CLI's next turn, and `now` as an
interrupt `control_request` followed by the message (a person's `now` moves the command first, see above). The run waits for that message's answer too, an interrupted result
is not a failure, and `SteerDelivery` events on agent.events say `queued`, `delivered` (the CLI started it) and
`applied` (a result answered it). A turn that settles while its CLI's background tasks still run is followed: at the
first sign of their end (a `task_notification`, or a result that answers no message) a wake run (`ExternalTurnInput.wake`)
reads the session from that turn's last line up to the CLI's next result, posts the late output on the thread and
records the ended task ids (`external-wake` in its run record). One wake run reads a session at a time, on every server of the home: a later one stays on disk, its background run says
"Waiting for an earlier report to be posted" and names the run it waits for, and it starts when that run has ended.
Until then the thread holds a run of its own kind
(`agent.external.<id>.background`, `background-<keeper>-<line>`) waiting on that end with the reason "N background tasks
are still running", so the thread list shows the thread working; it is not a turn, so a new message still starts one. Crash recovery (S11): before a turn writes its messages
it records where it starts in the session's lines (`external-warm`: keeper, line, message ids). A drive that resumes the
run after its server died re-attaches to the session's keeper and reads from that line to the result that answers them;
a keeper that died too is read from its spool, and only a spool without that result leaves the turn "delivery
uncertain". Every message a line posts is keyed by its line, so nothing is posted twice. A text posted from the
spool takes the same name as the turn's own message of that line: the spool's first entry holds the keeper's token. A pending wake is written down
(`<keeper>.<keeper process>.<line>.wake.json`) and followed again after `runs.recover` at boot; the wake run's id is fixed
by the keeper process and the session line, so it never starts twice, and the session's next CLI, which counts its lines
from 1 again, gets ids of its own. A turn counts the session's background tasks wherever they started (its spool before
the turn, `background_tasks_changed` listing them all), so each turn the CLI starts on its own while any task still runs
is followed by its own wake run.

A pending wake names the keeper it was left for and the process groups of its jobs. Once another CLI runs the session, the
new keeper is not attached to for it, since those jobs never ran there: that would hold an idle session open for the whole
`claudeBackgroundPinMs`. The jobs' processes are watched instead. A job that may still run keeps its wake, over restarts too.
When the keeper had left with every job reported, the wake is closed with a log line only. When the jobs ended without a
report, or the limit is over, the agent gets one message that names all such jobs of the session, and one turn to read it.
No job is told twice.

The output file of a background command has no limit of its own, and a command that prints that file fills the disk. While
such a command runs, the size of its file is read every `backgroundOutputCheckMs` (5 s); nothing is read while none runs.
Past `backgroundOutputLimitMb` (1 GB), or past `backgroundOutputLowDiskFileMb` (200 MB) with less than
`backgroundOutputLowDiskMb` (3 GB) free, the thread and every thread that delegated the work to it get one message with the
command's description, the file and its size, never its content. A command a subagent started counts. After a server restart
the thread's own commands are followed at once and a subagent's from the thread's next turn on. Commands in the foreground,
other agents and turns on a remote worker are not watched. Nothing is stopped or deleted; `backgroundOutputNotice: false`
turns the notice off.

What a session prints is stored once, whoever reads it. The keeper keeps one mark, the last line stored in the thread. Only
a reader that stores lines moves it, one line at a time without a gap; a watcher reads without moving it, and the next turn
starts from it. A session with no task running is still watched, quietly: no run shows, the session may end when it idles,
and a text it prints then starts a wake run, also after a person stopped the turn. The spool is removed only once every
text in it is stored, also when the session was killed: the turn, wake or boot that finds it stores the rest first.
A subagent's text goes to that subagent's thread, whoever reads it.
A turn that settles from the file of a dead session writes the mark into that file itself, so the turn that follows a
failed one stores nothing again.

A session whose own answers no run read (incident 2026-12-12-warm-unposted) lists them
with `notre ops run --remote agent.external.sessions.unposted '{}'` (read-only, from the keepers' spools, or from the one
`spool` file named); `agent.external.sessions.wake` with the thread, the keeper and `confirm: true` starts a wake run from
the last line a server read, which posts them in order (`confirm: false` previews it). When the keeper is gone, the
session ended or only a copy of its spool is left (`"spool": "<path>/session-….spool.jsonl"`), the wake posts each unread
answer as the agent's message instead, keyed by its line so a repeat posts nothing twice, and starts no model turn; texts
of subagents stay in the file for the thread's next turn, and the answer says how many. Both
are `@admin` on a server: they read a file the caller names and post as the agent.

Not under a keeper: a turn on a fleet worker, a CLI that writes a report file (Vibe: the file lives in a directory the
attempt owns) and Codex's app-server mode. Why not the processes supervisor: it is one daemon per
installation with a file control channel and a byte log, made for dev servers a person starts; a CLI turn needs a
lifetime of its own (it ends with its CLI), numbered lines with acknowledgements, and must work with the processes
plugin off (golden rule 1).

### Codex reads the whole project AGENTS.md (`agent-runtimes.codexProjectDocBytes`, default 131072)

Codex keeps the first 32 KiB of a project AGENTS.md and drops the rest without a word, so the last rules of a longer file never reach the turn; notrecode raises the limit to 131072 bytes with `-c project_doc_max_bytes=N` on both launch paths, `codex exec` and `codex app-server`, and an isolated turn keeps Codex's own 0, and the flag wins over a profile `config.toml` that sets a smaller `project_doc_max_bytes` (checked 2026-12-28 with codex-cli 0.179.0, `codex debug prompt-input`, scratch CODEX_HOME). A session started with the default limit and resumed with the raised one gets the full text once, as an added message, so the first part then stands twice; a second resume adds nothing (measured 2026-12-28 with codex-cli 0.179.0, `codex exec`, a fake local endpoint; not checked for the app-server path).

## Isolated turns

`isolation` on `agent.run` keeps the profile's own setup out of one turn, through the CLI's own switches: `workspace`
leaves out the profile's skills and instructions and keeps the tools inside the turn's folder, `no-tools` also takes every
tool away (a judge). Codex always reads its profile's `AGENTS.md`; `keptUnderIsolation` in `@notrecode/runtime-contracts`
says so for a page to show. Evals and the skill bench run their turns this way.

## Accounts

The runtime does not know accounts; it defines the seam. `agent.external.account` (match key: the agent id) returns
`{ account, environment, host }`: the CLI is spawned with that environment (a string sets a variable, `null` removes an
inherited one such as `ANTHROPIC_API_KEY`). `@notrecode/ai-accounts` registers it and leases a Claude or Codex profile
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). When the CLI fails before posting any content and its failure text reads as a
quota (`usage limit`, `rate limit`, `quota`, …) or sign-in refusal, the turn reports `agent.external.accountFailed` and
runs again on the next account, up to `accountAttempts` (default 3) processes, inside the same journaled activity. The
session marker records the account. A turn leased to another account first asks `agent.external.session.carry` to copy
the session into the new profile and resumes it when that worked; otherwise it starts a fresh CLI session (the old one
lives in the other profile). A fresh session on a thread the agent already answered in (no carry, `freshSession`, or a
session Claude Code reports as `No conversation found`, which runs the turn again once in a fresh session) first reads a
`<conversation-context>` brief ([src/history.ts](src/history.ts) `continuationOf`): why the session is new, where to read
the rest (`messages_list` with `view: "text"`, `threads_search`), the plan it last published, the person's latest
messages with their quotes, its own latest answers and the tool calls that never got a result. About 15 KB, no model
call. Without an account plugin nothing changes: the CLI uses its own login. The rate-limit windows a
leased turn reports go to `agent.external.rateLimits`, so the account plugin keeps its quota current without a probe
process; a failed report is logged and never fails the turn. A turn whose account has to stop inside its plan
(`agent.external.planCheck`) is ended while it runs: with nothing produced it goes on as another account, else it fails
with the reset and keeps its session. A cache-warm ping asks the same question first.

## Strict quota (opt-in)

`NOTRECODE_EXTERNAL_QUOTA_HOLDS=1` — an installation setting, off by default — makes every external turn strict: before it
starts a CLI it asks `agent.external.account` for an account whose own reading proves plan headroom, and it never falls
back to the CLI's ambient login. The flag is frozen on the claimed turn (`strictQuota` in its journaled input), so a
replay after a restart keeps the mode the turn was claimed in.

The admission is a journaled activity, `quota-check:<n>`, that commits only `{ _tag: 'ready', account, host }`,
`{ _tag: 'held', until }` or a fixed `{ _tag: 'refused', reason, message, hint }`: the lease's environment selects a
profile and is deliberately absent from the journal. A spent plan is a durable wait —
`RunScope.wait('quota-reset:<n>', { kind: 'timer', until })` parks the run in `waiting` with the deadline in its journal,
and the runs plugin's timer wakes it here or in the next process. Nothing is spawned while it waits, so no seat and no
process is spent. One turn waits through at most eight distinct resets, never more than 35 days from its first check (a
monthly window fits, a yearly one does not), and a reset that comes back already due — or one this turn already waited
through — is a refusal, so a reading nobody refreshed cannot spin. Immediately before the launch the turn re-leases the
account it proved, by id (`requiredAccount`), verifies the same host and fails closed if the account moved, went stale or
the account plugin is gone. The profile environment it never journaled is read from that launch lease. A quota refusal
the CLI reports live is recorded as always (`agent.external.accountFailed`), but a strict turn keeps its pin: it starts no
second CLI on another account inside the attempt it already began.

## Going on after a spent plan or an ended sign-in

`plugins.builtin.agent-runtimes.config.quotaResume` (on by default) covers a turn a spent plan ended: every account
refused it before any output, or it was stopped, or refused, after it had begun. That turn fails — its CLI was launched, so
the dispatch fence forbids starting it again — and its receipt keeps `refusal: 'quota'`. Once the drive that settled it sees
the run `failed`, the runtime starts one follow-up `agent.run` on the same thread, agent, model and session, claimed in
strict quota mode whatever `NOTRECODE_EXTERNAL_QUOTA_HOLDS` says. It sends the latest input again and goes on at once on the
first account, in the accounts' own order, whose reading proves room; extra usage is never used. With no such account it
parks on `quota-reset:<n>` until the earliest reset the account plugin names (an exhausted account's `exhaustedUntil`, else
its cooldown), also across a restart. Without a known reset the strict admission refuses, so nothing spins. A thread whose
route names an account waits for that account.

A thread whose own account refills within 15 minutes waits for it, says until when, and keeps its session, even while another
account has room: moving would read the whole conversation again for a few minutes gained. This covers a refusal before the
first output and a stop half way. A reset further away, already past or unknown moves the thread at once. With `quotaResume`
off for the thread nothing would resume it, so a refused turn goes on on another account as before.

A sign-in that ends is handled the same way (`refusal: 'auth'`), before or after the first output: the account is recorded
as signed out, so the next turns skip it, and the follow-up goes on on another account with room, or waits for a reset. A
turn that finds no account at all, because each is signed out or spent, starts the same follow-up. With every account signed
out it parks on `sign-in:<n>`, whatever `waitForSignIn` says: a sign-in wakes it, and it asks again by itself every half hour,
about two days long. Its line reads "Waiting for sign-in". A turn that worked on a fleet worker starts no follow-up: its files are there.

`agent-runtimes.quotaResume` is thread-scoped too (`notre config set agent-runtimes.quotaResume true --thread <id>`): the
composer's auto-retry chip writes that thread layer, and the turn reads it with `config.resolve` before the follow-up
starts, so one thread goes on while another stays stopped. With no layer set the value the plugin's generation was built
with (the project's or the installation's) applies, and a kernel without `config.resolve` keeps it.

The follow-up's run id is `quota-resume-<n>-<first run id>`: one failure starts at most one follow-up, and a chain stops
after three in a row that got nothing done. One that worked, or a turn a person starts, begins a new chain. A new
message, a retry or a fresh session asked through `agent.run` cancels every follow-up of the thread that still
waits, and every other turn `waiting` on `quota-reset:<n>`, and runs a turn of its own, which reads the unread messages. A session drops a message it already holds, so a retry or a
follow-up whose message it holds is asked to go on instead, and is told that its last tool call may already have run. A
server that leaves after it stopped a CLI for a spent plan and before that turn ended changes nothing: the next server
asks the plan again, ends the turn as one its plan stopped, and starts the follow-up. A turn limited to some
accounts (its route, its agent or its caller names them) says which, and its hint gives the `agent.run` call with the route
that runs it on another one: a pin on the thread does not move it. A process that ends between the failure and its follow-up's first row starts none.

## A turn lost to a restart (`delivery uncertain`)

A turn whose CLI may have run but whose receipt never committed (a serve drain past its cap killed a keeperless CLI, a
keeper died before its CLI) fails as `delivery uncertain`: a re-drive reads the same dispatch intent and starts nothing.
Retry (`runs.retry`) on such a run resumes it as a new run, `agent.run { retry: true }` on the same thread and agent: the
thread's stored session is resumed, so the model sees the tool calls that completed, and the latest input is sent again.
A run whose keeper still runs is re-driven instead (it re-attaches), and a run with a later turn on its thread is refused:
that turn already resumed the session, and its message must not be sent twice.

`plugins.builtin.agent-runtimes.config.handoverRetry` is `manual` by default; `auto` resumes such a turn once on its own
(run id `handover-resume-<lost run>`, never resumed again). Quota, sign-in and provider failures settle with their own
reason, so neither mode resumes them. Design: `plans/work/handover-cli-retry.md`.

A message no turn could be started for (a guard refused it, or its thread is set to another runtime's model) is tried again
after `unreadRetryMs` (default 2 min), then ever more slowly, up to 15 times that. A start makes several passes: a later one
skips each thread an earlier one found nothing in, until that thread changes, whichever process wrote to it.

When the server starts, it also starts a turn for input no turn read. Other agents' mail does so only while it is fresh: the
mail, or the end of the thread's last turn, is at most `unreadMailMaxAgeMs` old (default 6 h). Older mail stays unread until
the thread's next turn. Unread mail alone never starts a turn on a runtime in `unreadMailSkips` (default `vibe`).

## Command Code (`cmd`, keyed)

Command Code's official CLI is `cmd` (npm `command-code`, pinned here at **1.93.6**; Windows: `cmdc`, and `command-code`
works everywhere). This adapter is written against the published docs —
[Headless Mode](https://commandcode.ai/docs/headless), [Available models](https://commandcode.ai/docs/reference/cli/models),
[Permissions](https://commandcode.ai/docs/permissions) and [FAQs](https://commandcode.ai/docs/troubleshooting/faqs) — and
the code its own documentation quotes. **The CLI is not installed on the machine this runtime was written on, so no live
turn was run**: what a turn costs, which ids this installation's plan admits, and whether the result line is stable across
releases are unproven here ([#879](https://github.com/CommandCodeAI/command-code/issues/879) asks the maintainers to bless a
stable headless contract; it is still open). The adapter only maps what those docs state, and fails typed on anything else.

**What one turn runs.** `cmd -p <prompt> --output-format json [--model <id>] [--resume <session>]`, prompt in argv (no
stdin), in the thread's workspace and in the account's own home:

- `-p <prompt>` is the documented headless form; the prompt is one argv entry, so quoting never comes into it.
- `--output-format json` is newline-delimited JSON: `{"type":"event","event":{…}}` frames as the run progresses, then
  exactly one `{"type":"result",…}` line ("always last").
- `--model <id>` is passed only when the turn selected one (thread `agent-loop.defaultModel`, `agent.run { model }`, or
  `agents`/REPL `/model`); otherwise the CLI's own default (`deepseek/deepseek-v4.1-flash`) runs. An id is passed whole,
  so a provider slash (`deepseek/deepseek-v4.1-flash`, `moonshotai/Kimi-K2.5`) and the short form after the slash both
  work — the CLI matches case-insensitively and rejects an unknown id up front.
- `--resume <session>` continues the session the previous turn of this thread and account ran (`sessionId` from the result
  line). A different account starts fresh: the transcript lives under that account's home.
- **No permission flag, ever.** Headless runs block file writes, edits and shell commands by default (reads, grep and glob
  stay allowed), which is the read-only policy this runtime runs. `--yolo` / `--dangerously-skip-permissions` are never
  passed, not even on a full-access thread: a v1 turn cannot inspect notrecode's approvals, so it must not lift the CLI's.
- `--max-turns` is left at the CLI's default (100). Exit codes are the documented ones: `0` ok, `1` error, `3` not
  authenticated, `4` permission denied, `5` rate limited, `6` network, `7` server, `8` max turns, `9` no response, `10`
  insufficient credits, `130` interrupted. A non-zero exit fails the run with the CLI's stderr.

**What the stream maps.** Only proven fields: `sessionId` → the thread's session marker, `finalText` → a `Text` message,
`subtype: "error"` (with `error`) → the run's failure, and the result line itself → a Usage marker so a turn that ends
without one is a failure rather than a silent empty answer. `event` frames are recognized and dropped: their `event.type`
set is open and the docs ask consumers to ignore what they do not know. Token counts are **not** recorded: the docs name
`usage` but not its fields, so this runtime reports zero instead of inventing a shape (no `usage.record`, no budget hit).
One `result` line is required — a CLI printing text, or a stream cut before its result, fails the turn with a message that
names `-p --output-format json` and the install command.

**The key.** A turn runs only on an `api/commandcode` account from `@notrecode/ai-accounts`:

```sh
notre secrets set COMMAND_CODE_API_KEY            # the value stays in the installation
notre accounts add --kind api --provider commandcode --secret secret:COMMAND_CODE_API_KEY
```

The runtime's own `agent.external.account` contribution leases that account (enabled, `host: local`, not already tried
this turn, lowest `priority` first) and returns `{ account, environment, host: 'local' }` where `environment` carries the
reference — `COMMAND_CODE_API_KEY: secret:…` — never a value. `runExternalProcess` resolves it through `Secrets` at spawn,
inside the child only: the key is not in argv, not in the lease, not in the run's journal, not in a span, not in a thread
message and never on a worker (a worker lease is refused). `COMMANDCODE_API_KEY` is cleared, so a stale export of the
spelling an earlier port read cannot outrank the account. The child's `HOME` is
`<installation home>/agent-runtimes/commandcode/<account>` (0700), so the CLI keeps its `auth.json`, settings, transcripts
and session ids off the user's `~/.commandcode`: no unmanaged login to inherit, no personal allow-list to obey, and the
session `--resume` names is the one this account created. Nothing here reads a CLI auth file, and there is no fallback to
one: a missing, disabled, wrong-provider, non-local or secretless account refuses the turn before any process starts.

**Quota.** `accounts.quota` stays `unknown` for a Command Code account: no read-only meter was verified here. The CLI does
expose `cmd status` (and `cmd status --json` in the request above), and its billing endpoints exist, but this runtime
guesses at neither; recovery is by hand (`cmd status`, or the plan page) until a read-only meter is verified and wired.
A turn the CLI refuses for quota is still reported through `agent.external.accountFailed`, so routing skips that account.

Limits of this adapter: no `/model` switch inside a running turn (select the model on the thread or the run), no yolo or
auto-approval, no images or attachments, no live deltas, no adoption of an existing `cmd login`, and no cost figure (the
result line reports usage, not price).

## Remote turns

A lease may name a fleet worker (`host`, `ExternalAccountLease`): `{ account, environment, host: 'w1' }`. When it does, the
CLI does not run here. The runtime streams `fleet.exec` by id on that worker, inside a synced snapshot of the thread's
workspace, with the same arguments, stdin and profile environment, and decodes the worker's stdout with the same
protocol: messages, usage, rate limits, session markers and terminal notifications behave exactly as on this machine.
`fleet.exec` is called by id (`ResolutionError` → `ExternalAgentFailure` with the way out), so this package stays
independent of fleet, and `fleet.exec` is absent the run fails with a hint to load the fleet plugin or move the account.
`agent.interrupt` interrupts the stream, which sends `fleet.exec`'s cancel and kills the CLI's process group on the
worker. The turn's output records where it ran (`ranOn`: `local`, or the worker id), and so does its `ExternalProcessResult`.

**A worker starts with no dependencies, and its run directory is untrusted.** A snapshot carries no `node_modules` (and no
`.git`), so a CLI that needs the project's dependencies finds none: an opt-in `remoteSetup` (for example
`['pnpm', 'install', '--frozen-lockfile', '--prefer-offline']`) runs once in the snapshot before the CLI, under the same
timeout, with its output arriving as the turn's stderr, and a non-zero exit fails the turn before the CLI starts. It is
off by default: a turn must not spend minutes installing on the user's behalf unasked. The run directory is also a path
on the worker that no trust list there can name, so a remote turn sets `ExternalProtocolArgs.trustWorkspace`; Vibe appends
`--trust` for it (otherwise it ignores the project's `AGENTS.md` and `.agents/`), and a local turn keeps the user's own
trust decision.

**A remote turn keeps the session and usage its report names.** A protocol that reports in a file rather than on its stream
(Vibe writes `export.json` under `--output-dir`) is asked for one here too: the runtime passes a relative
`.notrecode-report` as `ExternalProtocolArgs.exportDir`, `fleet.exec`'s `collect` reads that file back from the run
directory once the CLI ended on its own, and the turn saves it beside a local turn's report and reads it the same way —
so a worker turn resumes its CLI session and is counted against budgets. A worker built before `collect` sends nothing
back, and the turn reports the missing report through `agent.external.report` instead of failing. A cancelled or
timed-out turn collects nothing.

**The edits come back.** When the CLI exits, the worker compares its snapshot with the manifest it was materialized from
and sends the paths it changed (new content, or a deletion), and `fleet.exec` applies them into the workspace the run was
snapshotted from as a three-way decision: a path this side did not touch takes the turn's content, a path that already
holds it is left as it is, and a path changed here while the turn ran is reported as a conflict and kept byte for byte,
never overwritten. The apply runs before the exit reaches this package, so a completed turn's files are already in the
workspace; the conflict list, with the count applied, is in the run's `ExternalProcessResult.edits`. A cancelled turn
returns nothing: its snapshot is deleted with the run.

**A remote turn has a limit; a local one does not.** Nobody is sitting at the worker to interrupt a turn that wedged, so
the runtime passes `timeoutMs` to `fleet.exec` and the worker kills the CLI's process group at `agent-runtimes.remoteTurnTimeoutMs`
(default 4 h; per runtime, `remoteTurnTimeoutMs` on the definition) instead of leaving it running until the coordinator's
own `fleet.commandTimeoutMs` (default 2 min) takes the whole command. The run then fails as a timeout, not as a crash:
its reason reads `the external agent on <worker> timed out after <duration>`, its hint names the setting that raises the
limit, and `ExternalProcessResult.timedOutAfterMs` carries the limit that killed it. A timed-out turn applies no edits —
the worker cannot report changes it never got to make — so those edits stay on the worker and are lost.

**A silent remote turn says so.** A turn whose `fleet.exec` stream sends nothing for `agent-runtimes.remoteStallMs`
(default 1 min) posts one `agent.remote-stall` notice to its thread per silence: "No output from <worker> for 1m: its CLI
may be waiting on something, or the link to <worker> stalled. Check the worker with `notre fleet workers`, or stop the
turn." The web, the TUI and `notre threads show` draw the same line. It only reports: the turn keeps running until it
answers, is stopped, or hits `remoteTurnTimeoutMs`.

## Design decisions

1. **One run kind, one activity.** A CLI turn cannot be resumed mid-process, so journaling each message would not make a
   crash safe anyway. The process activity is the unit: committed means its messages and usage were posted. A crash
   between the side effects and the commit can repeat them (runs' at-least-once contract); the next clean turn resumes
   the CLI session when one was stored.
2. **`agent.interrupt` is an `around`, not an `impl`.** A second `impl` of `agent.interrupt` would replace the native
   one for native turns (the operation has no match key). The external runtime only intercepts runs it can see are
   its own `agent.external.<id>`, records the cancel and kills the child; everything else (another runtime's runs, native turns)
   falls through. One run kind per agent is what lets Claude Code and Codex load together: a shared kind would be two
   `runs.body` impls for one key (`ImplConflict`), and one runtime's interrupt would swallow the other's runs.
3. **Cancel applies at a boundary after the process.** `runs.cancel` alone cannot cut an activity in flight. Interrupt
   kills the process group first (Effect's spawner is detached by default on non-Windows), then the run observes the
   cancel at `settle`. Without an interrupt, cancellation lands after the CLI finishes, like a tool call in the native
   loop.
4. **Resume state lives in the thread.** A marker message is durable, greppable and survives a different process; a
   separate session table would need storage and a migration for one string per thread.
5. **Tools are informational.** Re-running a CLI's tool calls as kernel operations would duplicate side effects and
   contradict its own permission model. notrecode shows calls/results for the transcript and moves on.
6. **Usage is measured, cost is a caveat.** Claude reports conversation-level `total_cost_usd`; it is recorded as
   reported. Codex reports tokens only.
7. **The CLI owns its loop and approvals.** The runtime offers it no `approvalMode` and a nominal `maxSteps` (the CLI
   decides when to stop). Its own permission flags are what `args` is for. notrecode's tools reach it through the MCP
   gateway (`agent-runtimes.mcpGateway`, Claude Code and Codex): `notre mcp serve` with the turn's `NOTRE_THREAD_ID`,
   `NOTRE_AGENT_ID` and `NOTRE_RUN_ID`, so each call runs in that thread, for the person whose turn it is, under the thread's own approval mode. In a Codex thread that asks
   (`ask`, `auto-edit`) that one server carries `default_tools_approval_mode: approve`, so NOTREcode's own card asks
   instead of Codex, whose question is a form without fields that nothing can show. Measured with codex 0.179.0 and a scripted model on a scratch home
   (`test/codex-own-server.system.test.ts`); a Codex signed in to an account is _unverified_ (plans/17 RIG3). Codex merges two entries of one name
   field by field, so the entry goes in when the thread opens, under a name no Codex settings use (`notrecode`, else
   `notrecode_2`…; `src/codex-own-server.ts`). Every other MCP server is asked about by Codex as before. A Codex that does
   not know the setting refuses the call, and the thread says to update it. The CLI's shell gets `NOTRE_THREAD_ID`, `NOTRE_AGENT_ID` and `NOTRE_HOME`,
   so a `notre` command there is the agent's, not the person's.
8. **An account switch never loses context, and never asks.** Every account here is the owner's, so a carry moves the
   transcript without a prompt (Claude Code's session file and folder, found by a checked id); a runtime that never
   resumes gets no brief. The brief follows t3code's portable handoff (a budgeted selection and a pointer to the rest)
   and Letta's split of a small always-present block from search tools; DSH and Pi keep context by owning the
   transcript, which a CLI runtime cannot.
9. **Broken Codex state is repaired, not explained.** `codex app-server` exits at initialize when
   `~/.codex/*.sqlite-{shm,wal}` are empty directories; notrecode creates none (it mirrors no Codex home), and
   `packages/agent-runtime-contracts/src/codex-state-store.ts` removes them before a turn or a quota probe.
10. **A model that narrates a context limit is routed away, not patched.** `gpt-6.1-terra` stops long multi-phase
    delegation briefs at a few percent of its 500k window and says its context is used up; the same model through Codex
    CLI reads past 600k without the claim. Keep it for bounded single-purpose turns.
11. **A launched CLI's own shell meets notrecode's shell guards** (`shellHook`, on by default, with `mcpGateway`).
    Claude Code gets a per-launch `--settings` and Codex `-c hooks.PreToolUse` / `hooks.PostToolUse`, both running
    a short `/bin/sh` script that asks `shell.guard`: a command that moves local `main` or runs past its spawn limit
    is denied before it runs, and the Post event gives the slot back (a 15-minute lease frees a lost one). The script
    reads the address, the process id and the password the running serve recorded in the home's `servers/served.json`
    (mode 0600; a new password at each start, which only that process takes, so a program on a dead serve's port learns
    nothing it can use) and POSTs the
    event to the serve's `/agent-runtimes/shell-hook` mount, so every call claims from that serve's one lease map
    (`verification/bench/shell-hook`). A `sh` that is bash (macOS, Arch) opens the connection itself; any other posts
    with `/usr/bin/curl`, or the `curl` on PATH without one. Claude Code starts the script from an argument list, with no
    shell around it. An answer cut short by a restart counts as no answer. A Pre that took a slot (answer 201) leaves a
    marker under `servers/shell-hook/`; a Post with no marker exits without a request. A serve that took the connection is
    waited for, up to `shellHookWaitSeconds` (120), and then the command is refused with the reason: a CLI started beside a
    busy serve makes both slower. Only with no serve on the line (it is gone, refuses the connection or hangs up), or a
    serve too old to record a password, it falls back to `notre agent-runtimes shell-hook`, which boots a kernel of its own
    (about 0.5–2 s, 230 MB): two at a time in the whole home, while the others keep looking for a serve that came back. A
    CLI that fails refuses the command too, and a Post never starts one.
    The account's own settings are never edited for Claude Code. Codex runs a session-flag hook only once its config
    trusts the hook's hash, so before a turn in a Codex home notrecode made a short `codex app-server` lists the hooks
    and records that trust through Codex's own `config/batchWrite` (`src/codex-hook-trust.ts`); a turn whose trust
    cannot be recorded fails with the way out. A home notrecode did not make (an adopted `~/.codex`, an imported one)
    is never written on its own (owner, 2026-12-19): its turns run with the guard off until a person trusts it with
    `notre accounts guard-hook trust <account>` or Shell guard in the account's Settings, which call this plugin's
    `agent.codex.guardHook` seam; revoke removes only notrecode's own entries. Limits: a background Bash call frees its slot when it starts, slots are shared only while `notre serve`
    runs, Codex runs a command when the hook process itself is killed, and a claim a serve grants after the hook gave up
    can hold its slot until the lease ends.
12. **A Claude Code session reaches the gateway without a process of its own** (`mcpGatewayTransport: http`, the
    default since 2026-12-24; `stdio` turns it off). With `stdio` each session keeps a `notre mcp serve` forwarder alive:
    seven warm sessions then take about 1,180 MB in all against about 810 MB, 53 MB more each (three runs per mode,
    [the trial](../../research/blind-council-harness-2026-12-24.md#1-tools-through-the-running-server)). With `http`, `--mcp-config` names the serve's `/mcp` from `servers/served.json`, and a `/bin/sh`
    `headersHelper` sends a password and the forwarder's claim (scope, include, exclude, core) when Claude Code
    connects. A session kept its tools across a full serve stop and start (throwaway home, 2026-12-20). With no serve
    record the turn stays on stdio. Codex and OpenCode stay on stdio.
13. **That session keeps its tools whatever the server does.** Claude Code tries a server four times in about 7 s when it
    starts and never again (measured on 2.1.354, 2026-12-23), so a session born during a restart had no NOTREcode tools
    for its whole life. The turn's keeper therefore serves the address the CLI is given (127.0.0.1, a free port, for as
    long as the keeper lives) and passes each request to the server `servers/served.json` names at that moment
    ([forward-http.ts](../mcp/src/forward-http.ts)). While no server answers, a call waits up to 45 s for the next one
    and then says that it was never sent; a session that starts then gets the last server's tool list. A call whose
    server died while it ran is sent again only when its tool is marked read-only: any other answers that its result is
    lost and that the agent should check first. A waiting call its client cancelled, or whose client went away, is dropped
    and never reaches the next server. Nothing is sent while the recorded server's process does not run.
    The owner token is in none of this: the keeper makes one password per session, hands it to its CLI in
    `NOTRECODE_MCP_PASS` and takes nothing else on that address, and sends the server the password that server recorded,
    once the server has proved that it holds it. A program that takes the port of a killed keeper can read a request and
    answer it falsely, but what it reads opens nothing. A keeper that cannot listen leaves the server's own address in place; that session sends the server's
    password itself, and has to reconnect after a restart.
    Sessions started by an older build keep the server's address until they end.

## Tests

`pnpm exec vitest run plugins/agent-runtimes`

The Codex server test skips hosts without `codex`. Only a live run proves the model reads the handoff.
Sign in with the official CLIs first. The switch check uses both subscriptions and requires a scratch repository.

```sh
# one provider, one turn
NOTRECODE_SMOKE_CLAUDE=1 node plugins/agent-runtimes/test/smoke.ts
# optional: NOTRECODE_SMOKE_WORKSPACE=/path NOTRECODE_CLAUDE_BIN=/path/to/claude

# both providers on one thread: Claude Code, then Codex, then Claude Code
NOTRECODE_SMOKE_SWITCH=1 NOTRECODE_SMOKE_CLAUDE=1 NOTRECODE_SMOKE_CODEX=1 \
  NOTRECODE_SMOKE_WORKSPACE=/path/to/scratch-repo node plugins/agent-runtimes/test/smoke.ts
```

## Open

1. **Same-process interrupt only.** `agent.interrupt` kills the child only when this process owns it. A run resumed or
   driven in another process cancels at the activity boundary (after the CLI finishes). A cross-process kill needs the
   daemon/process-registry from [plans/11-feature-gap.md](../../plans/11-feature-gap.md) G22.
2. **External steering is `next-step` only**, except on a warm Claude Code session and on a local OpenCode turn, whose own
   server runs beside its CLI (`keeper/opencode-bridge.ts`) and takes a message while it runs. `claude -p` reads its prompt (`--input-format stream-json` on stdin, closed
   after the prompt) and `codex exec` its argument once, at spawn, so neither accepts input mid-turn: the next safe point
   is the end of the CLI turn. `agent.steer { mode: 'next-step' }` posts the message and, once the run settles, starts the
   follow-up turn resuming the same CLI session (`delivered: 'next-step'`; an ended run answers `new-run` at once).
   `mode: 'now'` fails `SteerUnsupported` with the way out (`next-step`, or `agent.interrupt` then send). No
   `SteerDelivery` events are published for external runs. Keeping Claude's stdin open for streamed follow-ups is the
   path to `now`. A message sent any other way while a turn is open joins it, up to the moment the run settles. The
   process that ran the turn, whoever started it, then reads what arrived before that moment and was not answered, and
   starts one turn for it (2026-12-24, `test/late-message.system.test.ts`). A turn that failed or was stopped is followed
   only on what arrived before its last answer.
3. **No live `agent.events`.** Deltas are not forwarded; the thread has the committed messages. The CLI's partial output
   before a crash is lost (streamed stdout lines could be forwarded to a live feed).
4. **Resume failure is manual.** If the stored CLI session was deleted/expired, the turn fails with the CLI's stderr;
   there is no automatic fresh-session retry (which could duplicate work). Run the turn again with `freshSession: true`
   (`notre ops run agent.run '{"threadId":"<id>","agent":"claude-code","freshSession":true,"wait":true}'`; without `wait` the one-shot `notre` process ends before the CLI starts): with nothing pending it
   sends the thread's latest message again, and the next turn resumes the session it created.
5. **Remote edits come back as a patch, not a merge.** The worker reports the files it changed (compared with the
   snapshot's manifest), and `fleet.exec` applies them three-way, with the manifest hash as the base: untouched paths are
   written, paths that changed here meanwhile are reported as conflicts and left alone. A merge is deliberately not
   attempted — a conflict names the path and a person decides; the retired remote-edits plan
   holds the contract. The test that proves it is the second case in
   `test/remote.system.test.ts`, and `plugins/fleet/test/apply-edits.test.ts` covers the conflict and the escape.
6. **A remote turn's quota reads are still local.** `accounts.quota` reads through the CLI with its stdin open, which
   `fleet.run` cannot do; a remote account keeps reporting `unknown` until the quota exchange itself runs through
   `fleet.exec`.
7. **Crash window.** A crash after posting messages/usage and before the activity commit repeats them on retry.
8. **No images, attachments or structured output.** Only `Text` parts become the prompt; attachments are ignored.
9. **Codex defaults.** `codex exec --skip-git-repo-check` in a read-only sandbox, or `--sandbox workspace-write --add-dir
   <store>` under `auto-edit` (the store a jj secondary workspace or a git worktree keeps outside the checkout, so the
   turn can take the lock that commits it), or `--dangerously-bypass-approvals-and-sandbox` on a full-access thread,
   resuming with `exec resume`; a different sandbox/trust profile is passed through `args`. Project trust is whatever
   `codex` has on this machine. A thread that only reads runs in Codex's read-only sandbox with approvals off, and NOTREcode's
   hook refuses MCP tools that write; while Codex does not trust that hook the turn is refused. A held full-access thread
   searches the web live, whatever the person's own `web_search` says.
10. **Claude permissions.** A full-access thread runs `bypassPermissions`; any other thread runs the mode that asks
    (`default`, or `acceptEdits` under `auto-edit`) and answers each ask on the run's approval card. Without the approvals
    plugin nothing can answer, so the turn runs `dontAsk` and a call that would prompt is refused.
    A thread that only reads (`approvals.onlyReads`) keeps these modes, so its cached context stays valid, and is held by
    hooks that refuse every tool not known to read and by a sandboxed shell. A `claude` started before the switch is
    replaced on the next turn; while a command it started still runs, the turn is refused and says so.
    A thread in plan mode (`agent-loop.mode`) is held the same way, on Claude and Codex. Its turn is told to answer with a plan,
    and can still ask the person and write its todos. A CLI that cannot be held (Copilot, Vibe, pi, opencode, any CLI on another machine) does not start, and the thread says why.
    The same holds, on Claude and Codex, for a thread below one that only reads (a subagent, at any depth). A turn already
    running when the switch is made keeps the CLI's own tools (its edits and its shell) until it ends: only NOTREcode's own
    tools refuse at once. `agent.onlyReads` lists such a turn (its journal says how its CLI started), and so does a
    background command while its Claude Code session reports it; the thread's page shows them and lets a person stop the
    turns. Not listed: a background command of Codex, and one that outlived its CLI.
11. **One CLI process per turn.** No streaming input for follow-ups inside a running turn, no parallel external turns on
    the same thread, and the per-thread lock is process-local.
12. **Cost precision.** Claude's cost is the conversation total the CLI reports (not just this turn) and Codex's is 0;
    a CLI that reports no usage produces no `usage.record` and no estimate.
13. **A remote run directory is trusted by flag, not by the CLI's own list.** `trustWorkspace` covers the protocols that
    read project instructions only in a trusted folder (Vibe's `--trust`); a CLI that keeps its trust elsewhere still
    ignores them on a worker, and `remoteSetup` installs only the command it is given — nothing is inferred from
    `package.json`.
14. **Command Code's headless contract is not versioned.** The result-line shape is documented but not blessed
    ([#879](https://github.com/CommandCodeAI/command-code/issues/879), open), its `usage` field names are not documented
    at all, and no live turn was run from this repository: the first turn on a real account is the proof. A release that
    moves the result line fails the turn typed (missing terminal line) rather than posting a wrong answer.
15. **Account refusals are recognized by text.** A CLI wording a quota or sign-in refusal differently fails the turn
    instead of moving to the next account; a refusal after the CLI already posted output is not retried in the same turn, but in a follow-up.
