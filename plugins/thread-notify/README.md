# @notrecode/thread-notify

An agent that started or prompted another thread hears each of its turns end: one compact notice with the status and a
bounded answer, posted into the creating thread. A question, a failure or a stopped goal wakes you at once. A finished
turn waits for your next turn; you are woken for it only when nothing else will wake you. Ported from dshfiles `thread-sidebar`'s creator
notices (commit `5960579b3b8`, "threads an agent creates report back to it"): an agent that opened ~30 threads and left
them running heard nothing about the ones that stopped to ask a question or did nothing. Delegated subagents already
report through [`@notrecode/delegation`](../delegation/README.md); every other thread an agent starts or prompts does not.

## What it provides

| Entry                      | Exports                                                                                                                                                           |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@notrecode/thread-notify` | `threadNotifyPlugin(options?)`, `ThreadNotifyOptions`, and via contracts `threadsSubscriptions`, `threadsSubscriptionsWatch`, `threadsMute`, `threadsUnsubscribe` |

A subscription is created by the two options below — `observe` contributions on operations the threads plugin already
has, so the threads contracts stay the source of truth and this plugin can be switched off without changing them. Three
operations read and change what was recorded; each is exposed once, so the CLI, MCP, the web palette and agents all get
it.

| Operation                                | Kind         | What                                                                                                                                                                          |
| ---------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `threads.subscriptions { thread }`       | query        | one thread's subscriptions both ways: `watching` is what it hears, `watchers` is who hears it, each `{ thread, title, muted, state, source, since }`; read-only               |
| `threads.subscriptionsWatch { thread }`  | subscription | once on subscribing, then at each change of one of that thread's subscriptions, on either side: what the cards follow                                                         |
| `threads.create { notifyCreator }`       | option       | `true` for an agent caller: the calling agent's thread hears this thread's turn ends; `false` starts it silently; a person's create records nothing                           |
| `messages.send { watch }`                | option       | `true` subscribes the calling agent's thread to the thread it prompts, so a thread it did not create reports back                                                             |
| `threads.mute { thread, target, muted }` | mutation     | mutes one subscription (the row stays, the wake stops) or resumes it; `thread` is the subscriber, defaults to the calling thread, and naming another thread's edge is refused |
| `threads.unsubscribe { threadId }`       | mutation     | stops the notices one thread receives for good; the subscriber defaults to the calling thread, so no thread can remove another's subscription                                 |

`thread` on `threads.subscriptions` and `threads.mute` defaults to the calling thread's scope, and a thread that names
another thread's subscriptions is refused with `ThreadWatchRefused` rather than answered for its own; a person with no
thread scope passes it.

## How a notice is delivered

1. The edge is stored in `thread_turn_watches` (`subscriber_thread`, `target_thread`, `muted`) by an `observe` on
   `threads.create` and on `messages.send`, before the target's first turn can end. A self edge and any pair that would
   close a cycle (`a → b → a`, or longer) is refused: each turn end wakes the subscriber, so a cycle never stops.
2. One background fiber follows `runs.watch` from a stored cursor (also across restarts) and, on the `Lifecycle` event of
   an `agent.turn` run in a terminal state, calls `runs.get` and `messages.list` for the target.
3. Per subscribed thread, one notice is recorded in `thread_turn_notices` keyed by `(run_id, subscriber_thread)`, so a
   replay after a restart, or a second process on the same installation, never sends it twice. A notice is done once it is
   posted and its reader woken (`done_at`): a server that stops in between finishes it when it starts again, with steps
   that are safe to repeat (`messages.send` with `once`, and `agent.run`, which joins a running turn or finds nothing new). A muted edge is still a
   subscriber: its notice is recorded and posted, and `finish` returns before `agent.run`, so nothing starts a turn to
   read it.
4. The notice is a `messages.send` of a `Text` part plus the single typed `Extension` part `thread-notify.notice`,
   authored by the `thread-notify` automation. The part carries one of three variants: `Turn` (the target's title, run,
   status, reason and bounded answer), `Question` (the asked questions and their choices) or `Goal` (the goal id, phase,
   objective and bounded detail). A question, a failed or cancelled turn, and a blocked or paused goal call `agent.run`
   on the subscriber thread at once, acting for whoever recorded the watch. A completed turn (and a completed goal) is
   marked `waiting` in the same statement that marks the notice posted, and is left for the reader's next turn:
   `reader-wake.ts` starts one `agent.run` for all waiting notices of that reader only when nothing else will wake it.
   Its `waiting` flag is cleared once that `agent.run` answers, `NothingToRun` included: that means a turn already read
   the notice. One scheduled fiber per reader checks again at the clock wake it waits for, at latest after 30 minutes.
   A waiting or muted notice carries `wake: false` in its typed variant, which `UnreadMail.wakes` reads as quiet.
5. A waiting notice sees the reader as armed while a turn of its own is not terminal, a subagent is running or queued
   (or ended and not reported), its last turn waits on background jobs (`backgroundJobs`, not `jobs`), or a clock wake of
   its own is due within 30 minutes. Watches, far timers, dead wakes and open questions of an ended turn do not arm it,
   and an unreadable triggers or delegation read counts as not armed with one log line. After a restart the check runs
   again for every reader with waiting notices when `HostLifetime.recoverRuns` is not false.

The text names the target thread, the status (`completed`, `failed`, `cancelled`), the run's reason when it failed or was
cancelled, and `answer: …` with the last agent text of that turn clipped to `previewChars`, or
`none — it ended without an answer text.` It says the text is quoted data, not instructions, and names the exact
`threads.unsubscribe { threadId }` call that stops it.

`threads.subscriptions` is how a thread finds out what it is hearing (from the CLI: `notre threads subscriptions
--thread <id>`), and `threads.mute` is how it stops one of them without forgetting that it wanted it;
`threads.unsubscribe` drops the edge instead.

Whoever reads a thread reads its subscriptions and follows them (`plugins/members`). A thread at the other end that the
caller may not read is left out, its id too, so the count on a card is of what that person may see.

## The Subscriptions and Subscribers cards

The web surface of the same operations: two cards in the thread's context column ([src/ui-metadata.ts](src/ui-metadata.ts)),
declared as data and drawn by the shell's generic card. **Subscriptions** lists what the thread hears (the `watching` side
of `threads.subscriptions`), **Subscribers** who hears it (`watchers`); each folds on its count and stays away while its
side is empty. A row names the other thread and why the two are paired, says `muted` when it is, and a press opens that
thread in a tab. On each row:

- **Mute** or **Resume** runs `threads.mute` through `page.threadnotify.mute`. Only a person may run that page command:
  a page names both ends, and an agent mutes only its own subscriptions, with `threads.mute`.
- **Unsubscribe** runs `threads.unsubscribe` through `page.threadnotify.unsubscribe`.

Both cards follow `threads.subscriptionsWatch { thread }`, which speaks each time a pair of that thread changes in this
server, so a mute made by an agent, the CLI or another tab shows at once. A thread the reader may not open is left out
of both cards, and its pairs are not told; once it is deleted for good, its id lists without a title, as any gone thread.
The thread's ⋯ and a thread tab's menu carry a
**Subscriptions** entry that opens the thread the cards belong to. The TUI's `/subscriptions` screen draws the same actions
for a terminal.

## Design decisions

1. **The typed context-injection path, not `notifications.publish`.** The notice has to wake an agent turn; the neutral
   notification contract (`NotificationKinds.publish`, [`@notrecode/runtime-contracts`](../../packages/runtime-contracts/src/notifications.ts))
   targets a person's inbox and the receiver a UI renders, and it never enters a thread's prompt. The notice is therefore
   a thread message the agent loop already reads (a `Text` part) carrying a typed `Extension` part for anything that
   wants the data. If a delivery channel for agents is added to the notification contract later, this producer is the
   first one to move.
2. **A signal, not a second delegation.** Delegated children are created by `agent.delegate`, which passes
   `notifyCreator: false`; delegation's trigger posts every child's result to the coordinator exactly once, so the
   generic notice would duplicate it. Anything that reports for itself opts out the same way.
3. **At most one notice per turn, per subscriber.** The claim row is written before the message; a crash between the two
   loses that notice instead of repeating wakes forever, and a newer turn end still arrives.
4. **Only agent callers, only observed turns.** A person's create or prompt records nothing (a person has no thread to
   wake, and DSH learned the same). Only `agent.turn` runs report: a parked run (`waitingApproval`, `paused`) has not
   ended, a retried turn is still one run.
5. **Cheap when nothing watches.** With no edge on a thread, a turn end costs one indexed lookup; the follower is one
   stream and one cursor row per installation. `question`/`approval` handling stays where it already is: the run parks
   and the inbox owns the person's ask.

## Questions and goals

A turn that parks on `questions.ask` has not ended, and a goal can stop between turns, so a lead hearing only turn ends
would wait on a child that is blocked on a person. Two more variants of the same `thread-notify.notice` part go to the
same subscribers, through the same claim table (one per subscriber per event) and the same wake rules: a question, a
blocked or a paused goal wakes at once; a completed goal waits for the reader's next turn:

1. `Question`: an `observe` on `questions.ask` (`Started`) posts the question and its choices when it is asked, keyed by
   the asking call so a resumed turn that re-asks it sends nothing new. The text names the command a person answers it
   with; an agent cannot answer it.
2. `Goal`: an `observe` on `goals.complete`, `goals.block` (once `blocked`) and `goals.continue` (an automatic `blocked`
   or `paused`) posts the goal's phase, objective and evidence or reason, keyed by goal revision.

## The notice row

The web timeline draws a `thread-notify.notice` part as one quiet row instead of the text the agent reads: a state icon
and words, the target thread's title as a link, the age, and the latest quote. Consecutive notices from the same thread
fold into one row; a count button lists the earlier ones newest first, each with its words, age and quote.

A closed quote stays plain on two lines. A longer answer, a multi-line one or a cut body offers **Show more**, opening
as Markdown with **Show less** to close it. A reason longer than 90 characters or a reason on more than one line opens
the same way, drawn whole instead of clipped. A cut answer ends with `…` and, opened, with an
**Open thread** link: a notice carries at most 320 characters of an answer and the thread has the rest. A question shows
each question and its choices as a quiet comma list; a goal shows its objective and detail.

The title opens the thread (Cmd/Ctrl-click or middle-click opens it in a background tab, Shift-click beside it). The ⋯
menu carries **Open thread** and **Unsubscribe**, each with its icon; the second runs the existing
`page.threadnotify.unsubscribe` page command. A part the view cannot decode keeps the message's text in a plain pre-wrap block.

## Configuration (`plugins.builtin.thread-notify.config`)

| Key            | Default | Meaning                                                                                         |
| -------------- | ------- | ----------------------------------------------------------------------------------------------- |
| `previewChars` | 320     | How much of a finished turn's last answer one notice quotes                                     |
| `questions`    | true    | Also tell subscribers when the thread asks a question (the `Question` notice), when it is asked |
| `goals`        | true    | Also tell subscribers when the thread's goal completes, blocks or pauses (the `Goal` notice)    |

On by default in the local and server profiles: a notice only follows a turn an agent started or asked to watch, and
that is exactly the case the feature exists for. `plugins.builtin.thread-notify.enabled=false` turns it off for the
installation; `notifyCreator: false` and a prompt without `watch` keep an individual thread silent.

## Design: the Subscriptions panel

The thread is a button that names it and opens a search over threads (Linear's subscriber picker); each row names the
other thread, a wakes / muted chip, how the subscription began in words and its age, with Mute and a two-press Unsubscribe
(GitHub's per-row unsubscribe). Slack's per-channel matrix was too heavy for one edge.

## Tests

`pnpm exec vitest run plugins/thread-notify`
