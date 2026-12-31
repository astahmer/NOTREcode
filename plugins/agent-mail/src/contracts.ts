import { defineOperation } from '@notrecode/kernel/operation'
import { Schema, Struct } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * Where a mail is in its life: `queued` (accepted, not yet in the recipient's thread, also while it waits in that
 * thread's queue for the running turn to end), `delivered` (posted to the recipient's thread, its turn woken), `read` (a model call of the recipient's turn had it in its prompt), `answered` (a
 * reply naming it was sent). `refused` (loop guard, rate limit, unknown recipient) and `failed` (delivery broke) end it.
 */
export const MailState = Schema.Literals(['queued', 'delivered', 'read', 'answered', 'refused', 'failed'])
export type MailState = typeof MailState.Type

/** `agent`: a configured agent's mailbox thread; `thread`/`run`: that thread's agent; `remote`: a shared agent of a peer; `human`: their inbox. */
export const RecipientKind = Schema.Literals(['agent', 'thread', 'run', 'remote', 'human'])
export type RecipientKind = typeof RecipientKind.Type

const MailParticipant = Schema.Struct({ id: Schema.String, kind: Schema.String })

/**
 * Where a peer pushes the answer to a mail it received, and which of the sender's mails it answers: the sender's mailbox
 * thread, the federation invitation that grants this installation's agent key the thread, and the mail's id there. A
 * mailbox only needs `thread`, `invitation` and `mail` (no invitation: stays local).
 */
export const ReplyAddress = Schema.Struct({
  thread: Schema.NonEmptyString.annotate({ description: "The sender's mailbox thread, as an owner-keyed `notre://…/thread/…` resource." }),
  invitation: Schema.Json.annotate({ description: 'The sender-signed `capabilities.grant` invitation for that thread (federation invitation JSON).' }),
  mail: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: "The id of the sender's mail this answers." }),
  /** The hop depth of the mail this answers (1 for the first): the receiving installation applies its own maxDepth to it. */
  depth: Count,
})
export type ReplyAddress = typeof ReplyAddress.Type

/** Where the answer to a received mail goes, without the invitation: what a stored mail keeps. */
export const MailReply = Schema.Struct({ thread: Schema.NonEmptyString, mail: Schema.NullOr(Schema.String) })
export type MailReply = typeof MailReply.Type

export const Mail = Schema.Struct({
  id: Schema.String,
  from: MailParticipant,
  /** The thread the sender wrote from: where replies go. */
  fromThread: Schema.NullOr(Schema.String),
  /** Normalized address: `agent:<id>`, `thread:<id>`, `run:<id>`, `human:<id>` or a `notre://…/agent/<name>` resource. */
  to: Schema.String,
  toKind: RecipientKind,
  /** The thread the mail was posted to (null for a human's inbox and before delivery). */
  thread: Schema.NullOr(Schema.String),
  /** The agent that reads it, when known. */
  agent: Schema.NullOr(Schema.String),
  body: Schema.String,
  replyTo: Schema.NullOr(Schema.String),
  /** Hops in this conversation: a reply, or a mail sent from a turn a mail woke, is one deeper. */
  depth: Count,
  state: MailState,
  /** Why it was refused or failed, with what to do. */
  reason: Schema.NullOr(Schema.String),
  messageId: Schema.NullOr(Schema.String),
  /** The recipient turn that reads it. */
  runId: Schema.NullOr(Schema.String),
  /** The reply that answered it. */
  answerId: Schema.NullOr(Schema.String),
  /** Where an answer is pushed when the mail came from a peer with a reply address; null for a local conversation. */
  reply: Schema.optionalKey(Schema.NullOr(MailReply)),
  createdAt: Count,
  deliveredAt: Schema.NullOr(Count),
  readAt: Schema.NullOr(Count),
  answeredAt: Schema.NullOr(Count),
})
export type Mail = typeof Mail.Type

/** What a send answers: the mail without its body, which the sender has just written. */
export const SentMail = Schema.Struct({
  ...Struct.omit(Mail.fields, ['body']),
  /** The title of the thread it went to, so a sender who named it by a short id sees which one that was. */
  title: Schema.optionalKey(Schema.String),
})
export type SentMail = typeof SentMail.Type

export class MailRefused extends Schema.TaggedError<MailRefused>()('MailRefused', {
  reason: Schema.Literals(['loop', 'rateLimited', 'unknownRecipient', 'noReplyAddress', 'notAllowed']),
  message: Schema.String,
  hint: Schema.String,
  /** The refused mail's id when it was recorded (loop and rate-limit refusals are, for the history). */
  mailId: Schema.NullOr(Schema.String),
}) {}

export class MailNotFound extends Schema.TaggedError<MailNotFound>()('MailNotFound', { id: Schema.String, hint: Schema.String }) {}

export class MailFailure extends Schema.TaggedError<MailFailure>()('MailFailure', { message: Schema.String, hint: Schema.String }) {}

const MailError = Schema.Union([MailRefused, MailNotFound, MailFailure])

export const agentsSend = defineOperation({
  id: 'agents.send',
  kind: 'mutation',
  asksAs: { does: 'sends a message to another installation', elsewhere: 'to' },
  exposure: ['default'],
  description:
    'Sends a message to another agent: `to` is `agent:<id>` (its mailbox thread), `thread:<id>`, `run:<id>`, `human:<id>` (their inbox) or a shared agent `notre://…/agent/<name>` of another installation. A thread id and `replyTo` may be shortened to 8 or more characters that name exactly one. The message is posted to the recipient’s thread and, with `wake` (default true), its turn reads it at the next model call (a new turn starts when none runs). To answer a message, pass `replyTo` with its id and omit `to`: the reply goes to the thread it came from. A message from another installation names its reply address: an agent passes that as `to` with `replyTo`, and the reply is pushed back to that installation. A shared agent is used two ways: `via: loop` (default) runs its turn over this installation’s thread, `via: peer` sends the mail to the other installation’s own mailbox through a plain `peers.call agents.send` carrying a reply address, so that installation’s answer is pushed back here. It answers the mail’s id and state without its body. Follow delivery with agents.mail (queued → delivered → read → answered). Mail exchanges are bounded: too many hops or messages are refused. To name a thread in `body`, write `thread:<id>` (a run: `run:<id>`) draws its chip; a bare id becomes one only when it resolves. Runs only when the person or an agent asked.',
  input: Schema.Struct({
    to: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'Recipient address; omit when replying (replyTo), except to a message that names an address for its answer.',
    }),
    body: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(20_000)),
    replyTo: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'The id of the message this answers.' }),
    wake: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Start or steer the recipient’s turn (default true); false only posts it.' }),
    via: Schema.optionalKey(Schema.Literals(['loop', 'peer'])).annotate({
      description:
        'How a shared agent of another installation is reached: `loop` (default) runs its turn over a thread here; `peer` posts the mail in its own mailbox with a reply address.',
    }),
    reply: Schema.optionalKey(ReplyAddress).annotate({
      description: 'Set by the calling installation: where to push the answer to this mail, and which of its mails it answers.',
    }),
  }),
  output: SentMail,
  error: MailError,
  /** It reaches a peer's agent through federation and wakes a local one through the agent loop, both by id; the turn it starts may call any plugin. */
  callsOthersById: true,
})

export const MailBox = Schema.Literals(['in', 'out', 'all'])

export const agentsRead = defineOperation({
  id: 'agents.read',
  kind: 'query',
  exposure: ['default'],
  description:
    'Messages agents sent: `in` (default) what was sent to the caller (its agent id, its thread, or to a person their own), `out` what the caller sent, `all` both (a person sees every message). Newest first, with each delivery state. `ids` reads those messages instead, as agents.mail reads one. Read-only.',
  input: Schema.Struct({
    box: Schema.optionalKey(MailBox),
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'Only messages posted to or sent from this thread.' }),
    state: Schema.optionalKey(MailState),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
    ids: Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(100))).annotate({
      description:
        'Exactly these messages, up to 100, in this order; the other fields are ignored. An id may be shortened. One that names no message, or several, is left out.',
    }),
  }),
  output: Schema.Array(
    Schema.Struct({
      ...Mail.fields,
      ref: Schema.optionalKey(Schema.String).annotate({ description: 'The id as `ids` gave it, which may be a shortened one.' }),
    }),
  ),
  error: MailError,
})

export const agentsMail = defineOperation({
  id: 'agents.mail',
  kind: 'query',
  exposure: ['default'],
  description:
    'One message between agents with its delivery state and the time it reached each state. The id may be shortened to 8 or more characters. Read-only.',
  input: Schema.Struct({ id: Schema.NonEmptyString }),
  output: Mail,
  error: MailError,
})

export const agentsMailWatch = defineOperation({
  id: 'agents.mail.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['default'],
  description:
    'Follows messages between agents: first the current state of `id` (when given), then every change (sent, delivered, read, answered, refused) made in this process, filtered by `id` or `thread`. Read-only.',
  input: Schema.Struct({ id: Schema.optionalKey(Schema.String), thread: Schema.optionalKey(Schema.String) }),
  output: Mail,
  error: MailError,
})

export const operations = [agentsSend, agentsRead, agentsMail, agentsMailWatch]
