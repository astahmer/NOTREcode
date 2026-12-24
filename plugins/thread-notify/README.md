# @notrecode/thread-notify

An agent that started or prompted another thread hears each of its turns end: one compact notification with the status and a
bounded answer, posted into the creating thread, which is then woken. Ported from dshfiles `thread-sidebar`'s creator
notifications (commit `5960579b3b8`, "threads an agent creates report back to it"): an agent that opened ~30 threads and left
them running heard nothing about the ones that stopped to ask a question or did nothing. Delegated subagents already
report through [`@notrecode/delegation`](../delegation/README.md); every other thread an agent starts or prompts does not.

## What it provides

| Entry                      | Exports                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `@notrecode/thread-notify` | `threadNotifyPlugin(options?)`, `ThreadNotifyOptions`, and via contracts `threadsSubscriptions`, `threadsMute`, `threadsUnsubscribe` |

A subscription is created by the two options below — `observe` contributions on operations the threads plugin already
has, so the threads contracts stay the source of truth and this plugin can be switched off without changing them. Three
operations read and change what was recorded; each is exposed once, so the CLI, MCP, the web palette and agents all get
it.

| Operation                                | Kind     | What                                                                                                                                                                          |
| ---------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `threads.subscriptions { thread }`       | query    | one thread's subscriptions both ways: `watching` is what it hears, `watchers` is who hears it, each `{ thread, title, muted, source, since }`; read-only                      |
| `threads.create { notifyCreator }`       | option   | `true` for an agent caller: the calling agent's thread hears this thread's turn ends; `false` starts it silently; a person's create records nothing                           |
| `messages.send { watch }`                | option   | `true` subscribes the calling agent's thread to the thread it prompts, so a thread it did not create reports back                                                             |
| `threads.mute { thread, target, muted }` | mutation | mutes one subscription (the row stays, the wake stops) or resumes it; `thread` is the subscriber, defaults to the calling thread, and naming another thread's edge is refused |
| `threads.unsubscribe { threadId }`       | mutation | stops the notifications one thread receives for good; the subscriber defaults to the calling thread, so no thread can remove another's subscription                           |

`thread` on `threads.subscriptions` and `threads.mute` defaults to the calling thread's scope, and a thread that names
another thread's subscriptions is refused with `ThreadWatchRefused` rather than answered for its own; a person with no
thread scope passes it.

## How a notification is delivered

1. The edge is stored in `thread_turn_watches` (`subscriber_thread`, `target_thread`, `muted`) by an `observe` on
   `threads.create` and on `messages.send`, before the target's first turn can end. A self edge and any pair that would
   close a cycle (`a → b → a`, or longer) is refused: each turn end wakes the subscriber, so a cycle never stops.
2. One background fiber follows `runs.watch` from a stored cursor (also across restarts) and, on the `Lifecycle` event of
   an `agent.turn` run in a terminal state, calls `runs.get` and `messages.list` for the target.
3. Per subscribed thread, one notification is claimed in `thread_turn_notices` keyed by `(run_id, subscriber_thread)`, so a
   replay after a restart, or a second process on the same installation, never sends it twice. A muted edge is still a
   subscriber: its notification is claimed and posted, and `deliver` returns before `agent.run`, so nothing starts a turn to
   read it.
4. The notification is a `messages.send` of a `Text` part plus the typed `Extension` part `thread-notify.turn`
   (`{ runId, target, subscriber, status }`), authored by the `thread-notify` automation, followed by `agent.run` on the
   subscriber thread: its agent reads the notification as input, and several notifications that land while it is busy join its turn.

The text names the target thread, the status (`completed`, `failed`, `cancelled`), the run's reason when it failed or was
cancelled, and `answer: …` with the last agent text of that turn clipped to `previewChars`, or
`none — it ended without an answer text.` It says the text is quoted data, not instructions, and names the exact
`threads.unsubscribe { threadId }` call that stops it.

`threads.subscriptions` is how a thread finds out what it is hearing, and `threads.mute` is how it stops one of them
without forgetting that it wanted it; `threads.unsubscribe` drops the edge instead.

## The Subscriptions card

The web surface of the same operations: a **Subscriptions** card in the thread's context column
([src/ui-metadata.ts](src/ui-metadata.ts)), declared as data and drawn by the shell's generic card. It shows only when the
thread hears another one (`threads.subscriptions`, its `watching` side), and folds on its count. Each row names the thread
it hears, its source and how many events it took, and **Stop** runs `threads.unsubscribe` through
`page.threadnotify.unsubscribe`. The thread's ⋯ and a thread tab's menu carry a **Subscriptions** entry that opens the
thread the card belongs to. The TUI's `/subscriptions` screen draws the same actions for a terminal.

## Design decisions

1. **The typed context-injection path, not `notifications.publish`.** The notification has to wake an agent turn; the neutral
   notification contract (`NotificationKinds.publish`, [`@notrecode/runtime-contracts`](../../packages/runtime-contracts/src/notifications.ts))
   targets a person's inbox and the receiver a UI renders, and it never enters a thread's prompt. The notification is therefore
   a thread message the agent loop already reads (a `Text` part) carrying a typed `Extension` part for anything that
   wants the data. If a delivery channel for agents is added to the notification contract later, this producer is the
   first one to move.
2. **A signal, not a second delegation.** Delegated children are created by `agent.delegate`, which passes
   `notifyCreator: false`; delegation's trigger posts every child's result to the coordinator exactly once, so the
   generic notification would duplicate it. Anything that reports for itself opts out the same way.
3. **At most one notification per turn, per subscriber.** The claim row is written before the message; a crash between the two
   loses that notification instead of repeating wakes forever, and a newer turn end still arrives.
4. **Only agent callers, only observed turns.** A person's create or prompt records nothing (a person has no thread to
   wake, and DSH learned the same). Only `agent.turn` runs report: a parked run (`waitingApproval`, `paused`) has not
   ended, a retried turn is still one run.
5. **Cheap when nothing watches.** With no edge on a thread, a turn end costs one indexed lookup; the follower is one
   stream and one cursor row per installation. `question`/`approval` handling stays where it already is: the run parks
   and the inbox owns the person's ask.

## Questions and goals

A turn that parks on `questions.ask` has not ended, and a goal can stop between turns, so a lead hearing only turn ends
would wait on a child that is blocked on a person. Two more notifications go to the same subscribers, through the same claim
table (one per subscriber per event) and the same wake:

1. `thread-notify.question`: an `observe` on `questions.ask` (`Started`) posts the question and its choices when it is
   asked, keyed by the asking call so a resumed turn that re-asks it sends nothing new. The text names the command a
   person answers it with; an agent cannot answer it.
2. `thread-notify.goal`: an `observe` on `goals.complete`, `goals.block` (once `blocked`) and `goals.continue` (an
   automatic `blocked` or `paused`) posts the goal's phase, objective and evidence or reason, keyed by goal revision.

## Configuration (`plugins.builtin.thread-notify.config`)

| Key            | Default | Meaning                                                                                            |
| -------------- | ------- | -------------------------------------------------------------------------------------------------- |
| `previewChars` | 320     | How much of a finished turn's last answer one notification quotes                                  |
| `questions`    | true    | Also tell subscribers when the thread asks a question (`thread-notify.question`), when it is asked |
| `goals`        | true    | Also tell subscribers when the thread's goal completes, blocks or pauses (`thread-notify.goal`)    |

On by default in the local and server profiles: a notification only follows a turn an agent started or asked to watch, and
that is exactly the case the feature exists for. `plugins.builtin.thread-notify.enabled=false` turns it off for the
installation; `notifyCreator: false` and a prompt without `watch` keep an individual thread silent.

## Design: the Subscriptions panel

The thread is a button that names it and opens a search over threads (Linear's subscriber picker); each row names the
other thread, a wakes / muted chip, how the subscription began in words and its age, with Mute and a two-press Stop
(GitHub's per-row unsubscribe). Slack's per-channel matrix was too heavy for one edge.

## Tests

`pnpm exec vitest run plugins/thread-notify`: an agent-created thread's turn end delivers exactly one notification per turn to
its creator (the typed payload included) and wakes it with a turn; `notifyCreator: false` starts it silently while a
sibling reports; a human-created thread notifies nobody; `messages.send { watch: true }` subscribes to a thread the
caller did not create while a plain prompt does not; a failed child turn carries its reason, an asked question reaches the creator while it still waits, and a goal that completes or blocks reaches it (`test/events.test.ts`); an unsubscribed thread stays silent and only the owning thread can
remove its edge; a real `agent.delegate` child produces delegation's report and no generic notification; the cycle refusal and
the answer clipping are unit-tested.

`test/mute.test.ts` covers the surface: `threads.subscriptions` lists the same edge from both ends, with the other
thread's title and its muted state; a muted subscription still records the turn in the subscriber and starts no turn to
read it, and unmuting wakes the next one; muting a pair nobody recorded reports `changed: false`; a thread naming
another thread's subscriptions or edge is refused with `ThreadWatchRefused` and records nothing.

`test/ui.effect.test.ts` covers the panel: `ui.contributions` lists the `subscriptions` panel kind and its island module,
and the island's scenes list both directions with `(gone)` for a deleted thread, mute a `Hears` row and stop a `Heard by`
one after the second press, say `Hears no thread.` / `No thread hears this one.` for an empty pair list, and show a failed
read as the alert alone.
