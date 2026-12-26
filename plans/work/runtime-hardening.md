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
| **A Process lifetime / keeper** | keeper ran the CLI before any server attached, answer lost (`15f1fd7f`); background agents stopped 10 min after the last result (`8de7f849`); cancel left the CLI running 40 min (`82dd71d9`); Kill lost when the connection closed (`f8093903`); keeper died while the CLI asked → hang (`93036585`); a run whose driving process died stayed `running` (`610c59c2`); cancel with no live drive never settled (`4ad3f2b0`); one failed lease heartbeat let a second process take a live run (`1f872bc4`); a stopped recovery watch left a run `running` (`669fd7c2`); a real warm idle reap was never checked: on cachyos (2.1.332) the keeper closed its `claude` 30.7 s after the last result at `claudeIdleMs` 30 s and nothing of the home was left, now the periodic `agent-runtimes/no-orphans` (C9, R9) | idle warm keepers: the cap landed (`d2a193c8`) but Q2 counted 12 alive (not re-counted ⚠); Codex app-server is not under a keeper and its kill reaches only the server pid (`protocol-codex-app-server.ts:497,533`) |
| **B Server restart / takeover** | an ask pending at a takeover → `running` forever after Allow (`5190c486`, QR#1); a warm turn and a pending wake did not survive the server (`1ee77cfd`); REPL first message hung after `serve restart` (Q1#1 → Q2 9/9 ✓ ⚠ cause commit not named); a paused run read idle (`2b8afc22`, `8a6ee224`); boot recovery vs the lapse sweep (`50575d07`); a page left open across `notre-update` + `notre serve` drew `threads.watch`/`messages.watch` contract errors in its panels: a refused read or watch now holds, the shell's one card offers the reload (`62d39ffe`), and the card is offered again after its Later instead of a one-shot offer (`l-dd27-contract27`; DD#27 reproduces on two real bundles, cause measured) | "Allow for this thread" asked again after a takeover (QR#6 ⚠) |
| **C Multiple clients / terminals** | `now` steer refused and the text lost (`02d4bdf0`, `0a590b65`, `ca567e0b`); the queue watched only `agent.turn` (`ca567e0b`); REPL did not print the queued answer (Q1#10 → Q2 ✓); another page never saw Working (`c004adea`, QR#2); a queued message posted as "project" (`4b9ae633`); a message sent while a turn settled was never read (`a77b44a8`); an answered prompt came back as a draft (Q1#5, `03392ac7`); text typed before the ack merged into the sent text: a send empties the composer at once and restores on failure (Q2 D, `62d3e2bf`); stopped tool rows stayed Running: external turns now post the same interruption notice and event as native turns (`external.system.test.ts`), which the timeline reads as Stopped (`54f5467c`, QR#10); Working showed the previous turn's age until the new prompt arrived: both clocks now stop at another run's answer and the composer ignores another run's cached start (QR#7, `timeline.test.ts`) | "Waiting for you" while an approved tool runs (Q2 F) |
| **D Remote hosts** | a paired server's silent link read online forever (`l-x4-link-heartbeat`, QR#3); a `fleet.exec` turn silent for 1 min says so (`c58d8cff`); a fleet thread's Where card named this machine and its folder: `host.where` now asks the paired server and offers no editor here (QR#4, l-qr4-where); cachyos slept under SSH work: SSH sessions hold logind sleep inhibitors, the land gates and `remote-test.sh` hold `systemd-inhibit` only while they run, and the m1 lander never sleeps on AC with its lid open (DD#24, nixfiles `750628ee`, `00f7b06f`); the Mac list showed a waiting cachyos turn as Idle: the page's turn feed was this server's `agent.events` only, and now also merges `web.serverTurns`, each paired server's steps without deltas (QR#5, l-qr5-turns; the list now clears Running and refreshes on `Interrupted` without a local lifecycle, `turn-steps.test.ts`; external CLI notices tracked under QR#10); an open fleet thread's composer poll read the thread and its runs over the link every 10 s: `presence.list` is now one read of that server's own presence, which lists its viewers (QR#11, l-qr11-presence; owner pick B over no poll) | F6 never captured, S12 shipped without it (DD#10 ⚠) |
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

Left for a later slice: a uuid-settles-once assertion per capture (the steer/interrupt captures need their stdin
timing replayed, which the turn path does not drive yet).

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
| R7 ◐ | Grants survive takeover | `plugins/runs/src/approval-grants.ts` (one stored grants table), `agent-runtimes/src/turn.ts`, `agent-loop/src/turn.ts` (both read it) | `keeper.system.test.ts` "Allow for this thread before a hand-over is honoured after it" (written failing-first; red: the new server asked again and the run stayed `waitingApproval`, QR#6). Unverified on the M4 (no test runs allowed there): run it on cachyos. |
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

R5 check (2026-12-11, cachyos, codex-cli 0.174.0): `codex sandbox -- sh -c 'sleep …'` killed with SIGKILL, by pid and
by process group, left no process: codex starts commands under `bwrap --die-with-parent --as-pid-1 --unshare-pid`, so
the sandbox's pid namespace dies with codex. The app-server path uses the same sandbox (⚠ not re-driven through
`app-server` itself). No group-kill or cgroup fix is needed; Stop's turn/interrupt + SIGKILL (`21b620471ac2`) stands.

R9 evidence (2026-12-12, cachyos, Claude Code 2.1.332, Claude Work, haiku; a scratch `notre serve --port 0` with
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
DeepSeek 4.1 Flash seats (mathias, alex) read this plan with code excerpts; answers in the planner's `.tmp/council/`.

| Seat | Round 1 |
| ---- | ------- |
| DeepSeek Flash (mathias) | 6/10 |
| DeepSeek Flash (alex) | 4/10 |

Folded in: R4 bounded (`it.fails` + fix rows, never blocks), R4b Codex chaos, R1 counts unknown blocks, R3 reuses
`unhandledLines` and fixes Codex's hardcoded 0 (both checked: `process.ts:657`, `protocol-codex-app-server.ts:548`),
the version cache keyed by path/size/mtime, an old CLI warns instead of refusing, R13–R16 for the unsliced open rows,
and R5 moved up beside R1. Disagreement kept: both seats scored "R1–R4 close every class"; they do not and are not
meant to, the coverage line under §4 says which slice closes which row.

## A long command does not hold a turn: what is left (2026-12-23)

Owner, 2026-12-23: "should we move long running blocking commands to background jobs after a while?" Claude Code's part is
decided in [09-decisions.md](../09-decisions.md); how others do it is in
[the research note](../../research/long-commands-2026-12-23.md).

- [x] A person's message releases a running command: once the command has run 2 s it moves to the background and the agent reads the message in the same turn, the command alive and one end reported. "Send now" does the same at once. Proved on the built-in shell, a stand-in Claude Code and one real turn ^x2pabn6r
- [ ] The page names the running command and how long it has run next to a message that waits for it, with "Send now" there; screenshots on desktop and phone, and the visual council. Built in thread 611cf21a (`owysqwok`); since `x2pabn6r` the command goes on, so the line and the card say "Not waiting for: <command>" instead of "Stopping" ^1a2kkdm9
- [x] NOTREcode's own `shell.run` hands a long command over as a job after the same wait (`shellDetachAfterMs`), with its id and the output so far, and the job's end wakes the thread ^ec9pt5cx
- [ ] A command job survives a server restart, or its loss is reported once on its thread ^nesm15m2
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
- [ ] A plan step whose declared operation fails says why: today its record reads only `OperationFailed: `, because `describe` in `plugins/plans/src/condition-probes.ts` reads the outer error and not the one inside it. Found on 26 December while testing the visual review, left out of that change; it can start at any time ^pnrsn4wk
- [ ] A plan step whose action refuses with an error of its own because a person has to do it waits for that person, as it does for an operation marked for a person; today the action counts as failed and the plan names it. Waits for the owner's answer on what automations may do; that answer starts it ^pw6ns3dt
- [ ] An approval asked after a step's declared work failed, not cut off, says what failed before a person approves it (left out of t4wc8rk3) ^d3fa9kpx
- [x] A run the live server takes back after its process died reaches the inbox like any other: today an approval it then waits on, or its failure, shows on its thread and in Plans but in nobody's inbox, because the sweep (`settleLapsed` in `plugins/runs/src/runs-plugin.ts`) resumes it outside every operation the inbox follows (seen with t4wc8rk3) ^r8wn4jxc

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
- [ ] One rule for a project's approval mode. Today two: a CLI turn takes the stricter of project and installation; every other turn takes the project's mode in place of the installation's, also a looser one. Proposal: the stricter everywhere, a looser project needs the thread's own mode. It changes what a person's setting does (`approvals set-mode` on a project, a profile assigned to one), so the owner decides ^apm1rzne
- [ ] A subagent asks at least what its parent thread asks: a thread a person set to `ask` starts a subagent that runs under the installation's mode (reproduced 2026-12-25 on the approval policy with a child thread). Done with a test that fails first, for a delegated thread and its own subagents ^apm2cbsq
- [x] A mode a person sets for a thread or a project holds after a settings change and after a restart. It was kept in memory only. Now a thread's is its own `approvals.mode` setting and a project's is a row in the installation's database; one that cannot be read asks, one that cannot be written says so and changes nothing. Proof: `apps/cli/test/approval-mode-restart.test.ts`, red before (2026-12-25) ^apm3kept
- [ ] The check that holds a run compares plugin files and hooks too: a server loads those of its own folder, and a run of a project that sets nothing is driven with them. Today it compares plugin settings and the approval mode ^apm4fxye
- [ ] Only a person changes what is asked: settings carry `person`, operations carry `personOnly`, one core guard and one settings store read the marks, and a walk over all of them is red when one lacks it (`apps/cli/test/person-only.test.ts`, `approval-doors.test.ts`) ^apm5pers
- [ ] Three rights an agent may still give itself, for the owner to decide (asked as one question, nothing built): plugin folders outside the project, more rights for a plugin (`--grant`, `plugins.allowNetwork`), and a project's stricter mode that falls away together with its trust ^apm6rest
- [ ] 50 operations refuse every agent and no plan says who decided that (members and roles, budgets, leftovers, provisioned logins, `host.kill`, `disk.reclaim`, `fork.sync` and others; counted by reading the code, 2026-12-26). They stay refused; waits for the owner to look at the list, starts again with an answer per group ^apm8rqst
- [ ] WH30 says a machine may write `decided` on an ask, and `workstream.asks.decide` refuses every agent. Noted, nothing changed; waits for a decision on which of the two is right, then the other follows ^apm9wh3q
- [ ] Three reads an agent has no tool for: the server's status without the password in its record, the last good build, the open assistant sessions. The server log stays closed. Waits for the owner's answer on the proposal for agent rights (2026-12-26); first line of code after it ^apm9read
- [x] The card for a change to what an agent may do (owner, 2026-12-26: "Yes, build it"): the agent asks, the person sees who asks, what is allowed now and what would be after, and says yes or no; a yes makes exactly that one change and gives no standing right. Also on the card then: a call of a Claude Code turn that needs a person. Waits for the Codex card and the plan mode repair to land; then in this order: a thread's saved agent, the default one, a change to a saved agent, a higher budget limit. Done 2026-12-26: `apps/web/test/rights.system.test.ts` (desktop and phone), `packages/runtime/test/approved-changes.test.ts`, `plugins/agent-loop/test/change-asks.test.ts` ^apm9card
- [x] A card for the default or for a saved agent counts the threads it touches now; one for a budget shows the old limit, the new one and what is already spent. Extra usage and API credit can never be asked for, whatever the ceiling. Taking a change back is for a person only. Done 2026-12-26: the tests of `plugins/budgets`, `plugins/agent-presets` and `plugins/runs/test/rights.effect.test.ts` ^apm9crdt
- [x] Restarting work that a person, a paused plan or a budget stopped stays as it is, and no card is built for it (owner, 2026-12-26: "Leave it as it is.") ^apm9rest
- [x] Going from plan to build and starting a costly evaluation stay as they are too, no card is built (orchestrator's decision, 2026-12-26; the owner was not asked about these two and may veto) ^apm9p2bd
- [ ] The approval card of a Codex turn, tried once with the real Codex on a scratch home, never the live server: until now only a scripted Codex ran it. Waits for the Codex session to have room (2026-12-26, 14:49); starts again then with one short turn ^apm9cdx2
- [ ] A setting that loads the plugins again ends a tab pairing a person clicked, and the page says "Pair again to reconnect"; running turns, waiting cards and open questions in other threads go on (`apps/web/test/rights-running-turns.system.test.ts`, 2026-12-26). The default preset and the hidden presets no longer load anything again, so a change to them keeps the pairing. Recorded, not started; starts when someone asks that a pairing outlives a load ^apm9tpar
- [ ] An agent picks no parent outside its own threads: `parent` in `threads.create`, `threads.link`, a delegation, a handoff and a side chat take the caller's own thread or one below it, so a new thread cannot borrow a looser thread's mode. A person names any thread. Done when a refused call leaves no thread behind (`plugins/threads/test/threads.test.ts`) ^apm7prnt
- [ ] An agent can steer a thread looser than its own; not built, the owner decides it together with the cap by the sender (apmfcapp below), which has the measured case and the better form (orchestrator, 2026-12-25). Example: a thread set to `ask` mails a `full-access` thread "run this command", and that one runs it without a question. The receiver sees the sender: its message names the agent and thread it came from ^apm8strz
- [ ] A mode changed during a CLI's turn reaches the CLI's own tools only from the next turn, and the panel says so; recorded, not started. Claude Code 2.1.354 takes a stricter mode during the turn (`set_permission_mode`, three scratch turns, 2026-12-25), refuses full access, and asks only if the turn began with `--permission-prompt-tool stdio`. Codex 0.179.0 has no such request in its interface ^apm9mdtn
- [ ] Proposal for the line above: when a person sets a stricter mode, send it to the running Claude Code turns it covers, subagent threads too, and start full-access turns able to ask; a looser mode waits for the next turn, Codex stays as it is. Untested: file edits, a change to `auto-edit`, Claude's own subagents, background commands, and whether our side answers a question in a turn begun with full access ^apmamdpr
- [ ] An agent's mailbox thread hangs under whoever mails it first, and that sender's mode then holds for every later sender (`mailboxFor`, `plugins/agent-mail/src/plugin.ts`); read in the code, not reproduced; recorded, not started ^apmbmbxp
- [ ] The reviewer of a held run starts from `beginReview` (`plugins/reviews/src/reviews-plugin.ts`), and whose mode its thread takes is not settled: the held run's thread or whoever triggered the review; read in the code, not reproduced; recorded, not started ^apmcrvwr
- [ ] A project file that sets any field of `plugins.builtin.tools.config` may replace the installation's whole `config`, its command sandbox with it; the check that only a person loosens the sandbox compares one document at a time and would not see that. Not checked; recorded, not started ^apmdtcfg
- [ ] A shell that keeps only `NOTRE_THREAD_ID` of its turn's variables: which caller `notre` takes it for (`turnCaller`, `apps/cli/src/runtime.ts`) decides whether it counts as an agent. Read in the code, not reproduced; recorded, not started ^apmeshth
- [ ] A turn an agent starts by mail or wake can ask less than its sender's: the sender counts for nothing. Reproduced 2026-12-25 (native loop; command-line agents read in the code only): sender's project on `ask`, reader's on `full-access`, the command ran unasked. Better form: cap by the sender's EFFECTIVE mode, taken from its thread, stored on the run so a restart keeps it. It changes when the owner is asked, so the owner decides; not started ^apmfcapp
- [ ] Editing or switching off a built-in role that was never saved (`agents.save`, `agents.enable`) stores it without its preset, because the saved entry replaces the role whole (`found` in `plugins/agents/src/directory.ts`). An agent is now refused there; a person still loses the role's limits without being told. Start the entry from the role; recorded, not started ^apmgrwth
- [ ] A saved agent's own preset stands in for the installation's default one, so an agent may give one that had none a looser preset than that default; its `tools` and `maxSteps` are not compared either. Read in the code, not reproduced; recorded, not started ^apmhdfwt
- [ ] `--safe` starts no triggers and resumes, stalls or fails no runs, and says how many it left alone; today it only skips the profile, project config and plugin files. On a copy of the database (2026-12-24) a safe server ran the copied poll commands, posted 42 messages and marked 36 open runs failed; on a real home it would do the same. Done with a test that fails first: a home with a due poll and an open run, both unchanged after `serve --safe` ^sfcpy7rn state:open owner:agent #internal
- [ ] One thread never has two turns on one CLI session: on 2026-12-24 the same mails (messages 4781 to 4819) created two runs 16 s apart (fbdba0ec, bfd46b68) while the session was in a turn it had started itself; both then ran for over 20 minutes in one checkout, each resuming the same session in its own process and writing the same transcript. Find why the second run was made and why it did not wait, with a test that fails first ^tw2trn5s
- [ ] A mail to `run:<id>` reaches that run: with two turns in the thread, a mail to run bfd46b68 was handed to run fbdba0ec, the one that sent it (mail 706f8777) ^m4rnad7r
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

- [ ] A Claude session keeper killed between the note of a pending background task (`watchBackground`) and the server's attach leaves its `claude` running, because the server knows no pid to stop: read in the code, not proven; `claude-live.system.test.ts` was red once on it on cachyos (2026-12-24, load 19, green alone). First a test that holds the attach, then the fix ^k7vd3xqe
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
  - Asked by the orchestrator (mail 74a1fc82, 2026-12-25). Waits for ^m7tq4zwb to be handed over, which waits for the final commit of thread ab6b5e16 (it replaces c8ac9099033a); starts then, numbers first with the smallest version.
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
- [ ] It is known why a second test server needed over 30 s to start twice on cachyos (2026-12-25 03:36, fleet run `6be70788595d54d7`): starts around them took 22 s and 16 s, others about 4 s. A crowded host is likely, not proven; the test now allows 60 s. Look again when a start takes that long once more: compare the host's load and what else ran in that minute ^x7hq3nwd
- [x] The memory of session helpers is counted old against new, with the size of each log (2026-12-25 23:30, macOS footprint): 10 native ones 2.3 MB each, logs up to 2.3 MB; 1 built-in one with the bounded tail 58 MB, log 2.9 MB; 2 older built-in ones 94 and 124 MB, logs 24 and 34 MB. One bounded helper shows no gain in real use; a native one with a large log or after a day is not measured ^hpcnt7wd

## A message sent while the server restarts (2026-12-24)

- [x] An agent's message sent while the server hands over is posted once and its turn starts on the next server; before, the sender was told it lacked permission (orchestrator, mail 0fe45ee4) ^d8wk3rzn

## What a resumed Codex thread runs with (2026-12-26, mail d76c1879)

- [ ] **NOT STARTED** A reasoning effort changed in the middle of a Codex thread on which no model was ever chosen reaches Codex. A resume that names no model keeps the session's effort and ignores `model_reasoning_effort` of the launch (codex-cli 0.179.0); one that names a model takes both. Not as `config` on the resume: that moved the thread to Codex's default model. To try: `effort` on `turn/start`, which the server's schema takes. ^cdxeff7k
- [x] Only a person trusts or revokes Codex's guard hook, whichever way it is called; anyone may read its state (orchestrator, mail 4e806d46). Proof: `plugins/agent-runtimes/test/codex-guard-hook-person.test.ts`, `plugins/ai-accounts/test/codex-guard-hook.test.ts` ^cdxhk7rv

## Names on a paired machine (2026-12-26, mail 18a245fc)

- [ ] "Mark all as read" on a paired machine names who pressed it, like a message does. Recorded only, by the orchestrator's decision; starts with the next change to the list of paired threads ^mrkpd4rd
