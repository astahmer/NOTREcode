import { defineOperation } from '@notrecode/kernel/operation'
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

/** Characters one comment keeps. */
const maxTextLength = 4_000
/** Characters of the anchored message a comment keeps as its excerpt. */
export const maxExcerptLength = 280
/** Comments one thread holds: past it, `comments.add` refuses. */
export const maxCommentsPerThread = 1_000

const ThreadId = Schema.NonEmptyString.annotate({ description: 'The thread the comments are on.' })
const CommentId = Schema.NonEmptyString.annotate({ description: 'The comment, as `comments.list` names it.' })
const LineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const Text = Schema.String.check(Schema.isPattern(/\S/u), Schema.isMaxLength(maxTextLength)).annotate({
  description: 'What the person says; `@name` mentions a participant of the thread, who gets an inbox row. Surrounding whitespace is dropped.',
})

/** What a discussion hangs on: a message, a tool call (by its call id) or a line of a workspace file (`path:line`). */
export const anchorKinds = ['message', 'toolCall', 'diffLine'] as const
export type AnchorKind = (typeof anchorKinds)[number]

export const CommentAnchor = Schema.Struct({
  kind: Schema.Literals(anchorKinds),
  /** The message id, the tool call id, or `path:line` with the path relative to the thread's workspace. */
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

/**
 * Whether the anchored content is still what the comment was made on, worked out on every read: `outdated` once the
 * line was edited or is gone (GitHub's Outdated), `unknown` when the file cannot be read back (no file tools, a refused
 * read). A message (an edit forks the thread) and a recorded tool call never change, so they stay `current`.
 */
export const anchorStates = ['current', 'outdated', 'unknown'] as const
export type AnchorState = (typeof anchorStates)[number]

/** What a `comments.add` names, as one anchor; undefined unless it names exactly one (a `path` always with its `line`). */
const anchorOf = (input: {
  readonly message?: string | undefined
  readonly toolCall?: string | undefined
  readonly path?: string | undefined
  readonly line?: number | undefined
}): { readonly kind: AnchorKind; readonly id: string } | undefined => {
  const named = [input.message, input.toolCall, input.path ?? input.line].filter(value => value !== undefined).length
  if (named !== 1) return undefined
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

export const Comment = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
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
  thread: Schema.String,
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

/** The message, tool call or line a comment names is not in the thread or its workspace (or it is not readable). */
/** Only a comment's author changes its words: anyone else, the installation's owner included, is refused. */
export class CommentNotYours extends Schema.TaggedError<CommentNotYours>()('CommentNotYours', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class CommentAnchorUnknown extends Schema.TaggedError<CommentAnchorUnknown>()('CommentAnchorUnknown', {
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
    'The people’s comments on a thread, oldest first: each with what it is on (a message, a tool call or a file line) and whether that is still as commented (`anchorState`: current, outdated once the line was edited, unknown), its author, the discussion it replies to and whether that discussion is resolved. `message`, `toolCall` or `path` (with `line`) narrows to the comments on one of them. Comments are never part of the agent’s context. Read-only.',
  input: Schema.Struct({
    thread: ThreadId,
    message: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Only the comments on this message.' })),
    toolCall: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Only the comments on this tool call (its call id).' })),
    path: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Only the comments on lines of this workspace file.' })),
    line: Schema.optionalKey(LineNumber.annotate({ description: 'With `path`: only the comments on this line.' })),
  }),
  output: ThreadComments,
  error: CommentStorageFailure,
})

export const commentsWatch = defineOperation({
  id: 'comments.watch',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description: 'The people’s comments on a thread, then all of them again after every change. Read-only.',
  input: Schema.Struct({ thread: ThreadId }),
  output: ThreadComments,
  error: CommentStorageFailure,
})

export const commentsAdd = defineOperation({
  id: 'comments.add',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Comment on a thread, for the people sharing it (the agent never reads comments): a new discussion on exactly one of a `message`, a `toolCall` (its call id) or a line of a workspace file (`path` and `line`), or a reply when `replyTo` names a comment of that discussion. A line comment quotes the line and reads Outdated once it is edited. `@name` mentions reach that person’s inbox. Runs only when the user asked. Returns the comment.',
  input: Schema.Struct({
    thread: ThreadId,
    message: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The message the comment is on, as `messages.list` names it.' })),
    toolCall: Schema.optionalKey(
      Schema.NonEmptyString.annotate({ description: 'The tool call the comment is on: the `callId` of a ToolCall part of the thread.' }),
    ),
    path: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'With `line`: the file the comment is on, relative to the thread’s workspace.' })),
    line: Schema.optionalKey(LineNumber.annotate({ description: 'With `path`: the line the comment is on, from 1, as the file reads now.' })),
    text: Text,
    replyTo: Schema.optionalKey(CommentId.annotate({ description: 'A comment of the discussion to reply in; omit to start a discussion.' })),
  }).check(Schema.makeFilter(input => anchorOf(input) !== undefined || 'name exactly one anchor: `message`, `toolCall`, or `path` with `line`')),
  output: Comment,
  error: Schema.Union([CommentNotFound, CommentAnchorUnknown, CommentLimit, CommentStorageFailure]),
})

export const commentsResolve = defineOperation({
  id: 'comments.resolve',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Resolve a discussion (`resolved: true`) or reopen it (`resolved: false`), named by any of its comments. Nothing is deleted: a resolved discussion stays readable and can be reopened. Runs only when the user asked. Returns the discussion’s first comment.',
  input: Schema.Struct({
    thread: ThreadId,
    comment: CommentId,
    resolved: Schema.Boolean.annotate({
      description: 'true resolves the discussion, so its comment shows as resolved; false reopens it.',
    }),
  }),
  output: Comment,
  error: Schema.Union([CommentNotFound, CommentStorageFailure]),
})

export const commentsEdit = defineOperation({
  id: 'comments.edit',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Change the words of a comment you wrote: only its author may, and it then reads edited (`editedAt`). The words it had before are kept, never overwritten. An edit mentions nobody anew and never reaches the agent. Runs only when the user asked. Returns the comment.',
  input: Schema.Struct({
    thread: ThreadId,
    comment: CommentId,
    text: Text,
  }),
  output: Comment,
  error: Schema.Union([CommentNotFound, CommentNotYours, CommentStorageFailure]),
})

export const operations = [commentsList, commentsWatch, commentsAdd, commentsResolve, commentsEdit] as const
