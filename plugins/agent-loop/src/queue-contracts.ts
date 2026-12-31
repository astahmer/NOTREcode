import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { defineOperation } from '@notrecode/kernel/operation'
import { MessagePart } from '@notrecode/threads/follow-contracts'
import { Schema } from 'effect'

/**
 * A thread's message queue (DSH's queued input): what a person typed while a turn ran and wants sent after it, not
 * read by the running turn the way a steer is. Each message waits unposted; when the thread's turn completes, the first
 * one is sent as the next turn, the rest wait for theirs. A failed or stopped turn sends nothing: the queue says why
 * (`held`), and the person decides, with Send now or Remove. A turn that was cut off (a restart, a closed session) is no
 * failure of its own: the queue goes on once the old process is proven gone (`agent.turn.ending`), else it holds.
 *
 * A row stays stored until its turn has started (plans/work/claude-runtime.md S6): `sending` while it is posted, `failed`
 * when the post or the start refused it (with the reason), and `uncertain` when the server stopped after it was posted
 * but before its turn was known to start. Nothing is re-sent on its own from `failed` or `uncertain`: Send now or Remove.
 * A refusal that passes on its own (the server restarting) leaves the row `queued` with `retryAt`: it tries again by
 * itself, with growing waits, and is `failed` once they run out.
 */

export const QueuedState = Schema.Literals(['queued', 'sending', 'failed', 'uncertain'])
export type QueuedState = typeof QueuedState.Type

export const QueuedMessage = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  text: Schema.String,
  /** Who wrote it: its message is posted as them, and the turn it starts runs for them. Null when nobody was kept. */
  sender: Schema.NullOr(ParticipantSchema),
  createdAt: Schema.Number,
  /** What the message carries besides its text (pictures, files, their `@ImageN` names): posted with it. */
  attachments: Schema.Array(MessagePart),
  state: QueuedState,
  /** Why a `failed` or `uncertain` row did not go out, or why one with `retryAt` waits; null otherwise. */
  error: Schema.NullOr(Schema.String),
  /**
   * The running turn that refused this message on Send now (it reads none mid-turn, or the message carries pictures):
   * agent.interrupt that turn, then agent.queue.send, sends it now. Null otherwise, and cleared when the row is sent.
   */
  heldBy: Schema.NullOr(Schema.String),
  grouped: Schema.optionalKey(Schema.Boolean),
  /** When a message refused for now sends itself again (ms since the epoch); null otherwise. */
  retryAt: Schema.NullOr(Schema.Number),
  /** Its message is already in the thread and only its turn did not start: sending it again never posts it twice. */
  posted: Schema.Boolean,
})
export type QueuedMessage = typeof QueuedMessage.Type

/**
 * The turn a thread's queue waits behind, and why in one line: a failed one, or one that waits for a spent limit to
 * refill. `continuesAt` is that refill, when the queue goes on by itself; null when it is unknown or a person decides.
 * `limit` tells a spent or rate limit, which another account gets past, from any other failure. `sendWaitsUntil` is when a
 * message sent by hand would start, while every account it may run as is proven spent; null when one has room or nobody
 * can say.
 */
export const QueueHold = Schema.Struct({
  runId: Schema.String,
  reason: Schema.String,
  limit: Schema.Boolean,
  continuesAt: Schema.NullOr(Schema.Finite),
  sendWaitsUntil: Schema.NullOr(Schema.Finite),
})
export type QueueHold = typeof QueueHold.Type

/** The queue could not be read or changed. Recovery is in `hint`. */
export class QueueFailure extends Schema.TaggedError<QueueFailure>()('QueueFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const agentQueueList = defineOperation({
  id: 'agent.queue.list',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    "The thread's queued messages in the order they are sent after the turn that runs now completes: a person's first, one per turn, then the automatic ones, together. Read-only.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'Thread id whose queue is read.' }) }),
  output: Schema.Struct({
    messages: Schema.Array(QueuedMessage),
    paused: Schema.Boolean,
    held: Schema.NullOr(QueueHold).annotate({
      description:
        'Why nothing is sent although messages wait: the last turn failed, or waits for a spent limit to refill (`continuesAt`, when the queue goes on by itself). Send now, or a later turn that completes, goes on. Null otherwise.',
    }),
  }),
  error: QueueFailure,
})

export const agentQueueFind = defineOperation({
  id: 'agent.queue.find',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    'Whether a message sent with a `clientId` (agent.queue.add) reached the thread: `queued` while it waits in the queue, `posted` once the thread shows it, `missing` when the server holds neither. For a sender that never got its answer. Read-only.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id the message was queued on.' }),
    clientId: Schema.NonEmptyString.annotate({ description: 'The id the message was sent with (`clientId` of agent.queue.add).' }),
  }),
  output: Schema.Struct({ state: Schema.Literals(['queued', 'posted', 'missing']) }),
  error: QueueFailure,
})

export const agentQueueAdd = defineOperation({
  id: 'agent.queue.add',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    "Queues a message on a thread, with its pictures and files (`attachments`), to be sent as its next turn once the turn that runs now completes, or was cut off (a restart, a closed session) and its old process is proven gone. A person's message goes before the agents' mails and automatic reminders that wait, in a turn of its own; those are read by one turn. It answers once the row is stored; on a thread with no turn running the row is then sent at once (`sending` in agent.queue.list, then gone, `failed` with the reason, or `queued` with `retryAt` when the server is restarting). Runs only when the person asked.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id whose queue takes the message.' }),
    text: Schema.String.annotate({ description: 'The message text to queue.' }),
    /** Pictures and files sent with the text, as the composer attaches them (`AttachmentRef` parts). */
    attachments: Schema.optionalKey(Schema.Array(MessagePart)),
    annotations: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description:
          "Ids of the caller's own draft annotations this message carries as quotes, as the composer lists them. A draft not listed is never attached; an id that is not one of the caller's drafts is ignored.",
      }),
    ),
    clientId: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "The sender's id for this message (the composer's message uuid): a second add with the same id on the thread queues nothing and answers the first, also once it was sent (`posted`). The queued message and its message in the thread carry it, as `id` and `correlationId`.",
      }),
    ),
    place: Schema.optionalKey(
      Schema.Int.annotate({
        description:
          'Where the message stood before it was taken out to be edited (`place` of agent.queue.remove): it goes back there, between the same neighbours, also when messages ahead of it left meanwhile. Without it, a message of a person goes last among theirs, before the waiting mails.',
      }),
    ),
    steers: Schema.optionalKey(
      Schema.Struct({
        runId: Schema.String.annotate({ description: 'The running turn the message is for: a turn of the same thread.' }),
        mode: Schema.optionalKey(
          Schema.Literals(['next-step', 'now']).annotate({
            description: 'When the turn reads it: at its next step (default), or now, cutting the step in flight.',
          }),
        ),
      }).annotate({
        description:
          'The running turn this message is for, when another server drives it: that server steers the message in within seconds, ahead of the ordinary queued ones. If the turn ends first, the message goes into the turn the thread runs by then, or is sent as the next turn.',
      }),
    ),
    posted: Schema.optionalKey(
      Schema.Struct({
        seq: Schema.Int.annotate({ description: 'The seq of the message in the thread.' }),
        agent: Schema.optionalKey(Schema.String.annotate({ description: "The agent whose turn reads it; the thread's own when left out." })),
      }).annotate({
        description:
          'The message is already in the thread and only its turn is missing, as when the server was restarting: the row starts that turn and posts nothing. `text` is what the queue shows meanwhile.',
      }),
    ),
  }),
  output: Schema.Struct({ queued: QueuedMessage }),
  error: QueueFailure,
})

export const agentQueueRemove = defineOperation({
  id: 'agent.queue.remove',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    'Removes one queued message before it is sent and answers it (`removed`), so an edit can put its text back in the composer, with the `place` it had, which agent.queue.add takes to put the edited message back there; both are null when it was already sent or removed. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id holding the queued message.' }),
    id: Schema.String.annotate({ description: 'Queued message id, as agent.queue.list prints it.' }),
  }),
  output: Schema.Struct({ removed: Schema.NullOr(QueuedMessage), place: Schema.NullOr(Schema.Int), restoredQuotes: Schema.optionalKey(Schema.Int) }),
  error: QueueFailure,
})

export const agentQueueMove = defineOperation({
  id: 'agent.queue.move',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    "Moves one queued message to `index` in its thread's queue (0 runs first; past the end means last) and answers the new order. `moved: false` when it was already sent or removed. Nothing is sent. Runs only when the person asked.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id holding the queued message.' }),
    id: Schema.String.annotate({ description: 'Queued message id, as agent.queue.list prints it.' }),
    index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'New position in the queue: 0 runs first, past the end means last.' }),
  }),
  output: Schema.Struct({ moved: Schema.Boolean, messages: Schema.Array(QueuedMessage) }),
  error: QueueFailure,
})

export const agentQueueTransfer = defineOperation({
  id: 'agent.queue.transfer',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Moves one queued message to another thread (`toThreadId`), keeping its text, attachments and sender; `moved: null` when it was already sent or removed. A busy thread gets it last in its queue (`drafted: false`); an idle thread gets it in its composer draft (`drafted: true`) and nothing runs until the person sends. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id holding the queued message.' }),
    id: Schema.String.annotate({ description: 'Queued message id, as agent.queue.list prints it.' }),
    toThreadId: Schema.NonEmptyString.annotate({ description: 'Thread id that receives the message.' }),
  }),
  output: Schema.Struct({ moved: Schema.NullOr(QueuedMessage), drafted: Schema.Boolean }),
  error: QueueFailure,
})

export const agentQueueSend = defineOperation({
  id: 'agent.queue.send',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    'Sends one queued message now instead of waiting: as a steer the running turn reads at its next step, or as a new turn when none runs. The message goes whole, with its pictures, files and annotations. A running turn that reads none until it ends (some external CLI turns) refuses it, and it keeps its place as `queued`: the completion of that turn sends it, and after a stop or a failure Send now does. `sent: null` when it was already sent or removed; `sent.messageId` names the posted message a running turn holds, which agent.steer.deliver delivers at once. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id holding the queued message.' }),
    id: Schema.String.annotate({ description: 'Queued message id, as agent.queue.list prints it.' }),
  }),
  output: Schema.Struct({ sent: Schema.NullOr(Schema.Struct({ runId: Schema.String, messageId: Schema.optionalKey(Schema.String) })) }),
  error: QueueFailure,
})

export const agentQueueSendAll = defineOperation({
  id: 'agent.queue.sendAll',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    "Merge all (mode next) sends the waiting messages together in the next turn, each with its own attachments. Later arrivals stay separate. Split (mode split) gives each message its own turn. By default sends every `queued` message of a thread now, first to last, each whole with its pictures, files and annotations and each as its own message: the running turn reads them at its next step; with no turn running the first one starts a turn and the others join it. It stops at the first message that does not go (`stopped` says which and why: a turn that reads nothing until it ends, or a refusal); that one and those after it keep their places. `failed` and `uncertain` messages are left alone. A call while the thread's queue is already being sent sends nothing. Runs only when the person asked.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id whose whole queue is sent.' }),
    mode: Schema.optionalKey(Schema.Literals(['next', 'split']).annotate({ description: 'Merge all (next) or Split (split). Omit to send now.' })),
  }),
  output: Schema.Struct({
    sent: Schema.Array(Schema.Struct({ id: Schema.String, runId: Schema.String, messageId: Schema.optionalKey(Schema.String) })).annotate({
      description: 'The messages that went, in order: the queued id, the turn that reads it, and the posted message while that running turn holds it.',
    }),
    stopped: Schema.NullOr(Schema.Struct({ id: Schema.String, reason: Schema.String, hint: Schema.String })),
  }),
  error: QueueFailure,
})

export const agentQueuePause = defineOperation({
  id: 'agent.queue.pause',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Pauses a thread's queue: completed turns, the boot recovery and adds leave it alone until it resumes. Send now still sends. Runs only when the person asked.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'Thread id whose queue is paused.' }) }),
  output: Schema.Struct({ paused: Schema.Boolean }),
  error: QueueFailure,
})

export const agentQueueResume = defineOperation({
  id: 'agent.queue.resume',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Resumes a thread's queue and sends its next message once the thread is idle (`sent` names the turn). Send now still sends. Runs only when the person asked.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'Thread id whose queue resumes.' }) }),
  output: Schema.Struct({ paused: Schema.Boolean, sent: Schema.NullOr(Schema.Struct({ runId: Schema.String })) }),
  error: QueueFailure,
})

/** Whether the process that carried a turn still works on it: `unknown` is no proof either way. */
const TurnWorker = Schema.Literals(['gone', 'running', 'unknown'])

export const agentTurnEnding = defineOperation({
  id: 'agent.turn.ending',
  kind: 'query',
  description:
    'How a failed turn ended, asked by the message queue: `cutOff` when it did not fail on its own (its server restarted, its session closed), and whether the process that carried it is `gone`, still `running`, or `unknown`. An agent CLI answers for its own turns. Read-only.',
  input: Schema.Struct({ runId: Schema.String.annotate({ description: 'The failed turn.' }) }),
  output: Schema.Struct({ cutOff: Schema.Boolean, worker: TurnWorker }),
  error: QueueFailure,
})

export const agentTurnRoom = defineOperation({
  id: 'agent.turn.room',
  kind: 'query',
  description:
    'Until when a turn started now in place of a waiting one would wait too, asked by the message queue: a time only while every account it may run as is proven spent, null when one has room or nobody can say. An agent CLI answers for its own turns. Read-only.',
  input: Schema.Struct({ runId: Schema.String.annotate({ description: 'The turn that waits for a spent limit to refill.' }) }),
  output: Schema.Struct({ waitsUntil: Schema.NullOr(Schema.Finite) }),
  error: QueueFailure,
})

export const queueOperations = [
  agentQueueList,
  agentQueueFind,
  agentQueueAdd,
  agentQueueRemove,
  agentQueueMove,
  agentQueueTransfer,
  agentQueueSend,
  agentQueueSendAll,
  agentQueuePause,
  agentQueueResume,
  agentTurnEnding,
  agentTurnRoom,
] as const
