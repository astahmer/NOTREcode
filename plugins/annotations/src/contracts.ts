import { defineOperation } from '@notrecode/kernel/operation'
import { AnswerFiles } from '@notrecode/threads/contracts/answer-files'
import { Quote } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

/**
 * Annotations on a thread, ported from DSH's chat annotations (`@dshfiles/chat`, MIT: `AnnotateSelection.tsx`,
 * `annotate-selection.ts`, `annotation-anchors.ts`): a person selects a passage of the thread, writes what they think of
 * it, and the pair waits as a draft attachment of their next message. Sending that message carries every draft as a
 * quote part (`@notrecode/threads` `quotePartKind`), which the timeline draws and the model reads; the drafts are cleared.
 *
 * Drafts belong to one person on one thread: two people annotating the same thread never see each other's drafts, and
 * an agent posting to the thread never carries a person's.
 */

/** Drafts one person keeps on one thread: past it, `annotations.add` refuses. */
export const maxDrafts = 50

const ThreadId = Schema.NonEmptyString.annotate({ description: 'The thread the annotation is on.' })
const AnnotationId = Schema.NonEmptyString.annotate({ description: 'The annotation, as `annotations.list` names it.' })
const QuoteText = Schema.String.check(Schema.isPattern(/\S/u)).annotate({
  description: 'The quoted passage of the thread, whole, however long, as the person selected it; surrounding whitespace is dropped.',
})
const Comment = Schema.String.annotate({
  description: 'What the person says about the passage; empty for a bare quote.',
})
const MessageId = Schema.String.annotate({
  description: 'The message the passage was selected in, so a reader finds it again; empty when unknown.',
})
const FilePath = Schema.NonEmptyString.annotate({
  description: 'A passage of a workspace file instead of the thread: its path, relative to the thread’s folder. Give `startLine` with it.',
})
const Line = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const Annotation = Schema.Struct({
  id: Schema.String,
  /** 1 for the first draft of the thread: the number the list, the chip and the margin pin show. */
  index: Schema.Int,
  text: Schema.String,
  comment: Schema.String,
  attachments: AnswerFiles,
  messageId: Schema.String,
  /** The workspace file the passage is from; `''` for a passage of the thread. */
  path: Schema.String,
  /** The file's first and last quoted lines, 1-based; 0 for a passage of the thread. */
  startLine: Schema.Int,
  endLine: Schema.Int,
  /** `old` for lines the thread's change removed (numbered in the base), `new` otherwise. */
  side: Schema.Literals(['new', 'old']),
  /** The revision the line was commented on (a jj change id, or a git commit id); `''` when the caller named none. */
  revision: Schema.String,
  /** The hash of the commented line's text (`anchor.ts`), so a reader finds the line again after a rewrite; `''` for a passage of the thread. */
  lineHash: Schema.String,
  /** Epoch milliseconds. */
  createdAt: Schema.Number,
})
export type Annotation = typeof Annotation.Type

/** A thread's drafts for the calling person, oldest first. */
export const AnnotationDrafts = Schema.Struct({ threadId: Schema.String, annotations: Schema.Array(Annotation) })
export type AnnotationDrafts = typeof AnnotationDrafts.Type

/**
 * `annotations.list`'s answer: the drafts, and whether the caller may send them (the thread's `queue` right). A commenter
 * keeps drafts it cannot send, so the Annotations card offers Send only when `canSend`; with no members plugin it is true.
 * `canDiscuss` is true for a caller who cannot send them to the agent while the comments plugin is loaded: the card then
 * offers Send to people (`annotations.discuss`) in Send's place (multiplayer M15).
 */
export const AnnotationListing = Schema.Struct({ ...AnnotationDrafts.fields, canSend: Schema.Boolean, canDiscuss: Schema.Boolean })
export type AnnotationListing = typeof AnnotationListing.Type

export class AnnotationNotFound extends Schema.TaggedError<AnnotationNotFound>()('AnnotationNotFound', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class AnnotationLimit extends Schema.TaggedError<AnnotationLimit>()('AnnotationLimit', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `annotations.add` named a thread this installation does not hold. */
export class AnnotationThreadUnknown extends Schema.TaggedError<AnnotationThreadUnknown>()('AnnotationThreadUnknown', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `annotations.send` could not post the message; the drafts stay. */
export class AnnotationSendFailed extends Schema.TaggedError<AnnotationSendFailed>()('AnnotationSendFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class AnnotationStorageFailure extends Schema.TaggedError<AnnotationStorageFailure>()('AnnotationStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One message the caller sent with quote parts, and the agent reply that answered it when one can be told for sure. */
export const SentAnnotation = Schema.Struct({
  /** The message that carried the quotes. */
  messageId: Schema.String,
  seq: Schema.Int,
  /** Epoch milliseconds. */
  at: Schema.Number,
  /** The quotes it carried, in order; each names the message it quoted in its own `messageId` (`''` for unknown). */
  quotes: Schema.Array(Quote),
  reply: Schema.NullOr(
    Schema.Struct({
      messageId: Schema.String,
      /** The start of the agent's answer, at most 160 characters. */
      excerpt: Schema.String,
    }),
  ).annotate({
    description: 'The first later agent message, when it can be told for sure to answer this message; null when no answer exists or it cannot be told.',
  }),
})
export type SentAnnotation = typeof SentAnnotation.Type

/** What `annotations.sent` answers: the caller's own sent annotations, oldest first. */
const AnnotationSent = Schema.Struct({ items: Schema.Array(SentAnnotation) })

export const annotationsList = defineOperation({
  id: 'annotations.list',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'The draft annotations the caller wrote on a thread, oldest first: each quoted passage, the comment and the message it was selected in. They ride with the caller’s next message to the thread; `canSend` is false for a caller who may comment but not send to the agent. Read-only.',
  input: Schema.Struct({ threadId: ThreadId }),
  output: AnnotationListing,
  error: AnnotationStorageFailure,
})

/** The key a caller makes once per annotation. */
const AddKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/u))

export const annotationsAdd = defineOperation({
  id: 'annotations.add',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Annotate a passage of a thread: the quoted text and a comment become a draft attachment of the caller’s next message there, which carries it to the agent as a quote. Runs only when the user asked. Returns the thread’s drafts.',
  input: Schema.Struct({
    threadId: ThreadId,
    text: QuoteText,
    comment: Schema.optionalKey(Comment),
    attachments: AnswerFiles,
    messageId: Schema.optionalKey(MessageId),
    path: Schema.optionalKey(FilePath),
    startLine: Schema.optionalKey(Line.annotate({ description: 'The first quoted line of `path`, 1-based.' })),
    endLine: Schema.optionalKey(Line.annotate({ description: 'The last quoted line of `path`; omit for one line.' })),
    side: Schema.optionalKey(
      Schema.Literals(['new', 'old']).annotate({ description: '`old` for lines the thread’s change removed, numbered in the base; default `new`.' }),
    ),
    revision: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description: 'The revision `path` was read at: a jj change id (it survives a rewrite) or a git commit id. A reader re-anchors the comment from it.',
      }),
    ),
    idempotencyKey: Schema.optionalKey(
      AddKey.annotate({
        description:
          'A key the caller makes once per annotation (a UUID): the same key sent again adds nothing and answers the drafts, so a repeated click or a retried request never adds it twice.',
      }),
    ),
  }),
  output: AnnotationDrafts,
  error: Schema.Union([AnnotationLimit, AnnotationThreadUnknown, AnnotationStorageFailure]),
})

export const annotationsUpdate = defineOperation({
  id: 'annotations.update',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Change a draft annotation’s comment. Omit attachments to keep its files or pass an empty list to remove them. Runs only when the user asked. Returns the thread’s drafts.',
  input: Schema.Struct({ threadId: ThreadId, id: AnnotationId, comment: Comment, attachments: AnswerFiles }),
  output: AnnotationDrafts,
  error: Schema.Union([AnnotationNotFound, AnnotationStorageFailure]),
})

export const annotationsRemove = defineOperation({
  id: 'annotations.remove',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Delete draft annotations of a thread: the one `id` names, the one `idempotencyKey` made, or every draft without either. Runs only when the user asked. Irreversible: `confirm: true` is required. Returns the thread’s drafts.',
  input: Schema.Struct({
    threadId: ThreadId,
    id: Schema.optionalKey(AnnotationId.annotate({ description: 'The annotation to delete; omit to delete every draft of the thread.' })),
    idempotencyKey: Schema.optionalKey(
      AddKey.annotate({
        description:
          'The key `annotations.add` was called with, for an annotation whose id is not known yet: it is deleted, or never added when its add arrives later.',
      }),
    ),
    confirm: Schema.Literal(true).annotate({ description: 'Required: the drafts cannot be brought back.' }),
  }),
  output: AnnotationDrafts,
  error: Schema.Union([AnnotationNotFound, AnnotationStorageFailure]),
})

export const annotationsReveal = defineOperation({
  id: 'annotations.reveal',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Show the passage a draft annotation quotes: every view of the thread the caller has open scrolls to it and highlights it for a moment. Changes nothing stored. Runs only when the user asked.',
  input: Schema.Struct({ threadId: ThreadId, id: AnnotationId }),
  output: Annotation,
  error: Schema.Union([AnnotationNotFound, AnnotationStorageFailure]),
})

export const annotationsSend = defineOperation({
  id: 'annotations.send',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Send the caller’s draft annotations of a thread as one message, with `text` before them: to that thread, to another thread (`to`: its id) or to a new thread in the same folder (`to: "new"`), and start the agent’s turn there. Each draft reaches the agent as its quote (a file’s `path:line` and code, or a passage of the thread) and its comment. Runs only when the user asked. Returns the thread and message it went to.',
  input: Schema.Struct({
    threadId: ThreadId.annotate({ description: 'The thread whose drafts to send.' }),
    to: Schema.optionalKey(
      Schema.NonEmptyString.annotate({ description: 'Where to send them: a thread id, or `new` for a new thread; omit for the same thread.' }),
    ),
    text: Schema.optionalKey(Schema.String.annotate({ description: 'Words before the drafts; omit to send the drafts alone.' })),
  }),
  output: Schema.Struct({ threadId: Schema.String, messageId: Schema.String }),
  error: Schema.Union([AnnotationNotFound, AnnotationThreadUnknown, AnnotationSendFailed, AnnotationStorageFailure]),
})

export const annotationsSent = defineOperation({
  id: 'annotations.sent',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'The annotations the caller already sent in a thread, oldest first: each sending message with its quotes and, when it can be told for sure, the agent message that answered it. Only the caller’s own messages are listed, through the caller’s own read of the thread. Read-only.',
  input: Schema.Struct({
    threadId: ThreadId,
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })).annotate({
        description: 'The newest this many sending messages with quotes (default 100).',
      }),
    ),
  }),
  output: AnnotationSent,
  error: Schema.Union([AnnotationThreadUnknown, AnnotationStorageFailure]),
})

export const annotationsDiscuss = defineOperation({
  id: 'annotations.discuss',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Send the caller’s draft annotations of a thread to the people sharing it, never to the agent: each draft becomes a discussion of the comments plugin, on its file line (`path:line`, its first line) or on the message its passage was selected in. A draft that cannot be anchored (a removed line, a passage outside a message, a file the caller cannot read) stays a draft. Runs only when the user asked. Returns how many went out and the drafts left.',
  input: Schema.Struct({ threadId: ThreadId.annotate({ description: 'The thread whose drafts go to its people.' }) }),
  output: Schema.Struct({
    ...AnnotationDrafts.fields,
    posted: Schema.Int.annotate({ description: 'How many drafts became discussions.' }),
  }),
  error: Schema.Union([AnnotationNotFound, AnnotationSendFailed, AnnotationStorageFailure]),
})

/** What `annotations.watch` sends: the drafts after every change, and a passage to show (`annotations.reveal`). */
export const AnnotationEvent = Schema.Union([
  Schema.TaggedStruct('Drafts', { annotations: Schema.Array(Annotation) }),
  Schema.TaggedStruct('Reveal', { annotation: Annotation, at: Schema.Number }),
])
export type AnnotationEvent = typeof AnnotationEvent.Type

export const annotationsWatch = defineOperation({
  id: 'annotations.watch',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    'The caller’s draft annotations of a thread, then the drafts again after each change, and each passage `annotations.reveal` asks to show. Read-only.',
  input: Schema.Struct({ threadId: ThreadId }),
  output: AnnotationEvent,
  error: AnnotationStorageFailure,
  // It opens with the drafts, so a watch started over on the new plugins sends them again and misses nothing.
  onGenerationChange: 'restart',
})

export const operations = [
  annotationsList,
  annotationsAdd,
  annotationsUpdate,
  annotationsRemove,
  annotationsReveal,
  annotationsSend,
  annotationsSent,
  annotationsDiscuss,
  annotationsWatch,
] as const
