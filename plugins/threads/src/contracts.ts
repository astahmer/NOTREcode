import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { type ParticipantKind } from '@notrecode/kernel/invocation'
import { ConfirmOptIn, defineOperation } from '@notrecode/kernel/operation'
import { Context, Schema } from 'effect'

import { ModelChange, ModelRef } from './model-changes.ts'

export { ModelChange, ModelChanges, modelChangePartKind, ModelRef } from './model-changes.ts'
export { Interrupt, Interrupts, interruptPartKind } from './interrupts.ts'
export { RemoteStalls, remoteStallPartKind } from './remote-stalls.ts'
export { Quote, quotePartKind, Quotes } from './quotes.ts'
export { PromptRead, redactedArguments, redactedResult, redactToolContent } from './tool-content-redaction.ts'
export { ThreadTitles } from './titles.ts'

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

const Title = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Millis = Schema.Int

/** Where a fork copied its messages from: the source thread and the last seq it kept. */
export const ThreadFork = Schema.Struct({ threadId: Schema.String, seq: Seq })
export type ThreadFork = typeof ThreadFork.Type

/** Where an imported thread came from, kept as metadata: the source thread, its messages and the export time. */
export const ThreadImport = Schema.Struct({
  threadId: Schema.String,
  exportedAt: Millis,
  messageIds: Schema.Array(Schema.String),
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
   * message (a card's unsent values), which would only clutter their own bubble.
   */
  Schema.TaggedStruct('Text', { text: Schema.String, audience: Schema.optionalKey(Schema.Literal('agent')) }),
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

const anchorPrefix = 'anchor:'

/** A message's key as `vcs.paths` takes it for a revision. */
export const anchorRevision = {
  of: (key: string): string => `${anchorPrefix}${key}`,
  keyOf: (revision: string): string | undefined => (revision.startsWith(anchorPrefix) ? revision.slice(anchorPrefix.length) : undefined),
}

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

/** `threads.adopt` was handed a thread whose id this installation already stores. */
export class ThreadAlreadyExists extends Schema.TaggedError<ThreadAlreadyExists>()('ThreadAlreadyExists', {
  thread: Schema.String,
  hint: Schema.String,
}) {}

/** `threads.create` was given an absolute project path that is not a directory on the machine recording the thread. */
export class ThreadProjectUnavailable extends Schema.TaggedError<ThreadProjectUnavailable>()('ThreadProjectUnavailable', {
  project: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `messages.send` had attachments that could not be stored (too large, unreadable, a blocked URL, no artifact store). */
export class MessageAttachmentFailed extends Schema.TaggedError<MessageAttachmentFailed>()('MessageAttachmentFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ThreadsInvalidCursor extends Schema.TaggedError<ThreadsInvalidCursor>()('ThreadsInvalidCursor', {
  cursor: Schema.String,
  hint: Schema.String,
}) {}

/** `threads.diff` without `otherThreadId` on a root thread: there is no parent to compare with. */
export class ThreadHasNoParent extends Schema.TaggedError<ThreadHasNoParent>()('ThreadHasNoParent', {
  thread: Schema.String,
  hint: Schema.String,
}) {}

/** `threads.link` would make a thread its own ancestor. */
export class ThreadLinkCycle extends Schema.TaggedError<ThreadLinkCycle>()('ThreadLinkCycle', {
  thread: Schema.String,
  parent: Schema.String,
  hint: Schema.String,
}) {}

export const ReadError = Schema.Union([ThreadNotFound, ThreadsStorageFailure])
const WriteError = Schema.Union([ThreadNotFound, ThreadArchived, ThreadsStorageFailure])

const ThreadId = Schema.Struct({
  thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it; omitted reads $NOTRE_THREAD_ID.' }),
})

export const threadsCreate = defineOperation({
  id: 'threads.create',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Create a thread, recorded as created by the calling participant. An absolute project path is checked on the machine that records the thread; a relative one is stored as a label. `parent` nests it under the thread it was made from: a lead agent driving threads from outside passes its own, or the new one is a root. Runs only when the user asked.',
  input: Schema.Struct({
    title: Title,
    /**
     * The project the thread works in. An absolute path claims a location on the machine recording the thread, so it must
     * exist there; a relative path is a label (the caller supplies it, it is not this process's project).
     */
    project: Schema.optionalKey(
      Schema.String.annotate({
        description: 'The project to record: an absolute path that exists on the machine recording the thread, or a label. Default: the server’s own project.',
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
          'Each finished turn reports its status and a short answer to the calling agent’s thread. Default true for an agent; a thread a person creates notifies nobody.',
      }),
    ),
    message: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          'The first message, posted by the caller in the same call (messages.send), so the thread never exists without the words that named it. Starts no turn.',
      }),
    ),
    parent: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          'The parent thread (id or unique prefix; `threads.link`, kind `subagent`): lists and `threads.tree` nest this one there. It must exist and be readable by the caller. Omitted: an agent caller’s own thread, a person’s new thread stays a root.',
      }),
    ),
  }),
  output: Thread,
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadProjectUnavailable]),
})

export const threadsGet = defineOperation({
  id: 'threads.get',
  kind: 'query',
  exposure: ['default', 'guest'],
  description: 'Read one thread by id, archived or not.',
  input: ThreadId,
  output: Thread,
  error: ReadError,
})

export const threadsTitles = defineOperation({
  id: 'threads.titles',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'Read several threads by id or unique prefix in one call, as `threads.get` reads one: what a page names its thread references by. A thread that is missing or unreadable is left out.',
  input: Schema.Struct({
    threads: Schema.Array(Schema.String).check(Schema.isMaxLength(100)).annotate({ description: 'The ids or unique prefixes to read, at most 100.' }),
  }),
  output: Schema.Struct({
    threads: Schema.Array(
      Schema.Struct({
        ref: Schema.String.annotate({ description: 'The id or prefix it was asked by.' }),
        id: Schema.String,
        title: Schema.String,
        project: Schema.NullOr(Schema.String),
        createdBy: ParticipantRef,
        updatedAt: Millis,
      }),
    ),
  }),
  error: ReadError,
})

export const threadsMany = defineOperation({
  id: 'threads.many',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'Read several threads by id in one call, as `threads.get` reads one: what a list reads for the threads it names but holds none of. `missing` names the ids no thread answers.',
  input: Schema.Struct({
    threads: Schema.Array(Schema.String).check(Schema.isMaxLength(100)).annotate({ description: 'The ids to read, at most 100.' }),
  }),
  output: Schema.Struct({
    threads: Schema.Array(Thread),
    missing: Schema.Array(Schema.String),
  }),
  error: ReadError,
})

export const threadsList = defineOperation({
  id: 'threads.list',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'One page of threads, most recently updated first (ties by id). Archived ones need `includeArchived`. `next` is the `cursor` of the next page, null on the last. `empty` names the threads on the page nothing was ever sent in.',
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String).annotate({
      description: "Only this project’s threads; `''` for the threads with no project; omit for every project.",
    }),
    projects: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'Only the threads of one of these project paths (a view’s projects); omit for every project. With `project`, both apply.',
    }),
    includeArchived: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Include archived threads; omitted hides them.' }),
    parent: Schema.optionalKey(Schema.String).annotate({
      description: 'Only the threads started from this one (its subagents, forks and handoffs); omit for every thread.',
    }),
    roots: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Only the threads not started from an unarchived one: what a list draws at its top level, reading children with `parent` when a row opens.',
    }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    cursor: Schema.optionalKey(Schema.String).annotate({ description: 'The `next` of the previous page; omit for the first page.' }),
    localOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Only this installation's own threads, without the ones paired servers or shares add; omitted adds them.",
    }),
    startedBy: Schema.optionalKey(StartedByInput),
  }),
  output: Schema.Struct({
    threads: Schema.Array(Thread),
    next: Schema.NullOr(Schema.String),
    /**
     * The ids on the page no message was ever sent in: a draft, not a thread that was used. The page says so with the
     * rows it carries, because a list that learns it a moment later from `threads.facts` has to move the row it drew.
     */
    empty: Schema.Array(Schema.String),
    /**
     * The `threads.watch` cursor this page was read at: a change the watch delivers with a later cursor is newer than
     * the page's copy of that thread, so a page that answers after an archive cannot draw the archived row again. Pass
     * it as the watch's `since` to follow the list from this page on.
     */
    since: Schema.optionalKey(Schema.String),
  }),
  error: Schema.Union([ThreadsStorageFailure, ThreadsInvalidCursor]),
})

/** One message found by a search inside its thread; `messages.list` with `around: id` opens it. */
export const ThreadSearchMessage = Schema.Struct({
  id: Schema.String,
  seq: Seq,
  at: Millis,
  author: ParticipantRef,
  snippet: Schema.String,
})
export type ThreadSearchMessage = typeof ThreadSearchMessage.Type

/** One tool call or tool result found by a search inside its thread, in the message `id`. */
export const ThreadSearchOutput = Schema.Struct({
  id: Schema.String,
  seq: Seq,
  at: Millis,
  kind: Schema.Literals(['call', 'result']),
  /** The tool called; a result does not name it. */
  tool: Schema.optionalKey(Schema.String),
  snippet: Schema.String,
})
export type ThreadSearchOutput = typeof ThreadSearchOutput.Type

/** One thread found by `threads.search`: the snippet shows the matched entry, `matches` counts matched entries. */
export const ThreadSearchHit = Schema.Struct({
  thread: Thread,
  snippet: Schema.String,
  matches: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** The message the snippet is from, so a pick opens the thread there; absent when the title or the id matched. */
  message: Schema.optionalKey(Schema.String),
  /** The messages that match, best first, when the search named one thread. */
  messages: Schema.optionalKey(Schema.Array(ThreadSearchMessage)),
  /** The tool calls and results that match, best first, when the search read them; `matches` counts them only when no message matched. */
  outputs: Schema.optionalKey(Schema.Array(ThreadSearchOutput)),
})
export type ThreadSearchHit = typeof ThreadSearchHit.Type

export const threadsSearch = defineOperation({
  id: 'threads.search',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Full-text search over thread titles and message text, best match first; a thread id, its unique prefix or a link with `thread=<id>` lists that thread first, archived or not. Each hit carries the thread, a snippet, the id of its `message` and the number of matches. Archived threads need `includeArchived`. With `thread`, the hit lists the matching messages of that thread, also those a summary replaced: use a few distinctive words, then open one with `messages.list` { thread, around: <id>, limit: 4, view: "text" }. When no message holds every word, its tool calls and their output are read too, newest first, and listed as `outputs`: { thread, around: <id>, limit: 1 } opens one whole. `notSearched` says what was left out; nothing found there is not proof it never happened.',
  input: Schema.Struct({
    query: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
    project: Schema.optionalKey(Schema.String),
    includeArchived: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    startedBy: Schema.optionalKey(StartedByInput),
    thread: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())).annotate({
      description: 'Search this one thread, archived or not, without the thread filters. `limit` then counts messages (default 12).',
    }),
    toolOutput: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'With `thread`: read its tool calls and their output even when a message holds every word. Takes up to two seconds in a very long thread.',
    }),
  }),
  output: Schema.Struct({
    hits: Schema.Array(ThreadSearchHit),
    /** What a search inside one thread left out, in words: nothing found there is not proof it never happened. */
    notSearched: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Why this search was slower than the next ones will be: there only while the server prepares its index. */
    note: Schema.optionalKey(Schema.String),
  }),
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure]),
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
  /** The thread left the watched set (archived while `includeArchived` is false). */
  Schema.TaggedStruct('Removed', { thread: Schema.String, cursor: revisionCursor, resumeCursor }),
  /** `since` is older than the history the server keeps: what the client holds is stale, and a fresh `Snapshot` follows. */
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

/** The versioned document `threads.export` writes and `threads.import` accepts. Additive fields never change version 1. */
export const threadExportFormat = 'notrecode.threads.export'

export const ThreadExport = Schema.Struct({
  format: Schema.Literal(threadExportFormat),
  version: Schema.Literal(1),
  exportedAt: Millis,
  thread: Thread,
  /** Every message of the thread, seq ascending. Provenance (author, onBehalfOf, correlationId, at) is kept verbatim. */
  messages: Schema.Array(Message),
})
export type ThreadExport = typeof ThreadExport.Type

export const threadsExport = defineOperation({
  id: 'threads.export',
  kind: 'query',
  description: 'Export one thread with all its messages as a versioned JSON document that `threads.import` accepts.',
  input: Schema.Struct({ threadId: Schema.String }),
  output: ThreadExport,
  error: ReadError,
})

export const threadsImport = defineOperation({
  id: 'threads.import',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Import an exported thread as a new thread with new ids, keeping every message, its provenance and the source ids as `importedFrom`. Requires `asNew: true`; runs only when the user asked.',
  input: Schema.Struct({ document: ThreadExport, asNew: ConfirmOptIn }),
  output: Thread,
  error: ThreadsStorageFailure,
})

/**
 * Takes over an exported thread as it is: same thread id, message ids and seq, so a resource id, a peer's cursor and a
 * live watch stay valid on the new host. A hosting move uses it; `threads.import` is the user-facing copy with new ids.
 */
export const threadsAdopt = defineOperation({
  id: 'threads.adopt',
  kind: 'mutation',
  description:
    'Adopt an exported thread keeping its thread id, message ids and seq, for a hosting move. Refuses a thread this installation already stores. Runs only when a hosting move the user asked for brings a thread here.',
  input: Schema.Struct({ document: ThreadExport }),
  output: Thread,
  error: Schema.Union([ThreadAlreadyExists, ThreadsStorageFailure]),
})

/**
 * One fork request, so asking twice for the same cut answers one child instead of two. A peer contract requires the
 * caller to send it; a local caller may omit it and the host generates one.
 */
const RequestId = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/)).annotate({
  description: 'Identifies one fork request; the same value is answered with the same child. Omitted, one is generated.',
})

export const threadsFork = defineOperation({
  id: 'threads.fork',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Fork a thread: a new thread with the messages up to `atSeq` (default all), recording `forkedFrom { threadId, seq }`. A retry with the same `requestId` answers the child already made. Runs only when the user asked.',
  input: Schema.Struct({ threadId: Schema.String, atSeq: Schema.optionalKey(Seq), requestId: Schema.optionalKey(RequestId) }),
  output: Thread,
  error: ReadError,
})

/** The thread a fork copies when this store does not hold it: its row and the messages its reader may read. */
export interface ForkSourceShape {
  readonly thread: Thread
  readonly messages: ReadonlyArray<Message>
}

/**
 * The source of a fork of a thread another installation hosts (M74, D175): the plugin that read it from the host, as
 * the caller and through the caller's share, hands the copy over in process. The fork then lands here as the caller's
 * own thread with the host's resource id as its lineage. Absent for every local fork; never read from an input, so no
 * caller can choose what a fork copies.
 */
export const ForkSource = Context.Reference<ForkSourceShape | undefined>('notrecode/threads/ForkSource', { defaultValue: () => undefined })

/**
 * A thread id this store does not hold but the caller may keep their own marks on (M74, D174): a thread another
 * installation shares with them, vouched for by the plugin that checked the share. A person's pin, done, snooze and
 * read place are theirs, so they stay on their installation under that id and never travel to the host. Absent, an
 * id this store does not hold is not found, as before.
 */
export const ForeignThread = Context.Reference<string | undefined>('notrecode/threads/ForeignThread', { defaultValue: () => undefined })

/**
 * Why a thread exists relative to another one. `fork` and `import` come from the thread's own `forkedFrom` /
 * `importedFrom`; every other kind is a link a plugin recorded with `threads.link` (`delegation`, `handoff`, …).
 */
const LinkKind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/))

export const ThreadParent = Schema.Struct({
  threadId: Schema.String,
  kind: LinkKind,
  /** The parent's last seq the child started from, when the relation has one (a fork point). */
  seq: Schema.NullOr(Seq),
})
export type ThreadParent = typeof ThreadParent.Type

export const threadsLink = defineOperation({
  id: 'threads.link',
  kind: 'mutation',
  description:
    'Record that `threadId` was made from `parentId` (`kind`: delegation, handoff, …), so `threads.tree` shows it under its parent. A thread has one recorded parent; linking again replaces it. Plugins that create a thread from another call it; runs only when the user or that plugin asked.',
  input: Schema.Struct({ threadId: Schema.String, parentId: Schema.String, kind: LinkKind, seq: Schema.optionalKey(Seq) }),
  output: ThreadParent,
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadLinkCycle]),
})

/** One thread in a tree: its parent edge, depth below the root and message count, in pre-order. */
export const ThreadTreeNode = Schema.Struct({
  thread: Thread,
  parent: Schema.NullOr(ThreadParent),
  depth: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  messages: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The highest seq in the thread, 0 when it is empty. */
  lastSeq: Seq,
})
export type ThreadTreeNode = typeof ThreadTreeNode.Type

export const ThreadTree = Schema.Struct({
  rootId: Schema.String,
  focusId: Schema.String,
  /** Pre-order: each node follows its parent; siblings oldest first. */
  nodes: Schema.Array(ThreadTreeNode),
  /** More threads belong to the tree than `limit` allowed. */
  truncated: Schema.Boolean,
})
export type ThreadTree = typeof ThreadTree.Type

export const threadsTree = defineOperation({
  id: 'threads.tree',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The lineage tree a thread belongs to: forks, imports, delegated subagent threads and handoffs as one tree from its root, in pre-order with depth, parent edge (kind and fork seq) and message counts. Archived threads are included and marked.',
  input: Schema.Struct({
    threadId: Schema.String,
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
  }),
  output: ThreadTree,
  error: ReadError,
})

/** One model change as `threads.model` lists it: the change and the message it rode on. */
const ThreadModelChange = Schema.Struct({ ...ModelChange.fields, seq: Seq, at: Millis })

export const ThreadModel = Schema.Struct({
  thread: Schema.String,
  /** The model the thread runs on now; null before its first answer. */
  current: Schema.NullOr(ModelRef),
  /** Every change, oldest first: the first answer, picks, effort changes, failovers. */
  changes: Schema.Array(ThreadModelChange),
  /** The thread it was made from (a delegated child, a handoff, a fork) and the model that thread ran on when this one started. */
  parent: Schema.NullOr(Schema.Struct({ threadId: Schema.String, kind: LinkKind, model: Schema.NullOr(ModelRef) })),
  /** `inherited`: started on its parent's model. `overridden`: started on another one. `own`: no parent, or no answer yet. */
  origin: Schema.Literals(['own', 'inherited', 'overridden']),
})
export type ThreadModel = typeof ThreadModel.Type

export const threadsModel = defineOperation({
  id: 'threads.model',
  kind: 'query',
  exposure: ['default'],
  description:
    "The model a thread runs on (model, provider, reasoning effort) and its history: every change with old → new, why (initial, selected, effort, failover, restored), who chose it and when. Works for every thread kind: a delegated subagent, a side chat, a best-of attempt, a handoff, and a shared thread on another installation (by its resource id). For a child thread, also the parent's model and whether the child inherited or overrode it. Read-only.",
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it, or a shared thread’s resource id.' }) }),
  output: ThreadModel,
  error: ReadError,
})

export const ThreadRelation = Schema.Literals(['same', 'ancestor', 'descendant', 'related', 'unrelated'])
export type ThreadRelation = typeof ThreadRelation.Type

const DiffSide = Schema.Struct({
  thread: Thread,
  /** Messages after the common prefix, seq ascending, at most `limit`. */
  messages: Schema.Array(Message),
  /** How many messages this side has after the common prefix. */
  after: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

export const ThreadDiff = Schema.Struct({
  left: DiffSide,
  right: DiffSide,
  /**
   * How `right` relates to `left` in the tree: `ancestor` means right is an ancestor of left, `related` means both share
   * a root, `unrelated` means different trees.
   */
  relation: ThreadRelation,
  /** Messages both threads start with (same author and parts, in order); a fork has at least its fork point. */
  common: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Seq of the last common message on the left, 0 when none is shared. */
  commonSeq: Seq,
})
export type ThreadDiff = typeof ThreadDiff.Type

export const threadsDiff = defineOperation({
  id: 'threads.diff',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Compare two branches: the messages each thread has after their common prefix (the fork point). `otherThreadId` defaults to the thread’s parent in `threads.tree`. `limit` caps the messages returned per side (default 50).',
  input: Schema.Struct({
    threadId: Schema.String,
    otherThreadId: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: ThreadDiff,
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadHasNoParent]),
})

export const threadsRename = defineOperation({
  id: 'threads.rename',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Rename a thread. Runs only when the user asked; renaming again restores the old title.',
  input: Schema.Struct({ thread: Schema.String, title: Title }),
  output: Thread,
  error: WriteError,
})

export const threadsSetProject = defineOperation({
  id: 'threads.setProject',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Give a thread that has no folder yet (a plain chat) the folder its tools and workspace work in, without starting over: an absolute path on the machine that records the thread, checked as `threads.create` checks it. A thread that already works in a folder never moves. Runs only when the user asked.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    project: Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'Absolute path of the folder on the machine that records the thread.' }),
  }),
  output: Thread,
  error: Schema.Union([ThreadNotFound, ThreadArchived, ThreadsStorageFailure, ThreadProjectUnavailable]),
})

export const threadsArchive = defineOperation({
  id: 'threads.archive',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Archive a thread: hidden from lists, read-only, nothing deleted. Runs only when the user asked; `threads.unarchive` reverses it.',
  input: ThreadId,
  output: Thread,
  error: ReadError,
})

export const threadsUnarchive = defineOperation({
  id: 'threads.unarchive',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Restore an archived thread. Runs only when the user asked.',
  input: ThreadId,
  output: Thread,
  error: ReadError,
})

/** One archived thread old enough to purge, with the messages a purge would delete with it. */
const PurgeableThread = Schema.Struct({
  thread: Thread,
  messages: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
type PurgeableThread = typeof PurgeableThread.Type

export const threadsPurgeable = defineOperation({
  id: 'threads.purgeable',
  kind: 'query',
  description:
    'Archived threads whose `archivedAt` is at least `olderThanDays` old (default 30), oldest first, with their message counts. Read-only; the preview `threads.purge` takes ids from.',
  input: Schema.Struct({
    olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    project: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({ threads: Schema.Array(PurgeableThread), more: Schema.Boolean }),
  error: ThreadsStorageFailure,
})

/** Why `threads.purge` left a requested thread alone; the thread and everything it holds stay. */
const PurgeSkip = Schema.Struct({
  thread: Schema.String,
  reason: Schema.Literals(['not-found', 'not-archived']),
})
type PurgeSkip = typeof PurgeSkip.Type

export const threadsPurge = defineOperation({
  id: 'threads.purge',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Deletes archived threads for good, with their messages, search entries and lineage links. A thread unarchived since the preview is skipped. Runs, workspaces, artifacts and memory notes that name it stay. Cannot be undone: requires `confirm: true` and runs only when the user asked.',
  input: Schema.Struct({
    threads: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ purged: Schema.Array(Schema.String), skipped: Schema.Array(PurgeSkip) }),
  error: ThreadsStorageFailure,
})

/** One reason a thread still holds unfinished work: the plugin that knows it, what it is, and how to release it. */
export const ArchiveHold = Schema.Struct({
  by: Schema.String.check(Schema.isMaxLength(100)),
  reason: Schema.String.check(Schema.isMaxLength(500)),
  hint: Schema.String.check(Schema.isMaxLength(500)),
})
export type ArchiveHold = typeof ArchiveHold.Type

/** One thread past its settle delay: when it archives, and why it is being kept instead. */
export const HousekeepingThread = Schema.Struct({
  thread: Thread,
  /** When the thread last changed plus the settle delay: the instant it became settled. */
  settledAt: Millis,
  /** The thread's last write plus the archive threshold: the first sweep at or after this instant archives it. */
  archivesAt: Millis,
  /** Why no sweep archives it: `watched` is a person having the thread open. */
  kept: Schema.NullOr(Schema.Literals(['queued', 'run', 'setting', 'held', 'watched'])),
  /** What `threads.archiveHolds` reported when `kept` is `held`; empty otherwise. */
  holds: Schema.Array(ArchiveHold),
})
export type HousekeepingThread = typeof HousekeepingThread.Type

/**
 * The extension seam of auto-archive: the threads plugin answers with no hold, and every plugin that owns unfinished work
 * on a thread (an open goal, a failed last turn, a pending question, unlanded revisions) appends its own with a
 * `finalize`. The sweep skips a thread with any hold and `threads.housekeeping` lists them.
 */
export const threadsArchiveHolds = defineOperation({
  id: 'threads.archiveHolds',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Why a thread must not be archived automatically yet: each plugin holding unfinished work on it (an open goal, a failed last turn, a pending question, unlanded revisions) with the way to release it. Read-only.',
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'The thread to check.' }) }),
  output: Schema.Struct({ holds: Schema.Array(ArchiveHold) }),
  error: ThreadsStorageFailure,
})

export const threadsHousekeeping = defineOperation({
  id: 'threads.housekeeping',
  kind: 'query',
  description:
    'Auto-archive state: whether the sweeper runs, how long a thread idles before it settles and before its total idle time archives it, and every settled thread with its archive time and why it is kept. Read-only.',
  input: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({
    enabled: Schema.Boolean,
    settleAfterHours: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    archiveAfterDays: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    threads: Schema.Array(HousekeepingThread),
  }),
  error: ThreadsStorageFailure,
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
  exposure: ['default', 'guest'],
  description:
    'Post a message to a thread as the calling participant, with optional `attachments` (paths, URLs, base64 or text) stored as artifacts. For plain text pass parts: [{ "_tag": "Text", "text": "…" }]. To name a thread in a Text part, write `thread:<id>` (a run: `run:<id>`) draws its chip; a bare id becomes one only when it resolves. Runs only when the participant asked to post.',
  input: Schema.Struct({
    thread: Schema.String,
    parts: Schema.Array(MessagePart),
    attachments: Schema.optionalKey(Schema.Array(AttachmentInput).check(Schema.isMaxLength(maxAttachmentsPerMessage))),
    watch: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'Subscribe the calling agent’s thread to the thread posted to, so each of its turns reports back its status and a short answer. Off by default: a plain prompt starts no notice (the thread-notify plugin records the subscription).',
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
  description:
    'One page of a thread. `order: "desc"` (default "asc") reads newest first; `cursor` is the last `seq` of the previous page. `next` is the cursor of the following page, null on the last one. `correlationId` keeps only the messages posted under that id.',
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
        'The page stops once it reaches this many JSON bytes, keeping at least one message; `next` continues from the last one it kept. Default: as many messages as `limit` asks for.',
    }),
    correlationId: Schema.optionalKey(Schema.String).annotate({
      description: 'Only the messages posted under this correlation id (an idempotency key).',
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
    view: Schema.optionalKey(Schema.Literals(['full', 'text', 'page', 'brief'])).annotate({
      description:
        '`text`: text, quotes and attachments whole, tool inputs and results cut to one line, for reading a long thread back. `page`: everything the timeline draws, with a tool payload body over `pageBodyBytes` cut and counted (`dropped`): read that message again for all of it. `brief`: author and time of each message, the start of its text, its tool names and run, for counting what happened. Default `full`.',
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
   * The thread's newest page, or the first page after the input cursor when the watch resumes; what is left of a long
   * absence follows as deltas. `cursor` is the seq to resume from. `earlier` is the seq to page backwards from
   * (`messages.list` with `order: "desc"` and this cursor); null at the thread's first message, absent on a resume.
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
    'Live view of a thread: a snapshot of its newest messages, then one delta per new message. Reconnect with the last `cursor` received to resume without gaps or duplicates; a long absence arrives page by page.',
  input: Schema.Struct({
    thread: Schema.String,
    cursor: Schema.optionalKey(Seq),
    tail: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 })).annotate({
        description:
          'Open on the newest N messages (default 50 without `cursor`). The snapshot then carries `earlier`, the seq to page backwards from with `messages.list`.',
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

export const Presence = Schema.Struct({
  thread: Schema.String,
  state: Schema.Literals(['attended', 'unattended']),
  /** One entry per open `messages.watch` subscription. */
  watchers: Schema.Array(ParticipantRef),
})
export type Presence = typeof Presence.Type

export const presenceGet = defineOperation({
  id: 'presence.get',
  kind: 'query',
  description: 'Who watches a thread right now. `attended` means at least one human does; agents alone leave it `unattended`.',
  input: ThreadId,
  output: Presence,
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

export const operations = [
  threadsCreate,
  threadsGet,
  threadsTitles,
  threadsMany,
  threadsList,
  threadsSearch,
  threadsWatch,
  threadsExport,
  threadsImport,
  threadsAdopt,
  threadsFork,
  threadsLink,
  threadsTree,
  threadsModel,
  threadsReplay,
  threadsDiff,
  threadsRename,
  threadsSetProject,
  threadsArchive,
  threadsUnarchive,
  threadsPurgeable,
  threadsPurge,
  threadsHousekeeping,
  threadsArchiveHolds,
  messagesSend,
  messagesList,
  messagesWatch,
  threadsTurns,
  presenceGet,
] as const
