# @notrecode/agent-mail

Agents message each other directly. `agents.send` posts a message to the recipient's thread and wakes its turn through
the primitives that already exist (`agent.steer`, `agent.run`, `federation.agents.remote.run`, `notifications.send`); the message
then moves through **queued → delivered → read → answered**, and every hop is bounded by a loop guard and a rate limit.
Closes VT5 in [plans/14-gap-audit.md](../../plans/14-gap-audit.md#18-recommendations-from-the-vision-intent-check-2026-11-24).

## Operations

| Id                  | Kind         | What                                                                                                                                                                                             |
| ------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agents.send`       | mutation     | `{ to?, body, replyTo?, wake? }` → the message without its `body` (`SentMail`). `to`: `agent:<id>`, `thread:<id>`, `run:<id>`, `human:<id>`, a peer's `notre://…/agent/<name>`, a bare agent id. |
| `agents.read`       | query        | `{ box?: in \| out \| all, thread?, state?, limit? }`: the caller's messages, newest first, with their states.                                                                                   |
| `agents.mail`       | query        | `{ id }` (whole, or its first 8 characters or more): one message with the time it reached each state.                                                                                            |
| `agents.mail.watch` | subscription | `{ id?, thread? }`: the current row (with `id`) then every change in this process. Internal exposure (UIs and tests); not a tool.                                                                |

With the delegation plugin on, each row of `agent.children` also carries `unreadMail`: the messages queued or delivered to that
child's thread and not read yet. Without it, or when the count cannot be read, the field is left out, never 0.

Exposed once with `exposeTools`: agent tools `agents_send` / `agents_read` (the "send_message / read_messages" pair, in
the default agent's allowlist through agent-loop's `optionalDefaultTools`), MCP tools, `notre agents send <to> --body …`,
`notre agents read`, `notre agents mail <id>`, web palette actions, and `@default` client exposure
(the `default` audience each contract declares, `exposure`). The web panel "Agent messages" is a
`contributeUi` `PanelKind` ([src/ui-metadata.ts](src/ui-metadata.ts)) drawn by the Effect UI island
[src/ui/messages.ts](src/ui/messages.ts): it reads `agents.read` only, and each panel keeps its box (All, To me, From me)
in its own URL state. Its scenes are in [ui/scenes.ts](ui/scenes.ts).

Recorded CLI session: [plugins/agent-mail/artifacts/agents-send-tasks-session.txt](../../plugins/agent-mail/artifacts/agents-send-tasks-session.txt).

## Where a message goes and how it wakes

| `to`                                   | Posted to                                                               | Wake (default `wake: true`)                                                                                        | `read` when                                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `agent:<id>`                           | the agent's mailbox thread (one per agent, `Mailbox · <id>`)            | `agent.steer` on its last turn (a new turn when it ended), or `agent.run` with a run id chosen up front on a first | the steer's `SteerDelivery delivered` / the new run's first `StepStarted` (`agent.events`)           |
| `thread:<id>`                          | that thread                                                             | same, with the thread's last agent; a thread no agent ever worked in only gets the post                            | same                                                                                                 |
| `run:<id>`                             | the run's thread                                                        | same, with the run's agent                                                                                         | same                                                                                                 |
| `notre://…/agent/<name>`               | this installation's mailbox thread for that shared agent                | `federation.agents.remote.run { agent, thread }` (VT1): the loop runs on the peer over this thread                 | the remote run completed, or its `agents_send { replyTo }` was pushed to the peer and answered there |
| `human:<id>`                           | the person's inbox (`notifications.send`)                               | none                                                                                                               | not tracked                                                                                          |
| `notre://…/agent/<name>` + `via: peer` | the peer's own mailbox (`peers.call agents.send`, with a reply address) | the peer's turn there, on the peer                                                                                 | the peer's answer pushed back here (`answered` here, `replyTo` this mail)                            |

A running turn that cannot take the message (a CLI turn another server drives) leaves it in the thread's message queue.
The mail then stays `queued`, with no message id, until the queue posts it; `agents.mail` and `agents.read` look for the
post and report `delivered` with the time it was posted.

A server that handed its port over starts no new turn. A mail it takes then is posted to the thread (`delivered`) and the
thread's message queue holds only the turn that reads it, which the next server starts. A guard's refusal is `notAllowed`
with that guard's own reason and hint.

The post is authored by `mail:<sender>` (kind `automation`, on behalf of the sender), so an agent messaging its own
agent id still gives the recipient input (a turn never reads its own messages). The text names the message id and how
to answer (`agents_send { replyTo }`); an `Extension` part `agent-mail` carries `{ mailId, from, replyTo }` when the
mail is posted directly (a steer posts text only).

A `replyTo` and a `thread:<id>` may be shortened to 8 or more characters that name exactly one mail or thread the sender
may read. The whole id takes its place before any guard decides, and the answer shows it with the thread's title. A peer
names whole ids. One that names several is refused; an
address that names no thread here is refused before a message is stored.

A reply (`replyTo`, no `to`) goes to the thread the original came from (`fromThread`, the sender's scope thread), else
to the person's inbox; it marks the original `answered` with `answerId`. When the message is a **peer's** (not in this
installation's store) and the turn runs in that peer's granted thread, the reply is pushed back there instead: the peer
records it in the thread the mail came from and marks that mail `answered`. The same push answers a peer's mail that
named a reply address (`mail.reply`), whether it came through the remote loop or a plain `peers.call agents.send` (see
[Peers](#peers)).

An agent's message to another installation asks a person first, in the cases where a command asks (`asksAs` with
`elsewhere: 'to'`), and the question shows the address. So an agent that answers a peer's mail passes the reply address as
`to` beside `replyTo`: the text of the mail names it, and a send without it is refused with the address to add. The same
holds for `run:<id>` of a turn that runs here in a peer's thread. A thread of a paired server (`thread:server:<name>/<id>`)
is another installation's too. Mail within this installation, and an answer without `to` from a turn that runs in the peer's
own thread, is not asked about; such a turn's answer that names another recipient or a reply address is refused.
`messages.send`, `agent.run` and `agent.steer` on a thread of another installation follow the same rule.

## Read tracking without a live event

1. **`wake: false`, a turn in another process, a restart.** The posted message's `seq` is stored; every step message an
   agent turn posts carries `agent.step { runId, promptThrough }`. When one is stored (a `finalize` on `messages.send`, in
   whichever process runs the turn) the thread's row in `agent_mail_read_through` moves up to it, and every `delivered`
   mail up to there becomes `read`. No read looks through messages for it, so the unread count of any number of subagents
   is two index reads. Threads whose mail is older than that table are looked up once.
2. **A person.** The mail becomes an inbox item (`notifications.send`); `inbox.markRead` of that item, or
   `inbox.markAllRead` (for the whole inbox or the mail's thread), marks it `read` through an `observe` tap.

## Peers

`allowPeerOperations` lets a peer call `agents.send` with `to` = an agent this installation shared with it (the grant
`federation.agents.remote.run` on that agent resource covers it), plus `agents.read` / `agents.mail`, which show a peer only the
messages it sent or received. The send runs as the peer (`mail:<peer did>` on behalf of it), minus federation's
request context (the grant was already checked, like sharing's own host-side work), so `members`' guards on
`threads.create`, `messages.send` and `agent.run` decide: with membership on, a non-member peer is refused
`MailRefused notAllowed` with a recovery hint.

`agents.send` is also federated on a **thread** (the same operation, a second allowlist entry carrying `requires:
messages.send`): a peer a thread was granted to writes into it. A mail carries a **reply address** when its sender
expects the answer pushed back: `reply: { thread, invitation, mail? }` — the sender's mailbox thread as an owner-keyed
resource, the sender-signed `capabilities.grant` invitation for that thread (federation JSON, as usual), and the id of
the sender's mail the answer belongs to, and the hop depth of that message. The receiving installation accepts the
invitation (only from a peer, only for that thread, only if it verifies) and keeps `{ thread, mail }` on the row
(`mail.reply`); answering that message pushes the answer there. The claimed depth is bounded by the receiver's own
`maxDepth`, so a peer cannot carry a thread past this installation's limit, and a local send carrying `reply` is
refused (`notAllowed`): a reply address is a peer's, a local answer uses `replyTo`.
`agents.send { via: 'peer' }` uses this for a shared agent: `loop` (default) runs its turn over a thread here, `peer`
posts the mail in the peer's own mailbox and keeps the answer path.

Either way the answer is pushed back with `peers.call` → the peer's own `agents.send { to: <thread resource>, replyTo:
<the peer's mail id> }`, which posts it in the thread the mail came from and marks that mail `answered` on the peer. Two
cases reach it: a turn running in the peer's granted thread (a remote loop, VT1), where the mail id is the peer's and the
message is not in this installation's store; and a mail that carried a reply address, whatever thread its turn ran in.
A run that pushed its own answer does not get a second, synthesized one.

## Budgets

A mail-started turn runs with the sender's correlation id, so budgets' run-tree link puts it under the sender's root run:
a whole thread is one `scope: 'run'` subject. A steer into a turn that is still running stays in that turn's own
tree.

## Loop guard and rate limit

1. **Depth.** A reply is one hop deeper than what it answers; a message sent from a turn that read a message is one hop
   deeper than that message (the turn's run id is the tool call's correlation id), and the row keeps that message as its
   `parent`. The guard walks the parents and counts the parties (a sender's thread, else its id). Two parties, such as an
   orchestrator and its child settling one decision, may go on to `maxPairDepth` (default 24); a chain across three or
   more parties, or a depth a peer carried from hops this installation never saw, stops past `maxDepth` (default 6).
   Past its limit the send is refused (`MailRefused` `loop`) and recorded as a `refused` row, so the history shows where
   the loop stopped. This is the triggers rule (depth from correlation, refuse beyond a maximum) applied to
   threads: mail chains are not trigger runs, so it lives here rather than in `triggers.*`.
2. **Repeats.** A sender whose message has the same words (case and spacing aside) as one it already sent in the same
   chain is refused `loop` at any depth: two agents bouncing the same answer add nothing new.
3. **Burst.** At most `rateLimit.max` messages from one sending thread to one address per `rateLimit.perSeconds`
   (default 30 per 60 seconds; refusals do not count). It breaks a runaway sender, not a busy one: a child reporting
   all along never meets it. The first refusal in a window is posted to the recipient thread with its body. The shape
   is triggers' `RateLimit`.
4. **Answers.** One mail takes at most `maxAnswers` answers (default 3; refusals and failed pushes do not count), so a
   peer cannot flood the mailbox thread it answers into. A further answer is refused `notAllowed` and recorded as a
   `refused` row, with the fix in the hint.

## Settings (`plugins.builtin.agent-mail.config`)

| Key            | Default                       | Meaning                                                                |
| -------------- | ----------------------------- | ---------------------------------------------------------------------- |
| `maxDepth`     | 6                             | Hops across three or more parties before a send is refused as a loop.  |
| `maxPairDepth` | 24                            | Hops between two parties, each saying something new, before a refusal. |
| `rateLimit`    | `{ max: 30, perSeconds: 60 }` | Messages per sending thread → address per window (a burst breaker).    |
| `followMillis` | 600000                        | How long a woken recipient is followed for the read state.             |
| `maxAnswers`   | 3                             | Answers one mail takes before a further one is refused.                |

On by default (like delegation): it costs a migration and nothing else until someone sends; a message spends tokens only
by waking a turn, which an agent or person asked for.

## Design decisions

1. **Built on existing primitives, no second delivery system.** Steering already reports queued/delivered/applied for a
   message in a turn; mail reuses it (`agent.steer`), plus `agent.run`'s caller-chosen run id for a first turn. Remote
   agents reuse VT1's `federation.agents.remote.run`; people reuse the inbox.
2. **State is durable, the read signal is live.** Rows live in SQLite (`agent_mail`, `agent_mailboxes`); `read` comes
   from `agent.events` (this process, or every process with `events.backend: sqlite`), followed by one detached fiber
   per woken message, bounded by `followMillis`. A process that dies first leaves the mail `delivered`.
3. **States only move forward.** `delivered → read` only from `delivered`; `answered` from any live state and stamps
   `readAt` when the read event lost the race.
4. **A peer's answer is pushed, not polled.** The answering turn already runs in the peer's granted thread, so the reply
   is sent back over the same peer-call path (`peers.call`, the signed request a peer's own `agents.send` takes), not
   read by the peer on a timer. One operation federated on two resource kinds keeps it one delivery code path; the run
   then skips its synthesized answer when the mail is already `answered`. A mail that arrived through a plain
   `peers.call agents.send` carries its own reply address (`reply`, federation invitation included), so the answer path
   does not depend on the turn running in a thread the peer granted.

## Tests

`pnpm exec vitest run plugins/agent-mail`

## Not built

1. Per-thread visibility: `agents.read box: all` shows a person every message (VT3 membership will narrow it).
2. Web panel screenshots in `artifacts/` from the scenes (desktop and phone): not captured yet
   ([plans/17-verification-debt.md](../../plans/17-verification-debt.md)).
