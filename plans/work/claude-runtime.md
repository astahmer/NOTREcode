---
work: plan
id: fdkkfsn7
workstream: rcjhw814
short: Runtime
audience: internal
---

# A long-lived Claude runtime that never loses a message (2026-12-11)

Owner goal: notrecode is an excellent daily driver with a flawless Claude implementation. Planner: d3-runtime for the
web-ux lead. Read-only research on `main@origin` (`8a6ee224`); every `file:line` below was read for this plan. Status
tags: `PREFERRED` until the owner confirms. Council round 1 (Sol, 6/10 for S0–S2 readiness,
`research/lead-tools/council/claude-runtime-sol-r1.md`) is folded in: durable inbox first with per-turn as the fallback,
correlation by `command_lifecycle` and `user_message_uuids`, no automatic redispatch, delivery pulled into S1/S2, an
atomic message+inbox before any live write, Now hidden until drain is proven, and the failure matrix (§2a).
Hardening of this design after the 2026-12-11 QA (failure modes, conformance, chaos, CLI drift, fallback):
[runtime-hardening.md](runtime-hardening.md).

## 0. The six failures, with their measured causes

| # | Owner report | Cause in today's code |
| - | ------------ | --------------------- |
| F1 | Sending while a claude-code turn runs fails ("reads its prompt only when it starts…") and the message is lost; the error never clears | The web composer sends `agent.steer {mode:'now'}` (`apps/web/src/web/shell/thread/thread-view-part.ts:1153-1162`); the runtime refuses `now` for every CLI (`plugins/agent-runtimes/src/plugin.ts:459-465`). `sentFrom` clears the draft *before* the command answers (`thread-view-part.ts:1143`) and `SteerFailed` only sets `error` (`:1555-1556`): text gone, error stays until the next success. |
| F1b | (found) Queued messages on a Claude thread never send | The queue follower and `send` read only `kind: 'agent.turn'` runs (`plugins/agent-loop/src/queue.ts:81,114`); external runs are `agent.external.<id>` (`packages/agent-runtime-contracts/src/contracts.ts:13`). It also fires only on `completed` (`queue.ts:110`): a failed turn strands the queue. `next-step` on an external run is an in-memory `forkIn` follow-up (`plugin.ts:474-484`) lost on any restart. |
| F2 | Turn ended, final message never reached the thread; next run fails `lostDispatch`; Retry loops | The keeper spawns the CLI first (`keeper/keeper-main.ts:41-53`), binds its socket later (`:164`) and writes its record last (`:172-185`). `KeeperClient.start` polls the record for 10 s (`keeper/client.ts:85-94`), then fails; the keeper still runs the CLI unattached until `attachTimeoutMs` = 60 s (`turn.ts:183`, `keeper-main.ts:188-197`). The intent was written before the start (`turn.ts:1072-1085`), so every Retry of that run hits `lostDispatch` (`external-receipt.ts:112-117`) forever. |
| F3 | Background subagents die when `claude -p` exits | Traced on the M4 home (2026-12-11). Run `b1eb88bc` (claude-code, `claude-r`) posted its final text at 22:14:26 after launching 7 background `Agent`s. The 2 that ended by 22:19 reported `completed`. The other 5, plus 2 background Bash tasks, all reported `status: "stopped"` in the same second, **22:24:26, exactly 10 min 00 s after the final text**. The CLI then exited 0, and notrecode journaled the run `completed` with no wake turn and no final message. Nothing in notrecode killed it: one `external` attempt, no cancel, and no keeper re-attach in the timeline. **Cause: a headless `claude -p` whose stdin is closed (notrecode's per-turn shape, `process.ts:315-323`, `keeper-main.ts:52-53`) waits at most ≈10 min after its last result for background work, then stops it and exits 0.** The S0 5 s capture is inside that grace, so it saw the wait. The confirming capture `background-agent-stdin-closed-long` held the subagent for 11 min. At exactly 600 s, claude 2.1.332 wrote to stderr: "Background tasks still running 10m after the last turn … stopping them. Set CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 to wait indefinitely". Hotfix (`vzponlow`): claude-code turns set that ceiling to 4 h through the new `ExternalProtocol.environment`. Consequence: D1's live stdin is the fix, and until then a turn that ends with background work running must keep stdin open (D5). Secondary gap: a run that exits 0 after `stopped` tasks journals `completed` with no answer and no signal, so the turn end must check for it (D6). |
| F4 | Meter reads "0 turns 5 steps" | `usage.thread` counts `runs.list {kind:'agent.turn'}` (`plugins/usage/src/usage-plugin.ts:209`, also `:226`, `:265`); steps come from usage rows, which external turns do record. |
| F5 | Subagent with a claude model fails "codex cannot run claude-code/claude-opus-5-5" | Delegation inherits `agent` from the coordinator's turn and `model` from the task independently (`plugins/delegation/src/plugin.ts:277,290`); `externalTurnBody` then refuses the mismatch at run time (`turn.ts:204-210`, `protocols.ts:363-368`). |
| F6 | Remote threads stuck "Working/Thinking"; "wait for the green dot" while green | ⚠ unverified. Remote turns stream through `fleet.exec` (`remote-process.ts`), no keeper, no liveness line. The quoted error text is not in the tree (grep: only `apps/web/src/web/kernel-client.ts:20`). Needs `traces-first` on a captured case before a fix. |

Premise correction: Codex's app-server is long-lived *per call*, not per thread in practice — `runCodexAppServerTurn`
scopes `codexAppServerThread` to one turn (`protocol-codex-app-server.ts:509-542`). The pool below serves both.

## 1. How the references drive Claude

| Concern | dshfiles `ai-accounts/src/claude-cli.ts` | t3code `orchestration-v2` (Agent SDK) | opencode `core/src/plugin/provider/claude-agent` | pi `packages/agent` |
| ------- | ---------------------------------------- | -------------------------------------- | ------------------------------------------------- | ------------------- |
| Process lifetime | One `claude -p` stream-json per conversation key (`:299-343`); idle reap 30 min (`:40,260-264`); max 6, LRU, only *settled* ones evicted (`:42,320-325`) | One SDK `query()` per provider session, prompt is an Effect `Queue` → AsyncIterable (`Adapters/ClaudeAdapterV2.ts:1844-1849`); idle release 2 min (resumable) / 30 min (not) (`ProviderSessionManager.ts:96-99`) | One `query()` per session, prompt a `ReadableStream` (`claude/session.ts:20-26`); idle 5 min, 10 s handover on server stop (`claude/sessions.ts:25-26,112-118,153-159`) | No CLI: calls the Messages API with an extracted OAuth token (`packages/ai/src/api/anthropic-messages.ts:1178,1279`) — **rejected**, golden rule 7 |
| Steering mid-turn | None: DSH steps are model calls; new user text waits for the next step | Steer = a user message with `priority:"next"` on the live stdin (`:15766`; "now" cancels in-flight tool calls, so unused); delivery confirmed by the CLI echoing the message `uuid` (`:10538-10551`), an unconfirmed steer at Stop becomes a visible notice (`:10769-10800`). Follow-up mode `queue`/`steer`, default steer (`packages/contracts/src/settings.ts:550`); dispatch `steer_active`/`restart_active`/`queue_after_active`/`start_immediately` (`orchestrationV2.ts:3792-3800`) | None while a turn runs; next request reuses the process | `steer()` / `followUp()` queues, one-at-a-time (`agent.ts:255-256,308-316`); a prompt while busy throws naming them (`:385`); steering read between tool batches (`:506`), follow-ups at the end (`:513`) |
| Tool ownership | DSH owns the loop: `--tools ''`, `--strict-mcp-config`, DSH tools over a held MCP bridge, `--no-session-persistence`, `--setting-sources ''` (`:490-513`) | Claude Code owns tools and subagents; `canUseTool` for asks | OpenCode owns the loop: `tools: []`, `settingSources: []`, `dontAsk`, `allowedTools: ["mcp__opencode__*"]` (`claude/query-options.ts:94-102`) | pi owns the loop |
| Interrupt | Abort kills the process; next step replays the transcript into a new one (`:627-632`) | `query.interrupt()` (`:2338`), Stop waits 10 s then offers Force stop (`:409-412`) | `interrupt()` then waits for the drain before the next turn (`claude/session.ts:69-75`) | abort signal |
| Subagents / background | DSH's own subagent tool | Background tasks tracked; idle release *deferred* while background work runs, pinned up to 4 h, never when the work dies with the process (`ProviderSessionManager.ts:1886-1930`); a model change that would kill background work is refused (`ClaudeAdapterV2.ts:969-974`); wake turns answer late task notifications (`:400-402`) | n/a (no Claude tools) | n/a |
| Crash recovery | Process exit → step fails; next step spawns and replays the transcript (`:583-589,346-359` divergence check by fingerprint) | Launch gated on fd 4 until the server recorded the process; a watcher kills the group on server death (`:428-438`); `--resume`, "No conversation found" → new session with history (`:426,941`) | Session record fingerprints; `fresh`/`changed` → fork or rebuild (`sync/decide.ts`) | n/a |

Take: t3code's **live stdin + priority-next steer + uuid echo + background pin**; dshfiles' **max 6 / settled-only
eviction / per-account profile**; opencode's **interrupt-then-drain** and **handover window**; pi's **one queue with
explicit modes**. Reject: pi's token use (rule 7); dshfiles/opencode's "no built-in tools" for the `claude-code`
runtime — that runtime *is* Claude Code, its subagents and background tasks are the feature (a dshfiles-style "Claude CLI
as a model provider for the native loop" stays a separate `CANDIDATE`, not this plan).

## 2. Target design

### D1 Process model — one warm `claude` per thread/account/launch generation, behind a durable inbox (PREFERRED)

The inbox (D2) and delivery (D6) land first on today's **per-turn** process and stay as its fallback: simpler
recovery, but no mid-turn steer and no task survival. The warm CLI then buys both. One serialized writer per thread;
process lifetime is not turn lifetime.

1. A **thread session** = one `claude -p --input-format stream-json --output-format stream-json --verbose
   --replay-user-messages [--resume <session>]` per (thread, account, launch **generation**). A generation is a durable
   row: its nonce, the signature it hashes (model when no live `set_model`, permission mode, MCP gateway, effort,
   profile dir) and its epoch. A signature change means a new generation at the next turn boundary. It is refused
   while background tasks run (t3code `:969`). A session id is never resumed under another account's profile.
2. It runs **under a keeper** (`keeper-main.ts`), now per thread session instead of per run, so a server restart or
   hand-over keeps it. The keeper is titled `notre keeper claude <thread> for <home>` (rule 13).
3. **Turns are correlated by message uuid, not by seq range.** The CLI emits `command_lifecycle` for each input uuid,
   and each `result` lists the `user_message_uuids` it answered (Sol r1, measured on CLI 2.1.314). A run owns the
   uuids of its inbox rows. It settles at the `result` that lists them. A `result` listing two uuids (a steer merged
   into the turn) settles both rows. Echo means acknowledged, never committed or executed exactly once. The keeper's
   seq numbers stay a transport cursor only.
4. **Foreground and tasks are split.** A `result` ends the foreground turn. Background tasks are tracked by task id
   (from `task_started` / `task_notification`), not by today's counter (`protocols.ts:462-471`). Late task output goes
   to a wake run correlated to that task id (D5).
5. **Idle reap**: `agentRuntimes.claude.idleMs` default 10 min (dshfiles 30, t3code 2, opencode 5: 10 is the middle;
   config). Deferred while a background task is outstanding, capped by `backgroundPinMs` default 4 h (t3code). Reap =
   close stdin, wait for exit (opencode drain), keeper exits.
   DECIDED 2026-12-24: the keeper alone decides whether a session closes, because only it sees a turn attach. A server
   making room asks (`Hello.reap`) and is told `Kept` when a turn is attached; a turn that reaches a session already
   closing is told so (`Welcome.leaving`) before its message is written, waits for the CLI to leave and starts a fresh
   one. Before, the server closed from a list it had read earlier, and runs 88179076 and e6560a00 failed that way.
   DECIDED 2026-12-24: a session whose background task works is never closed for room, by either side: it counts towards
   the cap, which can then be exceeded. A CLI whose stdin closed under a working task runs on and reads nothing more; 16
   of 36 sessions were found that way, their messages lost and 11 turns without an end. A task that only polls does not
   hold the session: its CLI is stopped 10 s after its stdin closed. A refused request is in the end log (`kept`, with
   the server that asked). Known gap: a server from before `Hello.reap` holds stdin for the milliseconds between its two
   frames, and a message written in them is dropped.
   DECIDED 2026-12-24: a session that waits for an answer with nobody attached is never closed for room or as idle:
   `unansweredMs` is its only limit, and it counts towards the cap. Closing its stdin would lose the person's request.
6. **Warm-idle cap (owner, 2026-12-11)**: `maxWarmIdleSessions` is a setting per installation and per account. Its
   default comes from the host: free memory ÷ the measured per-process size, at most 16. It bounds only **idle**
   processes kept warm for steering. A running turn is never refused or queued by it. When a turn starts over the cap,
   the least recently used idle process is reaped first. dshfiles' fixed 6 is rejected as too limiting.
   Measured: a warm claude holds about 250 MB (245–270 MB RSS on cachyos), so the default is one per 2 GB of memory, at most 16 (12 on a 24 GB Mac, about 3 GB idle; 2026-12-11b).
7. Codex's app-server joins the same pool in a later plan (one `SessionPool` service, rule 15), not in these slices.

### D2 Durable inbound queue — nothing typed is ever lost (PREFERRED)

1. **Atomic journal before dispatch.** A person's send commits the thread message and one inbox row
   `{id(uuid), threadId, messageSeq, mode, state, runId?, generation?, error?}` in **one transaction**, keyed by the
   client's request id so a double click or a second client posts once. This is a single `agent.send` that owns both
   writes. Today the queue deletes a row before it dispatches (`queue.ts:52-118`, Sol r1). Instead, a row is claimed by a
   state change and kept until its result. Only then is anything written to a CLI. The uuid is the stream-json message
   `uuid`, so `command_lifecycle` and the result's `user_message_uuids` name *that* row.
   No live write ships before this transaction and the boot drain (D6) pass.
2. **Modes** (one vocabulary on every channel, `agent.send {threadId, text, mode}`):
   1. `next-step` (default while a turn runs, t3code's default): written to the live stdin with `priority:"next"`;
      state `written` → `read` on the uuid echo → `answered` at the turn's result.
   2. `now`: `control_request {subtype:"interrupt"}` with a unique `request_id`, wait for the **drain** (an
      interrupted `result`, not just the control ack; opencode), then write it. **Hidden in the UI and refused on
      the channels** until S9's drain tests pass (a running tool, a held permission). Until then Now = queue + Stop.
      S0 (2.1.332): `priority:"now"` does **not** stop a running tool; it waits the tool out, then cancels the turn.
      So Now is `interrupt` (which stops the tool, acks with `still_queued`) followed by a `next` write, never
      `priority:"now"`.
   3. `queue`: held until the thread's current turn settles in **any** terminal state, then sent as the next turn.
   4. No live process (reaped, crashed, remote): `next-step`/`now` fall back to `queue` semantics and start a run; the
      row says so (`delivered: 'new-run'`).
3. **UI**: the composer clears the draft only when `agent.send` returns the row id; on failure the text goes back into
   the draft (if the person typed nothing since) with the error and a Retry. The queued chip reuses `SteerEntry`
   (`thread-view-part.ts:95`, states `queued|delivered|applied`) fed from `agent.queue.list`, which now lists every
   unanswered row; an error clears on the next state change of that row.
4. **One queue for every runtime** (rule 15): the follower in `queue.ts` keys on the `agent.` kind prefix, not
   `agent.turn`, and on every terminal state. On boot it drains rows whose turn ended while it was down, instead of
   only watching future completions. A row whose turn failed stays visible with Send now / Remove.
5. **Delivery uncertain** is a visible row state: written, but no lifecycle event or echo before a crash or a lost
   keeper. It is never silently re-sent. The person picks Resend or Drop (t3code's unconfirmed-steer notice).

### D3 Keeper attach-before-spawn (DECIDED by the F2 root cause)

1. The keeper binds, writes its record, and spawns the CLI **only after an authenticated `Hello` carrying the launch
   nonce** (t3code's fd-4 gate, same idea). The server commits a nonce-bound **launch authorization** row *before* it
   sends that Hello. A keeper spawns only for the nonce it was started with and only once. A start that times out
   kills the keeper pid it launched.
2. Before starting a keeper, the server first looks for an existing keeper of that generation and attaches to it.
   Hello→spawn→Welcome→DB still has a crash gap: a missing `spawned` row does **not** prove no spawn (Sol r1).
3. New client frame `Write {text}` forwards stdin lines (steers, permission answers, interrupts); `KeeperSpec.stdin`
   goes away. This also lifts the "asks never run under a keeper" exclusion (`turn.ts:757,772`).
4. On boot the server attaches every keeper record of its home (sweep), so lines printed while no server listened are
   applied once. A takeover holds an exclusive epoch, so a stale server's writes and Stop are fenced: no second writer.
5. **Delivery is part of S1, not a later slice.** Today the client applies a line before its socket Ack and sends
   `Done` on `Exit`, before the run's receipt commits (`client.ts:125-142`). A crash there can duplicate output or lose
   recovery. The keeper keeps a durable spool and exit record until the server confirms the receipt. Output writes
   are idempotent, keyed by (generation, seq, event), with the cursor and the terminal event in the same transaction.
   `Done` is sent only after the receipt. A run surfaces success, failure, cancellation or **uncertain** even when the
   CLI wrote no `result`.

### D4 No automatic redispatch; a reviewed fresh Retry (DECIDED, council r1)

1. The fence keeps `external-intent` and adds the launch authorization (D3.1). A drive **never** redispatches on its
   own. It first looks for the generation's keeper and attaches to it. Only an attempt positively known to be
   pre-launch or cancelled may be dispatched again: the authorization was revoked and acknowledged, or the keeper
   pid is dead with no spawn record in its spool. Everything else ends in **delivery uncertain**, never a guess.
2. A message with no lifecycle event or echo at a crash becomes `uncertain` (D2.5), never re-sent automatically.
   S0 shows the CLI dedupes a uuid it already *completed* across `--resume` (echo + `completed`, no model call). That
   makes Resend with the same uuid safe for a completed message. ⚠ It is unproven for a message the dead process had
   only `queued` or `started`, so `uncertain` stays until a capture covers that case.
3. Retry on an uncertain or `lostDispatch` run opens a **review**: what ran (`runs.show`, the spool tail,
   `git status`). The person then starts a **new run** with `freshSession: true`. The dead run is never re-driven, and
   no session id is resumed blind.

### D5 Background-task survival (PREFERRED)

The process outlives the turn (D1), so tasks keep running, tracked by task id. A `task_notification` that arrives
after the turn settled is journaled first. It then opens a **wake run** (`agent.external.claude-code`, trigger
`background`, correlated to the task id) that posts the CLI's next output to the thread (t3code wake turns). The
thread shows "1 background task" while the pin holds; Stop on the thread interrupts it. ⚠ Unproven until the S0
subscription capture shows a background Agent's late notification on a live process.

### D5a A request printed while no turn listens (DECIDED, orchestrator, 2026-12-23)

A warm CLI may ask for a permission in a turn of its own, with no notrecode turn reading it. It then reads nothing more,
the next message included. The keeper keeps each open request with its line (`open-asks.ts`) and hands them to a turn that
joins (`Welcome.asks`); that turn shows each one on its approval card. **A request found this way is never answered
automatically**, on a full-access thread either: a person decides. A request a turn reads on its own lines keeps the
thread's approval mode. Two turns that find the same request ask once; the second asks only if the first left without an
answer. A keeper started before this change sends no `asks`, so its session gains this once it is restarted.
Still open (read in the code, not tested): a session whose own turn asked while no turn is attached counts as unused, so
its idle time or a server making room can close it, and the request goes with it.

- [x] Live proof of D5a: once this runs on the owner's server, look (read only) at the next real request that waits, in a session started after the deploy: the inbox and the count show it, and both clear after the person's answer. Seen on 2026-12-28 with run 5e7360e6: open and counted from 00:02:40, answered 00:03:16, then resolved and counted 0; it was a question, not a tool permission ^prf7askd

### D5b A message to a run that reads nothing (DECIDED, orchestrator, 2026-12-23)

A thread's newest run can be a wake run waiting in line for a slot, or one that already folded, while an older turn of the
thread is live on the warm CLI. **A message is never left with a run that only waits**: `agent.steer` hands it to the
thread's live turn, and answers with that turn's run id. With no live turn of the thread it starts a turn. Still open: with
no live turn, a turn that itself waits in line does not read a message sent after it was started; the message stays queued
for the turn after it.

Two more cases are still open. A turn that finished its answer and only waits for a background job of its own does not read
a message at once. A message posted to a session that no longer reads its input is still marked "delivered", though nothing
read it.

### D5c A stale wake run never ends a session in use (DECIDED, orchestrator, 2026-12-24)

After a server restart another server on the same home takes over the wake run, while the session goes on with newer turns
of the new server. The two servers cannot see each other's turns, so the stall check of the old record ended the process
the newer turn was using.

1. A run that asks the keeper to end its session names itself as the reader. The keeper refuses while another run waits for
   an answer from that session, and notes `kept` in the session's end log. Only the old record is settled.
2. A wake run whose session starts a message of another run hands over and ends, as it does for a turn of its own server.
   A message answered before the wake run began to read does not count.
3. A tool call whose result line another reader took first is still closed in the record, so a finished command does not
   look stalled.
4. A run the stall check failed is not one "another server took over": its drive stops the CLI with the hung command, unless
   rule 1 keeps the session.

Limits: a session started before this change has no such guard, and a server on older code can still end it. A report the
CLI prints in a turn of its own after that newer answer, for a task that ended before it, has no wake run waiting for it.

- [ ] The stall check and a wake run left by a restart never end a session a newer run uses, and the old record is settled (agent mail c227b842, incident of 2026-12-24 05:05). ^s5w7k3ne
- [x] A server that goes away while it stops a CLI for a spent plan (the seconds between the stop and the turn's end) no longer loses the turn: the next server ends it as stopped by its plan and it goes on, instead of "delivery uncertain" (agent mail c6bb62cc, incident of 2026-12-24 14:28). ^n4k7r2vs
  - The next server asks the plan again (`agent.external.planCheck`) before it resumes the turn; no reason is left on disk.
- [x] A retry, or the follow-up of a spent plan, whose message its session already holds asks the session to go on; before, the CLI dropped the message and the run failed with "already holds message" (ask spee7nbc). ^h7wq3cdn
  - The same holds when a turn moves to its next account within one run, after the first CLI had read the message.
- [x] A turn that had read a steer resumes its session once too when its CLI and keeper died with the server (ask spee7nbc). ^r5mz8gvt
  - Left as it is: a run resumes once, so a second such loss ends as "delivery uncertain" with Retry (`plans/work/handover-cli-retry.md`).

"Send now" reaches a turn only on the server that drives it. The press is not carried to another server (orchestrator,
2026-12-24): the terminal is to join the live server (plan `j4t7kx2m`), which removes that case. Until then the row says
"It waits for the turn’s end."

- [ ] "Send now" on a message whose turn another server drives (a terminal beside the live server) does nothing before the turn's end. Drop this item when the plan "terminal joins the live server" (`j4t7kx2m`) lands: no turn is then driven beside the live server. ^qm7wrsdn
- [x] A remembered route's account binds a turn only when a person picked it: otherwise the next turn follows the pin, the warm cache, then the priorities; `accounts.useForThread` says when a remembered route overrules the pin (owner, 2026-12-24, on using Claude V and LM first; mail b96613e6, 94c84115) ^r4m8v2kx
- [ ] Once `^r4m8v2kx` runs on :7340: measure one full hour of runs started per account, and split the starts on Claude Alex into warm cache, a person's pick, a pin, something else and unknown; mail the table to the lead (mail 886c57e8, for ask mail b96613e6) ^h5q8n3vd
- [ ] A turn that waits for a usage reset goes on as soon as an account of its agent is signed in again, not only at the reset. Today only a turn parked on a sign-in is woken by one. Waits because the sign-in repair (37950d8a6647) had to be live first; start it once that is on main. From agent mail 9a68d050. ^r7w4n2sd
### The model allow-list: `ai-accounts.cli.<kind>.only`

Why a third key next to `cli.<kind>.models` and `cli.<kind>.extraModels` (asked by the lead, 2026-12-26): those two are
about the *list an installation offers*, and neither can restrict a CLI whose own read answers.
`models` is the fallback used only when a read answers nothing (`readCatalog`, `plugins/ai-accounts/src/cli-catalog.ts:520`;
a Claude read always answers), and `extraModels` only adds ids. `only` is the true allow-list: it cuts whatever answered —
the CLI's own read, `models` when a read fell back to it, and `extraModels` — in one place, `withAllowedModels`
(`cli-catalog.ts:478`, called by `catalogOf`), so no later addition can widen it. It is then enforced at three points:
what is offered (`agent.external.models`), what a plain lease may use (`leaseOne`'s `unlisted` check) and what a strict
lease may use (`strictLease`, before any account is chosen), with the runtime's `agent.external.modelAllowed` check as the
last line rather than the first.

How the three compose, and what the tests prove:

- read answers → offered = (`read` ∪ `extraModels`) ∩ `only`. An extra inside the list stays, one outside it goes;
  `models` is unused. `cli-catalog.system.test.ts`: "cli.<kind>.only, models and extraModels compose…".
- read answers nothing (an older build, a signed-out profile) → offered = (`models` or the kept ids) ∩ `only`. An
  installation list cannot widen what the list blessed. Same file: "when the CLI answers nothing, models is the fallback
  and only still cuts it".
- `only` unset or empty → every id, as before: the field is opt-in per kind.

- [x] The installation value `ai-accounts.cli.claude.only` is ["claude-opus-5-6","claude-haiku-5-5"]: written 2026-12-26 19:25:11 at installation scope on `73457f71`, and `notre models list` then names only those two for Claude Code, so Opus 4.8 leaves the picker (allow-list landed as `73457f71`; the lead's write, mail c2d85072, read back on the live server). ^awk3nprt
  - The land queue's probated build had already moved the shared dev-cli checkout to `73457f71` and rebuilt the bundle with the field (`apps/cli/dist/.source-commit`), so the key was never an excess property and no `notre-update` had to run first.
  - It applies without a restart. A session leased before the write keeps the model it holds: residual `C10` in plans/17, not the allow-list leaking.
- [x] The allow-list is written into every enabled local Claude profile at each start, not only before a turn: an account nobody had run yet kept no `settings.json`, so a `claude` run beside us with its profile offered every model (follow-up of `ftdv0kvc`, mail 127ef94a). What the two keys held before the first write is recorded in this plugin's own store, so emptying `only` gives a person their own values back — and a profile we never recorded, or one they edited since, is never touched. ^prf1wr1t
- [ ] An account added or enabled while a server runs gets the allow-list in its Claude profile at the next start or before its first turn, not the moment it is added: the pass runs at setup, so nothing hooks `accounts.add`/`accounts.enable` yet. Asked by ftdv0kvc's follow-up (mail 3fdb4859, item 'account added or enabled while the server runs: a follow-up'). Starts when someone wants the file written at add time. ^prf2adds
- [ ] A periodic check that Claude Code cuts its own model list to the profile's `availableModels`: proven by hand on 2.1.354 (a profile whose settings name claude-opus-5-6 and claude-haiku-5-5 answers `initialize` with default, opus, haiku only), and no test proves it, because it needs the real CLI. Waits for a `verify:periodic` check that skips with its reason when the binary or a profile is missing. ^pryc4nst
- [ ] A thread says when a Claude turn ran in fast mode anyway: the CLI's own stream reports `fast_mode_state` (off, cooldown after a rate limit, or actively enabled) and `protocols.ts` decodes none of it, so a turn that switched fast mode on itself reads as ordinary. Waits because every Claude profile this installation writes now says `fastMode: false` (the `ai-accounts` writer), so nothing but a profile a person changed by hand can report it; starts by recording one such line from claude 2.1.354, then showing it where a model the thread did not ask for shows. ^fmstshwn state:open owner:agent

### D6 Turn-end delivery guarantee (DECIDED)

A turn settles only after every assistant message of its correlated uuids is committed to the thread, acknowledged
to the keeper, and its receipt is written (D3.5). A server that dies first leaves the lines un-acked; the boot sweep
replays them idempotently. This lands **in S1/S2**. The tests kill the server before commit, after commit before
Ack, and after Ack before Done; each time the message appears exactly once.

### D7 Routing — a model id picks its runtime (DECIDED)

`agent.run` and `delegation.delegate` resolve the runtime from the model's namespace (`claude-code/…` → `claude-code`)
when `agent` is absent or inherited; an explicit `agent` that cannot run an explicit `model` is refused at the call (an
`admit` contribution), before a thread or run exists. Delegation stops inheriting the coordinator's agent when the task
names a model (`delegation/src/plugin.ts:277,290`). It also preflights the **whole batch** (agent, model, account)
before it creates any child thread, because today a child exists before its run can be refused
(`delegation/src/plugin.ts:253-297`).

## 2a. Failure matrix (council r1; each row is a test in the slice named)

| Failure | Required behaviour | Slice |
| ------- | ------------------ | ----- |
| Crash mid-tool | Keep the partial output and tool rows. Mark the run uncertain and reconcile external side effects in review. Never rerun the tool blindly. | S1/S2 |
| Account switch or revocation | Pin the generation. Drain, or stop explicitly. Never resume one profile's session id under another. | S8 |
| Missing or corrupt session (`No conversation found`, t3code `:426`) | Keep the old session file aside. Start a fresh session rebuilt from the thread journal, without replaying tools. | S8 |
| Two clients send at once | Dedupe by request id and serialize by durable thread order. Fence stale run/generation ids, Stop included. | S5/S6 |
| Server restart with a live CLI | Exclusive epoch takeover. Resume the cursor and the pending asks; no second writer. | S1, S7 |
| Lost keeper, or a missing echo | The run or message shows **delivery uncertain**. Never a silent requeue. | S2, S6 |

### D8 Meter (DECIDED)

A turn is any run whose kind starts with `agent.` on the thread. `runs.list` takes `kindPrefix` (⚠ unknown whether a
prefix filter exists; slice S3 adds it if not) and `usage-plugin.ts:209,226,265` use it.

### D9 Remote (OPEN)

Remote turns keep `fleet.exec` per turn in this plan. Add one liveness rule: a running turn with no line for
`stallMs` (default 60 s) shows "No output for 1 min" with Stop/Retry. F6's quoted error needs a captured trace first.

## 3. Slices (≤ 1 day each, each lands alone, failing test first)

Fake CLI: a fake `claude` on PATH, as `apps/cli/test/repl-external-agent.system.test.ts:28-48` already does. Its
behaviour is **derived from S0's recorded captures**, never from assumptions. Every system test spawns it once per
file and shares it.

| # | Slice | Files | Failing-first test (fails today because…) |
| - | ----- | ----- | ------------------------------------------ |
| S0 ✓ | Spike: pinned-binary captures + a replaying fake (landed with this plan revision; findings in `poc/claude-live-capture/README.md`) | `plugins/agent-runtimes/test/fixtures/claude-live/` (NDJSON captures with the pinned `claude` version, gated on events, against a loopback scripted model; plus one scratch subscription capture of a background Agent and its late notification) and a fake `claude` that replays them by scenario (it also appends one line per start to `FAKE_CLI_SPAWNS`) | `claude-live-captures.test.ts` checks each capture's lifecycle, uuid and priority invariants and that the fake replays them line for line. It fails today because the fixtures are absent. Scenarios: `next`/`later`/`now` at a tool barrier; interrupt during a held permission and during a running tool; the same uuid sent again across `--resume`; a background Agent's late `task_notification`. |
| S1 | Keeper attach-before-spawn, plus a durable spool and Done-after-receipt | `keeper/keeper-main.ts`, `keeper/client.ts`, `keeper/wire.ts`, `turn.ts` settle | new `test/keeper.system.test.ts`: "a keeper nobody attaches never starts its CLI" (fails: the CLI starts at `keeper-main.ts:41`); "a Hello with the wrong nonce spawns nothing"; "a start that times out kills its keeper"; fault injection kills the server before commit, after commit, after Ack and before Done, and the final message appears exactly once (fails: Done on Exit, `client.ts:140-142`). |
| S2 | Launch authorization, no auto-redispatch, uncertain state, reviewed fresh Retry | `external-receipt.ts`, `turn.ts:1071-1086`, `apps/web/src/web/shell-actions.ts:1696` | `test/external-receipt-recovery.system.test.ts`: "a drive finding a live keeper of its generation attaches instead of starting"; "an unknown launch ends as delivery uncertain, not lostDispatch and not a second CLI"; "a revoked pre-launch authorization may dispatch again"; "Retry opens a review, and its confirm starts a new freshSession run". |
| S3 | Meter counts external turns | `plugins/usage/src/usage-plugin.ts`, `plugins/runs` (`kindPrefix` if missing) | `plugins/usage/test/usage-thread.test.ts` "an agent.external run counts as a turn" — fails: 0. |
| S4 | Model picks its runtime | `plugins/agent-runtimes/src/plugin.ts` (admit on `agent.run`), `plugins/delegation/src/plugin.ts:277-297` | `thread-model.system.test.ts` "agent.run with model claude-code/x and no agent runs claude-code"; `plugins/delegation/test/…` "a codex coordinator delegating model claude-code/x starts a claude-code child" — fails: "codex cannot run". |
| S5 | Composer never drops a draft (ship now) | `apps/web/src/web/shell/thread/thread-view-part.ts:1139-1175,1555` | `apps/web/test/thread-view-steer.test.ts` (pure update): "a refused steer puts the text back and its error clears on the next send"; "Now is hidden for a runtime without proven drain"; "a send carries a request id, and two presses post once". All fail today: the draft is `''`. |
| S6 ◐ | Durable queue rows, one queue for every runtime, boot drain (built 2026-12-11 on `twsknmtp`) | `plugins/agent-loop/src/queue.ts`, `queue-contracts.ts`, `contracts.ts` (`agent.steer` answers `delivered: 'queued'`), `agent-runtimes/src/plugin.ts` steer, web `Steered` | Built: a row is the journal. It is claimed `queued` → `sending` and deleted only after its turn started. A refusal leaves it `failed` with who refused and why; only the restart drain's refusal is temporary (2026-12-23): the row keeps its place, waits `queue.retryMillis` (5 s growing to 5 min, longer than the 15 min drain) and is tried again, then becomes `failed`. A person's or a guard's decision is never retried. A message the refused send had posted is not posted twice. It is posted under its own id as correlation id. On boot, a `sending` row with no post goes back to `queued`, and one with a post becomes `uncertain` and is never re-sent on its own. Then every thread whose last turn completed unwatched sends its next row. `agent.queue.add {clientId}` stores one row per sender id. `agent.queue.add {attachments}` keeps pictures and files (whole `MessagePart`s, so a later `imageRef` rides along) and posts them with the text as the next turn, on the last turn's agent and model; Send now steers the row into the running turn with its attachments (a steer posts its pictures, files and annotations with the text). The follower and the last-turn lookup cover every `agent.*` kind. A running claude-code/codex turn's steer stores the message in the queue: the in-memory `forkIn` follow-up is deleted. Deviation from D2.1: the message is not posted at add time (that would merge every queued message into one turn's prompt range). Instead the row is durable before the answer and the post is idempotent by correlation id. Tests: `queue.test.ts` "an add with the sender id it already queued stores one row", "a send the server stopped before its post is queued again on the next boot and sent once", "…after its post is marked uncertain…", "a message queued with a picture while the turn runs is posted with that picture as the next turn"; `external.system.test.ts` "a message sent while a claude-code turn runs is stored in the queue, not lost…". Left: the composer sending `clientId`, plus `failed`/`uncertain` markers on the queue rows (d7, S5). |
| S7 | Keeper stdin `Write` frames | `keeper/wire.ts`, `keeper-main.ts`, `client.ts`, `process.ts:345-394`, `turn.ts:750-773` | `keeper.system.test.ts` "a line written after Welcome reaches the CLI" and "a permission ask is answered under a keeper" — fail: no frame; asks excluded. |
| S8 | Thread session pool | new `agent-runtimes/src/claude-session.ts` (`SessionPool` service: key, generation, idle, warm-idle cap, LRU idle), `turn.ts` path for `claude-code`, config Schema (`idleMs`, `maxWarmIdleSessions` per installation/account with a host-derived default, `backgroundPinMs`) | new `test/claude-live.system.test.ts`: "two turns on one thread start one claude" (`FAKE_CLI_SPAWNS` has 1 line; fails: 2); "an idle session is reaped and the next turn resumes with --resume" (TestClock or `idleMs: 0`); "over the warm-idle cap the LRU idle process is reaped and the new turn starts at once"; "running turns over the cap are never refused or queued". |
| S9 | Real steering; Now after drain | `claude-session.ts`, `plugin.ts` steer contribution for claude-code | `claude-live.system.test.ts`: "a next-step steer is answered in the running turn, and its result lists both uuids" (fails: `delivered: 'new-run'`); "Now during a running tool and a held permission drains, then answers" (fails: `SteerUnsupported`). Now is shown only after this passes. |
| S9b ✓ | Send now takes the pressed message first (owner, 2026-12-23) | `agent.steer.deliver`, `claude-session.ts`, `session-lines.ts` (`takenNow`), `threads/src/ui/{thread-view-part,timeline-component}.ts` | Measured cause: a bare interrupt made the CLI start its oldest held message (an automatic reminder), so the pressed one was read 12.1 s later. Now the server withdraws the message, interrupts, and writes it again as `now` under a derived uuid (`claude-live.system.test.ts`). The row answers in the next frame, says what it stops, says after 4 s when no answer came, and puts Send now back with the reason when the runtime cannot be interrupted (`steer-wait.system.test.ts`, a server that answers late). Accepted: a CLI that crashes while answering a taken message gets it again under its first uuid on resume, so it may be asked twice, never lost. The queue card's own Send now answers the same way, by the same code, since 2026-12-24 (`queue-send-now.system.test.ts`). Visual council (one round, against Apple's Not Delivered line): Astra 8, Opus 6, no Flash seat (no quota); both ship it. Taken: a shorter line on a phone. Kept on purpose: `Sending…` beside what is being stopped, and the reason with what comes next (the owner asked for both), the words end at the bubble's edge so only their start moves, and the clock from the earlier slice. |
| S10 | Background survival + wake runs by task id | `claude-session.ts`, `protocols.ts:462-471` (counter → task ids), threads status | `claude-live.system.test.ts`: "a task finishing after the result posts its output in a wake run correlated to its id"; "idle reap waits for an outstanding task". Both fail today: the process is gone. |
| S12 ✓ | Remote stall line (built 2026-12-11 on the lead's call, before an F6 capture) | `remote-process.ts`, `turn.ts`, `threads/src/remote-stalls.ts`, web/TUI timelines, `threads` CLI text | A `fleet.exec` turn silent for `remoteStallMs` (default 1 min) posts one `agent.remote-stall` notice per silence: "No output from <worker> for 1m: its CLI may be waiting on something, or the link to <worker> stalled. Check the worker with `notre fleet workers`, or stop the turn." It reports only; the turn keeps running. `remote.system.test.ts` "a remote turn with no output for remoteStallMs posts a stall line…" (red: no line in 10 s); web and TUI `timeline.test.ts` draw it as a Notice. |

Order (council r1): the real S0 spike first. Then S1 + S2 with delivery cuts. S5 lands now. S6 (atomic
message+inbox, boot drain) lands before any live write. S3 and S4 are independent. Then S7 → S8 → S9 → S10. S12
waits for its capture. Old S11 is folded into S1/S2. S2's redispatch rule stays blocked until S1's fault injection
proves launch fencing. Chunks: {S1,S2,S7} keeper owner; {S3}; {S4}; {S5} web; {S6}; {S8–S10} one Claude-tier executor
in sequence. S5 and S9 change UX, so a Claude review precedes dispatch.

Delete as each slice lands (no shims, pre-release): `KeeperSpec.stdin` and the one-shot stdin write (`keeper-main.ts:52-53`,
S7); the asks-under-keeper exclusions (`turn.ts:757,772`, S7); the `SteerUnsupported` branch and the `forkIn`
follow-up for claude-code (`plugin.ts:459-484`, S6/S9 — kept only for CLIs with no live stdin); the `turnRunKind`-only
filter (`queue.ts:81,114`, S6); `keeperAttachTimeoutMs` as a CLI-kill timer (`turn.ts:183`, S1: an unattached keeper
has no CLI to kill); `claudeStdin` as a per-spawn prompt (`protocols.ts:411-421` becomes the session writer, S8).

## 4. Risks

1. **Thinly documented CLI surface.** `--replay-user-messages` is in `claude --help`. `priority` and `interrupt()`
   are in the Agent SDK docs. The raw interrupt envelope is implementation, not a promise (Sol r1, CLI 2.1.314).
   Mitigation: the pinned-binary captures in S0, a `notre doctor` line naming the tested version, and the per-turn +
   inbox fallback (D1) when a newer CLI breaks a capture invariant.
2. **Durable-run model vs a process spanning runs.** Receipts are keyed by uuid sets, not seq ranges. A crash
   mid-turn leaves the run **uncertain** until re-attach settles it from the spool, or a reviewed fresh Retry
   replaces it. No second CLI (rule 14).
3. **Memory and quota.** Measured on cachyos (2026-12-11, below): a warm `claude` 2.1.332 holds 245–270 MB RSS,
   not dshfiles' ~150 MB. The host-derived warm-idle default divides a quarter of the memory by 250 MB (S8). dshfiles labels `CLAUDE_CODE_ENTRYPOINT` because the default `sdk-cli` label drains the 5-hour window faster
   (`claude-cli.ts:488`, ⚠ unverified claim); notrecode sets none today — measure, then decide (separate slice).
4. **Session file races.** A person running `claude --resume <id>` in a terminal while the live process holds it
   (t3code checks for missed messages, `ClaudeAdapterV2.ts:1578`): detect on the next turn and restart with resume.
5. **Account switch mid-thread** = new profile dir = new process; refused while background tasks run, like a model
   change (t3code `:969-974`).
6. **Keeper per thread outliving its owner** (rule 13): idle reap + `backgroundPinMs` cap + owner pid in the record +
   the existing `leftovers` sweep; a test asserts no keeper survives `notre serve` stop after the handover window.
   DECIDED 2026-12-23: a session is idle only once nobody is connected to it, so a drive that lost its run to another
   process ends and disconnects within one lease heartbeat, without stopping the CLI the new drive reads. Before, it
   stayed connected and the session was never reaped (30 of 47 live sessions had a connection from the other server
   beyond their runs and wakes; some of those may be duplicate watchers). The idle time stays `claudeIdleMs`.
7. **F6 is unverified**: S12 shipped without its capture (lead, 2026-12-11), so the line names the two likely causes, not the measured one.

## 5. Measured: warm session vs a CLI per turn (S8, 2026-12-11)

One real run, cachyos-x8664-alex (12 threads, shared with lander shards; load not sampled), `claude` 2.1.332 on its default login,
checked before the run to be Claude Work (org Najar, team plan); Claude A was not used. Bundled CLI, scratch
`NOTRECODE_HOME`, a `notre serve` driven with `notre chat --remote`, one thread per mode, 5 turns of "Reply with exactly:
ok N" (the default model). Script: `verification/results/d4/measure-real.sh` (gitignored; numbers copied here).
Latency is the wall time of `notre chat` (client boot included in both modes). Tokens are the thread's `usage.report`
delta per turn: input (whole prompt) / cached / output / cost in µ$.

| turn | per-turn ms | per-turn tokens | warm ms | warm tokens |
| ---- | ----------: | --------------- | ------: | ----------- |
| 1 | 7 944 | 31 223 / 12 214 / 89 / 156 287 | 5 601 | 31 223 / 31 221 / 69 / 7 632 |
| 2 | 6 132 | 32 505 / 31 221 / 6 / 16 628 | 2 963 | 37 639 / 31 221 / 6 / 57 700 |
| 3 | 6 436 | 32 527 / 32 503 / 6 / 6 797 | 3 231 | 37 661 / 37 637 / 6 / 7 823 |
| 4 | 6 420 | 32 549 / 32 523 / 6 / 6 817 | 3 092 | 37 683 / 37 657 / 6 / 7 843 |
| 5 | 6 683 | 32 571 / 32 545 / 6 / 6 821 | 2 971 | 37 705 / 37 679 / 6 / 7 848 |

1. **Latency**: turns 2–5 median 6.43 s per turn vs 3.03 s warm, 2.1× faster; the first warm turn (spawn) 5.6 s.
2. **Tokens**: a steady warm turn sends ~37.7 k prompt tokens vs ~32.5 k per turn (+16 %), all but the new message
   cached, and costs ~7.8 k µ$ vs ~6.8 k µ$ (+15 %). Warm turn 2 wrote ~6.4 k fresh cache tokens (57.7 k µ$). The
   first turns are not comparable: the warm run started on the cache the per-turn run had just written.
   Why: see "Where the extra warm tokens come from" below. It is not a cache miss and not notrecode's framing.
3. **Memory**: the warm `claude` held 269 MB RSS after its first turn and 245–249 MB after each later one; one
   process for 5 turns. Per-turn mode left no process between turns.
4. ⚠ One run, one host, one tiny prompt, a shared machine: enough to set the memory default and to show the latency
   gain, not to promise token parity. Quota drain per mode (the 5-hour window) is not measured.

### Where the extra warm tokens come from (traced 2026-12-11)

A second real run on cachyos with the same login (claude 2.1.332, Claude Work checked; 3 turns per mode). A `claude` shim
logged each start's argv, stdin and stdout, and each mode's Claude session transcript was kept. Per-result `usage`:

| turn | per-turn input / cache_read / cache_creation / output | warm input / cache_read / cache_creation / output |
| ---- | ---------------------------------------------------- | ------------------------------------------------ |
| 1 | 2 / 12 399 / 18 824 / 67 | 2 / 31 223 / 0 / 97 |
| 2 | 4 / 31 223 / 81 / 6 | 2 / 31 223 / **6 444** / 6 |
| 3 | 4 / 31 304 / 22 / 6 | 4 / **37 667** / 20 / 6 |

1. **Not a cache miss.** Each warm turn reads the previous turn's prompt from the cache (31 223, then 37 667).
   The only fresh write is the one-time 6 444 tokens of turn 2.
2. **Not replayed messages.** notrecode does not pass `--replay-user-messages`; no `isReplay` line was printed.
3. **Not the system prompt or our framing.** Both modes sent the same 29 781-char system block. The `uuid`,
   `session_id` and `parent_tool_use_id` keys on a warm stdin line are not part of the prompt; the transcripts hold
   the same 77-char user entry in both modes.
4. **Cause: the account's claude.ai MCP connectors.** Claude Code connects the login's claude.ai connectors (here
   "claude.ai Claude Data", "Claude Docs" and "Github Najar Brain") in the background. A warm process has finished by
   its second turn and announces them once. That turn's transcript gains a `deferred_tools_delta` (15.5 k chars),
   an `mcp_instructions_delta` (5 k chars) and a "tools just became available" block (14.8 k chars). `init` goes from
   27 to 136 tools. That is the 6 444-token write, and it stays in every later prompt (+6.4 k per turn, the +16 %).
   A per-turn process answers its one prompt before the connectors are ready, so it never carries them: its
   third `init` even listed 0 MCP servers. The per-turn mode is the anomaly. It silently runs without the person's
   connectors.
5. **Fix: not ours to make in the turn.** Leaving the connectors out of warm turns would make both modes equally
   blind to them. If a person wants Claude Code turns without them, that is a separate, opt-in setting that turns
   off Claude Code's claude.ai connectors for notrecode turns. ⚠ The switch that does it is not verified, so nothing
   is built. The gap is the connectors, not the warm session itself. ⚠ That both modes cost the same without connectors
   is expected but not measured (no connector-free login was run).

## Compacting an open session

The spool keeps reader starts and the session identity across a keeper crash. The start-up sweep removes the record of an
ended session only, when no retry and no resend can read it. Before lines of an open session may be cut:

1. The end of each run's reader position is durable: a finished run frees its lines, a lost one does not.
2. Recovery keeps the task outputs, command ids and message names that `SessionReadings.resends` reads.
3. The start of a reader that is away for now is kept.
4. An unknown start keeps everything. A spool with an `Unrecorded` entry let a reader go on before its start was on
   disk (full disk, slow sync): none of its lines are cut while the session is open.
5. Tests cover every crash point and readers that reconnect at the same time.

## Open items

- [x] A warm session with an open permission request is not closed as idle or to make room, so its keeper no longer leaves while a request waits; done by `49f4494bb229` with its own tests (`plugins/agent-runtimes/test/keeper-closing.system.test.ts`) ^kp7asw3d #internal
- [x] Close a Claude turn when its result names only the first 64 messages and the remaining commands completed. Live tracking, stop and replay without resending passed in session-tracker.test.ts on Emi (ea9c94213d4c07a9). ^rnstk27k #internal
- [x] A coordinator that sends its finished subagent more work is told when that turn ends, as it was for the first brief (red 1080c82af4150149, green 5ae15062a50f031c) ^brfs2nd7 #internal
- [x] A thread that takes over settings without an approval setting no longer keeps an empty one, which refused every later settings change there (red f60508e5bbcc11e8, green 5ae15062a50f031c) ^cpyset4k #internal
- [x] A later brief from a coordinator that is a CLI agent (its calls come through the MCP server) reports too, and a finished child whose report trigger ended itself without firing (a batch mate's run record was gone) is reported within a minute, also while it is busy; both seen live on 2026-12-28: runs 8ed1bb1a and 66a3ab9c were each reported once, into one turn of their coordinator; dc605281 was picked up at the restart and reported at 01:09 ^brfs5mcp #internal
- [ ] Why a delegated child's run has no record at all (one of three in a batch of 2026-12-26, and the batches whose triggers ended on 2026-12-25) is not known; waits because no fresh case is at hand; starts with the next child reported as never started ^gnrvn6rc #internal
- [x] A coordinator's mail handed to a running CLI turn that ends without reading it goes back to the child's queue, and the turn that reads it then reports, once, also after a restart in between (red 59480674269ede86, green 2aa74846c9fcc299; tests in later-briefs.test.ts). The case of 27 December, 23:40 was not this one: that mail was sent without waking ^brfs3gap #internal
- [ ] See one such mail reported on the live server; waits for the next one after this is live; until then it is proven with a stand-in CLI turn only ^brfs7rvw #internal
- [ ] A queued brief deleted or merged before it is sent leaves its row in `delegation_briefs`; harmless and small, so it waits; starts with the next change of that table ^brfs6rws #internal
- [x] A parent whose subagent stopped on a limit reads in its one report "stopped on a limit, continues by itself on <CLI>" or "at <time>", never "failed" first; another subagent with the same title or naming its thread, or an archived/stopped child, cancels the resume and the parent is told once why, which child, and to send a message; a promised resume that cannot start tells the parent once it failed after all (red f1a35946f0485446, green e6a0571853303326) ^rsmtp4rt #internal
  Seen on 28 December: at 02:41 about 20 subagents stopped on the five-hour limit of their provider and each parent read "failed"; at 02:44 they were started again on the fallback account and no parent was told. Three (6e3e8bb2, 5a6c55eb, b24ab1d2) had started a second subagent for the same work by then.
  A thread nobody delegated (9cb15bd9) stopped on the same limit and was not started again. The code does this on purpose only in part: the resume is written for delegated subagents and reads the delegation records, where such a thread has none; no decision says it should stay stopped. Decide that when this is built.
- [ ] A subagent that fell back to another CLI returns to its set model: once the set account has room again its next turn uses it, and a route the coordinator sets wins over an old fallback. Source: the report of coordinator thread 410b1e95 on 28 December (steering, or setting the account and mailing it, started the next turn on the fallback again, although the stored route named the set model); not checked in the code. Starts after 4 January ^fbkrte7m #internal
  28 December: likely cause of the steering half: `agent.steer` on the last run copies that run's agent and model; naming the last run from before the fallback starts it on the set model. The half with a set account plus a mail is not explained.
- [ ] A thread nobody delegated that stops on a limit is started again after the reset by the same rules as a subagent, and if that fails, whoever created the thread is told: no stopped work stays silent. Today it is not started again, since the resume reads delegation records and it has none. Later item; starts when the two repairs around it are on main and the coordinator names it ^q8n3v6bt #internal
  Decided on 28 December by the orchestrator; the owner may veto.
- [ ] The other half of the given-away resume has no test: another subagent whose task names the stopped child's thread id (the full id or its first 8) must also cancel it, and only the same-title half is proven. Waits because nothing here is wrong; starts with the next change to limit-resume.ts ^d7n2k4qs #internal
- [ ] Two notices about a stopped subagent ("failed after all", "not started again") can reach the parent twice: one exit covers the post and the wake, so when the post went through and only the wake failed, the record is put back and the next sweep posts again. Read in the code on 28 December, not tried. Wanted: once posted, only the wake is tried again. Starts with the next change to these notices in plugins/delegation/src/plugin.ts ^ntc2wk7p #internal
- [x] After a server start, the check for unread input (`resumeUnread`) could give a thread back to the CLI that ran there before, in a person's name (seen 28 Dec 2026). It now uses the thread's present agent and route, waits when that agent has no room, and carries the name of the message's writer. Five cases failed before and pass now (`cd10578c445d533f`). ^nrdbt4st
- [ ] `agent.turn.room` answers null for every native agent: nothing reads whether the accounts of its provider are spent. So the unread check at a server start can start a native agent that has no room; the turn then stops at its own limit. Needs a room reading for native providers; starts again when someone builds one. ^ntvrm4st
- [ ] `followUp` in `plugins/agent-runtimes/src/plugin.ts` starts the turn for input that arrived while a turn was ending under the caller's name, as the start pass did (read in code, not reproduced). Look at it after `^nrdbt4st` has landed. ^fwpnm4st
- [x] A subagent that stops on a limit before it wrote anything is reported with its previous answer, which reads as the new result (real case, 28 December 2026). Say "wrote nothing before it stopped"; an older answer may appear only marked as older, with its time. Red test first. Starts after the unread check. Proof: red `1274e4cef885e371` (1 red of 10, the point-2 case), green `8a2ceb45fc040ce5` (8 files, 75 tests), handover `42f484514ec571c2` green. ^rprtxt4s
- [ ] Unproven: that a promised restart after a limit really starts, seen on a real case. The first one (28 December 2026) told the parent correctly, but was cancelled on purpose before its time. Take the next natural limit on an allowed account; never provoke one. ^rsmprv4k
- [x] The test "runs on the model the thread is set to when an agent's mail waits" (`unread-foreign-route.system.test.ts`) failed once in `a84151f0ad410e33`: it stops waiting at Codex's first message, which can still be empty. Wait for its text instead. Goes with `^rprtxt4s`. Proof: system `b0a202a88a0285d3` green (1 file, 20 tests). ^wtfrtxt4
- [ ] A fallback account counts as having room until 100 % is used, so a stopped turn can move to one with 0.36 % left and stop again at once (28 Dec 2026). `stopBeforeFullPercent` seems to cover only accounts that can be billed extra (read, not tried); an account's own `maximums` may do it today. Nothing is built until the owner has decided about that setting. ^nrfbk4st
- [ ] When the limit sweep claims a stopped child in the moment before its report is written, the parent hears nothing of the stop; if the new turn then cannot start, it hears of it only from the 30-minute look at silent children (read in the code while repairing a test, not seen live). Rare, so it waits for the next change to the limit resume. ^swpfrst4
- [x] A coordinator whose last report of a subagent was failed or cancelled hears once when that subagent's next turn completes, with its result ("went on by itself and finished"), also after a restart and when tools-core messages start it; silent after a success, when another path reports it, or the child mailed it (red 2a86a6ef68c1173a, green 6d0b56c652a39da9; late-finished.test.ts) ^w4k9x7ma #internal
- [x] A Claude turn closes once its result came, whatever number of messages that result leaves out: a message the CLI started and completed before it counts as answered, and a Stop without force ends a turn whose CLI is idle. A message not started yet still keeps the turn open; all 26 recorded captures agree with the rule. Tests in session-tracker.test.ts ^sttrn7kd #internal
- [x] Shown on a scratch server, with a stand-in CLI that leaves a message out of its result: the turn closes, and a Stop without force ends it when the CLI never says the message is done. Both time out without the repair; tests in claude-stop.system.test.ts ^stcvw4qh #internal
- [ ] Look for a step after the result whose failure keeps a Claude turn open; none was found by reading, so nothing was changed. Starts when a turn sticks again although its result came ^stcvs6pn #internal
- [ ] Compact the spool of a session that is still open (request 168f39d2). Stopped on purpose on 27 Dec (e6d0e722): a message sent twice is worse than a full disk. Only ended sessions are swept. Resume once the five conditions under "Compacting an open session" hold. ^sp7crs42

## Open work from the December 7 list

- [ ] **NOT STARTED** `claude-live.system.test.ts` leaves processes behind: a green run (84 of 84, emi, main 7bdb46c5f587, 2026-12-24) ended with two session keepers and two children still working, which the leak check stopped. Find the cases that start them and end them there (mail d44bbb2e) ^cv7kp3rn
