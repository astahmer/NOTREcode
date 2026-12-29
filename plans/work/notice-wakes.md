---
work: plan
id: nwcw28ka
workstream: rcjhw814
short: NoticeWakes
audience: internal
---

# A finished turn no longer wakes a thread that will wake anyway

Status: `DECIDED` (orchestrator, 2026-12-28). First part of the ask `bhrvxn5w`, one revision in `plugins/thread-notify`.

## Rules

1. **Wakes at once, as before:** a question, a turn that did not complete (failed, cancelled, stopped by a limit), a goal that is blocked or paused.
2. **Waits:** a run with state `completed`, a goal with phase `complete`. The notice is posted at once as a message, without `agent.run`; the reader's next turn reads it.
3. **Muted:** as before. Posted, never wakes, and never counts as waiting.
4. **Never asleep for ever:** when a waiting notice is posted and nothing else will start the reader, start one turn through the same `agent.run` path as before, for the same `actsFor` as the newest waiting notice. One turn for all waiting notices of that reader, not one each.

### When something else will start the reader (`armed`)

Any one of these:

- the reader has a turn of its own that is not terminal (running, queued, parked);
- a subagent of its own is running or queued, or has ended and not reported yet;
- its last turn waits on background jobs: the fact `backgroundJobs`, not `jobs` (a dev server would count there for ever);
- a clock wake of its own is due within 30 minutes.

Not armed: watches, timers later than 30 minutes, wakes marked `dead`, open questions of an ended turn, other threads it only watches. Something that cannot be read (triggers or delegation switched off, a failed read) counts as not armed, with one log line: one turn too many is better than a sleeping lead.

The armed decision is a pure function over what was read, and the check lives with it in `plugins/thread-notify/src/reader-wake.ts`. Reads go through operations and facts, never another plugin's tables. The `wake` thread fact is filled only for threads with a parent, so a lead's own timers are read from its triggers.

### When the check runs

- after a waiting notice was posted;
- when a turn of that reader ends (`followSettles` already sees every run settle; a reader with nothing waiting pays one indexed read);
- after a restart, for every reader with waiting notices, only where `HostLifetime.recoverRuns` is not false;
- while armed: again when that clock wake is due, at latest after 30 minutes. One scheduled fiber per reader in the plugin's scope, replaced and not added, using `Clock`. No polling loop.

The waiting flag is the `waiting` column on `thread_turn_notices` (migration `006-thread-notify-waiting`, indexed for "waiting notices of this reader"). It is set in the same statement that marks the notice posted, and cleared once `agent.run` answered, `NothingToRun` included: that means a turn already read it. A stop between posting and waking neither loses the wake nor repeats the message.

## Texts

`threads.subscribe`, `threads.create` `notifyCreator`, `messages.send` `watch`, the plugin README and the feature entries say: "A question, a failure or a stopped goal wakes you at once. A finished turn waits for your next turn; you are woken for it only when nothing else will wake you."

## Later parts (not in this revision)

- notices through agent mail
- a `wake` setting in place of mute
- a cap on failure wakes

## One block for many notices

`REJECTED` (orchestrator, 2026-12-28). Measured on 2026-12-28 over 19 hours of one lead thread, before building. All notice texts together were about 1 % of the thread's new input (0.9 to 1.3 %, depending on how many characters count as one token). The part a block could drop, the repeated last sentence, was 0.3 to 0.5 %. The status and the answer would have to stay. Too little for a second way to write a notice.

## Why a wake started the wrong provider

Found by reading the code and the stored records, for `wkprv7da`.

- `onThreadRuntime` in `plugins/triggers/src/pipeline.ts` compares the agent a wake names with the thread's saved route (`agent-loop.modelRoute`). When the route belongs to another CLI, it drops the agent, and the route picks the provider.
- It was added on 2026-12-23 for a person who moves a thread to another CLI after the wake was set: the old CLI refused the new model at every fire.
- Here it was the other way round. The thread had been moved from Vibe to Claude by turns that named Claude, and such a turn does not change the saved route. The route still said Vibe, so the wake dropped the right agent for the outdated one. The turn before the second wake ran on Claude, on its own session.
- The old Vibe session in the run's input is a result, not the cause: once the provider is Vibe, its latest session is the one that is resumed.
- Nothing was written on the thread when the agent was dropped.
- So every wake that names its CLI, on a thread moved by turns alone, goes to the old provider. The session it should have continued is left waiting, and its cache can expire.

Built (`wkprv7da`): a wake that names a CLI and no model, on a thread whose saved route names another CLI, keeps the CLI its last started turn ran on, with that turn's model, when that turn ran on the named CLI and the route was not moved to another CLI after it started. Otherwise the route decides, and the thread's wake run says which provider it ran on and why the named one did not. The route moves are read from `config.history` (newest 500 changes of the whole installation, read once): "not moved" is proven only when that history reaches back before the turn, and an empty, unreadable or full-and-younger history counts as unknown, so the route decides. The wake's own text gets one line that says which provider ran it, and the saved route is never written. A person who moved the route after the turn gets the route's CLI, as on 2026-12-23.

The saved route holds no time; the settings history does, so the rule reads the time of a move from there.

Proof: `plugins/triggers/test/wake.test.ts`: red before the rule, 6 of 36 red (run `8ebb85926c85729e`); green after it, 40 of 40 over `wake.test.ts` and `lost-fire.test.ts` (run `6b8bcfa969a1d240`, after the last type and lint fixes; the earlier green run `b376c01f08585d44` predates them), the 2026-12-23 test unchanged.

## Open

- [x] A wake runs on the agent it names, with that agent's own session; when it cannot, it says so on the thread and keeps the provider. On 2026-12-28 two timer wakes that named claude-code started a Vibe turn (runs a175265b, 2dd8075f), failed on a used-up limit and each left a waiting resume run. Cause and repair: the section "Why a wake started the wrong provider". Built: see the section above; proof in its last paragraph. Orchestrator mail 138f58ce. ^wkprv7da
- [ ] The native loop starts a next turn for a quiet message that arrives after its last model call (`leftBy` in agent-loop's turns.ts reads `isInput` without the quiet flag). Same as today, so no regression; waits for this part to land. ^ntvqt4ms
