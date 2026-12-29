import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { type ParticipantKind } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * What the page starts with of the threads contract: reading a thread, following it, writing in it and starting one. A
 * module of the page's first load comes whole, so the rest of the contract stays in `contracts.ts`, which hands these on:
 * server code and later screens import them from there.
 */

/**
 * The message extension the queue posts when a turn was cut off (its server restarted, its CLI session closed) and the
 * messages waiting behind it go on by themselves: every channel reads the same line. Its data names the run (`runId`).
 */
export const cutOffPartKind = 'agent.cut-off'
export const cutOffLine = 'The last turn was cut off'

export const participantKinds = ['human', 'agent', 'bot', 'service', 'webhook', 'mcp', 'automation', 'worker'] as const satisfies ReadonlyArray<ParticipantKind>

export const ParticipantRef = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(participantKinds),
  installation: Schema.NullOr(Schema.String),
})
export type ParticipantRef = typeof ParticipantRef.Type

/**
 * A thread's creator as `threads.list` narrows by it (multiplayer M77): the participant id and the installation that
 * participant belongs to, `null` or absent for this one. A person is both: a peer's `alice` is not this installation's.
 */
export const StartedByRef = Schema.Struct({
  id: Schema.String,
  installation: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type StartedByRef = typeof StartedByRef.Type

/**
 * Where a row's `createdBy` was written: a thread another installation hosts names its creators as its owner sees them,
 * so `installation: null` there is the owner's person, and this installation's own did is ours.
 */
interface StartedByFrame {
  /** The did of the installation that hosts the row. */
  readonly owner: string
  /** This installation's did. */
  readonly self: string
}

/** The creator as this installation names it: `null` for one of ours. */
const localizedInstallation = (createdBy: ParticipantRef, frame: StartedByFrame | undefined): string | null => {
  if (frame === undefined) return createdBy.installation
  if (createdBy.installation === null) return frame.owner
  return createdBy.installation === frame.self ? null : createdBy.installation
}

/** The caller, in a `startedBy` list: what a person means by "threads I started", on the page and on the command line. */
const me = '@me'

/** One `startedBy` entry: a creator, or `@me` for the caller, which the threads plugin resolves before anything reads it. */
export const StartedByCreator = Schema.Union([StartedByRef, Schema.Literal(me)])
export type StartedByCreator = typeof StartedByCreator.Type

/** The named creators of a `startedBy` list; an `@me` left unresolved (no caller read it) names nobody. */
const startedByRefs = (startedBy: ReadonlyArray<StartedByCreator>): ReadonlyArray<StartedByRef> => startedBy.flatMap(entry => (entry === me ? [] : [entry]))

/** `startedBy` with `@me` read as the caller: its id and installation, `null` for one of this installation's. */
const startedByResolved = (
  startedBy: ReadonlyArray<StartedByCreator>,
  caller: { readonly id: string; readonly installation?: string | undefined },
): ReadonlyArray<StartedByRef> => startedBy.map(entry => (entry === me ? { id: caller.id, installation: caller.installation ?? null } : entry))

/**
 * Whether `threads.list`'s `startedBy` keeps a row that `createdBy` started (multiplayer M77): the same id and the same
 * installation, an absent one meaning this installation. Undefined keeps every row; `[]` keeps none. The store applies
 * the same rule in SQL; this one narrows the rows paired servers and shares add to a page.
 */
const startedByKeeps = (createdBy: ParticipantRef, startedBy: ReadonlyArray<StartedByCreator> | undefined, frame?: StartedByFrame): boolean => {
  if (startedBy === undefined) return true
  const installation = localizedInstallation(createdBy, frame)
  return startedByRefs(startedBy).some(ref => ref.id === createdBy.id && (ref.installation ?? null) === installation)
}

export class StartedBy {
  static readonly me = me
  static readonly keeps = startedByKeeps
  static readonly refs = startedByRefs
  static readonly resolved = startedByResolved
}

/**
 * The `startedBy` field `threads.list`, `threads.search` and `threads.counts` share (multiplayer M77): one rule for which
 * creators a list, its search and its counts read.
 */
export const StartedByInput = Schema.Array(StartedByCreator).check(Schema.isMaxLength(100)).annotate({
  description:
    'Only the threads one of these participants started (`createdBy`): each an id and its installation, `null` or absent for this one, or `"@me"` for the caller. `[]` keeps none; omit for every creator.',
})

export const Title = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
export const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const Millis = Schema.Int

/** Where a fork copied its messages from: the source thread and the last seq it kept. */
export const ThreadFork = Schema.Struct({ threadId: Schema.String, seq: Seq })
export type ThreadFork = typeof ThreadFork.Type

/** Where an imported thread came from, kept as metadata: the source thread and the export time. */
export const ThreadImport = Schema.Struct({
  threadId: Schema.String,
  exportedAt: Millis,
})
export type ThreadImport = typeof ThreadImport.Type

export const Thread = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
  createdBy: ParticipantRef,
  createdAt: Millis,
  updatedAt: Millis,
  /** Set while the thread is archived; unarchiving clears it. */
  archivedAt: Schema.NullOr(Millis),
  /** Set on a thread made by `threads.fork`; null otherwise. */
  forkedFrom: Schema.NullOr(ThreadFork),
  /** Set on a thread made by `threads.import`; null otherwise. */
  importedFrom: Schema.NullOr(ThreadImport),
  /**
   * `none`: a plain chat started with no folder (`threads.create` with `folder: "none"`). Its file and shell tools ask for
   * one (`threads.setProject`) instead of working in the server's own folder. Absent for every other thread.
   */
  folder: Schema.optionalKey(Schema.Literal('none')),
  /**
   * A temporary thread (a CLI turn's own thread, deleted with its turn): hidden from every thread list, watch, count and
   * search, and from the inbox and notifications. Absent for every ordinary thread.
   */
  temporary: Schema.optionalKey(Schema.Literal(true)),
})
export type Thread = typeof Thread.Type

/**
 * How much of a tool payload body a part left out: the bytes the page view cut (`MessageViews.page`), so a tab knows to
 * read that one message again when the person opens the call. Absent when the part is whole, which is every stored part.
 */
const droppedBytes = Schema.optionalKey(
  Schema.Int.annotate({
    description: 'Bytes of this part’s payload a compact page left out; read the message again to draw it whole.',
  }),
)

/**
 * What a message carries. A tagged union so the agent loop can store whole turns; `Extension` holds kinds this
 * contract does not know yet (`kind` names it, `data` is any JSON), so a plugin adds a part kind without a fork.
 */
export const MessagePart = Schema.Union([
  /**
   * `audience: 'agent'` is text the agent reads but the timeline does not draw: context a plugin adds to a person's
   * message (a card's unsent values), which would only clutter their own bubble. `redacted` is what a reader who may not
   * approve the thread's tool calls gets in place of `text`, for a text that names what those calls ran.
   */
  Schema.TaggedStruct('Text', {
    text: Schema.String,
    audience: Schema.optionalKey(Schema.Literal('agent')),
    redacted: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct('ToolCall', { callId: Schema.String, tool: Schema.String, input: Schema.Json, dropped: droppedBytes }),
  Schema.TaggedStruct('ToolResult', { callId: Schema.String, output: Schema.Json, isError: Schema.Boolean, dropped: droppedBytes }),
  Schema.TaggedStruct('AttachmentRef', {
    uri: Schema.String,
    mediaType: Schema.String,
    name: Schema.optionalKey(Schema.String),
    size: Schema.optionalKey(Schema.Int),
    /**
     * The local path the message's text names this file by (`![](/tmp/shot.png)`), when the file is a copy taken as the
     * message was posted: a page draws the copy where the text names the path, so a browser on another machine sees it
     * and it outlives the path. Absent for a file attached on its own.
     */
    named: Schema.optionalKey(Schema.String),
    /** A picture's size in pixels, when known: a page reserves its box before the bytes arrive. */
    width: Schema.optionalKey(Schema.Int),
    height: Schema.optionalKey(Schema.Int),
    imageRef: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^@Image[1-9]\d*$/u))),
  }),
  Schema.TaggedStruct('Extension', { kind: Schema.String, data: Schema.Json }),
])
export type MessagePart = typeof MessagePart.Type

/**
 * The `Extension` part kind an agent's message carries when its thread works in a jj workspace: the revision its text
 * was written against, so a file it names opens as it read then. The workspace plugin stamps a key as the message is
 * posted and keeps the revision under it once jj has answered, so no message waits for jj.
 */
export const messageAnchorKind = 'workspace.anchor'

/** Answers posted before 2026-12-24 hold the revision itself: posted messages are kept as they are, not rewritten. */
export const MessageAnchor = Schema.Union([Schema.Struct({ key: Schema.String }), Schema.Struct({ changeId: Schema.String, commitId: Schema.String })])
export type MessageAnchor = typeof MessageAnchor.Type

/** Provenance (`author`, `onBehalfOf`, `correlationId`) is stamped from the invocation, never taken from the input. */
export const Message = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  /** Monotonic per thread, starting at 1. The resume cursor of `messages.watch` and the page cursor of `messages.list`. */
  seq: Seq,
  parts: Schema.Array(MessagePart),
  author: ParticipantRef,
  onBehalfOf: Schema.NullOr(ParticipantRef),
  /** Every hop above the author, nearest first; the last is the principal. Absent when the author acts for nobody. */
  chain: Schema.optionalKey(Schema.Array(ParticipantRef)),
  correlationId: Schema.String,
  at: Millis,
})
export type Message = typeof Message.Type

export class ThreadNotFound extends Schema.TaggedError<ThreadNotFound>()('ThreadNotFound', {
  thread: Schema.String,
  hint: Schema.String,
}) {}

export class ThreadArchived extends Schema.TaggedError<ThreadArchived>()('ThreadArchived', {
  thread: Schema.String,
  hint: Schema.String,
}) {}

export class ThreadsStorageFailure extends Schema.TaggedError<ThreadsStorageFailure>()('ThreadsStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `threads.rename` was given an `expectedTitle` the thread no longer carries: nothing was written. */
export class ThreadTitleChanged extends Schema.TaggedError<ThreadTitleChanged>()('ThreadTitleChanged', {
  thread: Schema.String,
  /** The title the thread carries now. */
  title: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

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

/** `messages.send` had attachments that could not be stored (too large, unreadable, a blocked URL, no artifact store). */
export class MessageAttachmentFailed extends Schema.TaggedError<MessageAttachmentFailed>()('MessageAttachmentFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const ReadError = Schema.Union([ThreadNotFound, ThreadsStorageFailure])
export const threadsCreate = defineOperation({
  id: 'threads.create',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Create a thread with caller as creator. Runs only when the user asked.',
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
 * Where a change sits in the thread collection's history: opaque to a client, which passes the last one back as `since`.
 * A change that comes from another scope (a paired server, a share) carries none.
 */
const revisionCursor = Schema.optionalKey(Schema.String)

/**
 * The `since` that resumes this watch when it differs from `cursor`: a list merged from several histories (a paired
 * server's beside this one's) resumes each of them, so a change from another scope moves it too.
 */
const resumeCursor = Schema.optionalKey(Schema.String)

export const ThreadsEvent = Schema.Union([
  Schema.TaggedStruct('Snapshot', { threads: Schema.Array(Thread), cursor: revisionCursor, resumeCursor }),
  Schema.TaggedStruct('Upserted', { thread: Thread, cursor: revisionCursor, resumeCursor }),
  /** The thread left the watched set: archived while `includeArchived` is false, given a folder while `project` is `''`, or purged. */
  Schema.TaggedStruct('Removed', { thread: Schema.String, cursor: revisionCursor, resumeCursor }),
  /**
   * What the client holds is stale, and a fresh `Snapshot` follows: `since` is older than the history the server keeps, or
   * the caller may now read threads the changes never told them about.
   */
  Schema.TaggedStruct('Gone', {}),
  /** Changes outside the watched set moved the history on: the cursor to resume from, so a quiet scope never falls out of it. */
  Schema.TaggedStruct('Bookmark', { cursor: Schema.String, resumeCursor }),
])
export type ThreadsEvent = typeof ThreadsEvent.Type

export const threadsWatch = defineOperation({
  id: 'threads.watch',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    'Live thread list: one snapshot (as `threads.list`), then an `Upserted` or `Removed` per change, each with its `cursor`. Apply in order. Pass the last `cursor` as `since` to resume without the snapshot; one older than the kept history answers `Gone`, then a fresh snapshot.',
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String),
    includeArchived: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200 }))).annotate({
      description: 'The snapshot holds the newest `limit` threads (0: none, only the changes after it); omitted holds every one.',
    }),
    localOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Only this installation's own threads, without the ones paired servers or shares add; omitted adds them.",
    }),
    since: Schema.optionalKey(Schema.String).annotate({
      description: 'The last `resumeCursor`, else `cursor`, this client applied: the changes after it, without a snapshot.',
    }),
  }),
  output: ThreadsEvent,
  error: ThreadsStorageFailure,
  // A restart resumes from the last cursor, or answers `Gone` and a full snapshot, so picking up new contributions is safe.
  onGenerationChange: 'restart',
  // A reconnect sends the last applied cursor back: the changes missed while away, not the list again.
  resume: {
    cursor: event => (event._tag === 'Gone' ? undefined : (event.resumeCursor ?? event.cursor)),
    from: (input, cursor) => ({ ...input, since: cursor }),
  },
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

/** Files one message may carry: as many as the strictest vision provider (Anthropic) reads in one request. */
export const maxAttachmentsPerMessage = 100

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

export const messagesList = defineOperation({
  id: 'messages.list',
  kind: 'query',
  exposure: ['default', 'guest'],
  description: 'Thread messages, order asc by default or desc for newest first. Use next as cursor (null at end).',
  input: Schema.Struct({
    thread: Schema.String,
    cursor: Schema.optionalKey(Seq),
    around: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())).annotate({
      description:
        'The page that holds this message id, oldest first: a quarter of `limit` before it; `maxBytes` keeps the nearest. Replaces `cursor` and `order`; empty when the thread does not hold it.',
    }),
    lines: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({
      description: 'With `around`: the drawn lines on each side.',
    }),
    order: Schema.optionalKey(Schema.Literals(['asc', 'desc'])),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
    maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5_000_000 }))).annotate({
      description:
        'The page stops once it reaches this many JSON bytes, keeping at least one message; `next` continues from the last one it kept. Default: no byte limit.',
    }),
    correlationId: Schema.optionalKey(Schema.String).annotate({
      description: 'Only the messages posted under this correlation id (an idempotency key).',
    }),
    runIds: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isNonEmpty())).check(Schema.isMaxLength(100))).annotate({
      description: 'Only the messages these runs posted, under the run id itself or a key that starts with it (`<run id>/…`, `<run id>:…`).',
    }),
    extension: Schema.optionalKey(Schema.String).annotate({
      description: 'Only messages with an extension part of this kind.',
    }),
    comment: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))).annotate({
      description: 'Only messages with an HTML comment whose name starts with this, in any case.',
    }),
    author: Schema.optionalKey(Schema.Literals(participantKinds)).annotate({
      description: 'Only messages by this kind of participant.',
    }),
    notBy: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
      description: 'Leave out the messages of this participant id (`agent:claude-code`): what everyone else wrote.',
    }),
    within: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({
      description: "Look only among the thread's newest messages, this many: a filter that matches nothing stops there instead of reading the whole thread.",
    }),
    view: Schema.optionalKey(Schema.Literals(['full', 'text', 'page', 'brief', 'authors'])).annotate({
      description:
        '`text`: text, quotes and attachments whole, tool inputs and results cut to one line, for reading a long thread back. `page`: everything the timeline draws, with a tool payload body over `pageBodyBytes` cut and counted (`dropped`): read that message again for all of it. `brief`: author and time of each message, the start of its text, its tool names and run. `authors`: only the author and time of each message. Default `full`.',
    }),
  }),
  output: Schema.Struct({
    messages: Schema.Array(Message),
    next: Schema.NullOr(Seq),
    partial: Schema.optionalKey(Schema.Literal(true)).annotate({
      description: 'Older messages are still being added: go on from `next`.',
    }),
  }),
  error: ReadError,
})

export const MessagesEvent = Schema.Union([
  /**
   * The thread's newest page, or what came after the input cursor when the watch resumes. `cursor` is the seq to resume
   * from. A resume without `tail` gets the first page it missed, and the rest follows as deltas: nothing is left out. A
   * resume with `tail` gets the newest page of what it missed. `earlier` is the seq to page backwards from
   * (`messages.list` with `order: "desc"` and this cursor); null at the thread's first message; absent when the
   * snapshot joins what the reader holds, and then it says nothing of what is older. An `earlier` past the input cursor
   * means messages between the two were left out: drop what is held, or read them.
   */
  Schema.TaggedStruct('Snapshot', { thread: Schema.String, messages: Schema.Array(Message), cursor: Seq, earlier: Schema.optionalKey(Schema.NullOr(Seq)) }),
  Schema.TaggedStruct('Delta', { message: Message, cursor: Seq }),
])
export type MessagesEvent = typeof MessagesEvent.Type

export const messagesWatch = defineOperation({
  id: 'messages.watch',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    'Live view of a thread: a snapshot of its newest messages, then one delta per new message. Reconnect with the last `cursor` received to resume without gaps or duplicates; a long absence arrives page by page, or as its newest page alone with `tail`. Fails with ThreadNotFound when the thread is purged.',
  input: Schema.Struct({
    thread: Schema.String,
    cursor: Schema.optionalKey(Seq),
    tail: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 })).annotate({
        description:
          'Open on the newest N messages (default 50 without `cursor`). The snapshot then carries `earlier`, the seq to page backwards from with `messages.list`; with a `cursor`, only when more than N came after it.',
      }),
    ),
    view: Schema.optionalKey(Schema.Literals(['full', 'page', 'outline'])).annotate({
      description:
        '`page`: what a timeline draws, with a tool payload body over `pageBodyBytes` cut and counted (`dropped`): read that message again for all of it. `outline`: that a message came, who wrote it and the kinds of its extension parts, with no text, payload or extension data — enough to know the thread changed. Default `full`.',
    }),
  }),
  output: MessagesEvent,
  error: ReadError,
  // A reload restarts the stream from the last element's seq, so new contributions apply without replaying messages.
  onGenerationChange: 'restart',
  resume: { cursor: event => String(event.cursor), from: (input, cursor) => ({ ...input, cursor: Number(cursor) }) },
})

/** What a turn did, from the tools its answer called: a list words it (`Edited files`, `Ran commands`, …). */
export const TurnState = Schema.Literals(['answered', 'edited', 'commands', 'tools'])
export type TurnState = typeof TurnState.Type

/**
 * What agents did after a person's message, until the next one: how long it went on, how much, and how it ended. A night of
 * agents mailing each other is thousands of messages under one turn, so a list of a person's messages needs this to say
 * what happened in between.
 */
export const TurnWork = Schema.Struct({
  /** The newest message that carries words, else the newest one: what a jump to the end of the work lands on. */
  id: Schema.String,
  seq: Seq,
  /** When the newest message arrived (ms since the epoch). */
  until: Schema.Int,
  /** How many messages the turn holds after the person's. */
  messages: Schema.Int,
  /** How many tool results failed. */
  failures: Schema.Int,
  /** How many tool calls changed something: a file written, moved or removed. */
  edits: Schema.Int,
  /** The start of the last words said, in one line, at most 240 characters; `''` when nobody said any. */
  last: Schema.String,
})
export type TurnWork = typeof TurnWork.Type

/**
 * One turn of a thread as a list of the whole thread needs it: the message a person sent opens it, its answers say what
 * it did. No message body travels: a label, the start of the answer, and what the list draws from.
 */
export const TurnSummary = Schema.Struct({
  /** The message a person sent that opened the turn, as `messages.list` names it: what a jump lands on. */
  id: Schema.String,
  seq: Seq,
  /** When the person sent it (ms since the epoch). */
  at: Schema.Int,
  /** The participant id of the person who sent it; absent once the message left for the thread's archive. */
  by: Schema.optionalKey(Schema.String),
  /** The person's words in one line, at most 120 characters; `User message` when they carried none. */
  label: Schema.String,
  /** The start of what answered it in one line, at most 240 characters; `''` while nothing did. */
  preview: Schema.String,
  /** What its answer did. */
  state: TurnState,
  /** A tool result of its answer failed, or the run that answered it did. */
  failed: Schema.Boolean,
  /** It asked a person something (`questions.ask` and the other question tools). */
  question: Schema.Boolean,
  /** What followed the person's message; `null` while nothing did, absent while it is not worked out yet (`missingBefore`). */
  work: Schema.optionalKey(Schema.NullOr(TurnWork)),
})
export type TurnSummary = typeof TurnSummary.Type

export const threadsTurns = defineOperation({
  id: 'threads.turns',
  kind: 'query',
  exposure: ['default'],
  description:
    'Every turn of a thread, oldest first, one light row each: the message a person sent (id, seq, author, time, short label), the start of the answer, what it did, whether it failed or asked a person something, and how the work went on: until when, how many messages, failures and edits, and its last words. No message bodies: one small read, however long the thread is. Complete only without `missingBefore`. Same redactions as `messages.list`. Read-only.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread whose turns to read.' }),
    from: Schema.optionalKey(Seq).annotate({
      description:
        'Only the turns whose message has this seq or a later one: pass the seq of the newest turn you hold to read it and what came after; omitted reads every turn.',
    }),
    last: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
      description: 'Only the newest turns, this many, still oldest first: what a reader of the last thing a person said asks for in a long thread.',
    }),
  }),
  output: Schema.Struct({
    thread: Schema.String,
    turns: Schema.Array(TurnSummary),
    missingBefore: Schema.optionalKey(Seq).annotate({
      description: 'Older messages are still being added: turns before this seq may be absent or lack `work`.',
    }),
  }),
  error: ReadError,
})

/**
 * A thread's replay index: what happened in it, in order, as markers a timeline slider draws and steps through. Folded
 * from the thread's own messages read through `messages.list` as the caller, so every redaction that read applies is
 * already applied here; plugins that own other history (the runs plugin's approvals) add theirs in a `finalize`.
 */

/**
 * `turn`: a message with text. `tool`: a tool call, from its call to its result. `edit`: a tool call that changes a file
 * it names (a mutation whose input or output names a `path`). `model`: the model the thread runs on changed.
 * `approval`: a run waited for a person to approve a call, until they decided.
 */
const ReplayMarkerKind = Schema.Literals(['turn', 'tool', 'edit', 'model', 'approval'])

export const ReplayMarker = Schema.Struct({
  /** Stable and opaque: the playhead a URL, a follower and a step carry. */
  id: Schema.String,
  kind: ReplayMarkerKind,
  /** The last message the transcript holds at this marker. */
  seq: Seq,
  at: Schema.Int,
  /** When a span ended (a tool's result, an approval's decision); null for a point, or a span still open. */
  endAt: Schema.NullOr(Schema.Int),
  /** Who did it: the message's author (a person or an agent), never who was watching. */
  actor: Schema.String,
  actorKind: Schema.Literals(participantKinds),
  /** One short line: the first line of the text, the tool, the model, the approval's key. */
  label: Schema.String,
  /** The files an edit names, as the viewer may read them (none when its arguments are redacted). */
  files: Schema.Array(Schema.String),
  failed: Schema.Boolean,
  /** The tool call a `tool` or `edit` marker is, so a view opens its row. */
  callId: Schema.NullOr(Schema.String),
})
export type ReplayMarker = typeof ReplayMarker.Type

export const ThreadReplay = Schema.Struct({
  thread: Schema.String,
  /** Oldest first. */
  markers: Schema.Array(ReplayMarker),
  /** The last seq the index read: the replay's end, frozen while it is open. */
  through: Seq,
  /** The thread held more messages than one index reads; the oldest are left out. */
  truncated: Schema.Boolean,
})
export type ThreadReplay = typeof ThreadReplay.Type

export const threadsReplay = defineOperation({
  id: 'threads.replay',
  kind: 'query',
  // A tool call is an edit when its operation is a write, read from every registered operation: one left out reads as no edit.
  callsOthersById: true,
  exposure: ['default'],
  description:
    "What happened in a thread, oldest first, as replay markers: turns, tool calls (start, end, failed), file edits, model switches and approvals, each with who did it and the last message seq the transcript holds at it. Read as the caller, through the same redactions as `messages.list`. `through` is the last seq read, the replay's frozen end. Read-only.",
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread to replay.' }),
    through: Schema.optionalKey(Seq).annotate({ description: 'Stop at this seq instead of the newest message: the end of a replay opened earlier.' }),
  }),
  output: ThreadReplay,
  error: ReadError,
})
