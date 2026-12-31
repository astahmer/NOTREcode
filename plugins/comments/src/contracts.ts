import { defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { ParticipantRef } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

/**
 * People's comments on a thread (multiplayer M7, decision D4): a discussion anchored on one message, replies under it,
 * Resolve and Reopen, `@name` mentions that reach the inbox. Comments live in this plugin's own table, never in the
 * thread's messages, so the agent's context (built from messages) never reads them: they are for the people sharing the
 * thread. A discussion hangs on a message, a tool call or a line of a workspace file (M13); the anchor keeps the words it
 * was made on and a digest of them, so a line edited since reads Outdated while the discussion still quotes it.
 * References: Linear's issue comments (threaded, Resolve), GitHub review conversations (Resolve conversation, the quoted
 * line on top, Outdated once the line changes), Figma comments (one popover per thread, reply field at its foot).
 */

/** Characters of the anchored message a comment keeps as its excerpt. */
export const maxExcerptLength = 280
/** Comments one thread holds: past it, `comments.add` refuses. */
export const maxCommentsPerThread = 1_000

const ThreadId = Schema.NonEmptyString.annotate({ description: 'The thread the comments are on.' })
const ownerFields = {
  thread: Schema.optionalKey(ThreadId),
  project: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'The project the comments belong to, instead of a thread.' }),
  installation: Schema.optionalKey(PlainOptIn).annotate({ description: 'Comments that belong to the whole installation, instead of a thread or project.' }),
}
const ownerSchema = Schema.Struct(ownerFields)
export type CommentOwner = typeof ownerSchema.Type
const oneOwner = Schema.makeFilter(
  (owner: CommentOwner) =>
    [owner.thread, owner.project, owner.installation].filter(value => value !== undefined).length === 1 || 'Name exactly one thread, project or installation.',
)
export const ownerOf = (owner: CommentOwner): CommentOwner => {
  if (owner.thread !== undefined) return { thread: owner.thread }
  if (owner.project !== undefined) return { project: owner.project }
  return { installation: true }
}
export const ownerKey = (owner: CommentOwner) =>
  owner.thread !== undefined ? `thread:${owner.thread}` : owner.project !== undefined ? `project:${owner.project}` : 'installation'

const CommentId = Schema.NonEmptyString.annotate({ description: 'The comment, as `comments.list` names it.' })
const LineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Text = Schema.String.check(Schema.isPattern(/\S/u)).annotate({
  description: 'What the person says; `@name` mentions a participant of the thread, who gets an inbox row. Surrounding whitespace is dropped.',
})

/**
 * What a discussion hangs on, by its kind: `message`, `toolCall` and `diffLine` (a line of a workspace file, `path:line`),
 * or any kind a plugin declares with `commentAnchor` (`./anchors.ts`); `comments.anchorKinds` lists them all.
 */
const AnchorKind = Schema.NonEmptyString.annotate({
  description: 'What the comment is on: `message`, `toolCall`, `diffLine`, or a kind a plugin declares (`comments.anchorKinds` lists them).',
})

export const CommentAnchor = Schema.Struct({
  kind: AnchorKind,
  /** The message id, the tool call id, `path:line` with the path relative to the thread's workspace, or the id a declared kind knows its thing by. */
  id: Schema.String,
  /**
   * The anchored words when the comment was made, on one line, cut to `maxExcerptLength`: the message's text, the call's
   * tool and its main argument, or the line. Shown on top of the discussion and kept as it was after an edit. A reader
   * without `approve` on the thread reads a tool call's as the tool and `[redacted:arguments]` (D24).
   */
  excerpt: Schema.String,
  /**
   * A digest of the whole anchored content when the comment was made; `''` on a comment older than digests and on a
   * tool call read by someone without `approve`.
   */
  rev: Schema.String,
})
export type CommentAnchor = typeof CommentAnchor.Type

/** A declared kind's answer for one of its things as it reads now: the id it is known by, its excerpt and its digest. */
export const AnchorAnswer = Schema.Struct({
  id: Schema.NonEmptyString,
  excerpt: Schema.String,
  rev: Schema.String,
})
export type AnchorAnswer = typeof AnchorAnswer.Type

/** A kind of thing a comment can be on, as `comments.anchorKinds` lists it: who declares it and what its people call it. */
export const CommentAnchorKind = Schema.Struct({
  keyFields: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  kind: AnchorKind,
  plugin: Schema.NonEmptyString.annotate({ description: 'The plugin that declares the kind.' }),
  label: Schema.NonEmptyString.annotate({ description: 'What a person calls one thing of the kind, such as `message` or `line`.' }),
  toAgent: Schema.Boolean.annotate({
    description: 'Whether a new comment of this kind is also pushed into a running agent. Stored only for now: nothing pushes comments yet.',
  }),
})
export type CommentAnchorKind = typeof CommentAnchorKind.Type

/** Only a confirmed deletion is gone. A refused or incomplete read is unknown. */
const anchorStates = ['current', 'outdated', 'gone', 'unknown'] as const

/** A thing a comment is on, as `comments.add` names it: its kind and id, and the excerpt the caller gives for a kind nobody declares. */
const NamedAnchor = Schema.Struct({
  kind: AnchorKind,
  id: Schema.NonEmptyString.annotate({ description: 'The thing, as its kind names it (for a `diffLine` kind, `path:line`).' }),
  excerpt: Schema.optionalKey(
    Schema.String.annotate({ description: 'What the comment quotes, for a kind nobody declares; a declared kind quotes what its plugin answers.' }),
  ),
})

/** What a `comments.add` names, as one anchor; undefined unless it names exactly one (a `path` always with its `line`). */
const anchorOf = (input: {
  readonly message?: string | undefined
  readonly toolCall?: string | undefined
  readonly path?: string | undefined
  readonly line?: number | undefined
  readonly anchor?: typeof NamedAnchor.Type | undefined
}): typeof NamedAnchor.Type | undefined => {
  const named = [input.message, input.toolCall, input.anchor, input.path ?? input.line].filter(value => value !== undefined).length
  if (named !== 1) return undefined
  if (input.anchor !== undefined) return input.anchor
  if (input.message !== undefined) return { kind: 'message', id: input.message }
  if (input.toolCall !== undefined) return { kind: 'toolCall', id: input.toolCall }
  if (input.path === undefined || input.line === undefined) return undefined
  return { kind: 'diffLine', id: lineAnchorId(input.path, input.line) }
}

/** A line anchor's id: the path as given, then its line. */
const lineAnchorId = (path: string, line: number) => `${path}:${String(line)}`

/** The path and line a `diffLine` anchor id names; the path may hold `:` itself, the line is after the last one. */
const lineOfAnchor = (id: string): { readonly path: string; readonly line: number } | undefined => {
  const at = id.lastIndexOf(':')
  const line = Number(id.slice(at + 1))
  return at <= 0 || !Number.isInteger(line) || line < 1 ? undefined : { path: id.slice(0, at), line }
}

/** The anchor a `comments.add` or `comments.list` names, and a line anchor's id both ways. */
export class Anchors {
  static readonly of = anchorOf
  static readonly lineId = lineAnchorId
  static readonly lineOf = lineOfAnchor
}

/** A participant with the name it had when it wrote (D23): a rename never rewrites who said what. */
export const CommentAuthor = Schema.Struct({ ...ParticipantRef.fields, name: Schema.NullOr(Schema.String) })
export type CommentAuthor = typeof CommentAuthor.Type

export const CommentMetadata = Schema.Record(Schema.String, Schema.Json)

export const Comment = Schema.Struct({
  metadata: Schema.optionalKey(CommentMetadata),
  id: Schema.String,
  ...ownerFields,
  anchor: CommentAnchor,
  anchorState: Schema.Literals(anchorStates),
  /** The discussion's first comment this one replies to; null on that first comment. */
  parent: Schema.NullOr(Schema.String),
  author: CommentAuthor,
  text: Schema.String,
  /** Epoch milliseconds. */
  createdAt: Schema.Number,
  /** When its author last changed its words (epoch milliseconds), so it reads edited; null on a comment never edited. */
  editedAt: Schema.NullOr(Schema.Number),
  /** Set on a discussion's first comment while the discussion is resolved; always null on a reply. */
  resolvedAt: Schema.NullOr(Schema.Number),
  resolvedBy: Schema.NullOr(CommentAuthor),
})
export type Comment = typeof Comment.Type

/**
 * A thread's comments, oldest first, and what the caller may do with them (`threads.access`; unknown rights refuse
 * nothing): comment there, edit which of them (their own, while they may comment), and write in the thread's composer,
 * where Quote puts a comment (`queue`; a commenter or a viewer has no composer).
 */
export const ThreadComments = Schema.Struct({
  ...ownerFields,
  comments: Schema.Array(Comment),
  canComment: Schema.Boolean,
  editable: Schema.Array(Schema.String),
  canSend: Schema.Boolean,
})
export type ThreadComments = typeof ThreadComments.Type

export class CommentNotFound extends Schema.TaggedError<CommentNotFound>()('CommentNotFound', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Only a comment's author changes its words: anyone else, the installation's owner included, is refused. */
export class CommentNotYours extends Schema.TaggedError<CommentNotYours>()('CommentNotYours', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The message, tool call or line a comment names is not in the thread or its workspace (or it is not readable). */
export class CommentAnchorUnknown extends Schema.TaggedError<CommentAnchorUnknown>()('CommentAnchorUnknown', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class CommentKeyConflict extends Schema.TaggedError<CommentKeyConflict>()('CommentKeyConflict', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class CommentLimit extends Schema.TaggedError<CommentLimit>()('CommentLimit', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class CommentStorageFailure extends Schema.TaggedError<CommentStorageFailure>()('CommentStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const commentsList = defineOperation({
  id: 'comments.list',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'The people’s comments on a thread, project or installation, oldest first: each with what it is on (a message, a tool call or a file line) and whether that is still as commented (`anchorState`: current, outdated once the line was edited, gone when the target was deleted, unknown), its author, the discussion it replies to and whether that discussion is resolved. `message`, `toolCall` or `path` (with `line`) narrows to the comments on one of them. Comments are never part of the agent’s context. Read-only.',
  input: Schema.Struct({
    ...ownerFields,
    message: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Only the comments on this message.' })),
    metadata: Schema.optionalKey(CommentMetadata.annotate({ description: 'Only comments matching every supplied metadata field by exact JSON value.' })),
    toolCall: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Only the comments on this tool call (its call id).' })),
    path: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Only the comments on lines of this workspace file.' })),
    line: Schema.optionalKey(LineNumber.annotate({ description: 'With `path`: only the comments on this line.' })),
  }).check(oneOwner),
  output: ThreadComments,
  error: CommentStorageFailure,
})

export const commentsWatch = defineOperation({
  id: 'comments.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['default', 'guest'],
  description: 'The people’s comments on a thread, project or installation, then all of them again after every change. Read-only.',
  input: Schema.Struct(ownerFields).check(oneOwner),
  output: ThreadComments,
  error: CommentStorageFailure,
})

export const commentsAdd = defineOperation({
  id: 'comments.add',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Comment on a thread, project or installation, for the people sharing it (the agent never reads comments): a new discussion on exactly one of a `message`, a `toolCall` (its call id), a line of a workspace file (`path` and `line`), or any other thing a plugin declares (`anchor`, named by its kind as `comments.anchorKinds` lists it), or a reply when `replyTo` names a comment of that discussion. A line comment quotes the line and reads Outdated once it is edited. `@name` mentions reach that person’s inbox. Runs only when the person asked. Returns the comment.',
  input: Schema.Struct({
    ...ownerFields,
    message: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The message the comment is on, as `messages.list` names it.' })),
    metadata: Schema.optionalKey(
      CommentMetadata.annotate({ description: 'JSON fields for this comment. The anchor kind lists any fields that together must be unique for this owner.' }),
    ),
    toolCall: Schema.optionalKey(
      Schema.NonEmptyString.annotate({ description: 'The tool call the comment is on: the `callId` of a ToolCall part of the thread.' }),
    ),
    path: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'With `line`: the file the comment is on, relative to the thread’s workspace.' })),
    line: Schema.optionalKey(LineNumber.annotate({ description: 'With `path`: the line the comment is on, from 1, as the file reads now.' })),
    anchor: Schema.optionalKey(
      NamedAnchor.annotate({ description: 'Any other thing a plugin declares: its `kind` and `id`, as `comments.anchorKinds` names the kind.' }),
    ),
    text: Text,
    replyTo: Schema.optionalKey(CommentId.annotate({ description: 'A comment of the discussion to reply in; omit to start a discussion.' })),
  })
    .check(oneOwner)
    .check(Schema.makeFilter(input => anchorOf(input) !== undefined || 'name exactly one anchor: `message`, `toolCall`, `path` with `line`, or `anchor`')),
  output: Comment,
  error: Schema.Union([CommentNotFound, CommentAnchorUnknown, CommentLimit, CommentKeyConflict, CommentStorageFailure]),
})

export const commentsResolve = defineOperation({
  id: 'comments.resolve',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Resolve a discussion (`resolved: true`) or reopen it (`resolved: false`), named by any of its comments. Nothing is deleted: a resolved discussion stays readable and can be reopened. Runs only when the person asked. Returns the discussion’s first comment.',
  input: Schema.Struct({
    ...ownerFields,
    comment: CommentId,
    resolved: Schema.Boolean.annotate({
      description: 'true resolves the discussion, so its comment shows as resolved; false reopens it.',
    }),
  }).check(oneOwner),
  output: Comment,
  error: Schema.Union([CommentNotFound, CommentStorageFailure]),
})

export const commentsEdit = defineOperation({
  id: 'comments.edit',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Change the words of a comment you wrote: only its author may, and it then reads edited (`editedAt`). The words it had before are kept, never overwritten. An edit mentions nobody anew and never reaches the agent. Runs only when the person asked. Returns the comment.',
  input: Schema.Struct({
    ...ownerFields,
    comment: CommentId,
    text: Text,
  }).check(oneOwner),
  output: Comment,
  error: Schema.Union([CommentNotFound, CommentNotYours, CommentStorageFailure]),
})

/**
 * The kinds of thing a comment can be on, each with the plugin that declares it (`commentAnchor`, `./anchors.ts`). A plugin
 * that is off declares nothing, so its kind is not listed.
 */
export const commentsAnchorKinds = defineOperation({
  id: 'comments.anchorKinds',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'The kinds of thing a comment can be on: `message`, `toolCall`, `diffLine` and every kind a plugin declares, each with the plugin that declares it, what a person calls one of its things, and whether a new comment of that kind is also pushed into a running agent (`toAgent`). Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(CommentAnchorKind),
})

/**
 * What a thing of a declared kind reads as now, for a comment on it: its id, excerpt and digest, or null when it is not
 * there. The plugin that declares the kind answers it, as the caller; `comments.add` asks before it stores the comment.
 */
export const commentsAnchorAt = defineOperation({
  id: 'comments.anchorAt',
  kind: 'query',
  description:
    'What a thing of a declared comment kind reads as now (its id, excerpt and digest), null when it is gone, or unknown when the read fails. Read-only.',
  input: Schema.Struct({ kind: AnchorKind, ...ownerFields, id: Schema.NonEmptyString }).check(oneOwner),
  output: Schema.Union([AnchorAnswer, Schema.Null, Schema.Literal('unknown')]),
  // Each declaring plugin answers for its own kind, so two plugins declaring one kind is a conflict the kernel refuses to load.
  matchKey: input => input.kind,
})

export const operations = [commentsList, commentsWatch, commentsAdd, commentsResolve, commentsEdit, commentsAnchorKinds, commentsAnchorAt] as const
