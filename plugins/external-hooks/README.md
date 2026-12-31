# @notrecode/external-hooks

Claude Code and Codex hooks run unmodified in NOTREcode (plan 01 §External hooks, `DECIDED` 2026-11-23). Each `hooks.json` handler becomes a typed contribution, so it gets ordering, conflict errors and `operations.explain` like any plugin; its command receives the same stdin JSON as in Claude Code and answers with the same exit codes and JSON.

Recorded CLI sessions: [`hooks-list-pending.txt`](../../plugins/external-hooks/artifacts/hooks-list-pending.txt), [`hooks-approve.txt`](../../plugins/external-hooks/artifacts/hooks-approve.txt), [`hooks-blocked.txt`](../../plugins/external-hooks/artifacts/hooks-blocked.txt).

```console
$ notre hooks list
h-08601cfa  pending     PreToolUse Bash → shell.run (admit+prepare)
    /bin/sh <project>/guard.sh
    from <project>/.claude/settings.json
    runs a command: a person approves it with notre hooks approve h-08601cfa
$ notre hooks approve h-08601cfa --yes
$ notre ops run shell.run '{"command":"echo DROP TABLE users"}'
error: shell.run was refused by external-hooks/h-08601cfa-pre: DROP statements are blocked by the team hook
```

## Events

| Claude Code event  | Contribution                                                                                                                | Contract kept                                                                                                                                                                                                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PreToolUse`       | `admit` (`<id>-pre`) + `prepare` (`<id>-rewrite`, band `policy`)                                                            | exit 2 → `Deny` (stderr is the reason); JSON `permissionDecision: deny / ask / allow`, legacy `decision: block`, `continue: false`; `updatedInput` rewrites the call (the hook runs once)                                                                                                   |
| `PostToolUse`      | `finalize` (`<id>-post`, outermost; waits) or `observe` when `async: true`                                                  | stdin carries `tool_response` (the operation's encoded output); the result is never changed; exit 2 / `decision: block` and `additionalContext` reach the model in the agent's tool result (`ToolFeedback`) and `hooks.history`                                                             |
| `UserPromptSubmit` | `prepare` on `messages.send` from a person                                                                                  | exit 2 refuses the message; stdout or `additionalContext` is appended as a text part                                                                                                                                                                                                        |
| `SessionStart`     | `observe` on `threads.create`                                                                                               | `source: "startup"`, `session_id` is the new thread                                                                                                                                                                                                                                         |
| `Stop`             | `finalize` on `agent.stopCheck` (`<id>-stop`)                                                                               | asked when a main agent turn is about to stop (a thread whose nearest parent edge is not `delegation`); exit 2 / `decision: block` keeps it going with the reason as the next input (`stop_hook_active` set after the first; the agent loop's `maxStopContinues`, default 3, bounds it)     |
| `SubagentStop`     | `finalize` on `agent.stopCheck` (`<id>-subagent-stop`)                                                                      | asked when a delegated child’s turn is about to stop (`threads.ancestry`: nearest parent edge `delegation`); same block semantics as `Stop`; stdin has `agent_id` (the child thread), `agent_type` (the agent profile) and `agent_transcript_path: ""`; matcher matches `agent_type`        |
| `PreCompact`       | `around` on `context.compact` (`<id>-precompact`)                                                                           | runs before the compaction; stdin has `trigger: "manual"` with `force`, else `"auto"`, and `custom_instructions: null`; matcher matches the trigger; exit 2 / `decision: block` / `continue: false` skips the compaction and answers `compacted: false` with the hook’s reason as `refusal` |
| `SessionEnd`       | `observe` on `threads.archive` (`<id>-end`)                                                                                 | `reason: "other"`, `session_id` is the archived thread; it cannot block the archive                                                                                                                                                                                                         |
| `PostCompact`      | `observe` on `context.compact` (`<id>-compacted`)                                                                           | only when the compaction changed something (`compacted: true`); `trigger` is `manual` with `force`, else `auto`, and `session_id` is the compacted thread                                                                                                                                   |
| `Notification`     | `observe` on an approval wait (`runs.asked` or a run operation ending in `waitingApproval`) and on `questions.ask` starting | an approval wait sends `notification_type: "permission_prompt"` with `message` the wait’s reason; a question wait sends `"idle_prompt"` with the question text; the matcher is a regular expression over `notification_type`; the exit code is recorded only                                |

Others (`PermissionRequest`, `SubagentStart` and the rest of Claude Code’s events with no NOTREcode seam) are listed as `unsupported` with the reason and the NOTREcode way to do it. Only `command` handlers run: HTTP, MCP-tool, prompt and agent handlers stay listed as `unsupported`, saying which type they are.

A call that is only set up to run later (a trigger's command) is judged by the same `PreToolUse` hook when it is armed; one the hook would rewrite is refused with the call it wants.

**Matchers** are Claude Code's: a regular expression over the tool name, `*` or empty for every tool. Tool names map to operations through `toolEquivalents` (`Bash` → `shell.run`, `Read` → `fs.read`, `Write` → `fs.write`, `Edit`/`MultiEdit` → `fs.edit`, `Glob`/`LS` → `fs.glob`, `Grep` → `fs.grep`, `WebFetch` → `web.fetch`, `WebSearch` → `web.search`, `TodoWrite` → `todos.write`, `AskUserQuestion` → `questions.ask`, `mcp__<server>__<tool>` → `mcp.<server>.<tool>`); a notrecode operation id also matches itself. `*` selects tool operations only. `Notification` matchers match `notification_type`, `SubagentStop` matches `agent_type`, and `PreCompact` matches the trigger (`manual`/`auto`). Hooks see the Claude Code tool name and input fields (`command`, `file_path`, `content`, `old_string`/`new_string`), and `updatedInput` maps back.

**stdin**: `session_id` (the thread, else the correlation id), `transcript_path: ""`, `cwd` (the project), `hook_event_name`, `permission_mode: "default"`, `agent_type` (the calling agent), `tool_name`, `tool_input`, `tool_response`, `tool_use_id` (the correlation id). `PreCompact` adds `trigger` and `custom_instructions`; `Notification` adds `notification_type`, `title` and `message`; `SubagentStop` adds `agent_id`, `agent_type` and `agent_transcript_path`. The command runs as `/bin/sh -c` in the project with `CLAUDE_PROJECT_DIR` and `NOTRECODE_HOOK=1`, killed after its `timeout` (default 60 s). A hook that fails to start, times out or exits with another code does not block (Claude Code's non-blocking error); `hooks.history` and a warning say so. A `PreToolUse` or `UserPromptSubmit` handler (or an `external-hooks/command` block) with `"onFailure": "block"` fails closed instead (Codex 0.173): the call is refused with a reason that names the hook, its source, the failure and the way out (fix the command, set `onFailure` to `continue`, or `notre hooks revoke <id>`); `hooks.list` shows each handler's `onFailure`.

## Sources and approval

| Source                                                                  | Read when                           | Runs                                 |
| ----------------------------------------------------------------------- | ----------------------------------- | ------------------------------------ |
| `<home>/hooks.json`                                                     | `sources` has `notrecode` (default) | at once: the installation's own file |
| `<home>/hooks/*.json`, `plugins.builtin.external-hooks.config.hooks`    | `notrecode`; the setting always     | after `notre hooks approve <id>`     |
| `<project>/.notrecode/hooks.json`                                       | `notrecode`, project trusted        | after approval                       |
| `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json` when set) | `claude`                            | after approval, never at once        |
| `<project>/.claude/settings.json`, `.claude/settings.local.json`        | `claude`, project trusted           | after approval                       |
| `<project>/.codex/hooks.json`                                           | `codex`, project trusted            | after approval                       |

`~/.claude/settings.json` is Claude Code's only user-level settings file: `settings.local.json` exists only at project level (`.claude/settings.local.json`), so no user-level `settings.local.json` is read. The user file is not project trust-gated, but every hook it declares still waits for a person's approval, as every hook outside `<home>/hooks.json` does. A project whose `.claude/settings*.json` or `.codex/hooks.json` declares hooks needs project trust (`trust.status` lists them under `loads.hooks` and pins them in the fingerprint, so an edited hook asks again), on top of each hook's approval. An id is a hash of the source, event, matcher, command and timeout, so an approval (SQLite `external_hook_approvals`) survives restarts and an edited command needs approving again. `hooks.approve` is `Deny` for anyone but a person; `hooks.revoke` stops a hook at once (one refresh).

By default hooks attach to **agents'** calls only (`match.participant: agent`), as Claude Code runs them on the model's tool calls; `participants: "all"` makes a person's `notre ops run` a tool call too (the recorded session uses it).

## Operations

`hooks.list { status? }` (query), `hooks.approve { ids, confirm: true }`, `hooks.revoke { ids }`, `hooks.history { limit? }` (query; the last 200 runs in this process). All exposed: agent tool, MCP tool, `notre hooks <verb>`, palette.

## Settings (`plugins.builtin.external-hooks.config`)

`sources` (`notrecode` / `claude` / `codex`, default `["notrecode"]`; `claude` reads `~/.claude/settings.json` and a trusted project’s `.claude/settings*.json`), `participants` (`agents` / `all`), `timeoutSeconds` (default 60), `hooks` (inline handlers in Claude Code's `hooks` shape). Off by default (each handler spawns a process per matching call); setting `sources` or `hooks`, or `notre plugins enable external-hooks`, turns it on.

## Packs

The Claude Code import (`plugins/plugin-manager/src/claude-code.ts`) keeps `Stop` and named `PostToolUse` hooks as disabled triggers, and sends the hooks a trigger cannot replace (`PreToolUse`, `UserPromptSubmit`, `SessionStart`, `PostToolUse` on every tool or a pattern) to this plugin as its `hooks` setting, so they run unmodified once a person approves each. `packs.remove` restores the setting.

## Compositions

`commandHookBlock({ cwd })` is the `external-hooks/command` building block: a composition wires one command to one operation and phase (`use: [{ block: external-hooks/command, operation: shell.run, phase: admit, with: { command } }]`). The composition is the approval: a person's `operations.configure`, an approved proposal or a trusted file.

## Design decisions

1. **Port the contract, build the runner.** The stdin fields, exit codes, JSON output and matcher semantics follow Claude Code's documented hook contract (`~/.references/claude-code/mods/types/claude-code.d.ts`, `PreToolUseHookInput`, `PostToolUseHookInput`); Codex's review-before-run flow (`codex-rs/tui/src/startup_hooks_review.rs`: new hooks need review, trust is per hook) is the approval model. The runner is effect/process.
2. **Admit decides, prepare rewrites.** An `admit` cannot change input and a `prepare` cannot ask, so a `PreToolUse` hook is both: the guard runs the command and caches an `updatedInput` keyed by hook, correlation id and input; the prepare applies it and marks the rewritten input admitted, so the kernel's re-admit after prepare does not run the command twice.
3. **PostToolUse waits.** It is a `finalize`, as Claude Code waits for it; `async: true` makes it an observer.
4. **Approval per handler.** A hook runs a shell command on every matching call; only the installation's own `hooks.json` is trusted implicitly.

## Tests

`pnpm exec vitest run plugins/external-hooks`

## Open

1. **HTTP, MCP-tool, prompt and agent handlers** (plan 01 mentions HTTP and MCP) are not run; only `command`.
2. **History is per process** (`notre hooks history` in a one-shot command shows that command's runs).
