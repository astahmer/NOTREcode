# Subagents for every runtime, nested

VISION 33 (◐). Claude Code subagents already show live steps under their turn (`2a324037`, `410bffda`, `015725f9`,
`8617392a`, `e50d2e52`). Still missing: a notrecode delegation's own delegations folded under it. Planned 2026-12-12 on `main@origin` `ca414a3b`, read-only.

**Resume here:** R1 recorded (`fixtures/claude-live/nested-agent.ndjson`, 2026-12-12; also shows `task_started.spawn_depth`/`parent_task_id` and a top-level `Agent` started backgrounded unasked). S1 built: `Started{name,task,model}`, `Ended`, `TurnChild.parent`/`depth`, and a new `Backgrounded` activity (lead 2026-12-12) for a subagent's own background command, which Claude also reported as `Started`. S2 built: Claude posts `Started` at every `Agent`/`Task` call (nested too) and passes `--forward-subagent-text`; the reader keeps only calls with a `Started` (no tool-name fallback). R2 recorded (`real-nested-agent.ndjson`, haiku on Claude Work, 2026-12-12): the outer ran in the foreground this time, and every `Agent` result came wrapped in a hand-back frame for the model, which the Claude adapter now strips to the report. S5 built (nested rows fold under their parent as GitHub's sub-issues: count beside the name, children right under it with their rule at their indent, then its detail on one guide; council Opus 8) and S6 built (`turn-subagents-claude.system.test.ts` replays R2 through `fake-claude.mjs`, held on the inner Bash call). R3 recorded on cachyos with gpt-6.3-astra low (2026-12-12). S3 built: the session reader routes known child items under their spawn, including nested activity. R4 recorded on cachyos with OpenCode 2.4.2 (2026-12-12). S4 built: `Started.outlivesTurn` defaults to the existing wake behavior; false marks a background launch that settles with the turn. S7 built (2026-12-12): `delegation.turnChildren` takes `expand` (the rows a view opened) and answers each one's own delegations under it, one level in and recursively, after the same `threads.get` check on that child's thread. Next: none (S4 and S7 built).

## 1. What each CLI exposes (measured)

| CLI (version here) | Start of a subagent | Its own steps on our stream | Its end | Nesting |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.314 | `Agent` (older `Task`) `tool_use`; `system task_started` `task_type: local_agent`, `is_backgrounded` | every line with `parent_tool_use_id` = the `Agent` call (fixture `real-background-agent.ndjson`) | the call's `tool_result`, or `task_notification` for a background one | depth 3 by default since 2.1.219; depth ≥ 2 lines only with `--forward-subagent-text`, keyed by the inner `Agent` id |
| Codex 0.177.1 app-server | R3: `subAgentActivity started` with `agentThreadId`, `agentPath`, `model`, no prompt; schema also allows `collabAgentToolCall spawnAgent` with `receiverThreadIds[0]`, `prompt`, `model` | child's own `item/*` on the same connection | R3: child `agentMessage`, `subAgentActivity completed`, `wait` with empty `agentsStates`; schema also allows `agentsStates[thread] = {status, message}` | `SessionSource.subAgent.thread_spawn.depth`, `agent_path`; `Thread.parentThreadId` |
| Codex exec `--json` | item `collab_tool_call` (string in the 0.177.1 binary; shape ⚠ unrecorded) | ⚠ | ⚠ | ⚠ |
| OpenCode 2.4.2 | tool `subagent` (older `task`) `{agent, description, prompt, model?, sessionID?}` → `{sessionID, status: "running"}`, always background | none: `run --format json` drops other sessions' events | R4: the wake goes to the model, not stdout; only the parent's next text prints | `experimental.subagent_depth`, default 1 |

Sources:

1. Claude: `~/.references/claude-code@1546571` `CHANGELOG.md:7711` (nested forwarding needs `--forward-subagent-text`),
   `:7729` (depth 3 default, `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`), `:7943` (the flag); our args
   `plugins/agent-runtimes/src/protocols.ts:495-499` do not pass it.
2. Codex: `codex app-server generate-ts` from the installed 0.177.1: `v2/ThreadItem.ts` (`collabAgentToolCall`,
   `subAgentActivity`), `v2/CollabAgentTool.ts`, `v2/CollabAgentStatus.ts`, `v2/Thread.ts:24-26` (`parentThreadId`),
   `SubAgentSource.ts`, `v2/ItemCompletedNotification.ts` (every item notification carries `threadId`). Codex's TUI
   reads the same items: `~/.references/codex@a4f5ee36` `codex-rs/tui/src/app.rs:363-420`,
   `codex-rs/tui/src/multi_agents.rs:208-290`.
3. OpenCode: `~/.references/opencode@8fbc3def1` `packages/core/src/tool/plugin/subagent.ts:17-57`,
   `packages/core/src/session/subagent-depth.ts:14`, `packages/cli/src/run/noninteractive.ts:173` (other sessions
   skipped), `:184-209` (waits for the prompt's jobs), `:367-369` (every line stamped with the parent `sessionID`).

Defects found while planning (each gets its failing test in the slice that fixes it):

1. Claude nested: a depth-2 subagent's lines become `agent.subagent` parts keyed by the inner `Agent` id, but
   `cliTurnChildren` only takes the turn's own calls (`plugins/delegation/src/turn-children.ts:214`), so they are
   orphaned and the inner `Agent` reads as a plain tool step of the outer row.
2. Codex app-server: `CodexItem` (`protocol-codex-app-server.ts:70-105`) drops both collab items, and
   `notificationEvents` (`:235-272`) never compares `params.threadId` with the session's: a child thread's item would
   post as the parent's own row (the bug `410bffda` fixed for Claude).
3. OpenCode: `protocol-opencode.ts` reads `subagent` as a generic tool row; it says "completed" at launch.

## 2. The generic model (what stays in delegation, what each runtime emits)

Reference: DSH/dshfiles. The per-turn list is `@dshfiles/chat`'s run fold (already ported); nesting follows
`@dshfiles/thread-sidebar` `subagent-provenance/SubagentHeaderLineage.tsx:330-402`: a chevron per row that has
children, folded by default, children loaded on open and drawn one `level` deeper, plus a descendant count. Claude
Code folds a nested agent inside its parent's transcript the same way.

1. **Runtime adapters own "which call is a subagent".** Each protocol emits `Subagent{parent, Started{…}}` when one
   starts, with what the row needs. `delegation` stops hard-coding `Agent`/`Task` (golden rule 16):
   `Started: { background, name: NullOr, task: NullOr, model: NullOr }` and a new
   `Ended: { state: 'finished' | 'failed' | 'cancelled', text: NullOr }` for runtimes whose start call is not its end
   (Codex, OpenCode). A child's answer is `Ended` if present, else the start call's result (Claude).
2. **Nesting is flat data.** `TurnChild` gains `parent: NullOr(String)` (the `id` of the row that started it, null =
   the turn) and `depth: Int` (0 = the turn's own). `cliTurnChildren` treats a `Started` posted under another
   subagent's `parent` as that subagent's child. Rows come parents first; depth is capped at 3 (Claude's default
   ceiling), deeper rows draw at 3.
3. **Counts.** The header counts depth 0 only ("3 subagents · 1 failed"). A row with children says
   "· 2 subagents" after its outcome; a nested failure marks its ancestors' chevron in the danger tone, never
   their state. `delegation.running` (thread list) stays depth 0: unchanged.
4. **notrecode delegations** nest through their child thread's own turn: the opened row lists that thread run's
   children with the same reader (`turnChildren` on the child's thread and run), read on open only.
5. **What each adapter must emit:**
   1. Claude (`protocols.ts`): `Started` at every `Agent`/`Task` `tool_use` (background false, name = `description`,
      task = `prompt`, model = `model`), `task_started` keeps setting `background: true`; pass
      `--forward-subagent-text` so depth ≥ 2 lines arrive.
   2. Codex app-server: `spawnAgent` → `Started` keyed by the item id, remembering `receiverThreadIds[0]` → item id;
      `subAgentActivity completed/interrupted` or an `agentsStates` entry in a terminal status → `Ended`; a
      notification whose `threadId` is a known child → its item as that child's `Subagent` activity, never the
      agent's own row. `wait`, `sendInput`, `closeAgent` stay ordinary tool rows.
   3. OpenCode: `tool_use` with tool `subagent` or `task` → `Started` keyed by the part `id`, child session id from
      the output; R4 has no wake on stdout, so no `Ended`. DECIDED: use `state.metadata.metadata.sessionID` on the call, never as the parent session. Follow-up: `opencode session export --standalone --sanitize <sessionID>` on R4's child returned a message with `finish: stop` and `time.completed`; reading a child's steps and verdict on demand remains deferred (plans/31).

## 3. Recordings first (lead-run; executors only read them)

| # | What | How | Cost |
| --- | --- | --- | --- |
| R1 ✓ | Claude loopback, nested | new scenario `nested-agent` in `poc/claude-live-capture/capture.mjs`: the scripted API answers the main turn with an `Agent` call, the subagent's request with an inner `Agent` call, the inner one with `echo inner`; run with `--forward-subagent-text` and `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=2`; scratch `CLAUDE_CONFIG_DIR` and fake key (README "Use") | none |
| R2 ✓ | Claude real turn, nested | `CLAUDE_CONFIG_DIR=<profile> node poc/claude-live-capture/capture.mjs real-nested-agent <out> --real` (`--model haiku`, `bypassPermissions`, cwd a `mktemp -d`, the two env/flags above); prompt: "Use the Agent tool once (description outer, model haiku); tell it to use the Agent tool once (description inner) to run `echo inner`; answer with inner's output only." Sanitize with `--sanitize` into `fixtures/claude-live/real-nested-agent.ndjson` | a few haiku calls |
| R3 ✓ | Codex app-server spawn | `notre accounts adopt --kinds codex` in a scratch home, `codex app-server` in a scratch cwd with the adapter's handshake, read-only sandbox, ids aliased and only relevant notification fields retained, `-c model_reasoning_effort=low`, prompt "spawn one agent that runs `echo child`, wait for it, answer with its output"; fixture `fixtures/codex-app-server/real-spawn.ndjson`. Two runs agreed: child items on our connection | two small turns |
| R4 ✓ | OpenCode subagent | `notre accounts adopt --kinds opencode` in a scratch home, `opencode run --standalone --format json --model opencode/deepseek-v4.1-flash-free` in a scratch cwd, ids aliased, prompt "start one subagent (description child) that answers 'child'; reply with its answer"; fixture `fixtures/opencode/real-subagent.ndjson` | free tier |

Record R1 before S1, R2–R4 before S2–S4. A recording that disagrees with §1 is fixed in §1 first.

## 4. Slices (failing-first; files disjoint after S1)

Executor brief: `.agents/skills/plan-and-delegate/references/executor-brief.md`. Single files only
(`pnpm exec vitest run <path>`), `node --run typecheck`, each revision ends `Changelog: …`.

**S1 — generic contract and reader** ✓ (first, alone). Files: `packages/agent-runtime-contracts/src/contracts.ts`
(`SubagentActivity`: `Started` fields, `Ended`), `plugins/delegation/src/contracts.ts` (`TurnChild.parent`, `depth`),
`plugins/delegation/src/turn-children.ts`, `plugins/delegation/test/turn-children.test.ts`, regenerated
`packages/sdk/src/generated/operations.ts`.

1. Tests first, each red on main: (a) a call with no known tool name but a `Started{name:'scan'}` part is a row named
   `scan`; (b) `Ended{state:'failed', text:'boom'}` makes it `failed` with "Failed · boom" even though its start call
   answered; (c) a `Started` whose `parent` is another row's activity `ToolCall` id gives a row with
   `parent = outer id`, `depth 1`, listed right after its parent; (d) depth 4 draws as 3.
2. Replace `subagentTools` with "a call that has a `Started` part, or an `Agent`/`Task` call" until S2 lands, then
   S2 deletes the name set.
3. Done: `pnpm exec vitest run plugins/delegation/test/turn-children.test.ts` green; the old cases unchanged.

**S2 — Claude nested** ✓ (after S1, R1, R2; built on R1 alone, R2 still to record). Files: `plugins/agent-runtimes/src/protocols.ts`,
`plugins/agent-runtimes/test/protocols.test.ts`, `plugins/agent-runtimes/test/claude-live-captures.test.ts`.

1. Red: R1's capture through `claudeCodeProtocol.parseLine` yields a `Started` for the outer and for the inner
   `Agent` (inner keyed under the outer); the args contain `--forward-subagent-text`.
2. Emit `Started` at each `Agent`/`Task` `tool_use` (top level and inside a subagent); delete S1's name fallback in
   `turn-children.ts` in a second revision with its own test.

**S3 — Codex app-server** ✓ (after S1, R3). Files: `plugins/agent-runtimes/src/protocol-codex-app-server.ts`,
`plugins/agent-runtimes/test/codex-app-server.test.ts`, `fixtures/codex-app-server/fake-app-server.mjs`.

1. Red: the fake server replays R3; the turn posts one `Started` (name from `prompt`'s first line, `model`), the
   child's `commandExecution` as that child's `ToolCall`/`ToolResult`, an `Ended{finished, text:'child'}`, and no
   agent row for the child's command; `Session` keeps the parent thread id.
2. Track the session's thread id and the child map inside the reader (the `messages` loop near `:413`), not in
   `notificationEvents`, which stays a pure line decoder.
3. Codex exec `collab_tool_call`: deferred (plans/31) until an exec recording exists; exec is not the ask-mode path.

**S4 — OpenCode** ✓ (after S1, R4). Files: `plugins/agent-runtimes/src/protocol-opencode.ts`,
`plugins/agent-runtimes/test/protocols-opencode.test.ts`, `fixtures/opencode/real-subagent.ndjson`, the generic activity contract and delegation reader.

1. Red: R4's lines give one `Started` (name = `description`, task = `prompt`, `background: true`) and no generic
   "completed" row for the launch; `Ended` only if R4 shows the wake on stdout, else the row stays running while the
   turn runs and reads "Ran in the background" after (state `finished`, no answer), worded in S1's reader.

**S5 — nested rows in the web** ✓ (after S1; parallel with S2–S4). Files:
`plugins/delegation/src/ui/turn-subagents.ts`, `plugins/delegation/test/turn-subagents.effect.test.ts`.

1. Red: a model with a depth-1 child under row A renders A with "· 1 subagent" and a chevron; opening A shows the
   child indented one level (`data-depth="1"`), folded rows hide it; the header still counts depth 0 only; a failed
   nested child gives A's chevron `data-tone="danger"` and leaves A's own state alone.
2. Indent with the space token one step per level, no nested borders (one container level, AGENTS.md rule 9).
3. UX review: Claude review with desktop and phone screenshots (plan-and-delegate §2.4), `replicate-best` beside
   SubagentHeaderLineage and Claude Code's agent fold before landing.

**S6 — the web proof from a recorded Claude turn** ✓ (after S2, S5). Files: new
`plugins/delegation/test/turn-subagents-claude.system.test.ts`, new `plugins/delegation/artifacts/turn-subagents/claude-nested-*.png`.

1. Boot as `plugins/agent-runtimes/test/claude-live-fake.system.test.ts` does, with `fake-claude-warm.mjs` replaying
   R2; drive one thread turn; assert the outer row, its live step, the nested inner row once opened, and the answer.
2. Desktop 1280 and phone 390 captures under `NOTRECODE_SCREENSHOTS=1`. This closes "a captured Claude Code turn".

**S7 — notrecode delegation nesting** ✓ (built 2026-12-12; after S1, S5). Files: `plugins/delegation/src/plugin.ts` (the `turnChildren`
handler), `plugins/delegation/src/contracts.ts` (`expand`), `plugins/delegation/src/turn-children.ts` (`maxTurnChildDepth`),
`plugins/delegation/test/delegation.test.ts`.

1. Red: a coordinator delegates to A, A delegates to B; `delegation.turnChildren` for the coordinator's run with
   `expand: [A's id]` returns B with `parent = A`, `depth 1`; without `expand` it returns depth 0 only (one read per
   opened row, not per poll of every row). Authz unchanged: the same thread-read check runs on A's thread, and a
   denied child thread returns no nested rows (test it).

## 5. Not touched

`plugins/delegation/src/ui/row-subagents.ts` and `delegation.running` (thread list, depth 0 only), the agent loop,
`plugins/agent-runtimes/src/turn.ts` (its `Subagent` → part mapping is already generic), lead-owned VISION and
plans/work/README rows (lead updates them in each landing push).

## 6. Adopt log

| Item | Source | Verdict | Why |
| --- | --- | --- | --- |
| Lineage tree, chevron per branch, lazy children | dshfiles `SubagentHeaderLineage.tsx:330-402` | adapt | same fold as our list; no sidebar aside here |
| Codex child = its own thread, status map on `wait` | codex `ThreadItem.ts`, `tui/src/multi_agents.rs` | adopt | the protocol's own source of truth |
| OpenCode child steps through the server API | opencode `noninteractive.ts` | defer | `run --format json` hides them; `opencode export` per row costs a process |
| Claude depth ≥ 2 via `--forward-subagent-text` | claude-code `CHANGELOG.md:7711` | adopt | the only stream that carries nested lines |
