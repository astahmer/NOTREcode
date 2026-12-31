import { ConfirmOptIn, defineOperation } from '@notrecode/kernel/operation'
import { Context, Schema } from 'effect'
import {
  Message,
  Millis,
  ParticipantRef,
  ReadError,
  Seq,
  StartedByInput,
  Thread,
  ThreadArchived,
  ThreadNotFound,
  ThreadsStorageFailure,
  ThreadTitleChanged,
  Title,
  messagesList,
  messagesWatch,
  threadsTurns,
  threadsWatch,
  ThreadFork,
  ThreadReplay,
} from './follow-contracts.ts'
import { ModelChange, ModelRef } from './model-changes.ts'
import { ThreadParentRefused, ThreadProjectUnavailable, messagesSend, threadsCreate, threadsCreateTemporary } from './send-contracts.ts'

export {
  Message,
  MessageAnchor,
  MessageAttachmentFailed,
  MessagePart,
  MessagesEvent,
  ParticipantRef,
  ReadError,
  ReplayMarker,
  StartedBy,
  StartedByCreator,
  StartedByRef,
  Thread,
  ThreadArchived,
  ThreadFork,
  ThreadImport,
  ThreadNotFound,
  ThreadReplay,
  ThreadsEvent,
  ThreadsStorageFailure,
  ThreadTitleChanged,
  TurnState,
  TurnSummary,
  TurnWork,
  messageAnchorKind,
  messagesList,
  messagesWatch,
  cutOffLine,
  cutOffPartKind,
  participantKinds,
  threadsTurns,
  threadsWatch,
} from './follow-contracts.ts'
export { AttachmentInput, messagesSend, ThreadParentRefused, ThreadProjectUnavailable, threadsCreate, threadsCreateTemporary } from './send-contracts.ts'
export { ModelChange, ModelChanges, modelChangePartKind, ModelRef } from './model-changes.ts'
export { Interrupt, Interrupts, interruptPartKind } from './interrupts.ts'
export { RemoteStalls, remoteStallPartKind } from './remote-stalls.ts'
export { Quote, quotePartKind, Quotes } from './quotes.ts'
export { PromptRead, redactedArguments, redactedResult, redactToolContent } from './tool-content-redaction.ts'
export { ThreadTitles } from './titles.ts'

const anchorPrefix = 'anchor:'

/** A message's key as `vcs.paths` takes it for a revision. */
export const anchorRevision = {
  of: (key: string): string => `${anchorPrefix}${key}`,
  keyOf: (revision: string): string | undefined => (revision.startsWith(anchorPrefix) ? revision.slice(anchorPrefix.length) : undefined),
}

/** `threads.adopt` was handed a thread whose id this installation already stores. */
export class ThreadAlreadyExists extends Schema.TaggedError<ThreadAlreadyExists>()('ThreadAlreadyExists', {
  thread: Schema.String,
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

const WriteError = Schema.Union([ThreadNotFound, ThreadArchived, ThreadsStorageFailure, ThreadTitleChanged])

const ThreadId = Schema.Struct({
  thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it; omitted reads $NOTRE_THREAD_ID.' }),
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
  description: 'Read several threads by id or unique prefix in one call. A missing or unreadable one is left out.',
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

/**
 * Why a thread exists relative to another one. `fork` and `import` come from the thread's own `forkedFrom` /
 * `importedFrom`; every other kind is a link a plugin recorded with `threads.link` (`delegation`, `handoff`, …).
 */
const LinkKind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/))

export const threadsList = defineOperation({
  id: 'threads.list',
  kind: 'query',
  // The plugins that keep a kind of fork out of lists (a side chat) complete this answer, so a quick start holds them too.
  callsOthersById: ['threads.unlistedKinds'],
  exposure: ['default', 'guest'],
  description: 'Thread page, newest update first, ties by id. Use next as cursor (null at end). empty lists threads on this page with no messages ever sent.',
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String).annotate({
      description: "Only this project’s threads; `''` for the threads with no project; omit for every project.",
    }),
    projects: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'Only the threads of one of these project paths (a saved view’s projects); omit for every project. With `project`, both apply.',
    }),
    includeArchived: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Include archived threads; omitted hides them.' }),
    parent: Schema.optionalKey(Schema.String).annotate({
      description: 'Only the threads started from this one (its subagents, forks and handoffs); omit for every thread.',
    }),
    failed: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'With `parent`: only subagents whose last turn failed and that you have not marked done.',
    }),
    linkKind: Schema.optionalKey(LinkKind).annotate({
      description:
        'Only the threads recorded with this kind of link (`delegation`, `side-chat`, …), also a kind lists leave out; omit for every thread a list shows.',
    }),
    roots: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'Only the threads not started from an unarchived one: what a list draws at its top level, reading the threads below it with `parent` when a row opens.',
    }),
    rootsPerProject: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'With `roots`, also the threads whose parent is in another project or in none; what a list about projects draws at its top level.',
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
    'Full-text search over thread titles and message text, best match first; a thread id, its unique prefix or a link with `thread=<id>` lists that thread first, archived or not. Each hit carries the thread, a snippet, the id of its `message` and the number of matches. Archived threads need `includeArchived`. With `thread`, the hit lists the matching messages of that thread, also those a summary replaced: use a few distinctive words, then open one with `messages.list` { thread, around: <id>, limit: 4, view: "text" }. When no message holds every word, its tool calls and their output are searched too, newest first (`outputs`; { thread, around: <id>, limit: 1 } opens one whole). `notSearched` names what was left out: nothing found is not proof it never happened.',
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
      description: 'With `thread`: search its tool calls and output even when a message holds every word. Up to two seconds in a very long thread.',
    }),
    asRedacted: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Search the words a reader who may not approve tool calls sees.',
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

/** What `messages.find` searches: the people's messages, the agent's answers, or tool calls and their results. */
export const MessageFindKind = Schema.Literals(['user', 'agent', 'tools'])
export type MessageFindKind = typeof MessageFindKind.Type

/** One message or tool call holding matches: `callId` is `''` for the message's own text. */
export const MessageFindHit = Schema.Struct({
  id: Schema.String,
  seq: Seq,
  callId: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export type MessageFindHit = typeof MessageFindHit.Type

export const messagesFind = defineOperation({
  id: 'messages.find',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    'Finds any part of a word in one thread’s messages, newest first, with a count per message. One call reads one slice: pass `searchedTo` as `before` to go on; null means all was searched. `toolsHidden`: tool calls were left out, the caller may not approve them. To search words over threads use threads.search.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
      description: 'Text to find, in any case.',
    }),
    kinds: Schema.Array(MessageFindKind).check(Schema.isMinLength(1)).annotate({ description: 'What to search; `tools` is tool calls and results.' }),
    asRedacted: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Search the words a reader who may not approve tool calls sees.' }),
    before: Schema.optionalKey(Seq).annotate({ description: 'Only messages older than this seq.' }),
    after: Schema.optionalKey(Seq).annotate({ description: 'Only messages newer than this seq.' }),
  }),
  output: Schema.Struct({
    /** Newest first; one row per message text (`callId` `''`) and per tool call or result. */
    found: Schema.Array(MessageFindHit),
    /** The newest seq of the thread when it was searched; 0 for an empty thread. */
    newest: Seq,
    /** The seq from which `before` goes on; null when everything asked was searched. */
    searchedTo: Schema.NullOr(Seq),
    /** True when the caller asked for `tools` and may not read them. */
    toolsHidden: Schema.Boolean,
  }),
  error: ReadError,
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
    'Import an exported thread as a new thread with new ids, keeping every message, its provenance and the source thread as `importedFrom`. An agent’s import hangs under its own thread. Requires `asNew: true`; runs only when the person asked.',
  input: Schema.Struct({ document: ThreadExport, asNew: ConfirmOptIn }),
  output: Thread,
  error: Schema.Union([ThreadsStorageFailure, ThreadParentRefused]),
})

/**
 * Takes over an exported thread as it is: same thread id, message ids and seq, so a resource id, a peer's cursor and a
 * live watch stay valid on the new host. A hosting move uses it; `threads.import` is the copy a person uses with new ids.
 */
export const threadsAdopt = defineOperation({
  id: 'threads.adopt',
  kind: 'mutation',
  description:
    'Adopt an exported thread keeping its thread id, message ids and seq, for a hosting move. Refuses a thread this installation already stores. Runs only when a hosting move the person asked for brings a thread here.',
  input: Schema.Struct({ document: ThreadExport }),
  output: Thread,
  error: Schema.Union([ThreadAlreadyExists, ThreadsStorageFailure]),
})

/**
 * One fork request, so asking twice for the same cut answers one child instead of two. A peer contract requires the
 * caller to send it; a local caller may omit it and the host generates one.
 */
const RequestId = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/)).annotate({
  description: 'Identifies one fork request; the same value is answered with the same fork. Omitted, one is generated.',
})

export const threadsFork = defineOperation({
  id: 'threads.fork',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Fork a thread: a new thread with the messages up to `atSeq` (default all). A retry with the same `requestId` answers the fork already made. `linkKind` also records it under this thread with that kind of link. An agent forks its own thread or one below it. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.String,
    atSeq: Schema.optionalKey(Seq),
    requestId: Schema.optionalKey(RequestId),
    title: Schema.optionalKey(Title).annotate({ description: 'The new thread’s title; omitted, it is named after the thread it forks.' }),
    linkKind: Schema.optionalKey(LinkKind).annotate({
      description: 'Also record the new thread under the one it forks, with this kind of link (`side-chat`); omitted, it is an ordinary fork.',
    }),
  }),
  output: Thread,
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadParentRefused]),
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
    'Record that `threadId` was made from `parentId` (`kind`: delegation, handoff, …), so `threads.tree` shows it under its parent. A thread has one recorded parent; linking again replaces it. An agent names its own thread or one below it as the parent. Plugins that create a thread from another call it; runs only when the person or that plugin asked.',
  input: Schema.Struct({ threadId: Schema.String, parentId: Schema.String, kind: LinkKind, seq: Schema.optionalKey(Seq) }),
  output: ThreadParent,
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadLinkCycle, ThreadParentRefused]),
})

/**
 * The kinds of link whose threads get no row of their own: `threads.list`, `threads.watch` and the counts leave them out,
 * `threads.search`, `threads.tree` and a list that names the kind still answer them. Empty until a plugin adds its kind in
 * a `finalize`, so with that plugin off its threads are ordinary rows again.
 */
export const threadsUnlistedKinds = defineOperation({
  id: 'threads.unlistedKinds',
  kind: 'query',
  description: 'Internal to the thread lists: the kinds of link whose forks a list leaves out. Not exposed. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ kinds: Schema.Array(LinkKind) }),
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

export const threadsReplay = defineOperation({
  id: 'threads.replay',
  kind: 'query',
  // A tool call is an edit when its operation is a write, read from every registered operation: one left out reads as no edit.
  callsOthersById: true,
  exposure: ['default'],
  description:
    "What happened in a thread, oldest first, as replay markers: turns, tool calls (start, end, failed), file edits, model switches and permission requests, each with who did it and the last message seq the transcript holds at it. Read as the caller, through the same redactions as `messages.list`. `through` is the last seq read, the replay's frozen end. Read-only.",
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread to replay.' }),
    through: Schema.optionalKey(Seq).annotate({ description: 'Stop at this seq instead of the newest message: the end of a replay opened earlier.' }),
  }),
  output: ThreadReplay,
  error: ReadError,
})

export const threadsModel = defineOperation({
  id: 'threads.model',
  kind: 'query',
  exposure: ['default'],
  description:
    "The model a thread runs on (model, provider, reasoning effort) and its history: every change with old → new, why (initial, selected, effort, failover, restored), who chose it and when. Works for every thread kind, also a shared thread on another installation (by its resource id). For a forked thread, also the parent's model and whether it inherited or overrode it. Read-only.",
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
  description:
    'Rename a thread. Runs only when the person asked; renaming again restores the old title. With `expectedTitle`, writes only while the title is still that one, and the thread keeps its place in the list.',
  input: Schema.Struct({
    thread: Schema.String,
    title: Title,
    expectedTitle: Schema.optionalKey(Title).annotate({
      description: 'Write only while the thread still carries exactly this title, and keep `updated_at`; else ThreadTitleChanged, nothing written.',
    }),
  }),
  output: Thread,
  error: WriteError,
})

export const threadsSetProject = defineOperation({
  id: 'threads.setProject',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Give a thread that has no folder yet (a plain chat) the folder its tools and workspace work in, without starting over: an absolute path on the machine that records the thread, checked as `threads.create` checks it. A thread that already works in a folder never moves. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    project: Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'Absolute path of the folder on the machine that records the thread.' }),
  }),
  output: Thread,
  error: Schema.Union([ThreadNotFound, ThreadArchived, ThreadsStorageFailure, ThreadProjectUnavailable]),
})

/**
 * A thread as archiving or restoring it left it, with what else that changed: every plugin whose own things follow the
 * thread (its wakes) appends one line with a `finalize`. The page's toast, the CLI and an agent read the same lines.
 */
const MovedThread = Schema.Struct({
  ...Thread.fields,
  /** Absent when nothing but the thread changed. */
  also: Schema.optionalKey(
    Schema.Array(Schema.Struct({ by: Schema.String.check(Schema.isMaxLength(100)), text: Schema.String.check(Schema.isMaxLength(200)) })),
  ),
})
export type MovedThread = typeof MovedThread.Type

export const threadsArchive = defineOperation({
  id: 'threads.archive',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Archive a thread: it leaves lists, only reads, nothing deleted. Its side chats are archived with it. `also` names what else it changed (triggers disabled). Runs only when the person asked; `threads.unarchive` reverses it.',
  input: ThreadId,
  output: MovedThread,
  error: ReadError,
})

export const threadsUnarchive = defineOperation({
  id: 'threads.unarchive',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Restore an archived thread, with the side chats archived together with it. `also` names what stayed off since it was archived (triggers). Runs only when the person asked.',
  input: ThreadId,
  output: MovedThread,
  error: ReadError,
})

/** One archived thread old enough to purge, with the messages a purge would delete with it. */
const PurgeableThread = Schema.Struct({
  thread: Thread,
  messages: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** How many threads were forked from it, directly or through another fork. A purge leaves them everything they show. */
  forks: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
type PurgeableThread = typeof PurgeableThread.Type

export const threadsDeletable = defineOperation({
  id: 'threads.deletable',
  kind: 'query',
  description:
    'Archived threads whose `archivedAt` is at least `olderThanDays` old (default 30), oldest first, with their message and fork counts. Read-only; the preview `threads.delete` takes ids from.',
  input: Schema.Struct({
    olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    project: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({
    threads: Schema.Array(PurgeableThread),
    more: Schema.Boolean,
    /** What the forks of the listed threads would lose, in a sentence for the reader; absent when they lose nothing. */
    warning: Schema.optionalKey(Schema.String),
  }),
  error: ThreadsStorageFailure,
})

/** Why `threads.delete` left a requested thread alone; the thread and everything it holds stay. */
const PurgeSkip = Schema.Struct({
  thread: Schema.String,
  /** `not-a-fork`: named in `forks` without coming from a purged thread. `held`: a fork with unfinished work (`threads.archiveHolds`). */
  reason: Schema.Literals(['not-found', 'not-archived', 'not-a-fork', 'held']),
})
type PurgeSkip = typeof PurgeSkip.Type

/** The most forks a preview names per thread, and one purge takes. */
export const maxPurgeForks = 200

/** What a purge of one thread would delete, and the forks that go on showing its messages unless they are named too. */
const PurgePreview = Schema.Struct({
  thread: Schema.String,
  title: Schema.String,
  messages: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Every fork of it, also those `forks` leaves out: past the first 200, or hidden from the caller. */
  forkCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  forks: Schema.Array(
    Schema.Struct({
      thread: Schema.String,
      title: Schema.String,
      /** The kind of link it was recorded with (`side-chat`, …); null for a plain fork. */
      kind: Schema.NullOr(LinkKind),
    }),
  ),
  /**
   * What other plugins keep for the thread and move to the installation when it goes, a sentence each for the reader (a
   * board drawn together, `whiteboard`). Empty when nothing of theirs is kept here.
   */
  moves: Schema.Array(Schema.String.check(Schema.isMaxLength(500))),
})
type PurgePreview = typeof PurgePreview.Type

/** The most messages one call of `threads.keepForForks` names. */
export const maxForkCopies = 1_000

/**
 * The extension seam of a deletion with forks. What a plugin keeps by the id of a message (the text of a file as a turn read
 * it) is out of a fork's reach once the message is gone from the deleted thread, so before that each plugin copies what it
 * has under `from` to `to`, with a `finalize`, and adds its id to `by`. A copy that is there already stays: a deletion that
 * stopped asks again. Without copies it only answers who would: nobody means the forks lose those texts, and the purge says so.
 */
export const threadsKeepForForks = defineOperation({
  id: 'threads.keepForForks',
  kind: 'mutation',
  description:
    'Asks every plugin to copy what it keeps for messages of a thread that is being deleted to the ids the same messages have in a fork. Runs only when `threads.delete` asks, before any message goes.',
  input: Schema.Struct({
    copies: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })).check(Schema.isMaxLength(maxForkCopies)),
  }),
  output: Schema.Struct({ copied: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), by: Schema.Array(Schema.String) }),
  error: ThreadsStorageFailure,
})

/** The two facts that stay of a thread deleted for good, ids only: a fork of it still follows them to where it began. */
export const threadsDeleted = defineOperation({
  id: 'threads.deleted',
  kind: 'query',
  description: 'When a thread was deleted for good and which thread it was itself forked from; null for a thread nobody deleted. Read-only.',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.NullOr(Schema.Struct({ deletedAt: Millis, forkedFrom: Schema.NullOr(ThreadFork) })),
  error: ThreadsStorageFailure,
})

export const threadsDelete = defineOperation({
  id: 'threads.delete',
  kind: 'mutation',
  asksAs: { does: 'deletes threads for good', onlyWith: ['confirm'] },
  callsOthersById: ['threads.archiveHolds', 'threads.keepForForks'],
  exposure: ['admin'],
  description:
    'Deletes archived threads for good, with their messages, search entries and lineage links. Without `confirm: true` it deletes nothing and previews what would go and which forks came from each thread. A fork keeps every message it shows; the forks named in `forks` are deleted too, archived or not, except one with unfinished work. A thread unarchived since the preview is skipped. Runs, workspaces, artifacts and memory notes that name it stay. Cannot be undone: runs only when the person asked.',
  input: Schema.Struct({
    threads: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    forks: Schema.optionalKey(
      Schema.Array(Schema.String)
        .check(Schema.isMaxLength(maxPurgeForks))
        .annotate({ description: 'Forks of these threads to delete too, by the ids the preview names. Any fork left out is kept.' }),
    ),
    confirm: Schema.optionalKey(Schema.Literal(true).annotate({ description: 'True deletes; absent previews it.' })),
  }),
  output: Schema.Struct({
    purged: Schema.Array(Schema.String),
    skipped: Schema.Array(PurgeSkip),
    /** Only on a call without `confirm`: what a confirmed one would delete. */
    preview: Schema.optionalKey(Schema.Array(PurgePreview)),
    /** What the forks that stay lose with the deletion, in a sentence for the reader; absent when they lose nothing. */
    warning: Schema.optionalKey(Schema.String),
  }),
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
  callsOthersById: ['threads.unlistedKinds'],
  description:
    'Auto-archive state: whether the sweeper runs, how long a thread idles before it counts as done and before its total idle time archives it, and every done thread with its archive time and why it is kept. Read-only.',
  input: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({
    enabled: Schema.Boolean,
    settleAfterHours: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    archiveAfterDays: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    threads: Schema.Array(HousekeepingThread),
  }),
  error: ThreadsStorageFailure,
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

export const operations = [
  threadsCreate,
  threadsCreateTemporary,
  threadsGet,
  threadsTitles,
  threadsMany,
  threadsList,
  threadsSearch,
  threadsWatch,
  messagesFind,
  threadsExport,
  threadsImport,
  threadsAdopt,
  threadsFork,
  threadsLink,
  threadsUnlistedKinds,
  threadsTree,
  threadsModel,
  threadsReplay,
  threadsDiff,
  threadsRename,
  threadsSetProject,
  threadsArchive,
  threadsUnarchive,
  threadsDeletable,
  threadsDelete,
  threadsDeleted,
  threadsKeepForForks,
  threadsHousekeeping,
  threadsArchiveHolds,
  messagesSend,
  messagesList,
  messagesWatch,
  threadsTurns,
  presenceGet,
] as const
