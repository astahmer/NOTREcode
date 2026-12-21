# External CLI turns lost at a serve handover or drain (2026-12-21)

Owner ask (megacook, thread `6c1c61af`): when the `:7340` serve hands over (code change, main move) or a drain ends,
what happens to the external CLI turns (claude-code, codex, vibe, opencode) that were running? Study auto-retry with
the same session, a fresh session, or leave stopped with a visible Resume, then pick one and implement it.

Siblings: `ef074136` (ask ^159vr976) makes Vibe turns run under a keeper so the successor re-attaches them
(`l-ef07-vibe-keeper-handover`); `0f26f62f` makes a stopped serve exit (`l-0f26-serve-exit-unref`). This plan builds on
both and edits none of their lines.

## 1. What happens today

| Path | At handover (`serve --restart`) | At the drain cap (15 min) or a crash | Settles as |
| ---- | ------------------------------- | ------------------------------------ | ---------- |
| Keeper turn (claude-code, codex exec, opencode…; Vibe once `ef074136` lands) | `agent.external.handover` marks it; the CLI keeps running; the successor re-attaches from the journal | n/a: it was handed over | completed / failed from the CLI's own end |
| Keeper turn whose keeper died before its CLI | — | spool has no `exit` | `delivery uncertain` (`process.ts` `spooled`) |
| Keeperless turn (a worker's CLI, Codex app-server, Vibe before `ef074136`) | the old server keeps driving it, up to the drain cap | its fiber is interrupted, the CLI dies with the scope; the successor re-drives the run, finds the dispatch intent with no receipt | `delivery uncertain` (`ExternalReceipt.lostDispatch`) |

Then nothing moves it. Root cause of "stays dead until someone re-runs them", falsifiable and reproduced by
`external-receipt-recovery.system.test.ts` › *Retry of a turn whose delivery is uncertain*: **`runs.retry` on such a
run re-drives the same run id; the re-drive reads the same `external-intent` (`mayHaveRun` is true) and fails with
`lostDispatch` again.** The Retry the inbox and the run row offer is a no-op that always fails; the only way out was
typing the `agent.run … freshSession` command the hint prints. (`runs-control.ts` already starts a new run for a
dispatch that provably never launched, `ac8608c3`; the uncertain case fell through to the re-drive.)

## 2. Options

| Option | Repeats a side effect? | Twin CLI? | Fits | Verdict |
| ------ | ---------------------- | --------- | ---- | ------- |
| A. Auto-retry, resume the same CLI session | Only the last in-flight tool call: the session transcript holds every call that completed, so the model sees what it did. | **Yes after a crash**: a keeperless CLI can outlive a SIGKILLed server, and a keeper that "ended before its CLI" says nothing about the CLI. Nothing on disk proves it is dead. | Session id is only known when the CLI reported it before it died (Vibe reports it in its end-of-run export: never, for a killed turn). | Rejected as the default, see §3. |
| B. Auto-retry, fresh session | **Yes**: the new session has no memory of the commits, pushes, mails and enqueues the first one made, and re-sends the message. | Same as A. | Always possible. | Rejected: the worst duplication risk for the least information. |
| C. Leave it failed, with a working Retry (resume) | Only when a person chooses to, after reading what happened. | Retry refuses while the run's keeper is alive (the re-drive re-attaches instead). | Always. | **Chosen.** |

Limits, auth and provider failures never reach this path: they end with a receipt (`quota`, sign-in, normalized
provider failure, timeout), so the turn settles with its own reason and hint; none is `delivery uncertain`, and Retry
keeps re-driving those exactly as before.

## 3. Decision

**C: a lost turn stays failed as `delivery uncertain`, and Retry resumes it.** Why not automatic:

1. After `ef074136`, a handover loses no local CLI turn: every local runtime runs under a keeper and is re-attached.
   What is still lost is a crash, a keeper death, or a keeperless turn past the 15 min drain cap (a worker turn, the
   Codex app-server). For a crash and a keeper death no state proves the old CLI is gone, and an automatic second CLI
   in the same workspace and session is the one outcome the receipt fence exists to prevent.
2. Even with the old CLI provably dead, the tool call in flight at the kill is not in the transcript: a resumed model
   may run it again (`git push`, `agents.send`, `landing.enqueue`, a deploy). A person reading the run first is the
   only idempotency check that covers every tool.
3. The cost of not retrying is visible and bounded: the inbox already raises a failed run with its Retry, the reason
   names the dispatch, and the message queue moves on to the next queued message (`queue.ts` `sendAfter`).

What Retry now does on a failed `delivery uncertain` external run (`runs-control.ts`, `runs.retry` around):

1. The run's keeper still runs → re-drive it as before: the drive re-attaches and settles from the CLI's own end.
2. A later turn already ran on the thread (the queue sent the next message, or a person did) → refuse with
   `RunStateConflict` "a later turn … ran on this thread": re-sending the last input would send *that* turn's message
   twice. The later turn already resumed the session.
3. Otherwise → start a new run with `agent.run { retry: true }` on the same thread and agent (and model): it resumes the
   thread's stored session (the interrupted CLI's own session when it reported one, so the model sees its completed
   tool calls) and sends the latest input again; with no stored session it starts a fresh one with the thread brief.
   One person action, one new run: no retry count to tune, no loop.

UI: unchanged surfaces. The run row and the inbox card already carry Retry (`runs.retry`); it now works.

## 4. The setting: `handoverRetry` (owner ask, 2026-12-21)

The owner approved §3 and asked for it to be configurable: `plugins.builtin.agent-runtimes.config.handoverRetry`.

1. `manual` (default): §3 as written. A lost turn stays failed until a person presses Retry.
2. `auto`: a failed turn of an external runtime is handed to `resumeAfterLoss` (`runs-control.ts`). It waits for the run
   to settle, then reads the reason the run settled with. Only a `delivery uncertain` reason goes on. It runs the same
   `resumeUncertain` that Retry runs, with the same guards (live keeper → no-op, later turn → refuse), under run id
   `handover-resume-<lost run>`. So one loss starts at most one resume, and a lost resume is not resumed again.
3. Quota, sign-in, provider and timeout failures settle with their own reason, never `delivery uncertain`, so `auto`
   never resumes them.
4. Accepted risk of `auto`, written into the setting's description: the tool call that was in flight when the CLI died
   may run again, and after a crash a keeperless CLI may still be running. That is why it is opt-in.

Tests:
1. `plugins/agent-runtimes/test/builtin.test.ts` › *leaves a lost turn for Retry by default…*: default, both valid
   values, and two invalid ones.
2. `external-receipt-recovery.system.test.ts` › *with handoverRetry auto…*.

## 5. Later

A stop proof would make `auto` safer: the old drive would journal `external-stopped {nonce}` after its own scope killed a
keeperless CLI during `agent.external.handover`. A crash writes no such entry, so only a proven stop would resume. Moving
the Codex app-server and worker turns under keepers removes most lost turns anyway, and is the better next step.

## 6. Status

1. ✓ red on the test revision alone: all 3 *Retry of a turn whose delivery is uncertain* cases fail (Retry returned the same run id), and so do the 2 `builtin.test.ts` cases that pin `handoverRetry`.
2. Fix: `contributions/runs-control.ts` (`resumeUncertain`, `resumeAfterLoss`), with the trigger in `plugin.ts` `body`
   and the setting in `builtin.ts`, `builtin-plugins.ts` and `runtime-options.ts`.
