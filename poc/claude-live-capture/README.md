# Claude live-capture (S0 of plans/work/claude-runtime.md)

Records the real `claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages`
against a loopback Anthropic Messages API whose answers are scripted and held on events, so every race is reproducible.
It writes NDJSON: each stdin and stdout line, every model request the CLI made, and notes such as gate releases. The
sanitized captures are the fixtures in `plugins/agent-runtimes/test/fixtures/claude-live/`. Their invariants are tested
by `plugins/agent-runtimes/test/claude-live-captures.test.ts`, and `fake-claude.mjs` replays them.

## Use

```sh
# loopback: a scratch CLAUDE_CONFIG_DIR and a fake API key, no subscription spent
CLAUDE_BIN=$(readlink -f "$(command -v claude)") node poc/claude-live-capture/capture.mjs <scenario> <outDir>
# one real run: the profile in CLAUDE_CONFIG_DIR pays (real-background-agent, real-nested-agent)
CLAUDE_CONFIG_DIR=<profile> node poc/claude-live-capture/capture.mjs real-background-agent <outDir> --real
# fixture: paths, thinking signatures, account MCP tools, skills and quota details removed
node poc/claude-live-capture/capture.mjs --sanitize <raw.ndjson> <fixture.ndjson> '{"claude":"2.1.332","host":"…","model":"…","recorded":"YYYY-MM-DD"}'
```

Scenarios: `two-turns`, `priority-{next,later,now}-during-running-tool`, `priority-{next,later,now}-during-final-request`,
`priority-now-during-sleep`, `interrupt-held-permission`, `interrupt-running-tool`, `interrupt-running-tool-now`,
`interrupt-with-queued-later`, `interrupt-with-two-next`, `interrupt-with-second-{first,same-uuid}`, `interrupt-after-second-now`,
`resume-same-uuid`, `background-agent-late`, `background-agent-stdin-closed`, `nested-agent`, `real-background-agent`,
`real-nested-agent`, `interrupt-beside-background-commands`, `interrupt-step-ignores-signals`, `stop-one-task`. The files of the last three end in the
CLI's version (`-2.1.354`): record a newer claude under its own version and point the tests at it, so a CLI that behaves
differently shows as a red test.

## What it proved (2026-12-11)

Loopback captures used `claude-code-2.1.332` (Nix store build) on cachyos, linux-x64. The one subscription run used
`2.1.314` on the Apple M4 with the `claude-r` profile and `--model haiku`: the M4 has no 2.1.332, so the real capture
is one patch line older.

1. Every stdin message with a `uuid` gets `command_lifecycle` `queued` → `started` → `completed` | `cancelled`, plus a
   `user` echo with `isReplay: true`. Each `result` lists the `user_message_uuids` it answered.
2. `priority: "next"` written while a tool runs is read at the next tool barrier, inside the running turn. One
   result lists both uuids, and the model sees it with a note saying it arrived mid-turn. With no barrier left (the
   final model request already in flight) it becomes the next turn.
3. `priority: "later"` always waits for the turn and runs as its own turn.
4. `priority: "now"` does **not** stop a running tool. It waits the tool out (a 30 s sleep), ends that turn with
   `result.subtype: "success"`, `stop_reason: "tool_use"` and lifecycle `cancelled`, then runs the steer as a new turn
   that sees the tool result.
5. `control_request {subtype:"interrupt"}` stops a running tool or a held permission ask at once. The ask gets a
   `control_cancel_request`. The ack is `control_response` with `still_queued: [<uuids>]`, the result is
   `error_during_execution`, the process stays, and the queued messages then run.
6. A uuid the session already answered, sent again after `--resume`, is echoed and marked `completed` without a model
   call or a result: the CLI deduplicates by uuid across processes.
7. A background `Agent` whose subagent ends after the launching turn's result yields `task_notification`, then a wake
   turn whose `result` has no `user_message_uuids`. Proven on loopback and on the real subscription; the subagent's own
   Bash task is reported with `owned_by_subagent: true`.
8. With stdin closed right after the result, the CLI waits for its background agent, runs the wake turn, then exits 0.
9. `real-warm-steer` (2026-12-12, cachyos, 2.1.332, Claude Work, haiku) was not made by this tool: it is the stdin and
   stdout of the warm `claude` a `notre serve` on a scratch home ran with `agent-runtimes.claudeSessions` on, recorded by a
   tee in front of the binary. Three turns ran on one process; `notre threads steer` during a real `sleep 20` Bash call
   went out as `priority: "next"` and the turn's one result listed both uuids; the idle keeper closed its stdin after
   `claudeIdleMs` (30 s) and the CLI exited 0.

10. `nested-agent` (2026-12-12, loopback, `2.1.314` on the Apple M4, `--forward-subagent-text`,
    `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=2`): the outer subagent's inner `Agent` call is a line keyed by the outer call;
    the inner subagent's kickoff prompt, steps and answer are lines keyed by the inner call. `task_started` carries
    `spawn_depth` (1, 2) and, for the inner one, `parent_task_id` = the outer task. The top-level `Agent` call, asked
    without `run_in_background`, still started backgrounded (`is_backgrounded: true`, an "Async agent launched" result
    and a wake turn); the inner one ran in the foreground. The outer subagent's own kickoff prompt is not forwarded.

11. `real-nested-agent` (2026-12-12, `2.1.314` on the Apple M4, Claude Work, haiku): the same shape on the real
    subscription, with the outer `Agent` in the foreground this time (`is_backgrounded: false` at depth 1 and 2) and no
    wake turn; the inner subagent's `Bash` call, result and answer arrive keyed by the inner call, then the outer
    answers `inner`, then the turn's own answer.

12. `interrupt-with-second-first`, `interrupt-with-second-same-uuid`, `interrupt-running-tool-now` (2026-12-23, loopback,
    `2.1.332` and `2.1.346`): after a bare interrupt the CLI starts the message it has held longest, not the one a person
    pressed. `cancel_async_message` withdraws a held message and is acknowledged; the interrupt, then the same text as
    `priority: "now"` under a **new** uuid, starts it first: 111 ms (2.1.332) and 77 ms (2.1.346) from the press. Written
    again under its **own** uuid it is dropped without a word. A `now` line right behind an interrupt starts about 50 ms
    later. Written before the interrupt, a `now` line lets the running tool finish.

13. `interrupt-beside-background-commands`, `interrupt-step-ignores-signals` (2026-12-24, loopback, `2.1.354` on macOS and
    Linux, the macOS runs kept): an interrupt ends the running step's command and nothing else. Two background commands,
    one from an earlier turn and one from the same turn, and the CLI all live on, and the next message is answered. The
    turn's result comes 5 to 53 ms after the interrupt, even when the step ignores SIGINT, SIGTERM and SIGHUP; the CLI
    ends such a command itself about 1.5 s after the interrupt. Each command is its own process group with the CLI as
    parent. What the interrupted step printed is not handed over: its result only says the use was rejected. A SIGTERM to
    the CLI ends the background commands too, with a `task_notification` `stopped` for each.
14. `stop-one-task` (2026-12-25, loopback, `2.1.354` on macOS and Linux, the macOS run kept): the `stop_task` control
    request with a `task_id` ends that one background command and nothing else, while a turn runs and between turns. The
    CLI prints the task's end (`task_updated` with `killed`, `task_notification` with `stopped` and the `tool_use_id` of
    the call that started it) before its `control_response`, within 5 ms. The answer alone proves nothing: a task that
    already ended and a task that never existed get the same `success`, without an end line. A stop between turns starts
    no turn; the next message tells the model that the command was stopped by the user.

## Limitations

1. One CLI version per capture. Re-record on a CLI upgrade and keep the invariants test green.
2. Loopback model calls are scripted. Model behaviour, rate limits and quota windows are not represented, except in
   the one real capture.
3. The harness lives in `poc/` because it needs `node:http` and `node:child_process` (allowlisted in
   `tooling/tree-rules/node-adapters.ts`). It is evidence tooling, not product code.
