---
work: plan
id: rtmhrd24
workstream: rcjhw814
short: Hardening
audience: internal
---

# Hardening the wrapped-CLI + keeper runtime (2026-12-11)

Owner (2026-12-11): "we have to plan to fix all possible issues from this design so we end up with the best", and keep
a fallback "if we really can't get an excellent implementation of the current design". The design is the one in
[claude-runtime.md](claude-runtime.md): the official `claude` / `codex` CLI per account profile, run under a keeper,
behind a durable inbox, warm sessions opt-in. Planner: p1-runtimeplan for the web-ux lead, read-only on `main@origin`
`a77b44a8`. Status: `PREFERRED` until the owner confirms. Evidence: the quality reports of 2026-12-11
(`research/lead-tools/qs-2026-12-11.md` = **Q1**, `qs-2026-12-11b.md` = **Q2**, `qs-2026-12-11-codex.md` = **QC**,
`qs-remote-2026-12-11.md` = **QR**, `daily-driver-checklist-2026-12-11.md` = **DD**, all outside the repo) and every
main commit since 2026-12-09 touching `plugins/agent-runtimes`, `plugins/runs` or `plugins/agent-loop` (110, the
runtime ones below).

## 1. Every failure of the last 3 days, by failure mode

✓ fixed on main (commit), ○ open, ⚠ claim not re-driven. Web-only polish rows of the reports (copy label, `#login`,
Cmd+F…) are out of scope.

| Mode | ✓ fixed | ○ open |
| ---- | ------- | ------ |
| **A Process lifetime / keeper** | keeper ran the CLI before any server attached, answer lost (`15f1fd7f`); background agents stopped 10 min after the last result (`8de7f849`); cancel left the CLI running 40 min (`82dd71d9`); Kill lost when the connection closed (`f8093903`); keeper died while the CLI asked → hang (`93036585`); a run whose driving process died stayed `running` (`610c59c2`); cancel with no live drive never settled (`4ad3f2b0`); one failed lease heartbeat let a second process take a live run (`1f872bc4`); a stopped recovery watch left a run `running` (`669fd7c2`); a real warm idle reap was never checked: on cascade (2.1.332) the keeper closed its `claude` 30.7 s after the last result at `claudeIdleMs` 30 s and nothing of the home was left, now the periodic `agent-runtimes/no-orphans` (C9, R9) | idle warm keepers: the cap landed (`d2a193c8`) but Q2 counted 12 alive (not re-counted ⚠); Codex app-server is not under a keeper and its kill reaches only the server pid (`protocol-codex-app-server.ts:497,533`) |
| **B Server restart / takeover** | an ask pending at a takeover → `running` forever after Allow (`5190c486`, QR#1); a warm turn and a pending wake did not survive the server (`1ee77cfd`); REPL first message hung after `serve restart` (Q1#1 → Q2 9/9 ✓ ⚠ cause commit not named); a paused run read idle (`2b8afc22`, `8a6ee224`); boot recovery vs the lapse sweep (`50575d07`); a page left open across `notre-update` + `notre serve` drew `threads.watch`/`messages.watch` contract errors in its panels: a refused read or watch now holds, the shell's one card offers the reload (`62d39ffe`), and the card is offered again after its Later instead of a one-shot offer (`l-dd27-contract27`; DD#27 reproduces on two real bundles, cause measured) | "Allow for this thread" asked again after a takeover (QR#6 ⚠) |
| **C Multiple clients / terminals** | `now` steer refused and the text lost (`02d4bdf0`, `0a590b65`, `ca567e0b`); the queue watched only `agent.turn` (`ca567e0b`); REPL did not print the queued answer (Q1#10 → Q2 ✓); another page never saw Working (`c004adea`, QR#2); a queued message posted as "project" (`4b9ae633`); a message sent while a turn settled was never read (`a77b44a8`); an answered prompt came back as a draft (Q1#5, `03392ac7`); text typed before the ack merged into the sent text: a send empties the composer at once and restores on failure (Q2 D, `62d3e2bf`); stopped tool rows stayed Running: external turns now post the same interruption notice and event as native turns (`external.system.test.ts`), which the timeline reads as Stopped (`54f5467c`, QR#10); Working showed the previous turn's age until the new prompt arrived: both clocks now stop at another run's answer and the composer ignores another run's cached start (QR#7, `timeline.test.ts`) | "Waiting for you" while an approved tool runs (Q2 F) |
| **D Remote hosts** | a paired server's silent link read online forever (`l-x4-link-heartbeat`, QR#3); a `fleet.exec` turn silent for 1 min says so (`c58d8cff`); a fleet thread's Where card named this machine and its folder: `host.where` now asks the paired server and offers no editor here (QR#4, l-qr4-where); cascade slept under SSH work: SSH sessions hold logind sleep inhibitors, the land gates and `remote-test.sh` hold `systemd-inhibit` only while they run, and the m1 lander never sleeps on AC with its lid open (DD#24, nixfiles `750628ee`, `00f7b06f`); the Mac list showed a waiting cascade turn as Idle: the page's turn feed was this server's `agent.events` only, and now also merges `web.serverTurns`, each paired server's steps without deltas (QR#5, l-qr5-turns; the list now clears Running and refreshes on `Interrupted` without a local lifecycle, `turn-steps.test.ts`; external CLI notices tracked under QR#10); an open fleet thread's composer poll read the thread and its runs over the link every 10 s: `presence.list` is now one read of that server's own presence, which lists its viewers (QR#11, l-qr11-presence; owner pick B over no poll) | F6 never captured, S12 shipped without it (DD#10 ⚠) |
| **E Delivery uncertainty** | Retry of a turn whose CLI never started looped on `lostDispatch` (`ac8608c3`); answer posted twice / lost between post, Ack and Done (`ca782473`); the printed fresh-session hint queued a run that never ran (`ec8cf696`, Q2 A); `runs retry` exited 0 on failure (Q1#3 → Q2 ✓); a refused wake left a stray message (`3541233a`); a fan-out child read before its row existed (`938fa710`) | Resend with the same uuid is proven only for a *completed* message, not `queued`/`started` (claude-runtime D4.2 ⚠) |
| **F Approvals / asks** | a piped ask exited instead of waiting (`356087b7`, Q1#3); "a CLI turn cannot ask" told to a CLI that asks (`a57ccb7d`, Q2 C); a question parked before it was stored (`e9419886`, `e7d3041a`) | none Claude-side beyond B's QR#6 |
| **G CLI output drift** | the 10-min background ceiling, a silent CLI behaviour change, now set by env (`8de7f849`); a warm wake prints no `init`, the model flipped (`ab8821c0`, `8182a100`) | **latent, found here**: one unknown content block (`redacted_thinking`, `server_tool_use`, `image`…) fails the whole `ClaudeLine` union and the assistant line is **dropped silently** (`protocols.ts:39,92,122,162-163`); background launch is detected by the English string "Async agent launched successfully." (`protocols.ts:154-157`); no version probe, no `notre doctor` line, captures exist for 2.1.314/2.1.332 only |
| **H Warm sessions / steer** | a new `claude` every warm turn (`43a4843e`, Q1#11); idle cap 6 → per-2 GB ≤ 16 (`2b5aea26`, `d2a193c8`); Now drains what the CLI queued (`f3913789`); live-stdin steer and wake runs (`b62a8fce`, `cbf0b009`); a background Claude subagent read succeeded or failed while it still ran (DD §3, `326387ff`); a mid-turn plain steer on warm was never hit (Q2): `notre threads steer` during a real Bash call went out as `priority: "next"` and the turn's one result answered both, three turns on one `claude` (capture `real-warm-steer`, R9); a warm turn ran forever on the owner's install (2026-12-12, the 2026-12-12 stuck-warm incident; its raw capture was not versioned): a newer attach to the session keeper (a wake's drive; the newest attach wins) cut off a user turn just after it wrote its message, the wake read the answer, the next run wrote the same uuid again and `claude` 2.1.314 drops a uuid it already read; the `notre-update` takeover only waited its 15-min drain cap because `KeeperTurns.handOver` named `session-…` keeper ids: the next run now settles from the answer the session already gave and the hand-over names run ids (`961eae3a`, R4.3) | per-turn turns silently lack the account's claude.ai connectors (claude-runtime §5) |
| **I Quota / routing** | a picked account made every turn strict, and strict admission refused on a quota read the busy machine could not finish in 5 s ("quota unknown: claude did not answer within 5s"): admission now never runs a CLI read, decides on the recorded readings, runs an unread quota as `unknown` and re-reads in the background (`89158d3e`, l-hot1-quota-probe, after `fad2b5f8` l-d6-route); delegation ran a claude model on codex (`64c641e9`); meter 0 turns (`b11414fc`); web first send ignored the saved route (`ccb879b4`, Q1#2); bare model id (`49b9da0a`); short thread id refused (`c8940187`); a quota failure hid its reason, printed UTC and offered no other account (QC#6), and the CLI listed no Codex models (QC#8) (`f9a9e8c3`); the new composer read "Choose model" over a saved default (QC#9, `5f5bd6e2`); the header chip read "Unknown" during a thread's first turn: it reads the thread's effective route until an answer records one (Q2 E, `36452e46`); a bare `agent.run {threadId,message}` on a claude-code/haiku thread ran on the native loop ("No configured provider can serve model"): the thread's own route or model now picks its runtime like the caller's (QR#12, l-qr12-thread-runtime) | `CLAUDE_CODE_ENTRYPOINT` unset, the `sdk-cli` label may drain the 5 h window faster (dshfiles `claude-cli.ts:488` ⚠) |
| **J Codex parity** | ask-mode ran read-only `exec` (`92066d3e`); pictures and workers in ask mode (`c961321a`); unanswered mid-turn requests (`22d3b3a9`); blind approvals and an ignored Allow for this thread (QC#1, `68a5fb63`); Stop let the tool run 86 s (QC#2, `c9705afd`: turn/interrupt, 3 s, SIGKILL; the sandbox dies with codex, checked 2026-12-11); a TTY chat hung on a prompt answered elsewhere (QC#3) and the REPL printed no answer after `/approve` and had no `/stop` (QC#4) (`aaffb35a`); `/now` dropped the text (QC#5, `494e2511`); a failed fallback lease lost the CLI's quota refusal on `runs retry`: the external activity now commits that refusal and the lease hint (QC#7, `quota-wait.system.test.ts`, shared turn path; real Codex not re-driven) | `request_user_input` never reaches a card (QC#10 ⚠) |

Counts (truth pass 2026-12-12 on main): **fixed 70, open 14** (A 10/2, B 6/2, C 10/1, D 6/1, E 6/1, F 3/0, G 2/3, H 7/2, I 11/1, J 9/1 — one row per
cited commit or report item). Modes A, E, F and J are close to closed; D (remote) is the largest open mode; G stays the latent risk.

## 2. Invariants, gaps and the proof that keeps each fixed

| Mode | Invariant that must hold | Remaining gap | Proof |
| ---- | ------------------------ | ------------- | ----- |
| A | Every CLI process has exactly one live owner (a keeper with an owner pid); it ends within `killGraceMs` of a cancel, its group included; an idle one ends at `idleMs`. | Codex has no keeper and no group kill. | Chaos matrix §2.2 cells A*; periodic `agent-runtimes/no-orphans` after the real smoke: zero processes carrying the scratch `NOTRECODE_HOME` 30 s after a stop (Ctrl-C or SIGTERM). |
| B | A takeover hands every live turn, ask and wake to the new server; grants ("Allow for this thread") are durable rows, not drive memory. | QR#6 grant lost. Fix-B fixed: recovery map `669fd7c2`, one CLI home per account (`l-fixb-home`, `l-fixb-merge`). | Chaos cells B*; a takeover test with a grant. |
| C | One durable order per thread; every client sees the same run state from the same events; a send answers a row id before the draft clears. | Q2 D, F; QR#7, #10. | Pure web update tests (fast); one two-page system test. |
| D | A remote turn's state reaches every viewer within 2 × heartbeat of a change, or the viewer says the machine is offline. | F6 capture; QR#4, #5. | Chaos cells D* through a blackhole proxy (§2.2); QR's numbers become a periodic remote check. |
| E | Every message ends in exactly one of answered / failed / cancelled / **uncertain**, appears once in the thread, and every printed recovery command runs. | Same-uuid resend after `started`. | Chaos matrix (every cell asserts "once"); `printed-hints.system.test.ts` runs each printed hint verbatim. |
| F | An ask survives restart and keeper loss: answered once, or withdrawn with a reason. | Codex rows. | Chaos cells at `waitingApproval`. |
| G | No stdout line is dropped without a counted, visible trace; an unknown CLI version is named before the first turn. | §1 G. | Conformance suite §2.1 + per-version fixtures + version probe + periodic shape diff. |
| H | Warm and per-turn give the same visible result for the same inputs; warm adds only latency gains and steering. | opt-in until R9 flips it. | Conformance runs every capture in both modes; promotion gate §4 R9. |
| I | A turn runs on the runtime and account its model names, or is refused before a thread or run exists, in the user's words and local time. | QC#6–9, Q2 E. | Unit tests per row. |
| J | Codex meets every A–H invariant the fake app-server can express. | §1 J. | The same conformance and chaos matrix, parameterized by runtime. |

### 2.1 Conformance suite against the fake CLIs

✓ Built (R3). Two layers, both reading every capture in `test/fixtures/claude-live/` (each names its CLI version in
its first `note`, so a new version is one more file, no new code):

1. `conformance.test.ts`, the decode layer: every stdout line is read or known (the transport lines
   `command_lifecycle`/`control_*` decode to no event instead of counting as unhandled), the posted text equals the
   CLI's top-level assistant text, and every tool call is answered (at most the one a stopping capture leaves open).
2. `claude-live.system.test.ts` "recorded sessions on the turn path, in each mode": a CLI per turn replays
   `background-agent-stdin-closed`, a warm session replays `two-turns`, both through `agent.run` on the replaying fake;
   each turn completes and its output carries no `unhandledLines`.
3. The Codex app-server counts the lines it cannot decode (`CodexAppServerSession.unhandledLines`, on the turn's
   output like Claude's); `codex-app-server.test.ts` proves it with `--fake-newer-lines`.

4. `conformance.test.ts` checks each capture's message IDs through the runtime decoder. A message has one result
   or was withdrawn unanswered. Sending it again under a second name cannot earn a second result. The focused file
   passed all four tests. Replaying steer and interrupt stdin timing on the turn path remains unverified.

### 2.2 Chaos matrix

`plugins/agent-runtimes/test/chaos.system.test.ts`, one shared fake per file. The fake takes
`FAKE_CLAUDE_GATE=<step>`: it writes `gate:<step>` to a FIFO and blocks until released, so the test kills at an exact
step, no sleeps. Victims × steps:

1. Victims: server (`SIGKILL` the test kernel's drive, then boot a second kernel on the same home), keeper
   (`SIGKILL` its pid from the record), CLI (`SIGKILL` the child pid from the spool).
2. Steps: launch authorized / CLI spawned, no line / mid-tool / waiting approval / result printed, not posted / posted,
   not Acked / Acked, not Done / wake pending.
3. Each cell asserts: the thread holds the answer **once or never**; the run settles in ≤ 1 lease + 1 sweep in one of
   the four states; an `uncertain` run's printed command runs; no process of the scratch home remains. Deterministic:
   the kill happens only while the fake is parked on its gate, and the settle wait is on the run's state event, not
   a timer (`leaseMs`/`sweepMs` set low in the test kernel).
4. Cells already covered by `keeper.system.test.ts`, `keeper-delivery.system.test.ts`, `claude-live.system.test.ts`
   and `external-receipt-recovery.system.test.ts` link to the existing test instead of a copy (rule 15); the table in
   the test file names each cell's owner test.
5. Remote: an in-process TCP proxy between the paired servers (and between a worker and `fleet.exec`) drops both
   directions for N s; cells: mid-turn, waiting approval, takeover during the drop.
6. Bounded: R4 lands the harness and every cell. A red cell lands as `it.fails` naming its fix row (R4.1, R4.2… added
   to §4 by the R4 executor, one per root cause), so it turns red the day it is fixed; R4 never blocks R5–R12.
7. Runtime is a parameter: the Codex cells (R4b) reuse the matrix with `fake-app-server.mjs` gated the same way.

### 2.3 Real-CLI smoke per provider version

`verification/src/checks/clis.ts` gains `agent-runtimes/claude-shape` and `agent-runtimes/codex-shape` (spend class:
tokens, cheapest model). Each re-records three scenarios with `poc/claude-live-capture/capture.mjs` (two turns,
`next` during a running tool, a background Agent) and diffs the **shape** — line types, subtypes, key sets, the
lifecycle order — against the committed fixtures of the nearest version. A diff fails with the new fixture written to
`verification/results/` and the changed keys listed. Run weekly and after every `claude`/`codex` update on the fleet.

## 3. CLI drift defense

1. ✓ **Versions from the captures** (R2): no per-version folders; each capture's first `note` names its version, and
   `claudeCodeProtocol.testedVersions` (`2.1.314`, `2.1.332`) is kept equal to them by `claude-live-captures.test.ts`.
2. ✓ **Decode with unknown passthrough** (R1): each content block decodes on its own; `redacted_thinking` is known and
   skipped; an unknown block becomes an `Unhandled` part the process readers count in `unhandledLines` (one per line),
   shown on the turn's output (`runs get`). An unknown line type is counted the same way. A background launch is read
   from the line's `tool_use_result.isAsync`, not the English text.
3. ✓ **Version check** (R2): `harness.versions` (already cached by path, size and mtime) compares the installed CLI
   with the protocol's `testedVersions` (`tested: within | newer | older`, `testedAgainst`), and `notre doctor` has a
   `clis` check that warns with both versions and `notre harness plan --providers <cli> --target-version <recorded>`.
   Not built: a notice on the first turn (a follow-up if the doctor line proves too quiet).

## 4. Slices (≤ 1 day each, failing test first, each lands alone)

| # | Slice | Files | Failing-first test (red today because…) |
| - | ----- | ----- | --------------------------------------- |
| R1 ✓ | Tolerant Claude decode (`3f348d24`) | `protocols.ts`, `process.ts`, `remote-process.ts`, `readable-events.ts`, `turn.ts` | `protocols.test.ts` "keeps the text of an assistant line that also carries redacted thinking and a block of a newer CLI", "reads the background launch from the line's tool_use_result"; `external.system.test.ts` "a content block of a newer CLI leaves its line's answer…" (red on main: the answer was dropped) |
| R2 ✓ | CLI version against the recorded ones (`936507b3`) | `agent-runtime-contracts` (`testedVersions`, target `tested`), `protocols.ts`, `plugin.ts`, `ai-accounts/src/version-inventory.ts`, `runtime/src/doctor-plugin.ts` | `harness-versions.system.test.ts` "a CLI outside the versions its runtime was recorded on says which way…"; `doctor.test.ts` "a CLI newer or older than the versions notrecode recorded is a warning…"; `claude-live-captures.test.ts` keeps `testedVersions` equal to the captures |
| R3 ✓ | Conformance suite §2.1 | `protocols.ts` (transport lines known), `protocol-codex-app-server.ts` (real count), new `conformance.test.ts`, `claude-live.system.test.ts`, `codex-app-server.test.ts` | "no recorded line is unhandled" (red: `command_lifecycle` counted), the per-turn and warm turn-path cases (red: `unhandledLines` on the output), Codex "lines it cannot read are counted" (red: always 0) |
| R4 ✓ | Chaos harness + matrix §2.2 for Claude | new `chaos.system.test.ts` (the matrix as data, each cell naming its owner test or a row below), `harness.ts` (`keeperOf`, `gone` shared) | "every cell names the test that proves it, or the plan row that will"; new cells "a CLI killed mid-turn…" and "a keeper killed mid-turn while its server lives…" (both green: the run fails with its recovery hint and no process stays) |
| R4.1 ✓ | Chaos cell: keeper killed while a warm session's wake is pending | `claude-live.system.test.ts` | "a session keeper killed while a background task is pending leaves no claude running and no wake pending forever" (green on arrival: the keeper's CLI and the pending wake go with it) |
| R4.2 ✓ | Chaos cell: CLI killed mid-turn on a warm session | `claude-live.system.test.ts` (`sessionKeeper` now waits for the record and skips `.wake.json`) | "a warm CLI killed mid-turn is resumed once by the same run, which completes" (red before `l-cli-exit-resumes`: the run failed; ask 3xg3jv0r), "a warm CLI killed again after its resume fails the turn, and the next turn resumes the session" |
| R4.3 ✓ | Chaos cells: another reader attaches beside a warm turn; the hand-over names warm runs | `chaos.system.test.ts` cell `server/displaced/warm` → `claude-live.system.test.ts`; `KeeperTurns.handOver` (owner: hot4-stuck-warm, `961eae3a`) | "a reader attaching beside a live turn reads the same lines without cutting the turn off" (since `63fd1e25` readers share a session; before it the newest attach won and the cell proved the cut turn failed once); `serverDiesMidTurn` (cell `server/mid-turn/warm`) asserts `KeeperTurns.handOver()` includes the run id (red: it named `session-…` keeper ids) |
| R4.4 ✓ | Chaos cell: a take-over drains and exits while a steered warm turn runs | `apps/cli/src/serve-handoff.ts` (`recoverUnclaimed`: the unscoped pass runs in the server's scope, never under a 30 s timeout; every boot, not only a take-over), `agent-runtimes/src/turn.ts` (`resumedWarm` waits for the steers the session read), `history.ts` (`steeredFor`) | `serve-takeover.system.test.ts` "adopts a steered warm Claude turn after the old server left: the turn completes and both answers are posted once" (red: the adopted drive was cut at the 30 s cap, the run stayed `running`, the keeper stopped the CLI and the steer's answer was posted by no run); `claude-live.system.test.ts` "a steer during the turn survives a takeover…" |
| R4b | Chaos matrix for Codex | `fake-app-server.mjs` gate, `chaos.system.test.ts` | the same cells on the app-server, after R5 |
| R5 ✓ | Codex Stop kills the tool | `protocol-codex-app-server.ts:497,533` (kill the process group, `turn/interrupt` first), `turn.ts` cancel path | `codex-app-server.test.ts` on the fake: "Stop during a running command ends the command and the server in ≤ killGraceMs, run cancelled" (red: 86 s, QC#2). Green 2026-12-12: the run-level case in 1.3 s, the interrupt-and-kill fix landed as `c9705afd` (see §5) |
| R6 | Codex approval card shows the call | `codex-server-requests.ts`, approval payload | "a shell ask carries its command line, a file_change its patch" (red: tool+digest only, QC#1); "Allow for this thread answers the next same-kind ask" |
| R7 ◐ | Grants survive takeover | `plugins/runs/src/approval-grants.ts` (one stored grants table), `agent-runtimes/src/turn.ts`, `agent-loop/src/turn.ts` (both read it) | `keeper.system.test.ts` "Allow for this thread before a hand-over is honoured after it" (written failing-first; red: the new server asked again and the run stayed `waitingApproval`, QR#6). Unverified on the M4 (no test runs allowed there): run it on cascade. |
| R8 | A terminal leaves a prompt answered elsewhere | `apps/cli` chat/repl approval prompt | PTY test "an ask answered by `notre runs approve` clears the chat's prompt and prints the answer" (red, QC#3/#4); REPL `/stop` |
| R9 ✓ | Warm promotion gate | `plugin.ts` default of `claudeSessions` | flipped on 2026-12-17: R3 and R4 green in warm mode, R4.3 and R4.4 green, `agent-runtimes/no-orphans` green, mid-turn plain steer captured (`real-warm-steer.ndjson`). Default true with 10 min idle; `claudeSessions false` keeps one CLI per turn |
| R9.1 ✓ DECIDED (owner, 2026-12-11) | `notre serve` stop and warm keepers | A chosen: a stop (Ctrl-C or SIGTERM) or a restart leaves warm sessions working under their keepers, and the next server adopts them and posts what they produced meanwhile. Implemented: `serve-handoff.ts` (`handOver({warmOnly})`), `keeper/turns.ts` (`handOver({warmOnly})`), `process.ts` (`KeeperTurns.hold({session})`) | `serve-takeover.system.test.ts` "Ctrl-C on `notre serve` leaves a warm session working, and the next server adopts it" |
| R10 | Remote chaos + periodic remote check | `chaos.system.test.ts` remote cells, `verification/src/checks/` | "a 2-way drop of 31 s during a turn: offline line ≤ 2 × heartbeat, answer once after" (QR numbers) |
| R11 | Real-CLI shape checks §2.3 | `verification/src/checks/clis.ts`, `capture.mjs` | `verification/test/periodic.test.ts` lists the two ids; a doctored fixture makes the shape diff fail |
| R12 | Quota and routing words | `codex-failure.ts`, `ai-accounts`, web model chip | "a quota failure names the reset in local time and one command" (QC#6); Codex ids in `notre models list` (QC#8); the chip shows the saved default and never `Unknown` (QC#9, Q2 E) |
| R13 | Multi-client run states on the web | `apps/web/src/web/shell/thread/thread-view-part.ts`, timeline, sidebar | pure update tests: "text typed after Send stays in the draft, the sent text does not" (Q2 D); "an approved running tool reads Working" (Q2 F); "the timer starts at this run" (QR#7); "a stopped run's tool row reads Stopped" (QR#10) |
| R14 | Remote views | `plugins/web-app/src/server-links.ts`, context panel, thread list | "a fleet thread names its machine and folder" (QR#4); "a peer's waiting turn lists as Waiting for you" (QR#5); "an idle fleet view sends no peer read for 60 s" (QR#11) |
| R15 | Codex steer and questions | `plugin.ts` steer for codex, `codex-server-requests.ts` | "/now on a codex turn queues the text and interrupts" (red: SteerUnsupported drops it, QC#5); a recorded plan-mode capture decides QC#10 before any code |
| R16 ◐ | Quota label measurement | `protocols.ts` environment | measure window drain with and without `CLAUDE_CODE_ENTRYPOINT` (one periodic check, spend class tokens); set it only on a measured gain |

Fix-B (DD#30) is fixed: the recovery map and the orphaned-run failure (`669fd7c2`), one account per CLI home on add,
import and `notre accounts merge-homes` (`l-fixb-home`, `l-fixb-merge`). DD#27 is fixed and its cause measured (below).
Open row not sliced here: F6 waits for a capture (D). Every other open row of §1 has a slice.

DD#27 evidence (2026-12-12, this Mac, two real bundles on a scratch home; no tokens, one `notre serve --port 0` at a time,
stopped by pid). Older bundle = main `8a6ee224` (2026-12-10 21:37, the page), current = main `f008b961` (the server),
both `node apps/cli/build.ts --no-binaries`; a headless Chromium page opened a thread on the old build, then the new
bundle's `notre serve` replaced the old server on the same home and port. Console, every request/response and the DOM were
captured, and the page recorded its own timeline (`performance.now`). Result: the new server closed the page's socket at
2253 ms (1001), the page reconnected at 2265 ms, drew `threads.watch` and `messages.watch` fingerprint errors at
2644.8 ms, the served `/views/manifest.json` answered the new build `bH94eG_o` at ~2650 ms and the page's own card
("Server restarted · Reload") went up at 2662.8 ms. **The manifest check did not miss the new build**: it fetched the new
manifest and named it, ~970 ms after the takeover command and 18 ms after the refusals were already drawn. The transport
resubscribes the page's watches on the welcome frame, and the page's own build check is a later async round (fetch,
decode, dynamic import of `build-swap.ts`), so a *refused* watch can reach a panel before the check answers. `62d39ffe`
removed the visible half: a refused read or watch holds and raises the card itself, so no panel draws the error. What it
left is the one-shot offer: the card's Later put it off for good while the held calls still had no other way to the
matching build, so `build-skew.ts` now offers the reload again on the next refused call or look (test
`build-skew-offers.system.test.ts`, which fails on the one-shot offer; repro script and JSON evidence in
`agent-web-ux-contract27/.tmp/repro/`, not committed).

R5 check (2026-12-11, cascade, codex-cli 0.174.0): `codex sandbox -- sh -c 'sleep …'` killed with SIGKILL, by pid and
by process group, left no process: codex starts commands under `bwrap --die-with-parent --as-pid-1 --unshare-pid`, so
the sandbox's pid namespace dies with codex. The app-server path uses the same sandbox (⚠ not re-driven through
`app-server` itself). No group-kill or cgroup fix is needed; Stop's turn/interrupt + SIGKILL (`21b620471ac2`) stands.

R9 evidence (2026-12-12, cascade, Claude Code 2.1.332, Claude Work, haiku; a scratch `notre serve --port 0` with
`claudeSessions` on, the real `claude` behind a recording tee): three turns and a steer ran on one `claude` and one
keeper; the steer went out as `priority: "next"` during a 20 s Bash call and the turn's one result listed both uuids
(fixture `real-warm-steer.ndjson`, asserted by `claude-live-captures.test.ts` and read by the conformance suite); at
`claudeIdleMs` 30 s the keeper closed the CLI (exit 0) and the next turn started a new `claude`; 30 s after `serve`
stopped no process of the home remained. `agent-runtimes/no-orphans` repeats it at 5 s idle (green 2026-12-12). With
the default 10 min idle a warm keeper, its `claude` and the MCP gateway outlive a `serve` stop by design, so a
restarted server re-attaches; they end at `claudeIdleMs`. A warm turn displaced by a newer attach hung the owner's
install the same night (H); R4.3 fixed it (`961eae3a`).

R16 numbers (same day and setup, five one-line turns on one thread, CLI-reported `usage` per result):

| Mode | CLI processes | input | cache write | cache read | output | cost (sum) | CLI stdin → result, turns 2–5 |
| ---- | ------------- | ----- | ----------- | ---------- | ------ | ---------- | ----------------------------- |
| warm | 1 | 10 | 35 038 | 209 682 | 270 | $0.0411 | 0.90–1.03 s |
| per turn (`--resume`) | 5 | 10 | 35 122 | 209 940 | 348 | $0.0414 | 3.69–3.80 s |

Tokens and cost are the same within 1%: a resumed CLI re-reads the same cached prefix (~49 k tokens a turn, mostly
the system prompt and tools), so warm saves about 2.8 s of CLI start per follow-up turn, not tokens. The
`rate_limit_event` windows move in whole percents (five_hour 0.12, seven_day 0.34 before and after), so the
`CLAUDE_CODE_ENTRYPOINT` drain question needs a longer periodic run; it stays open.

Order (council r1: Codex Stop is a side-effect risk, so it does not wait): R1 ∥ R5 → R2 → R3 → R4, then R6–R8,
R13–R15 in parallel (disjoint files), R4b after R5, R10, R11, R12, R16, and R9 last. Chunks: {R1,R2,R3} one
executor; {R4,R4b,R7} keeper owner; {R5,R6,R15} Codex owner; {R8} CLI owner; {R13,R14} web; {R10,R11}; {R12,R16}.
Every slice is mechanical: the test names above are the acceptance.

## 5. Fallback: where a Claude turn's tools come from (DEFERRED)

If R1–R10 cannot make the wrapped Claude Code excellent, the next design changes **who owns the tools**, not the
subscription path. Verified 2026-12-11:

| | Process / auth | Tools | Steer, resume, fork | Pros | Cons |
| - | - | - | - | - | - |
| **notrecode today** | official `claude -p` stream-json under a keeper, per account profile (`protocols.ts:449-466`) | Claude Code's native tools + notrecode's over the MCP gateway (`--allowedTools mcp__<gateway>`, `protocols.ts:421-425`) | live-stdin `priority:next`, interrupt (warm); `--resume` | Claude Code's subagents, background tasks, skills and connectors for free; rule 7 | the CLI owns the loop: every drift (§1 G), approval and background rule is Claude Code's |
| **DSH / dshfiles** | official `claude -p` per conversation key, `CLAUDE_CODE_ENTRYPOINT=dsh` (dshfiles `4333826a` `ai-accounts/src/claude-cli.ts:483-489`) | **none native**: `--tools ''`, `--strict-mcp-config`, harness tools over an MCP bridge, `--setting-sources ''`, `--no-session-persistence` (`:478,490-513`) | the harness replays its own transcript; no CLI session | harness owns tools, approvals, transcript and recovery; drift shrinks to the text/tool-call stream | no Claude Code subagents, background tasks, skills or connectors; every tool reimplemented |
| **t3code** | `@anthropic-ai/claude-agent-sdk` ^0.3.321 (`apps/server/package.json:37`), which runs the Claude Code executable (`pathToClaudeCodeExecutable`, t3code `6c0626ae` `ClaudeAdapterV2.ts:1297,1447`) | native, with `canUseTool` in every mode (`:1679-1680`) | `permissionMode`, `resume`, `resumeSessionAt` (`:1287-1290,1434-1437,1854-1878`), `forkSession` (`:47,1016,2390`) | typed SDK instead of parsing stdout; forks at a message | same CLI behaviour underneath; an npm SDK pin to track; whether subscription login through the SDK is allowed for a third-party product is ⚠ unverified |
| **pi** | its own agent loop calling the Messages API with a claude.ai OAuth token (pi `0c09d43a` `packages/ai/src/auth/oauth/anthropic.ts:15`, `anthropic-messages.ts:1279` `oauth-2025-04-20`) | pi's own | pi's own | full control | **rejected**: extracts the subscription token, golden rule 7, ToS risk |

Recommendation: `DEFERRED` as "Claude tool source per agent: native Claude Code tools (today) vs notrecode tools over MCP
(DSH-style)", a per-agent setting, not a fork: the `claude-code` runtime keeps native tools; a second agent definition
on the same protocol passes `--tools '' --strict-mcp-config` and the gateway. **Trigger**: after R1–R4, either (a) two
CLI releases in a row break a conformance row that a passthrough cannot absorb, or (b) a chaos cell stays red because
the fix needs control Claude Code does not expose (tool cancellation, approval routing), or (c) the owner wants notrecode
tools/approvals uniformly across runtimes. The t3code SDK route reopens only if the SDK's subscription terms are verified.

## Council

Rounds: 1. GPT Sol was not seated: the Codex account had no quota (`codex exec`: usage limit until 22:27). Two
DeepSeek 4.1 Flash seats (maxwell, alan) read this plan with code excerpts; answers in the planner's `.tmp/council/`.

| Seat | Round 1 |
| ---- | ------- |
| DeepSeek Flash (maxwell) | 6/10 |
| DeepSeek Flash (alan) | 4/10 |

Folded in: R4 bounded (`it.fails` + fix rows, never blocks), R4b Codex chaos, R1 counts unknown blocks, R3 reuses
`unhandledLines` and fixes Codex's hardcoded 0 (both checked: `process.ts:657`, `protocol-codex-app-server.ts:548`),
the version cache keyed by path/size/mtime, an old CLI warns instead of refusing, R13–R16 for the unsliced open rows,
and R5 moved up beside R1. Disagreement kept: both seats scored "R1–R4 close every class"; they do not and are not
meant to, the coverage line under §4 says which slice closes which row.

## A long command does not hold a turn: what is left (2026-12-23)

2026-12-27 · byzyrw7v, 52ad26eh, 1bjrwr2y. The warning times in `tools.shellWarningMs` are first guesses
from a few samples. Allow 10 s for `jj status` (0.3 s free, up to 9.2 s held in [open work](open-work-2026-12-07.md)),
60 s for `jj workspace add` (up to 33.7 s in the [workspace benchmark](../../verification/bench/workspace-lock/README.md))
and 60 s otherwise. A warning never ends the command. A full job pool leaves it in the foreground. Only name
a lock holder when the OS identifies both the blocked process and the matching lock.

Owner, 2026-12-23: "should we move long running blocking commands to background jobs after a while?" Claude Code's part is
decided in [09-decisions.md](../09-decisions.md); how others do it is in
[the research note](../../research/long-commands-2026-12-23.md).

- [x] A person's message releases a running command: once the command has run 2 s it moves to the background and the agent reads the message in the same turn, the command alive and one end reported. "Send now" does the same at once. Proved on the built-in shell, a stand-in Claude Code and one real turn ^x2pabn6r
- [ ] The page names the running command and how long it has run next to a message that waits for it, with "Send now" there; screenshots on desktop and phone, and the visual council. Built in thread 611cf21a (`owysqwok`); since `x2pabn6r` the command goes on, so the line and the card say "Not waiting for: <command>" instead of "Stopping" ^1a2kkdm9
- [x] NOTREcode's own `shell.run` hands a long command over as a job after the same wait (`shellDetachAfterMs`), with its id and the output so far, and the job's end wakes the thread ^ec9pt5cx
- [x] A command job survives a server restart, or its loss is reported once on its thread: the loss is reported ^nesm15m2
- [ ] A command Claude Code or Codex runs in its own shell and the server takes along when it stops is told to its thread like one of `shell.run`; today only `shell.run` is covered (left out of nesm15m2) ^kc4vq8zn
- [ ] A terminal whose background server was killed says so, and the background commands it ran are told to their threads without waiting for that project to be served again; today they are told only on the next start there (left out of nesm15m2) ^w7dm3hxt
- [ ] What the first real Claude Code turn (2026-12-24, [measured](../../research/long-commands-2026-12-23.md)) left open: a moved command outlives 30 minutes (the setting is in place, no real run was that long). Done: both kinds of moved command show in the thread's background commands, and a CLI too old for `background_tasks` is named in the thread ^wepda1cs
- [x] Pi gives a command no time limit at all, so one that hangs holds its turn for good: a limit or a move to the background, as a setting (part of `4j6j3qc0`; what three of the five do is in the [table](../../research/long-commands-2026-12-23.md)) ^p4h7wq2c
- [x] An Antigravity turn whose agent has answered but whose process waits for a background command ends, or says what it waits for (part of `4j6j3qc0`; its answer is held back until the command ends, the steps are in the [research note](../../research/long-commands-2026-12-23.md)) ^a6g3tn9x
- [x] OpenCode through its own server, so a person's message reaches a running turn and moves the command at once instead of after 2 minutes (part of `4j6j3qc0`) ^c5r8km4d
- [ ] One real OpenCode turn with a message sent during its command, and one with "Send now": only the stand-in program was used (left out of `c5r8km4d`) ^h6tq3wzn
- [ ] One real Antigravity (`agy`) turn that leaves a command running, and its row seen in a browser on desktop and phone: only the stand-in program was used (left out of `a6g3tn9x`) ^k7p3wd9z
- [ ] One real Copilot turn with a command of 6 minutes: does the turn wait, is the command killed, is its end told (part of `4j6j3qc0`). Tried on 2026-12-24: Copilot refused the command, since nobody could approve it, so it needs a turn where a person approves it. Vibe is answered: it stops the command at 300 s and tells the agent ^v2s9yb6j
- [x] A run of `claude-live.system.test.ts` left keepers with their stand-in CLI working, ended only by the test-leaks guard. Two tests did it (2026-12-24, run `7b1ff8b4dea51e81`): "what it printed while no turn read the session reaches its own thread once" and "a message sent while a wake run reads the session starts a turn". Both end with a background task at work, and a keeper keeps such a session from a reap. The cleanup now stops the session, and a case that leaves one fails ^r7hx3nqc
- [ ] Say for Antigravity, Copilot, OpenCode, Pi and Vibe whether a long command holds the turn, and cover the ones where it does ^4j6j3qc0
- [ ] A plan step that waits for a named event after its declared work was cut off says so where the event is awaited; today only an approval does (left out of t4wc8rk3) ^cw7he4rn
- [x] A plan step whose declared operation fails shows the underlying reason. Source inspection on main `aa5a25fc` confirmed the error handling in `plugins/plans/src/step-runner.ts:721,765,773` and assertions in `plugins/plans/test/starter.test.ts:280,290,300`. No tests run. ^pnrsn4wk
- [ ] When the checks, the guard or the judge of a plan step cannot run, the step names the underlying reason too: `describe` in `plugins/plans/src/condition-probes.ts` still reads only the outer error, while a step's own actions already unwrap it (^pnrsn4wk). Read from the code, not reproduced: first show with a test whether a wrapped `OperationFailed` reaches it; it can start at any time ^pnrsc7kw
- [ ] A plan step whose action refuses with an error of its own because a person has to do it waits for that person, as it does for an operation marked for a person; today the action counts as failed and the plan names it. Waits for the owner's answer on what automations may do; that answer starts it ^pw6ns3dt
- [ ] An approval asked after a step's declared work failed, not cut off, says what failed before a person approves it (left out of t4wc8rk3) ^d3fa9kpx
- [x] A run the live server takes back after its process died reaches the inbox like any other: today an approval it then waits on, or its failure, shows on its thread and in Plans but in nobody's inbox, because the sweep (`settleLapsed` in `plugins/runs/src/runs-plugin.ts`) resumes it outside every operation the inbox follows (seen with t4wc8rk3) ^r8wn4jxc
- [ ] The approval card of a plan step is titled with the step it lets through ("Deploy 0.9.0 to production"), not with the operation's name `plans.step`; the request is built in `plugins/plans/src/conditions.ts` (seen in the pictures of t4wc8rk3) ^h7qk3vzt

## A message that arrives as a turn ends (2026-12-24)

`DECIDED` (orchestrator, 2026-12-24): the end of the turn looks for unread messages, not a timer. The process that ran
the turn does it, because the command that started it may be gone; whoever sends after the run settled starts the next
turn. Before, a message after the turn's last answer, or any message to a turn a server ran for a command, waited for the
next message or a server start.

- [x] A message that joins a turn after its last answer, or a turn a server took from a command, gets one turn of its own ^m7ta3rqe
- [ ] A message sent again after its server died is recognised even when that server had not stored its first answer ^k7sn4rdx
  - Today a server that dies after it posted the message or started the turn, and before the kernel kept the answer, leaves a repeat that is posted twice or refused with "nothing to run".
  - Fix: `messages.send` and `agent.run` write the call's `idempotencyKey` with the message row and the run row, in the same write that creates them, and look there first for a repeat by the same caller in the same thread; the test ends the server between that write and the answer (known gap of the fix for a typed message sent twice, found from reading the code, not reproduced)

## A project's own settings on the shared server (2026-12-24)

`DECIDED` (orchestrator, 2026-12-24): a process does not drive a run whose project has other approvals, trust, tools or
sandbox than it applies; the run waits with the reason and the command that runs it there.

- [x] A server never drives, takes back or sweeps a run of a project with settings it does not apply, and a command started in that project drives it itself ^n4gde8wk
- [x] A run whose thread or project settings could not be read is checked again by itself and starts once they can; a held run with a due timer no longer keeps the server's timer loop awake ^h4gnd7ck
- [x] A held turn shows its reason and the command that runs it in the thread, its row and the inbox, and counts as waiting for you once a person must act; a check that is made again by itself only shows the reason. Until the old terminal server (built 2026-12-23) is replaced it can still drive such a run, in two cases: the run sleeps on a timer that comes due, or it was cut mid-turn and that server started a project while no `notre serve` ran ^h5shwn2d
- [x] The server's own mail, trigger and subagent turns run in a project with its own settings, under those settings; per path (mail, trigger, subagent, compensation, a server whose own folder is looser than the installation) what happens today is reproduced on a scratch home ^s7rct2pd
  - Landed 26 Dec with the item above, `1f4dea9f94e` to `df7abcbd223`. Proof: `held-turn.system.test.ts` (reason, row, inbox), `short-command.test.ts` (a trusted project's turn runs in a process of its own, one nobody trusts waits) and `strict-project-beside-serve.system.test.ts`.
- [ ] One rule for the approval mode of a project. It changes what a person's setting does, so the owner decides ^apm1rzne
- [ ] One rule for the approval mode of a subagent. Done with a test that fails first, for a delegated thread and its own subagents ^apm2cbsq
- [x] A mode a person sets for a thread or a project holds after a settings change and after a restart. It was kept in memory only. Now a thread's is its own `approvals.mode` setting and a project's is a row in the installation's database; one that cannot be read asks, one that cannot be written says so and changes nothing. Proof: `apps/cli/test/approval-mode-restart.test.ts`, red before (2026-12-25) ^apm3kept
- [ ] One list of what the check that holds a run compares ^apm4fxye
- [x] `DECIDED` Rejection needs a person just as approval does. Both answer a request left for a person under golden rule 12. A timeout or a stopped run ends its own wait without answering for that person. Standing rules still apply before a request is made.
- [ ] Only a person changes what is asked: settings carry `person`, operations carry `personOnly`, one core guard and one settings store read the marks, and a walk over all of them is red when one lacks it (`apps/cli/test/person-only.test.ts`, `approval-doors.test.ts`) ^apm5pers
- [ ] Three questions about the rights of agents, for the owner to decide (asked as one question, nothing built) ^apm6rest
- [ ] 50 operations refuse every agent and no plan says who decided that (members and roles, budgets, leftovers, provisioned logins, `host.kill`, `disk.reclaim`, `fork.sync` and others; counted by reading the code, 2026-12-26). They stay refused; waits for the owner to look at the list, starts again with an answer per group ^apm8rqst
- [x] WH30 said a machine may write `decided` on an ask, and `workstream.asks.decide` refuses every agent. Settled: `decided` is written only as the result of a person's own answer, and WH30 says so now (the owner's answer of 2026-12-26, question card 5196f1bd: only they decide or close a request) ^apm9wh3q
- [ ] The board gives an agent that reads it `notre workstream asks decide …` as the next command of a request (`commandOf` in `plugins/workstream/src/board.ts`), and that command refuses agents. An agent should be shown the way to ask the owner (`questions.ask`) instead. Found by reading the code, nothing changed; the shared check of who calls it waited for is there (item pnstp7wk); starts when someone takes it ^brd7ask4
- [x] Three reads an agent had no tool for: the server's status without its password (`serve.status`), the last good build (`lkg.status`), the open help sessions (`assist.list`, its own small plugin, on by default). The server log stays closed. Done 2026-12-26: `apps/cli/test/installation-reads.test.ts`, `plugins/assist/test/list-plugin.test.ts` ^apm9read
- [x] The card for a change to what an agent may do (owner, 2026-12-26: "Yes, build it"): the agent asks, the person sees who asks, what is allowed now and what would be after, and says yes or no; a yes makes exactly that one change and gives no standing right. In this order: a thread's saved agent, the default one, a change to a saved agent, a higher budget limit. Done 2026-12-26: `rights.system.test.ts`, `approved-changes.test.ts`, `change-asks.test.ts` ^apm9card
- [x] A card for the default or for a saved agent counts the threads it touches now; one for a budget shows the old limit, the new one and what is already spent. Extra usage and API credit can never be asked for, whatever the ceiling. Taking a change back is for a person only. Done 2026-12-26: the tests of `plugins/budgets`, `plugins/agent-presets` and `plugins/runs/test/rights.effect.test.ts` ^apm9crdt
- [x] Restarting work that a person, a paused plan or a budget stopped stays as it is, and no card is built for it (owner, 2026-12-26: "Leave it as it is.") ^apm9rest
- [x] Going from plan to build and starting a costly evaluation stay as they are too, no card is built (orchestrator's decision, 2026-12-26; the owner was not asked about these two and may veto) ^apm9p2bd
- [x] The approval card of a Codex turn, tried with the real Codex on a scratch home and a scripted model. Done 2026-12-26: `plugins/agent-runtimes/test/codex-own-server.system.test.ts` ^apm9cdx2
- [ ] The Take back button in the list of allowed changes shows only to somebody who may press it; today others see it too and get a refusal that says why. Recorded, not started; waits for the rights card to be on main (orchestrator, 2026-12-26) ^apm9tkbk
- [ ] A setting that loads the plugins again ends a tab pairing a person clicked, and the page says "Pair again to reconnect"; running turns, waiting cards and open questions in other threads go on (`apps/web/test/rights-running-turns.system.test.ts`, 2026-12-26). The default preset and the hidden presets no longer load anything again, so a change to them keeps the pairing. Recorded, not started; starts when someone asks that a pairing outlives a load ^apm9tpar
- [ ] Which threads an agent may name as a parent. Done when a refused call leaves no thread behind (`plugins/threads/test/threads.test.ts`) ^apm7prnt
- [ ] The approval mode when one agent steers another agent's thread; not built, the owner decides it together with apmfcapp below ^apm8strz
- [ ] When a changed approval mode reaches a CLI turn that is running; recorded, not started ^apm9mdtn
- [ ] Purging a thread also removes its plan and its reviews. Recorded, not started; waits for a decision on what is deleted with it. ^apm9prge
- [x] Opening a review works in an organization too. Proof: `plugins/members/test/review-open.test.ts`, red before the change (2026-12-26). ^apm9rvrg
- [ ] Every operation that names a thread asks for its right there: the changes first, then the reads that show words. `counted` in `apps/cli/test/thread-rights-list.ts` goes down with each. ^apm9rght
- [ ] A change to a run (`runs.cancel`, `runs.pause`, `runs.resume`, `runs.retry`, `runs.signal`) answers with the same view of the run as `runs.get`. Recorded, not started; starts after the thread rights (apm9rght) are on main (orchestrator, 2026-12-26). ^apm9jnam
- [ ] The current line kept in a subagent's row is read again with each change to the thread, not only with the subagent's next message. Recorded, not started; starts after apm9rght is on main (orchestrator, 2026-12-26). ^apm9crnt
- [ ] The shared watch of where threads run hears of a change at once; today it keeps its answer for up to 30 s. Recorded, not started; starts after apm9rght is on main (orchestrator, 2026-12-26). ^apm9pwch
- [ ] The message about background jobs an earlier helper left (`earlier-helper.ts`) becomes a row of its own kind, drawn like the other rows about background jobs. Recorded, not started; starts after apm9rght is on main (orchestrator, 2026-12-26). ^apm9hmsg
- [ ] A forced workspace removal keeps the unlanded work on a `keep/` bookmark first. Low priority, not started (orchestrator, 2026-12-26: "cheap insurance"); waits for somebody to work on workspace removal. ^apm9wkp7
- [ ] Proposal for the line above, with the tests it still needs; not started ^apmamdpr
- [ ] Which thread an agent's mailbox thread hangs under; recorded, not started ^apmbmbxp
- [ ] Whose approval mode the thread of a reviewer takes; recorded, not started ^apmcrvwr
- [ ] How the settings of a project and of the installation combine for one plugin; recorded, not started ^apmdtcfg
- [ ] Which caller a shell of a turn counts as; recorded, not started ^apmeshth
- [ ] One rule for the approval mode of a turn that an agent starts by mail or wake. It changes when the owner is asked, so the owner decides; not started ^apmfcapp
- [ ] A built-in role keeps its preset when it is saved for the first time; recorded, not started ^apmgrwth
- [ ] (ask g0t7g45n) A preset's instructions reach a CLI-backed agent; today only its tool list does. Waits because an agent's own brief covers it for now; starts again when a saved agent relies on its preset's text. ^p7h3m2wk
- [ ] (ask g0t7g45n) A picture named by an `artifact:` uri reaches the model as a picture over the MCP server (files already do, through the CLI's own read). Waits because it is a separate change to tool results; starts again when an agent held to a list has to review such pictures. ^v4c9t6rx
- [ ] (ask g0t7g45n) The other CLIs (Codex, OpenCode, Copilot, Pi) are kept to a tool list instead of refusing the turn. Waits because each needs its own proof; starts again when an agent with a list should run on one of them. ^k8n5z3dq
- [x] (ask g0t7g45n) A turn cut off before its CLI named its session says both things when its agent's preset is gone: "delivery uncertain", because the message may have been acted on, and that the preset is missing, with the one next step (the lead, 2026-12-28). Proof: a test in `tool-list.system.test.ts` that stops the CLI at that point, red on the old code (`21c93c83f3f2ebf5`), green on the new (`2e6a871c01572e8d`). ^tpdnv7qm
- [ ] (ask 2h8v2vht) `agents.get` and the Agents panel say which part of an agent's system prompt reaches the model: for an agent a CLI runs, only its instructions do, yet the answer opens with our default text, which never gets there. `agents.save` has no field for the system prompt either. Waits because the lead asked for the record alone (2026-12-28); starts again when the owner refines the Orchestrator profile further. ^agsp4rmt
- [x] (ask 2h8v2vht) The Orchestrator agent has the `coordinator` tool preset, set through `agents.save` on 2026-12-28; its text and the other agents stayed as they were. Done: read back after saving; its next turn started without a shell and without file editing, and mail, wakes, questions and delegating answered in a live turn. ^svrch7kt

  The way back, run at once when the owner or the lead asks:

  ```sh
  notre ops run agents.save '{"agent":{"handle":"orchestrator","preset":null}}'
  ```
- [ ] (ask 2h8v2vht) Take line 6 under "Delegating" out of the Orchestrator's instructions: for now it says to start few new threads and to prefer Flash subagents. Nothing else refers to it. Waits until the repairs of the prompt cache and of the thread notices are live; starts again when the lead says so. ^rchtmp6x
- [x] (ask 2h8v2vht) The `coordinator` tool list has `runs.retry`, `runs.resume`, `triggers.enable`, `triggers.disable` and `artifacts.put`; each asks the way it did (the owner, 2026-12-28: "both now"). `triggers.enable` may switch on any stored wake, one that runs a command included: somebody armed it before (the lead accepted that). Its call rule reads only the fields of the operation it judges. Done: `plugins/agent-presets/test/agent-presets.test.ts`, the two `tool-policy.test.ts`. ^crdtq5ad
- [x] (ask 4e64137b) The after pictures of the preset picker line, 1280 and 390, beside the before pair in `.tmp/tool-policy/2026-12-28/` (its `README.md` names the scene, selector and gap). Done: green run 0d13e3663eaffa55 wrote `presets-desktop-05-executor.webp` and `presets-phone-05-executor.webp`, both looked at. ^pcktrsht
- [x] (ask 4e64137b) A committed test that every id on the coordinator's list exists in a default installation, and that the real `wake.me` and `agents.send` refuse a malformed field of their own. ^cnrddsts

  Proof: `apps/cli/test/coordinator-list.test.ts`. Only `runs.inspect`, `traces.list` and `traces.get` may be missing: they come with the tracing plugin.
- [ ] `plugins/agent-runtimes/test/saved-agent.system.test.ts` ("uses the saved agent's preset list and brief…") is steady on m1 too. On 2026-12-28 the fourth Claude start was not the `plain` thread: red in one gate and once alone on m1, green in the next gate with the same code, and 50 of 50 green on cascade. ^svdagst4

  The cause is unknown. First print which thread the extra start belongs to. Reading starts by thread id would make the test steady, but it would also hide a woken or mailed thread that starts twice, which `tw2trn5s` describes; so it also counts the starts per thread. One such run on m1 on 2026-12-28 was green, so it showed nothing. Waits because it needs m1 while no landing is checked there; up to nine more runs start when the landing lead gives that time.
- [ ] (ask 2h8v2vht) Decide whether the `coordinator` tool list gets `config.set`, `delegation.resolve` and `threads.unsubscribe`. The Orchestrator uses all three; until then such calls go through a helper. Waits for a week of use; starts again on 2027-01-04. ^crdthr33

  Decide at the same time how it keeps its running state file: it can read the file but not add a line, so a helper writes it a few times a day. Count from its delegations since 2026-12-28 how often that was needed, and write the number here.
- [ ] `agent.tools` with a thread shows the tools that thread's next turn really gets when its preset comes from the saved agent. On 2026-12-28 it still named the shell and the file editing tools for an Orchestrator thread whose real turn had neither. ^agtprst5

  Cause: `plugins/agent-loop/src/contributions/tools.ts` calls `presetFor(threadId)` without the agent's own `presetId`; `contributions/context.ts` does the same, so check what that one feeds. Only the report was seen to be wrong. Not started: found while setting the preset; starts with a test that fails first.
- [ ] What is compared when an agent saves an agent; recorded, not started ^apmhdfwt
- [ ] `--safe` starts no triggers and resumes, stalls or fails no runs, and says how many it left alone; today it only skips the profile, project config and plugin files. On a copy of the database (2026-12-24) a safe server ran the copied poll commands, posted 42 messages and marked 36 open runs failed; on a real home it would do the same. Done with a test that fails first: a home with a due poll and an open run, both unchanged after `serve --safe` ^sfcpy7rn state:open owner:agent #internal
- [ ] One thread never has two turns on one CLI session: on 2026-12-24 the same mails (messages 4781 to 4819) created two runs 16 s apart (fbdba0ec, bfd46b68) while the session was in a turn it had started itself; both then ran for over 20 minutes in one checkout, each resuming the same session in its own process and writing the same transcript. Find why the second run was made and why it did not wait, with a test that fails first ^tw2trn5s
- [x] A mail to `run:<id>` reaches that run: with two turns in the thread, a mail to run bfd46b68 was handed to run fbdba0ec, the one that sent it (mail 706f8777) (verified by agent-mail.test.ts, two turns, 34 passed) ^m4rnad7r
- [ ] The thread list row of a held turn says why like its card does: "Waits for you: project not trusted" when only trust is missing, instead of always "run it in its project". The row's facts (`threads.facts`, `waitingOn: 'held'`) do not carry that difference yet; the two other places with the same words (subagent list, `runs` status line) follow ^hw4tr8sk
- [ ] Two small test helpers wait on local bookmarks: `keep/served-build-output` (a failed bundle build also says what it printed; today its message is empty) and `keep/notify-first-start` (the first start of a thread-notify test file no longer counts against its first test; `notify.test.ts` and `restart.test.ts` conflict with main). Starts when one of those tests fails without a reason again ^tsthkp4w
- [ ] A process started for a held turn that waits for an approval does not hold one of the places (`runs.hostedRuns`, default 4) for ever: with four such turns waiting on a person, no other project's held turn starts ^hw7pq2sd
- [ ] An undo of a run's steps that found no free place is tried again when one frees up, not only at the server's next start ^nd5tr8yp
- [ ] `notre agents send` ends once the mail is delivered: typed beside a running server it prints "delivered" and then stays open up to ten minutes, because it follows the mail until it is read (`followMillis`, `plugins/agent-mail/src/plugin.ts`). Reproduced on main on 2026-12-24 in a scratch home. The server, which goes on running, can follow it instead ^mc6snd4x

## A turn on a spent plan (2026-12-24, mails 57ae5ed6, f005ec09 and e15f19f4)

- [x] A turn its account's spent plan stopped goes on by itself on another account with room, else at the refill; a turn whose CLI was stopped ends instead of hanging ^w3hd9vtk
- [x] A turn parked on a spent plan names the account it is limited to and a command that works; a retry, or a route to another account, replaces the wait and starts the turn ^n7gr2kxm
  - Accounts moved with the thread's remembered route are the other half, in the account routing work.
- [x] Every restart of the server records who asked (process, parent, thread), its reason and the build before and after; one the server makes itself never reads as a person ^c4vz8qhs
- [x] An agent's mail or a trigger that waited for a turn which was then stopped goes to the next turn, before newer ones ^p7hq4mxd
  - Seen on 2026-12-24 (mail 452ba027): mail 3ca1f047 came at 12:20:36 UTC while run 9afdea9e was parked on a spent plan, so it was queued. The run was cancelled at 12:31:37. A newer mail started the next turn at 12:31:45; the older one was read only at 12:41:17, when that turn had ended. It was late and out of order, not lost.
  - Cause, read in `plugins/agent-loop/src/queue.ts`: `sendAfter` sends the next waiting row only after a completed turn (or one whose delivery is uncertain). After a cancelled turn it returns, and a send on the now idle thread starts a turn without looking at older rows.
  - Ruled out: the retry of a parked turn (^n7gr2kxm) does not fix it, and the two tests that a parked turn's own message reaches the next turn pass without it; the next turn's range covered everything after message 1681. The session did not drop it either: it never received it before 12:41.
  - To keep: a person's own waiting message stays queued after they press Stop; that is what the composer says. Agent mails and triggers have nobody to press Send now.
  - Built (orchestrator, mail 418a81e1; the owner may veto): the automatic message that starts a turn on a stopped or failed thread first posts the automatic ones that waited, oldest first, as many as fit one turn (`combineChars`). Stop starts nothing by itself. A person's next message keeps a turn of its own, and the mails go in the turn after it.
  - While nothing newer arrives the mail stays visible: `agent.children` counts a queued one in `unreadMail`, with a check in `agent-mail.test.ts`.

## A turn left by a terminal that ended: what is left (2026-12-24)

- [ ] A Claude session keeper killed between the note of a pending background task (`watchBackground`) and the server's attach leaves its `claude` running, because the server knows no pid to stop: read in the code, not proven; `claude-live.system.test.ts` was red once on it on cascade (2026-12-24, load 19, green alone). First a test that holds the attach, then the fix ^k7vd3xqe
- [x] A question a terminal's turn was waiting on is asked again by the live server within a minute after that terminal is killed, not only at the server's next start; proved with a killed command beside a running server ^t6wd4mqe
- [x] When a request asked again after its terminal died is answered, the end of that turn is announced like any other (inbox, followers) ^v4hn8qzd
- [ ] An answer given while a live server has not said which plugins it has is never lost: it stays visible as "given, not picked up yet" on the run, in its thread and in the inbox, and the next server that can continue the run takes it ^p6ht3vxw
  - Today `serversFor` in `plugins/runs/src/runs-plugin.ts` waits 3 s for a booting server and then counts a silent one as able, so an answer it cannot act on is used up and the run waits for good (left out of `fix/answer-needs-able-server`; asked by the orchestrator, mail 2c413514)
  - Test: a server row that never names its plugins, an approval from a command, then a server with the plugins starts and finishes the run
- [x] A turn started from another project is a run of its thread’s project, where its work happens. The sender’s project is checked on the call: a start is refused, with its reason, when its settings are not applied. After a restart only the thread’s project is checked. Proof: `plugins/runs/test/short-command.test.ts`, `apps/cli/test/turn-project.test.ts`. ^mvprj4st

## A turn the next server goes on with (2026-12-24, mails 619ae2d0 and 7c206118)

`DECIDED` (orchestrator, 2026-12-24): the next server starts working at the line of the turn's last stored message. The
lines before it only rebuild the turn's state. When that line is not certain (a message edited or removed, a file cut),
every line is applied again as before, each message still posted once.

- [x] After a restart, a turn that already did a lot shows its next message in seconds: the work before its last stored message is not done again ^b6rw2ksn
  - Before, 11 of 13 turns taken over at the 20:53 restart needed over 9 minutes. On a copy of such a session (24 MB, 969 old calls), the first new message came after 2.9 s instead of 67.7 s.
  - Handled again even so: approvals and questions, whose answer reaches the CLI only after it is stored.
- [x] A turn that goes on after a restart reads its session file once, not twice ^m7tq4zwb
  - The file holds everything the session printed; one read took up to 5.3 s at the 21:54 restart.
  - Every turn that joins a running session now reads the file in pieces and lets the server's other work run in between.
- [ ] A turn on a running session reads only what its file gained since the last turn, not the whole file: 15 turns that start together on 25 MB sessions still use 5.1 s of processor time (measured 2026-12-25, Ryzen 5 2600, load 17–29) ^r4kd8vhn
  - Put off (orchestrator, mail 4c7d77c1, 2026-12-25): the gain is processor time, not a wait anybody measured. Row in [31-deferred](../31-deferred.md). Look again when a person measurably waits on this read in a long thread.
  - What is kept is small and bounded per session. A file that is shorter, was replaced or whose last known line does not match is read whole, and so is every file after a server restart. Old and new are compared on the same real files.
- [ ] Storing a message of a running turn does not first look whether it is already there ^p6xn3rwd
  - Measured with 15 printing agents: that look is 13 % of the time spent on storing, about 6 % of all the server's work. The store could refuse the second copy itself.
- [x] A session's helper ends after ten quiet minutes, also when a background job is left from an earlier helper of that session: the wait for that job no longer holds the new helper for up to 4 h (all five idle helpers over 2 h, 2026-12-25 15:20). The job's own processes are watched, and the agent is told once, in one message per session, of jobs that never reported. On main as 7d1a9cf6719f (2026-12-26): 7 system files with 165 tests and 11 unit files with 99 tests green before it landed ^hpwk7std
- [x] When a background job ends whose session closed before it reported, the sentence in the thread also names the file with the job's output, so the agent can read the result itself. Claude Code names the file when the job starts; the note a turn leaves for the job now holds it, a later turn of the session knows it too, and a file that is gone is not named (2026-12-26) ^jbt4path
- [x] A question answered after a restart closes its row in the thread ^q7hn4vdt
- [x] A server that stalls and wakes up after another one took its turn leaves nothing in that turn: no doubled line, no wrong end, no question shown as withdrawn while it is open ^s8kf3wqn
- [x] A server that lost a turn before the next one reached its CLI answers nothing the CLI asks: before, the CLI got an empty answer and went on while the person still read the question ^w5tc8nmq
  - The store refuses run writes made under an older claim and keeps one message and one usage row per line of the session; the CLI's keeper listens to the newest server only. Two holes were left (mail d725caea): the question's row in the thread, and the question itself, which the server that lost the turn withdrew while the next one waited on it.
- [x] A turn never waits while the server looks for project pictures ^h3vk8wqz
  - At the 21:54 restart each of five turns searched every project folder for a logo before it started: 7 s, five times over.
  - A turn, a `@p:` mention, the versions panel and the workstream board now ask for the projects without pictures. The project list still shows them; callers that ask together share one search.
- [ ] The project list shows at once, its pictures when they are found; a new project, or one whose folder changed, is searched again in the background ^r2vn6xkt
- [x] An answer given after Stop reaches the agent as one message and starts one turn, also with a restart in between; after a Stop only a person's answer starts a turn ^k3wt7qnh
  - It takes the path of a late answer (mails 49b1be90, 661d2778). The question names the turn that asked; an answer nobody has told the agent yet is kept as owed on its row, and any server's sweep tells it.
- [ ] A turn that starts right after a stopping server handed over its last turn is not cut: today that server stops without handing it over, and the turn goes on by itself once, on the next server ^g4vr9dkt
- [ ] It is known why a second test server needed over 30 s to start twice on cascade (2026-12-25 03:36, fleet run `6be70788595d54d7`): starts around them took 22 s and 16 s, others about 4 s. A crowded host is likely, not proven; the test now allows 60 s. Look again when a start takes that long once more: compare the host's load and what else ran in that minute ^x7hq3nwd
- [ ] It is known why a turn once hung after a server restart: a claude-live test that takes about 1 s waited 51 s on m1, 30 s of it on `runs.resume`, while the tests around it took about 1 s (2026-12-25, fleet run `a9f29681bc1c8350`, mail f7f5ba2a) ^k9wd3tqm
  - The test is "a model call counted before the server stopped is not counted again by the next server". 40 repeats on cascade
    passed in 0.9 to 3.3 s each (run `c229f50d92e28b78`), so the cause is not known and a real fault is not ruled out.
  - Look again when a claude-live test waits out its limit on `runs.resume`: keep that run's log and read which side waited.
- [x] The memory of session helpers is counted old against new, with the size of each log (2026-12-25 23:30, macOS footprint): 10 native ones 2.3 MB each, logs up to 2.3 MB; 1 built-in one with the bounded tail 58 MB, log 2.9 MB; 2 older built-in ones 94 and 124 MB, logs 24 and 34 MB. One bounded helper shows no gain in real use; a native one with a large log or after a day is not measured ^hpcnt7wd

## Before a turn is queued (2026-12-25)

- [ ] One call saves a person's message and starts its turn, so the page asks once. Not built: waits for the send tables, and is worth it only if the page's second request is a large part of the time from saved to queued. Conditions: "saved" is reported apart from "started"; the idempotency key stays today's; `messages.send` knows nothing of agents (the operation belongs to agent-loop); a new thread that first sets up a workspace or settings keeps today's path. ^h4sk9twm
- [ ] A Claude Code turn that an agent or a wake starts can wait 0.1 to 2 s between its stored message and its queued run: 29 of the turns recorded on 2026-12-25 did, 3 of them touched a recorded server stop, and 26 are unexplained. After the person's own messages (orchestrator, 2026-12-25). First name the step that takes the time. ^c7rn2wqx
- [ ] **PARTIAL** A background report printed just before a person's turn survives a server restart. In `plugins/agent-runtimes/test/session-between-turns.system.test.ts` (14 passed), a fresh reader with no cursor joins the same running CLI with its spool intact. The person writes immediately and the report appears once, including after another turn. The scratch case did not reproduce a loss. Left for a restart exercise when authorized: verify with a fresh process. ^d5xk7rnb

## A message sent while the server restarts (2026-12-24)

- [x] An agent's message sent while the server hands over is posted once and its turn starts on the next server; before, the sender was told it lacked permission (orchestrator, mail 0fe45ee4) ^d8wk3rzn
- [x] When no account can handle a leftover message, the sender is told, not only the receiving thread (orchestrator, 25 Dec 22:10). Sender delivery and retry deduplication with 101 pending messages checked by unread-not-resumed.test.ts ^ndrvm4k7

## What a resumed Codex thread runs with (2026-12-26, mail d76c1879)

- [ ] **NOT STARTED** A reasoning effort changed in the middle of a Codex thread on which no model was ever chosen reaches Codex. A resume that names no model keeps the session's effort and ignores `model_reasoning_effort` of the launch (codex-cli 0.179.0); one that names a model takes both. Not as `config` on the resume: that moved the thread to Codex's default model. To try: `effort` on `turn/start`, which the server's schema takes. ^cdxeff7k
- [x] Only a person trusts or revokes Codex's guard hook, whichever way it is called; anyone may read its state (orchestrator, mail 4e806d46). Proof: `plugins/agent-runtimes/test/codex-guard-hook-person.test.ts`, `plugins/ai-accounts/test/codex-guard-hook.test.ts` ^cdxhk7rv

## Codex and Claude control: what the wrapping council found (2026-12-28, mail aa712056)

From [the blind council on wrapping CLIs](../../research/blind-council-harness-wrapping-2026-12-28.md), read in the code and
not run. That job built nothing. `cdxwretr` was given out the same day (mail 2618d02b); the others wait until somebody
is given them, or for what their line names.

- [ ] **NOT STARTED** An error Codex retries by itself no longer fails the turn. `codex exec` 0.179.0 prints an `error` line also when it will retry, `codex-lines.ts` reads it as the turn's failure and a later `turn.completed` does not clear it; the app-server path ends the turn on any `error` and ignores `willRetry`. First a red test for each path with a stand-in that errors, recovers and completes. ^cdxwretr
- [ ] **NOT STARTED** A message reaches a running Codex app-server turn through `turn/steer` with the turn id it expects (today it always waits, `plugin.ts` steer), and app-server turns run under the keeper (`handover-cli-retry.md` §5). Starts after `cdxwretr`. ^cdxst3er
- [ ] **NOT STARTED** A Claude `control_request` of a kind we do not know gets an error answer and is counted; today `protocols.ts` takes it as a silent line. Whether Claude hangs on it is not proven: try that first. ^cxctrq5t
- [ ] **NOT STARTED** The model of a running Claude session can change without a new process (`process.ts`, `contributions/steering.ts`), as t3code does. ^mdwch4ng
- [ ] **NOT STARTED** Our own loop stores with each tool call whether it may run again, and after a crash repeats it only if the stored and the current rule both allow it (`plugins/agent-loop/src/`), as pi does. ^rpysafe5
- [ ] **NOT STARTED** The cache ping is sent when its expected saving is above its price, instead of above 50k tokens (`cli-cache-warm.ts`), as pi does. Measure first how often a pinged session is used again. ^cpngpr1c
- [ ] **NOT STARTED** After a crash whose last step is unsettled, a person is asked before the turn goes on (`contributions/runs-control.ts`), as DSH does. Compare with `handoverRetry` first: it may cover this. ^asksett7
- [ ] **NOT STARTED** Delete the repeated decoding of Claude's lines in `protocols.ts`, `session-lines.ts` and `keeper/open-asks.ts`: one shared module. The native keeper keeps its own copy. ^frmsh4re
- [ ] **NOT STARTED** Delete one of the two keepers. Starts when `nkweek7d` has decided the default, not before 2027-01-01. ^twkeep2d
- [ ] **NOT STARTED** Delete the `codex exec` path. Starts when app-server turns have the keeper and steering (`cdxst3er`). ^cdxexec9

## Names on a paired machine (2026-12-26, mail 18a245fc)

- [ ] "Mark all as read" on a paired machine names who pressed it, like a message does. Recorded only, by the orchestrator's decision; starts with the next change to the list of paired threads ^mrkpd4rd
- [ ] A backlog claim records the thread it was taken from, not only the client's name, so two threads of one client are told apart when a claim is given up. Recorded only, by the orchestrator's decision: too rare today to be worth the change; starts when several threads start backlog items themselves ^bkcmthrd

## A guest's message starts its own turn: not checked yet (2026-12-26, mail 35871627)

- [ ] Look at it where people see it: a browser that shows the writer's name in the queue row, and a message written on one real machine for a thread of another. Tests cover the rule itself, also that a chat guest's message waits when the chat's profile cannot be read (`plugins/chat-bridge/test/guests.test.ts`). Waits for the line on main; starts with a scratch server on the fleet, never the live one ^gstv4wqk

## Mail after a handoff (2026-12-27, mail f32a9eb6)

- [x] A quiet mail waits for the next requested prompt across a restart (rstml27k). The recovery test failed in 8f9a027a55858b04 and passed in 010216fe3c103df7 ^rstmz27k
- [x] Two external agents trying to start a turn in one thread share the journal claim (twotrn27). The two run ids in 6d6b0929854760f6 became one in 010216fe3c103df7 ^tw2trn27
- [x] Mail follows the named route across a queued steer, settlement and recovery. Another recovery pass leaves the answered mail alone. Fleet tests 010216fe3c103df7 cover those paths and a change of agent ^rtkeep27
- [ ] Explain why claude-lm won ten fallback starts (pnlmft27, mail de0034ac). The delegation sweep admits each child independently and priority can reuse one account without a cap. Only 35519510 has confirmed input without an account. Resume with per-start eligibility or a selection trace showing why claude-work-1 was skipped. ^pn6ft27a
- [x] Verify receipt of mail 6c174125 (rtkeep27, mail de0034ac). Codex recorded through 1515, before mail 1530. No steer or manual read was recorded. Follow-up c553929d marked it read. Fleet 580ec0da1a777a17 passed answered-frontier and limit-resume, including read and steered messages. ^rm6c174a
- [x] A live CLI session on another account yields to a usable thread pin (pnlmft27). Fleet run 8272343febc0e41d kept the old keeper, 155e27e1c4841012 switched to the selected account and dde1df6492949dc5 verified the account ranking ^pn6ft27b

## One turn per thread

- [x] Share the thread claim across native and external agents. Another turn's output alone no longer starts a follow-up. Eve de0f47ac52531b00 passed the provider join, input and guest tests after both regressions failed in 08879f07d3402a65. ^twagt27k

## Open work from the December 7 list

- [x] **DONE** Images reach Claude Code and Codex turns (B2). Native delivery landed in `57b0758adfca`. On 31 December, `plugins/agent-runtimes/test/attachment-prompt.test.ts` passed all five tests, including Claude Code image blocks and Codex CLI image arguments. The pasted-picture test in `codex-app-server.test.ts` also passed with a readable scratch file in a `localImage` part. ^n3khr430
- [ ] **PARTIAL** No length or image limit on a message: long text split or turned into an attachment, images batched (r19.13) — image size limits landed (`wtqksuqs`); model prompts split long user text and inline files within one turn (`plugins/artifacts/test/message-limits.test.ts`, 11 passed). Image batching remains open ^gwnweaxm
- [ ] **PARTIAL** Hardening the wrapped-CLI + keeper runtime (`plans/work/runtime-hardening.md`) — R1–R4 landed (`3f348d24`, `936507b3`, `492f6fcb`, `b58c3b4b`), R7 grants (`a74737e08e`, `a3580598eb`), warm unposted answers (`0b420b0123`, `862262ec8d`), R9 (`ccd4ef19dd`), truth pass (`5e79d57ca6`); open: remote, quota/routing and warm rows, F6 capture ^7yhqr7fr
- [ ] **IN FLIGHT** Empty `~/.codex/*.sqlite-{shm,wal}` directories no longer break a Codex turn — dshfiles `ai-accounts` skips SQLite sidecars (`b7198a44`), the app-server names the directories (`f45a739d`), and a notrecode codex-home mirror is ruled out (`8f26c59740`); the DSH on that commit must still restart ^w7pn2m4q
- [ ] **IN FLIGHT** Update harness CLIs and notrecode on every machine (`plans/work/README.md` row 10) — A–D landed (inventory, local update through npm, brew and Nix profiles, release trust and receipts, a fleet update over a peer) and `notre upgrade --run` runs a devClis launcher's `notre-update` (`sqvvwmkq`); open: pairing or federation as a maintenance channel, restarting a managed service after an update, the 390 px evidence ^y2hm5vsc
- [ ] **IN FLIGHT** Warm-restart follow-up: keep the session-line reader out of the process module — `b280a5425814` rebuilt the tip and `qadd --replace l-qs-warm-restart` was running at 01:50 (the earlier tip `09bdee35` was refused CONFLICTS `apps/cli/src/commands/serve.ts`) ^p2h480t4
- [ ] **NOT STARTED** A server that stalled does not start its turn late, once another server has answered the message — found with the doubled messages, 2026-12-24 ^vq3k8t1z
- [ ] **NOT STARTED** With warm Claude sessions off, a resumed session's earlier tokens are counted again if a CLI leaves out `model_usage_since_last_result` (`turn.ts` resets its baseline; the CLI's totals carry over a resume). All 1,159 results stored on 2026-12-24 have the field ^n8d3w5rt
- [ ] **NOT STARTED** A wake turn does not start on a result that only answers a message: run `wake-session-aaa929e2bfb458cd-68` started that way (read in the code, not tested) and had nothing to do, 2026-12-24 ^k4t9w2he
- [ ] **NOT STARTED** Wake turns of one session run one after the other: the later one waits, says why, and still starts when the first ends or its server dies; 34 overlapping pairs stored 21 answers twice, 2026-12-24 ^w6y3k8rn
- [ ] **NOT STARTED** The server that drives a turn also takes the messages queued for it, once and in order, also when it dies between taking and posting one; a starting server leaves rows a live server is sending alone, 2026-12-24 ^q7d5s2mv
- [ ] **NOT STARTED** A steer with "now" from the terminal says it is read at the next step when another server drives the run, 2026-12-24 ^t3n8x6bg
- [ ] **NOT STARTED** What a thread's queue does after a failed turn (server restart, spent quota, login error, a person's or an agent's message): options and a recommendation for the lead, nothing built before that, 2026-12-24 ^f9r4j7ck
- [ ] **NOT STARTED** A turn cut off by a server restart, a closed session or a spent quota continues once by itself, after f9r4j7ck. It needs two proofs first: the old worker is gone, and the session's transcript shows whether the message arrived and what was already done. The message is never sent again, and an outside action without a recorded result waits for a person, 2026-12-24 ^c8n4x2hq
- [ ] **NOT STARTED** A safe proof that a Codex app-server or a remote worker has ended, so the messages behind a turn it cut off go on by themselves; until then they hold after 60 s with the reason and Send now, never a guess, 2026-12-24 ^p6r3w8dx
- [ ] **NOT STARTED** `notre serve install` starts a source checkout through a launcher that first finishes an update cut off halfway; today the server itself finishes it, or refuses to start, once Node could load its first files — orchestrator's mail `b41bff17`, 2026-12-23 ^b00tmrkr
- [ ] **NOT STARTED** An update whose `jj new` ran out of time leaves the checkout moved but the `notre` command unbuilt, and the restart is planned all the same — orchestrator's mail `350ae16c`, 2026-12-24 ^cbd7xn3e
  - Seen on the live server, 2026-12-24 23:00: `jj new` was given up on and finished by itself later, so the checkout stood whole on the new revision. The update had stopped before its build and left its repair script (`notrecode-update.sh`) behind. While that script is there no later build starts (`canBuildCommand`), and the updater looks at it again only when a newer change lands (`landedOnBranch` asks for `behind > 0`). Until then `notre` runs from source, and the restart planned for 23:19 would have gone ahead. A build by hand took 6 s.
  - Wanted: the next look finishes a cut update also when nothing newer landed, and a restart waits while the script is there or the command is not the checkout's.
  - Proof: a test whose `jj new` outlives its time limit, then one look with nothing new: script gone, command built, no restart before that.
- [ ] **NOT STARTED** The exit report of a server (`apps/cli/src/serve-exit.ts`) says "it holds no run" when reading its runs failed; it should say they could not be read — found 2026-12-24 while fixing the same mistake in the hand-over ^ex1tread
- [ ] **NOT STARTED** The first page a server that just started answers takes 0.3 to 0.6 s, because the built page is compressed then; compress it when it is built instead — orchestrator's mail `e2826848`, 2026-12-24 ^c0mpr3ss
- [ ] **NOT STARTED** `serve --hot` takes 10 to 12 s to end after its stop, closing file watchers one by one (600 watchers: 2 s on a Mac): find a cheaper close — found for mail `685004bb`, 2026-12-24 ^watchc1s
- [ ] **NOT STARTED** Replace the shared terminal server (`notre daemon`) still on build my0azrbb-22e703a0 when the owner can close their terminal (ask e3gv1k11) — it sweeps on its own timer and still removes hand-made workspaces after 5 days, the queue's own folder included if nothing lands for 5 days ^s5wzp7mn
- [ ] **NOT STARTED** Decide whether the tracing plugin is worth its cost: measure what the server on :7340 alone writes to the trace store and how far the store reaches back, then keep it on or turn it off — orchestrator, mail 08253a63. Waits for the item s5wzp7mn (replace that server); on 2026-12-24 the old terminal server held 2,971 of the 5,000 kept spans ^trcvrdt7
- [ ] **NOT STARTED** A one-shot command gives the shared terminal server (`notre daemon`) two seconds to answer `server.info` (`probe` in `apps/cli/src/shared-server/attach.ts`) and then runs in its own process, so a busy daemon gets more load from each command: the fault already fixed for `notre serve`. First step: tell busy from gone the same way, with the check in `apps/cli/src/served.ts` ^dmnbsy24
- [ ] **DEFERRED** Let a `--pinned` server drop the text a plugin reload no longer needs: Vite's converted code and source maps after the import, and one shared file list per revision. At most about 29 of the 78 MB three plugins added (calculated). Decided by the orchestrator, 2026-12-25 (mail 9d9f2452); [plans/31](../31-deferred.md) ^re1textm
  - Why not now: the memory is paid once per plugin, a restart clears it (7 restarts against 1 reload in place in 8.2 h), and the server is built to hand itself over before it grows large
  - Reopen when a live server keeps more than 200 MB from reloads, or when the hand-over at 64 MB does not fire when it should. Unknown: nobody has seen that hand-over fire on a `--pinned` server in these runs
- [ ] **NOT STARTED** The server's console shows only what a person can act on, one line per cause: written on 24 December and green then on an older main, not landed. First step: rebase bookmark `keep/serve-console-clean-up` on main (it shares 21 files with what landed since) and run its tests again ^jq4qndjw
- [ ] **NOT STARTED** One rule for link tokens, login and invite codes in the server's details file: written on 24 December, second revision of `keep/serve-console-clean-up`, lands with the item above, whose log file it changes ^q7n9kszy
- [ ] The passes after a server start still look at many threads for unread messages: 2,087 `messages.list` and as many `runs.get` in 3 h over 9 `runs.recover` passes under `recovery lease watch` (2026-12-27; about 230 a pass, 83 ms a read), though `NothingUnread` (`c75592f31b7`) should leave out a thread an earlier pass found empty. Next: count `read` against `settled` for each pass of one start on a scratch home; if the skip misses, fix it ^p6vn4rzd
- [ ] **NOT STARTED** One memory budget for idle agents, language servers and builds: each has its own cap today. A language server holds 1.4–1.7 GiB (recorded); the caps permit 10.5 GB on a 24 GB machine, 4.4 GB when lowered (calculated maximum, not use). First step: measure lower caps, 4 idle Claude sessions and 1 language server per pool, against slower cold restarts ([blind read 2026-12-23](../../research/blind-council-harness-2026-12-24.md), number 7) ^4yactw59
- [ ] **NOT STARTED** Safer defaults for many agents: running turns have no limit unless `runs.maxRunningTurns` is set, setup never offers one, and the line for a slot is oldest first apart from threads marked `runs.goesFirst`. This installation already has 20. First step: a test of a parent waiting on its children at a limit of 1 (whether it stalls is unknown), then setup offers the limit ([blind read 2026-12-23](../../research/blind-council-harness-2026-12-24.md), number 8) ^7vwzz5rv
- [ ] **NOT STARTED** Codex and OpenCode sessions reach the running server without a helper process each, as Claude Code sessions do by default since 2026-12-24: each still keeps a `notre mcp serve` process, 67-71 MB measured under Claude Code. First step: for each client, a session started while no server runs, a server killed under a read and under a write, and an outage longer than 45 s ([trial](../../research/blind-council-harness-2026-12-24.md)) ^7mcphttp
- [ ] **NOT STARTED** The address an agent session uses for its tools follows the rights of its thread; and test a server that accepts connections but never answers (council, 2026-12-24, both open) ^8mcptkns
- [ ] **NOT STARTED** A second blind outside read, on what the first did not cover: page and CLI size, test and landing time, a new user's first day. With other models than Opus, and only once the open ideas of the first have an owner; how is in the `blind-council` skill ([first round](../../research/blind-council-harness-2026-12-24.md#a-second-round)) ^b2ndread
- [ ] **NOT STARTED** An optional note per MCP server that stands before each of its tool descriptions ("last resort, costs credits"), so agents read it when they search or describe tools. `ServerConfig` (`plugins/mcp/src/contracts/servers.ts`) has no such field; today only the server's name can say it. Recorded for later, the owner agreed (ask b63wxk8d, orchestrator's mail `6b114160`, 2026-12-28); starts when the orchestrator gives it to someone ^mcpnt7k4
- [x] (ask aer3hfqb) Independent review of the full MCP server change through `3337ee8ec3a2` delivered in private mail `00c6887c`. Review complete, handover held ^mcp2rd5k
- [x] (ask aer3hfqb) Review MCP server approvals on desktop and phone. Recheck of `13c3b890e202` passed. Fleet `e6d904e839e3d526` and end-of-card check `a92151ac6463ae95` → `ae4469dc9207434c` ^mcp9v7ra
- [x] (ask aer3hfqb, 48215961) Finish the MCP pack review and handover: rebased on main, fleet unit `af843fdb82d94f08` and `2f1a186a79682f75` green, preflight on the rebased line named in the handover ^mcp4pk7r
- [ ] (from mcp4pk7r) A failed MCP tool's image and file content is prepared for its caller the same way as its text; the details are in the private notes under this id. Starts with the next change to `plugins/mcp` ^mcpfrm7k
- [ ] (05960cec) Verify the approval card fade, last row and answer buttons on desktop and phone in Safari and Firefox (plans/17). Chromium covered first. Resume with fleet browser support ^mcp7f9wk
- [ ] (da002802) On a phone the approval card cuts the value of "Selected tools" through the middle, where "Scroll for more" begins: the visible part should end between two lines. Seen in `apps/web/artifacts/mcp-servers/columns-add-final-phone.webp`. Starts after the owner's review of the approval card, or with the browser check of the item mcp7f9wk ^mcpfd7ge
- [ ] (df9faa5b) Let the desktop MCP edit dialog use the available height. In a separate UI pass after the approval review, check that URL and Command are fully visible when the dialog opens at 1280 × 800. The existing before and after pictures both show the clipping ^mcp3hg7t
- [ ] (ask aer3hfqb, 13b1b09f) Add protected storage for run inputs. Deferred until the lead opens the storage design ^mcp7pr4v
- [ ] (ask aer3hfqb, be3e4603) Preserve hidden fields on edit and compare hidden imports exactly. Deferred until the lead opens the edit and import redesign ^mcp5ed8t
- [ ] (ask zjc00zqx) Create and publish the Codex cloud environment for the test repository of c10vtry6. It waits for the owner to press "Let it use Chrome again" in thread 5f51d689; the orchestrator then wakes that thread (mail cd6157a0, 2026-12-28) ^cdxenv7p
- [ ] **NOT STARTED** `serve-takeover.system` leaves 2 processes also when 10 of 10 pass, for the test-leaks guard to end (m1, 2026-12-25: main `08d224cd23b1f1e9` and with step B of cmdpwd24 `9766a498817afd8a`, so step B is not the cause; run `34c7cb59b0ed9692` names a keeper). Which case leaves them is not known; the three keeper clean-ups there are the first place to look. Starts after step B of cmdpwd24 ^kp2rv8td
- [x] `turn-subagents-claude.system` left 2 node processes in its project folder (asked by the landing lead, mail e4d9937f). No product fault: a closing server leaves a warm Claude Code to its keeper on purpose. The test now ends its own session through the clean-up agent-runtimes' tests share. Proof on m1: without it the test-leaks guard ends the keeper and the stand-in CLI (`3d020892b1466c6c`); with it no such line, 7 files green (`30811b20988ea54b`) ^t7kp4wcs
- [ ] The server unzips the page once per build, not for every request (`latency/page-once`, written and tested). It waits because it conflicts in code with the change that sends the page's files in brotli; it starts again once `WebAssetCodec` is on main. From the latency brief of 2026-12-24 ^pg4nce7b
- [ ] A turn moved to another provider shows mail its thread had already read before the move as new (measured 26 Dec: 2a4aebcc answered mail 543806f2 from 25 Dec, which Codex had read at 00:00:45). Its prompt starts at the new runtime's own last writing (`agent.run` in agent-runtimes, `lastOwnSeq`). Wanted: such mail is marked as already read, with one test. Waits: lead said record, not build (mail 085759cc). ^p4r8w6tn
- [ ] A Vibe turn that Mistral's gateway answers with a passing 404 ("no Route matched", 17 log lines in two windows of two minutes or less on 2026-12-22) ends there, also after hours of work. Tell it apart from an unknown model, say the provider was away, and continue the same session once it answers (from ask sfp94rvk) ^g5t9m2xw
- [ ] NOTREcode learns that a Vibe login's allowance is spent. Built: a turn's report with Vibe's code for it (`usage_limit`, `model_billing_denied`, `completion_billing_denied`) or a 402 reads as a spent account. Use past the plan counts as off (owner, 2026-12-25: "yeah it should be cause i didnt add a credit card afaik"), not checked at Mistral. Left: see a real run at the limit; read the percentage once `account/read` cannot rewrite `config.toml` (from ask sfp94rvk) ^b4t7q2nw
- [ ] A thread's new account takes effect at the next pause of its session: NOTREcode itself ends the live CLI process between two turns, only with no background task running. Until then the thread says "moves to <account> after this session". Today the live process keeps its account (`keeperIdOf` in agent-runtimes), so a pin silently does nothing: seen 26 December, pinned 10:29, still on the old account at 10:47. Asked in lead mail 27763426. Recorded, not started. ^h6v2t9mk
- [ ] **NOT STARTED** Measure our own loop on a subscription: memory per agent, time to a follow-up answer, share of the prompt read from cache, against the Codex CLI on five equal tasks. ^07fawetg
- [ ] **DEFERRED** Kimi Code and Qwen allow their subscription by API key in other programs (Qwen only with a person at the keyboard). Recorded, nothing built: add them when somebody has such a plan. ^abxr5zng
- [x] OpenCode Go is told which program is calling: `user-agent: notrecode/<version>` beside the stable session id. Proof: `plugins/models/test/opencode-session.test.ts` against a fake server, red 0dbb501d86f3b27e (it received `node`), green d52c993efa4a21ab. The real address was not called. ^z08djcc5
- [x] (ask 794g8vsh, orchestrator's mail f75585a0) A Browser use call leaves `threadId` out to act for the calling thread, and a refusal for a wrong id names the agent's own: an agent is told its thread id nowhere else. Proof: `plugins/browser-use/test/sessions.test.ts` ('acts for the calling thread when the call names none') ^bw7thr2d
- [ ] (ask 794g8vsh, orchestrator's mail f75585a0) `chrome.picture` answers with the whole PNG as base64, more than a tool result holds, so the agent never sees it. Return a picture the agent can open (a stored artifact or an image part); waits because the MCP server has no image part and an artifact ties Browser use to the artifacts plugin, a choice for the plan's lead; starts when that is decided ^bw8pcx3k
- [ ] (ask 0hwt2zrw, orchestrator's mail b827ab1b) Five follow-ups of the Browser use review: the check follows the page the tab ends on; sign-in address shapes refused only on NOTREcode's own pages; ordinary sites keep working when the paired addresses cannot be read; read, wait and scroll on an empty tab or a Chrome error page; the agents' sentence names deleting too. Each with a test; waits for the next Browser use change; starts when the orchestrator gives it out ^bw5grd9w

## The runs timer loop (2026-12-28)

- [x] A due timer, deadline, lapsed or hung run is never held up by another run being driven. `timerLoop` waited for the whole drive of every run it woke; it now forks each wake and each deadline, and keeps a wait it is waking out of the next read. Proof: `plugins/runs/test/timer-loop.test.ts`. What was seen, how it works and the runs are below ^rtrtmr4k
- [ ] Many helpers on one account retry in the same second. Read in `plugins/agent-loop/src/model-retry.ts`: a provider `retry-after` is used exactly (`wait = asked ?? backoff`) with no jitter, so helpers that hit the same account limit get the same due instant; the unasked backoff spreads only over 25% of the delay (attempt 1: 5–6.25 s), so several helpers still share a second. Not built: record only, from reading the code. ^rtwake4k
- [ ] A thread whose history is longer than its model accepts can go on: the history is compacted, or the run says what to do next. Seen 28 Dec 2026 on helper `ef06922a`: the prompt was refused as too long, nothing was compacted, and every new run failed before its first step (runs `f39cbae1`, `53232bfd`). Cause not looked for; the way around was a new helper. Waits for the orchestrator to hand it out (mail `675c6bdd`) ^rtfqh7n4
- [ ] A message the chat mirror sends is posted once even when the server stops between posting and settling it. Read in the plan 41 R11 report: `chat_outbox` posts before it settles and keeps no sending state, so a crash between the two posts it twice. Not built: record only, from reading the code; starts when the orchestrator gives it out (mail `c0701e0a`) ^chmr2dpx
- [ ] The fleet host roster loses no change when two server processes on one home write it in the same moment. Change nutzpyly re-reads the hosts file before each write, but takes no lock across processes, so a write between that read and the write is still lost. Starts when the orchestrator gives it out ^rstrrck7

**The timer loop, as seen and as built.** On the live server, waits due 05:42 and 05:44 all settled 05:45:46–05:46:05, those due 05:47 all settled 05:57:02, and those due 05:58 were still open at 06:14 except the ones released by hand. Cause: `timerLoop` awaited `wakeWait` → `kick` → the run’s drive for every due wait, and `timeOutParked` awaited `kick` too. The loop now forks each wake and deadline drive within its own scope; the 8-permit bound covers only recording the wake signal, so a drive cannot hold another timer back (drives are bounded by the 100 due waits read per tick and by the turn slots for agent turns). Waits being woken stay out of `nextDue` and `dueWaits`, so none fires twice or spins while its run waits for a turn slot; each finished wake publishes on `options.timers` after leaving `waking`, so a wait parked during the wake is read at once. In `wakeDue`, the wake signal write and the read after it sit together inside the span and the `catchCause`: a refused write is logged and the wait goes on the held recheck delay, and a refused read counts the wait as still open with a log line of its own, so neither turns the loop without a pause. Only a wait already due (`due_at` up to now) is marked so, as `dueWaits` did. Proof: `plugins/runs/test/timer-loop.test.ts` red in `ae8cc400a5b51b89` (2 tests, timer and deadline), in `598da2a4912a3e74` (nine busy runs with a tenth timer, and a second timer parked during the first wake), in `de9427f1dda0b4ea` (a refused wake signal write retried 1147 times over 100 yields) and in `3d4115ebdf95efe5` (a refused read after the wake: 997 reads over 100 yields); green in `e22865c157aeb857` with `waits.test.ts`, `timeouts.test.ts` and `short-command.test.ts` (4 files, 77 tests).

### Earlier decisions

- OW3. No felt length or image limit on a message. Keep one user turn and split text at the existing 50,000 UTF-16 unit bound without cutting surrogate pairs — r19.13 (2026-12-05), VISION 10.128, `DECIDED` (owner ask)
- OQ1. Server restart that interrupts nothing — VISION 7.20, `DECIDED` (owner, queue C)
- OQ6. Daily-driver set: images to CLI agents, composer keeps model, orphan codex exec, Claude Code per-call approvals, stale thread list — this row (r51-daily not started), `DECIDED` (owner, queue C)
