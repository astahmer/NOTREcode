import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import {
  maxAttachmentsPerMessage,
  Message,
  MessageAttachmentFailed,
  MessagePart,
  Thread,
  ThreadArchived,
  ThreadNotFound,
  ThreadsStorageFailure,
  Title,
} from './follow-contracts.ts'

/*
 * Creating a thread and posting to it: apart from `follow-contracts.ts`, which the page loads first, because the page
 * reads these only when something is sent.
 */

/** `threads.create` was given an absolute project path that is not a directory on the machine recording the thread. */
export class ThreadProjectUnavailable extends Schema.TaggedError<ThreadProjectUnavailable>()('ThreadProjectUnavailable', {
  project: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** An agent put a thread (created, linked, forked or imported) under one that is neither its own thread nor one below it. */
export class ThreadParentRefused extends Schema.TaggedError<ThreadParentRefused>()('ThreadParentRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const threadsCreate = defineOperation({
  id: 'threads.create',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Create a thread with caller as creator. Runs only when the person asked.',
  input: Schema.Struct({
    title: Title.annotate({ description: 'The thread title shown in lists and tabs.' }),
    /**
     * The project the thread works in. An absolute path claims a location on the machine recording the thread, so it must
     * exist there; a relative path is a label (the caller supplies it, it is not this process's project).
     */
    project: Schema.optionalKey(
      Schema.String.annotate({
        description: 'The project: an absolute path on the machine recording the thread, or a label. Default: the server’s own.',
      }),
    ),
    folder: Schema.optionalKey(
      Schema.Literal('none').annotate({
        description: 'Start a plain chat with no folder: its file and shell tools ask for one (threads.setProject). Ignored when `project` is given.',
      }),
    ),
    notifyCreator: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'Each finished turn reports its status and a short answer to the calling agent’s thread. A question, a failure or a stopped goal wakes you at once. A finished turn waits for your next turn; you are woken for it only when nothing else will wake you. Default true for an agent; a person’s thread notifies nobody.',
      }),
    ),
    message: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description: 'The first message, posted by the caller in the same call (messages.send). Starts no turn.',
      }),
    ),
    parent: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          'The parent thread (id or unique prefix): lists and `threads.tree` nest this one there. The caller must be able to read it; an agent names its own thread or one below it. Omitted: an agent’s own thread; a person’s or an outside lead agent’s stays a root.',
      }),
    ),
    idempotencyKey: idempotencyKeyField,
  }),
  idempotencyKey: input => input.idempotencyKey,
  output: Thread,
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadProjectUnavailable, ThreadParentRefused]),
})

/**
 * Internal, unexposed: creates one temporary thread for an isolated CLI turn, hidden from lists, watches, counts, search,
 * the inbox and notifications, and removed with the turn. `threads.create` takes no temporary flag.
 */
export const threadsCreateTemporary = defineOperation({
  id: 'threads.createTemporary',
  kind: 'mutation',
  description:
    'Internal: creates a temporary thread for one isolated turn, hidden from people and removed with its turn. Only the agent loop calls it. Runs only when the agent loop needs one.',
  input: Schema.Struct({
    title: Title.annotate({ description: 'The thread title shown while the turn runs.' }),
    project: Schema.optionalKey(Schema.String.annotate({ description: 'The throwaway folder the turn works in.' })),
  }),
  output: Thread,
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadProjectUnavailable, ThreadParentRefused]),
})

/**
 * A file to attach, from exactly one source: a path read on the server, an http(s) URL the server fetches, base64 (or a
 * `data:` URL, from a browser or the SDK) or text. The artifacts plugin stores it and replaces it with an `AttachmentRef`
 * part before the message is written, so a stored message only ever holds the reference.
 */
export const AttachmentInput = Schema.Struct({
  path: Schema.optionalKey(Schema.NonEmptyString),
  url: Schema.optionalKey(Schema.NonEmptyString),
  base64: Schema.optionalKey(Schema.NonEmptyString),
  text: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(255))),
  mediaType: Schema.optionalKey(Schema.String),
})
export type AttachmentInput = typeof AttachmentInput.Type

/**
 * `parts` may be empty when a plugin's `prepare` fills it (the annotations' quotes, the artifacts' references): the
 * store refuses a message that is still empty once every contribution ran.
 */
export const messagesSend = defineOperation({
  id: 'messages.send',
  kind: 'mutation',
  asksAs: { does: 'posts a message in a thread of another installation', elsewhere: 'thread' },
  exposure: ['default', 'guest'],
  description:
    'Post as caller to a thread. Optional attachments (paths, URLs, base64 or text) become artifacts. Text parts: [{ "_tag": "Text", "text": "…" }]. Text shows thread:<id> and run:<id> as chips, bare ids only if resolved. Runs only when the participant asked to post.',
  input: Schema.Struct({
    thread: Schema.String,
    parts: Schema.Array(MessagePart),
    attachments: Schema.optionalKey(Schema.Array(AttachmentInput).check(Schema.isMaxLength(maxAttachmentsPerMessage))),
    watch: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'Subscribe the calling agent’s thread to the thread posted to, so each of its turns reports back its status and a short answer. A question, a failure or a stopped goal wakes you at once. A finished turn waits for your next turn; you are woken for it only when nothing else will wake you. Off by default: a plain prompt starts no notice (the thread-notify plugin records the subscription).',
      }),
    ),
    annotations: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description:
          "Ids of the caller's own draft annotations this message carries as quotes, as the composer lists them. A draft not listed is never attached; an id that is not one of the caller's drafts is ignored.",
      }),
    ),
    once: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)).annotate({
        description:
          'Names what this message was made from, such as one line of a CLI session: the thread stores one message per value, for good, and a later send with it answers the stored message.',
      }),
    ),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Message,
  error: Schema.Union([ThreadNotFound, ThreadArchived, ThreadsStorageFailure, MessageAttachmentFailed]),
  idempotencyKey: input => input.idempotencyKey,
})
