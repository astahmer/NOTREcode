import { ContentHash } from '@notrecode/kernel/hash'
import { CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Message, messagesList, redactedArguments } from '@notrecode/threads/contracts'
import { Clock, Effect, Option, PubSub, Schema, Stream } from 'effect'
import {
  type AnchorState,
  type Comment,
  type CommentAnchor,
  CommentAnchorUnknown,
  type CommentAuthor,
  CommentLimit,
  CommentNotFound,
  CommentNotYours,
  type commentsAdd,
  type commentsEdit,
  type commentsList,
  type commentsResolve,
  type ThreadComments,
  Anchors,
  maxCommentsPerThread,
  maxExcerptLength,
} from './contracts.ts'
import type { CommentStore, StoredComment } from './store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** Messages read back, newest first, to find the one a comment is on: comments land on recent messages. */
const anchorPages = 10
const anchorPageSize = 500

/** Files read at once to work out the state of a thread's line comments. */
const fileReads = 4
/** The read a line comment goes through: a caller whose grant lacks it never reads a line through a comment either. */
const fileRead = 'fs.readText'
/** The fields of a tool call's input that say what it did, first match first: its excerpt shows that one. */
const callSubjects = ['path', 'file_path', 'command', 'pattern', 'url', 'query'] as const

const ResolvedNames = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })) })
const Access = Schema.Struct({ rights: Schema.Array(Schema.String) })
const FileText = Schema.Struct({ text: Schema.String })
/** `fs.readText`'s refusals that mean the file is not there (any more): its line comments read Outdated. */
const FileGone = Schema.Struct({ _tag: Schema.Literal('OperationFailed'), error: Schema.Struct({ _tag: Schema.Literals(['FileNotFound', 'NotAFile']) }) })
const isFileGone = Schema.is(FileGone)

const notYours = (id: string) =>
  new CommentNotYours({
    message: `comment ${id} is someone else’s: only its author changes its words`,
    hint: 'Reply in its discussion instead (`notre comments add <thread> --reply-to <comment>`).',
  })

/** Whether the comment was written by this participant: the same id on the same installation. */
const wroteIt = (comment: StoredComment, who: { readonly id: string; readonly installation: string | null }) =>
  comment.author.id === who.id && comment.author.installation === who.installation

const notFound = (id: string) =>
  new CommentNotFound({
    message: `no comment ${id} on this thread`,
    hint: '`notre comments list <thread>` names the comments of the thread.',
  })

const anchorUnknown = (thread: string, anchor: { readonly kind: CommentAnchor['kind']; readonly id: string }) => {
  switch (anchor.kind) {
    case 'message':
      return new CommentAnchorUnknown({
        message: `no message ${anchor.id} in thread ${thread}`,
        hint: 'Comment on a message the thread holds: `notre threads messages <thread>` lists them with their ids.',
      })
    case 'toolCall':
      return new CommentAnchorUnknown({
        message: `no tool call ${anchor.id} in thread ${thread}`,
        hint: 'Comment on a call the thread holds: the callId of a ToolCall part `notre threads messages <thread>` lists.',
      })
    case 'diffLine':
      return new CommentAnchorUnknown({
        message: `no line ${anchor.id} in the workspace of thread ${thread}`,
        hint: 'Comment on a line the file holds now, with its path relative to the thread’s workspace and a line from 1.',
      })
  }
}

/** Words on one line, cut to the excerpt's length. */
const oneLine = (text: string): string => {
  const flat = text.replaceAll(/\s+/gu, ' ').trim()
  return flat.length <= maxExcerptLength ? flat : `${flat.slice(0, maxExcerptLength - 1).trimEnd()}…`
}

const textOf = (message: Message): string => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join(' ')

const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json))

/** A tool call's excerpt: the tool, then what it acted on (a path, a command, a pattern), or its input in short. */
const callExcerpt = (tool: string, input: Schema.Json): string => {
  const fields = isJsonObject(input) ? input : {}
  const subject = callSubjects.map(key => fields[key]).find(value => typeof value === 'string')
  const shown = subject ?? (Object.keys(fields).length === 0 ? '' : JSON.stringify(input))
  return oneLine(`${tool} ${shown}`)
}

/** A file's lines as an editor numbers them: a final newline ends the last line, it starts no new one. */
const linesOf = (text: string): ReadonlyArray<string> => {
  const lines = text.split(/\r?\n/u)
  return lines.at(-1) === '' ? lines.slice(0, -1) : lines
}

/** What a line comment found when it read its file: the lines, the file gone, or no answer (no file tools, refused). */
type FileRead = ReadonlyArray<string> | 'gone' | 'unknown'

/** Whether a comment's anchored content is still what it was made on, given the files read for this answer. */
const stateOf = (anchor: CommentAnchor, files: ReadonlyMap<string, FileRead>): AnchorState => {
  // Messages are never edited in place (an edit forks the thread) and a recorded tool call stays as it ran.
  if (anchor.kind !== 'diffLine') return 'current'
  const at = Anchors.lineOf(anchor.id)
  const read = at === undefined ? undefined : files.get(at.path)
  if (at === undefined || read === undefined || read === 'unknown' || anchor.rev === '') return 'unknown'
  if (read === 'gone') return 'outdated'
  const line = read[at.line - 1]
  return line !== undefined && ContentHash.long(line) === anchor.rev ? 'current' : 'outdated'
}

/**
 * The comments as operations: every write tells the thread's watchers, so each open message of every page follows one
 * write. Reads and writes run as the caller: the anchored message is read through `messages.list`, so a caller who
 * cannot read the thread cannot comment on it even without the members plugin's guard.
 */
export const makeComments = (input: { readonly store: CommentStore; readonly changes: PubSub.PubSub<string> }) => {
  const { store, changes } = input

  /** The caller, with the name `participants.resolve` gives it now (a snapshot, D23); no name when nothing answers. */
  const caller = Effect.gen(function* () {
    const invocation = yield* CurrentInvocation
    const kernel = yield* Kernel
    const participant = invocation.participant
    const name = yield* kernel.invokeEncoded('participants.resolve', { ids: [participant.id] }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ResolvedNames)),
      Effect.map(answer => answer.profiles.find(profile => profile.participant === participant.id)?.name ?? null),
      Effect.orElseSucceed(() => null),
    )

    return { id: participant.id, kind: participant.kind, installation: participant.installation ?? null, name } satisfies CommentAuthor
  })

  /** The caller as a comment's author names it, without the name: what an edit is checked against. */
  const who = Effect.map(CurrentInvocation, invocation => ({
    id: invocation.participant.id,
    installation: invocation.participant.installation ?? null,
  }))

  /**
   * What the caller may do on the thread: comment (`comment`) and write in its composer (`queue`). Unknown rights (no
   * members plugin) refuse nothing.
   */
  const mayOn = (thread: string) =>
    Effect.flatMap(Kernel, kernel =>
      kernel.invokeEncoded('threads.access', { thread }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Access)),
        Effect.map(access => ({ comment: access.rights.includes('comment'), send: access.rights.includes('queue') })),
        Effect.orElseSucceed(() => ({ comment: true, send: true })),
      ),
    )

  /** What a snapshot says the caller may do: worked out once per read, or once per watch. */
  type May = { readonly comment: boolean; readonly send: boolean; readonly author: { readonly id: string; readonly installation: string | null } }
  const may = (thread: string) => Effect.map(Effect.all([mayOn(thread), who]), ([rights, author]): May => ({ ...rights, author }))

  /**
   * One workspace file of the thread, read as the caller through `fs.readText`, so no file tool is imported here. A
   * comment reads no further than its caller may read itself: `fs.readText` is in no `@guest` ceiling and the members
   * guard does not decide it, so a caller whose grant lacks it (a guest, a device) gets no answer, nor does a call scoped
   * to another thread, whose workspace `fs.readText` would read in place of this one's.
   */
  const fileOf = (thread: string, path: string): Effect.Effect<FileRead, never, Kernel> =>
    Effect.gen(function* () {
      const grant = yield* CallerGrant
      const scoped = (yield* CurrentInvocation).scope.thread
      if ((grant !== undefined && !grant.has(fileRead)) || (scoped !== undefined && scoped !== thread)) return 'unknown'
      const kernel = yield* Kernel

      return yield* kernel.invokeEncoded(fileRead, { path, thread }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(FileText)),
        Effect.map((answer): FileRead => linesOf(answer.text)),
        Effect.catch(error => Effect.succeed<FileRead>(isFileGone(error) ? 'gone' : 'unknown')),
      )
    })

  /**
   * Whether the caller reads the thread's tool calls whole (D24): without `approve` a call's arguments are markers on
   * every read path, so a tool-call comment shows the tool and the marker, never the command or path its excerpt quotes.
   * Without the members plugin nobody is redacted; an access that cannot be read redacts.
   */
  const readsCallsWhole = (thread: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const loaded = yield* kernel.operations
      if (!loaded.some(operation => operation.id === 'threads.access')) return true

      return yield* kernel.invokeEncoded('threads.access', { thread }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Access)),
        Effect.map(access => access.rights.includes('approve')),
        Effect.orElseSucceed(() => false),
      )
    })

  /** The comments as this caller may read them: a tool-call anchor's excerpt and digest withheld from a non-approver. */
  const shown = Effect.fn('comments shown')(function* (thread: string, comments: ReadonlyArray<Comment>) {
    if (!comments.some(comment => comment.anchor.kind === 'toolCall') || (yield* readsCallsWhole(thread))) return comments

    return comments.map(comment => {
      if (comment.anchor.kind !== 'toolCall') return comment
      const tool = comment.anchor.excerpt.split(' ', 1)[0] ?? ''
      return { ...comment, anchor: { ...comment.anchor, excerpt: `${tool} ${redactedArguments}`, rev: '' } }
    })
  })

  /** The comments with their anchors' state now: each file a line comment is on is read once. */
  const withStates = Effect.fn('comments anchor states')(function* (thread: string, stored: ReadonlyArray<StoredComment>) {
    const lines = stored.flatMap(comment => {
      const at = comment.anchor.kind === 'diffLine' ? Anchors.lineOf(comment.anchor.id) : undefined
      return at === undefined ? [] : [at.path]
    })
    const read = yield* Effect.forEach(new Set(lines), path => Effect.map(fileOf(thread, path), text => [path, text] as const), { concurrency: fileReads })
    const files = new Map(read)

    return yield* shown(
      thread,
      stored.map((comment): Comment => ({ ...comment, anchorState: stateOf(comment.anchor, files) })),
    )
  })

  const snapshot = (thread: string, allowed: May, keep: (comment: StoredComment) => boolean = () => true) =>
    Effect.gen(function* () {
      const stored = (yield* store.list(thread)).filter(keep)
      const comments = yield* withStates(thread, stored)
      const editable = allowed.comment ? stored.filter(comment => wroteIt(comment, allowed.author)).map(comment => comment.id) : []

      return { thread, comments, canComment: allowed.comment, editable, canSend: allowed.send } satisfies ThreadComments
    })

  /** Whether the caller may read the thread's messages: an empty thread is readable, a refused list is not. */
  const readable = (thread: string) => Effect.flatMap(Kernel, kernel => kernel.invoke(messagesList, { thread, order: 'desc', limit: 1 }).pipe(Effect.isSuccess))

  /** The newest message of the thread `matches` holds, read as the caller; a missing one or an unreadable thread is undefined. */
  const findMessage = Effect.fn('comments find message')(function* (thread: string, matches: (message: Message) => boolean) {
    const kernel = yield* Kernel
    let cursor: number | undefined
    // Pages follow each other: the next one starts at the cursor the previous one answered.
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
    for (let page = 0; page < anchorPages; page++) {
      const request: typeof messagesList.input.Type =
        cursor === undefined ? { thread, order: 'desc', limit: anchorPageSize } : { thread, order: 'desc', limit: anchorPageSize, cursor }
      const answer = yield* kernel.invoke(messagesList, request).pipe(Effect.option)
      if (Option.isNone(answer)) return undefined
      const found = answer.value.messages.find(matches)
      if (found !== undefined) return found
      if (answer.value.next === null) return undefined
      cursor = answer.value.next
    }

    return undefined
  })

  /**
   * The anchor a new discussion hangs on, read as the caller: the message or the tool call in the thread, or the line in
   * the thread's workspace as it reads now. A missing one, an unreadable thread or a refused read is the same refusal.
   */
  const anchored = Effect.fn('comments anchor')(function* (thread: string, named: { readonly kind: CommentAnchor['kind']; readonly id: string }) {
    const unknown = anchorUnknown(thread, named)
    switch (named.kind) {
      case 'message': {
        const message = yield* findMessage(thread, entry => entry.id === named.id)
        if (message === undefined) return yield* unknown
        const words = textOf(message)
        return { kind: 'message', id: message.id, excerpt: oneLine(words), rev: ContentHash.long(words) } satisfies CommentAnchor
      }
      case 'toolCall': {
        const call = (message: Message) => message.parts.find(part => part._tag === 'ToolCall' && part.callId === named.id)
        const holder = yield* findMessage(thread, message => call(message) !== undefined)
        const part = holder === undefined ? undefined : call(holder)
        if (part?._tag !== 'ToolCall') return yield* unknown
        return {
          kind: 'toolCall',
          id: part.callId,
          excerpt: callExcerpt(part.tool, part.input),
          rev: ContentHash.long(`${part.tool}\n${JSON.stringify(part.input)}`),
        } satisfies CommentAnchor
      }
      case 'diffLine': {
        const at = Anchors.lineOf(named.id)
        // The thread must be readable before its workspace is: fs.readText alone does not ask.
        const read = at === undefined || !(yield* readable(thread)) ? 'unknown' : yield* fileOf(thread, at.path)
        const line = at === undefined || typeof read === 'string' ? undefined : read[at.line - 1]
        if (at === undefined || line === undefined) return yield* unknown
        return { kind: 'diffLine', id: Anchors.lineId(at.path, at.line), excerpt: oneLine(line), rev: ContentHash.long(line) } satisfies CommentAnchor
      }
    }
  })

  const list = Effect.fn('comments list')(function* (request: typeof commentsList.input.Type) {
    const allowed = yield* may(request.thread)
    const named =
      request.message !== undefined
        ? { kind: 'message', id: request.message }
        : request.toolCall !== undefined
          ? { kind: 'toolCall', id: request.toolCall }
          : undefined
    const linePrefix = request.path === undefined ? undefined : request.line === undefined ? `${request.path}:` : Anchors.lineId(request.path, request.line)
    const keep = (comment: StoredComment) =>
      named !== undefined
        ? comment.anchor.kind === named.kind && comment.anchor.id === named.id
        : linePrefix === undefined ||
          (comment.anchor.kind === 'diffLine' && (request.line === undefined ? comment.anchor.id.startsWith(linePrefix) : comment.anchor.id === linePrefix))

    return yield* snapshot(request.thread, allowed, keep)
  })

  const add = Effect.fn('comments add')(function* (request: typeof commentsAdd.input.Type) {
    const existing = yield* store.list(request.thread)
    if (existing.length >= maxCommentsPerThread)
      return yield* new CommentLimit({
        message: `this thread already holds ${String(maxCommentsPerThread)} comments`,
        hint: 'Resolve the discussions that are done and continue in a new thread, or fork this one (`notre threads fork <thread>`).',
      })
    const named = Anchors.of(request)
    if (named === undefined)
      return yield* new CommentAnchorUnknown({
        message: 'a comment names exactly one anchor',
        hint: 'Give `message`, `toolCall`, or `path` with `line`, and only one of them.',
      })
    const parent = request.replyTo === undefined ? null : existing.find(comment => comment.id === request.replyTo)
    if (parent === undefined) return yield* notFound(request.replyTo ?? '')
    // A reply joins its discussion's first comment, on that comment's anchor: discussions are one level deep (Linear).
    const root = parent === null ? null : (existing.find(comment => comment.id === parent.parent) ?? parent)
    if (root !== null && (root.anchor.kind !== named.kind || root.anchor.id !== named.id)) return yield* notFound(request.replyTo ?? '')
    // A reply keeps its discussion's anchor as it was, so an outdated line still takes replies; the thread must still be readable.
    if (root !== null && !(yield* readable(request.thread))) return yield* anchorUnknown(request.thread, named)
    const anchor = root?.anchor ?? (yield* anchored(request.thread, named))
    const comment: StoredComment = {
      id: WallClock.randomId(),
      thread: request.thread,
      anchor,
      parent: root?.id ?? null,
      author: yield* caller,
      text: request.text.trim(),
      // Strictly after the newest comment, so two added in one millisecond keep the order they were made in.
      createdAt: Math.max(yield* Clock.currentTimeMillis, (existing.at(-1)?.createdAt ?? 0) + 1),
      editedAt: null,
      resolvedAt: null,
      resolvedBy: null,
    }
    yield* store.insert(comment)
    yield* PubSub.publish(changes, request.thread)

    // A new discussion was just read, so it is current; a reply reads its discussion's anchor now.
    const fresh: ReadonlyArray<Comment> = [{ ...comment, anchorState: 'current' }]
    const [added] = root === null ? yield* shown(request.thread, fresh) : yield* withStates(request.thread, [comment])
    const unknown: Comment = { ...comment, anchorState: 'unknown' }

    return added ?? unknown
  })

  const resolve = Effect.fn('comments resolve')(function* (request: typeof commentsResolve.input.Type) {
    const existing = yield* store.list(request.thread)
    const named = existing.find(comment => comment.id === request.comment)
    if (named === undefined) return yield* notFound(request.comment)
    const rootId = named.parent ?? named.id
    const resolved = request.resolved ? { at: yield* Clock.currentTimeMillis, by: yield* caller } : null
    yield* store.resolve({ thread: request.thread, id: rootId, resolved })
    yield* PubSub.publish(changes, request.thread)
    const after = Option.fromNullishOr((yield* store.list(request.thread)).find(comment => comment.id === rootId))
    if (Option.isNone(after)) return yield* notFound(rootId)
    const [stated] = yield* withStates(request.thread, [after.value])

    const unknown: Comment = { ...after.value, anchorState: 'unknown' }

    return stated ?? unknown
  })

  /**
   * New words for a comment its caller wrote: the earlier ones are kept (`comment_edits`), the comment reads edited and
   * keeps its place, its discussion and its anchor. The members guard has already asked for `comment` on the thread.
   */
  const edit = Effect.fn('comments edit')(function* (request: typeof commentsEdit.input.Type) {
    const existing = yield* store.list(request.thread)
    const named = existing.find(comment => comment.id === request.comment)
    if (named === undefined) return yield* notFound(request.comment)
    if (!wroteIt(named, yield* who)) return yield* notYours(request.comment)
    const text = request.text.trim()
    // Unchanged words are no edit: nothing is kept twice and the comment does not read edited.
    const at = yield* Clock.currentTimeMillis
    if (text !== named.text) {
      yield* store.edit({ thread: request.thread, id: named.id, text, at })
      yield* PubSub.publish(changes, request.thread)
    }
    const after = text === named.text ? named : { ...named, text, editedAt: at }
    const [stated] = yield* withStates(request.thread, [after])
    const unknown: Comment = { ...after, anchorState: 'unknown' }

    return stated ?? unknown
  })

  const watch = (request: { readonly thread: string }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes)
        const allowed = yield* may(request.thread)
        const first = yield* snapshot(request.thread, allowed)

        return Stream.concat(
          Stream.make(first),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter(thread => thread === request.thread),
            Stream.mapEffect(() => snapshot(request.thread, allowed)),
          ),
        )
      }),
    )

  return { list, add, resolve, edit, watch }
}
