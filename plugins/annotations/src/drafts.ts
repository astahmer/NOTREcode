import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { type MessagePart, messagesSend, type Quote, quotePartKind, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { QuoteFiles } from '@notrecode/threads/contracts/quote-files'
import { type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { Clock, Effect, Schema, Semaphore, Stream } from 'effect'
import {
  type Annotation,
  type AnnotationDrafts,
  type AnnotationListing,
  type AnnotationEvent,
  AnnotationLimit,
  AnnotationNotFound,
  type annotationsAdd,
  type annotationsDiscuss,
  AnnotationSendFailed,
  type AnnotationStorageFailure,
  AnnotationThreadUnknown,
  type annotationsRemove,
  type annotationsReveal,
  type annotationsSend,
  type annotationsUpdate,
  maxDrafts,
} from './contracts.ts'
import type { DraftOwner, DraftStore } from './store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * What changed for one owner, on the event bus so a CLI or an agent writing in another process reaches an open card. Only
 * the owner and the draft's id travel: the watcher reads the drafts from the store, so no quote or comment lands in the
 * shared bus table.
 */
const DraftChange = Schema.Union([
  Schema.TaggedStruct('Drafts', { thread: Schema.String, participant: Schema.String }),
  Schema.TaggedStruct('Reveal', { thread: Schema.String, participant: Schema.String, id: Schema.String, at: Schema.Number }),
])
const changesTopic = EventTopic.make({ name: 'annotations.changes', schema: DraftChange })

const sameOwner = (left: DraftOwner, right: DraftOwner) => left.thread === right.thread && left.participant === right.participant

/** A draft as the quote part a message carries: a file's path and lines only when it has them. */
const quoteOf = (annotation: Annotation): Quote => {
  if (annotation.path === '') return { text: annotation.text, comment: annotation.comment, messageId: annotation.messageId }
  const file = {
    text: annotation.text,
    comment: annotation.comment,
    messageId: annotation.messageId,
    path: annotation.path,
    startLine: annotation.startLine,
    endLine: annotation.endLine,
  }
  return annotation.side === 'old' ? { ...file, side: 'old' } : file
}

/** Whether a quote is the one `annotation` writes: the same passage, place and comment. */
const carries = (quote: Quote, annotation: Annotation) =>
  (quote.fileUris?.length ?? 0) === (annotation.attachments?.length ?? 0) &&
  (annotation.attachments ?? []).every((file, index) => quote.fileUris?.[index] === file.uri) &&
  quote.text === annotation.text &&
  quote.comment === annotation.comment &&
  quote.messageId === annotation.messageId &&
  (quote.path ?? '') === annotation.path &&
  (quote.startLine ?? 0) === annotation.startLine

/** A new thread's title: the file the comments are on, or how many files. */
const titleFor = (drafts: ReadonlyArray<Annotation>) => {
  const files = [...new Set(drafts.map(draft => draft.path).filter(path => path !== ''))]
  if (files.length === 0) return 'Annotations'
  return files.length === 1 ? `Comments on ${files[0] ?? ''}` : `Comments on ${String(files.length)} files`
}

/** The caller's drafts of `thread`: drafts are one person's, never shared with another participant of the thread. */
const ownerOf = (thread: string) => Effect.map(Effect.service(CurrentInvocation), invocation => ({ thread, participant: invocation.participant.id }))

const Access = Schema.Struct({ rights: Schema.Array(Schema.String) })

/** Whether the caller holds `queue` on the thread, so may send its drafts: unknown rights (no members plugin) refuse nothing. */
const mayQueue = (thread: string) =>
  Effect.flatMap(Kernel, kernel =>
    kernel.invokeEncoded('threads.access', { thread }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Access)),
      Effect.map(access => access.rights.includes('queue')),
      Effect.orElseSucceed(() => true),
    ),
  )

/** Whether a plugin answering `id` is loaded: an optional plugin is reached by id, never imported. */
const loaded = (id: string) => Effect.flatMap(Kernel, kernel => isLoaded(kernel, id))

/** Where the people's discussions live (multiplayer M7, M13). */
const commentsAdd = 'comments.add'

/** The quoted words as a Markdown quote, one `> ` per line. */
const quoted = (text: string) =>
  text
    .split('\n')
    .map(line => `> ${line}`)
    .join('\n')

/** The `comments.add` input a draft becomes: a line (`path`, `line`) or a message, and the words. */
type CommentsAddInput = {
  readonly thread: string
  readonly text: string
  readonly path?: string
  readonly line?: number
  readonly message?: string
}

/**
 * What `comments.add` gets for one draft, or undefined when it has no anchor a discussion can hang on: a line of the
 * thread's change as the file reads now (`path:line`, the draft's first line, where the Review panel draws it), or the
 * message its passage was selected in. A removed line (`old`) is in no file any more, and a passage outside a message
 * has nothing to hang on: both stay drafts.
 */
const discussionOf = (thread: string, draft: Annotation): CommentsAddInput | undefined => {
  if (draft.path !== '') {
    if (draft.side === 'old') return undefined
    const lines = draft.endLine > draft.startLine ? `Lines ${String(draft.startLine)}–${String(draft.endLine)}: ` : ''
    // The anchor quotes the line itself; a range names the lines it covers.
    const text = draft.comment === '' ? quoted(draft.text) : draft.comment
    return { thread, path: draft.path, line: draft.startLine, text: `${lines}${text}` }
  }
  if (draft.messageId === '') return undefined
  const said = draft.comment === '' ? '' : `\n\n${draft.comment}`
  // The passage goes whole, whatever its size (owner, 2026-12-24).
  return { thread, message: draft.messageId, text: `${quoted(draft.text)}${said}` }
}

/** The id of the draft a caller made under its own key. */
const keyedId = (owner: DraftOwner, key: string) => `${owner.participant}:${owner.thread}:${key}`

const notFound = (id: string) =>
  new AnnotationNotFound({
    message: `no draft annotation ${id} on this thread`,
    hint: 'It was sent or deleted already; `notre annotations list <thread>` names the drafts that are left.',
  })

/**
 * The drafts as operations: every write answers the owner's drafts and tells the owner's watchers, so the composer's
 * chip, the list and the marks in the timeline of every tab follow one write.
 */
export const makeDrafts = (input: { readonly store: DraftStore; readonly bus: EventBusShape }) => {
  const { store, bus } = input

  const answer = (owner: DraftOwner) =>
    Effect.gen(function* () {
      const annotations = yield* store.list(owner)
      yield* bus.publish(changesTopic, { _tag: 'Drafts', ...owner })

      return { threadId: owner.thread, annotations } satisfies AnnotationDrafts
    })

  const find = (owner: DraftOwner, id: string) =>
    Effect.flatMap(store.list(owner), annotations => {
      const found = annotations.find(annotation => annotation.id === id)
      return found === undefined ? Effect.fail(notFound(id)) : Effect.succeed(found)
    })

  const list = Effect.fn('annotations list')(function* (request: { readonly threadId: string }) {
    const owner = yield* ownerOf(request.threadId)

    const canSend = yield* mayQueue(request.threadId)
    const canDiscuss = !canSend && (yield* loaded(commentsAdd))

    return { threadId: owner.thread, annotations: yield* store.list(owner), canSend, canDiscuss } satisfies AnnotationListing
  })

  const add = Effect.fn('annotations add')(function* (request: typeof annotationsAdd.input.Type) {
    const owner = yield* ownerOf(request.threadId)
    const kernel = yield* Kernel
    yield* kernel.invoke(threadsGet, { thread: request.threadId }).pipe(
      Effect.mapError(
        () =>
          new AnnotationThreadUnknown({
            message: `no thread ${request.threadId} to annotate`,
            hint: 'Check the id: `notre threads list` prints the threads this installation holds.',
          }),
      ),
    )
    const drafts = yield* store.list(owner)
    // A key names the draft it made in this thread: the same key again is the same request, answered without a second draft.
    const id = request.idempotencyKey === undefined ? WallClock.randomId() : keyedId(owner, request.idempotencyKey)
    if (drafts.some(draft => draft.id === id)) return yield* answer(owner)
    if (drafts.length >= maxDrafts)
      return yield* new AnnotationLimit({
        message: `this thread already holds ${String(maxDrafts)} draft annotations`,
        hint: 'Send the message that carries them, or delete some with `notre annotations remove <thread> --id <id> --confirm`.',
      })
    // Strictly after the newest draft, so two added in one millisecond keep the order they were made in.
    const createdAt = Math.max(yield* Clock.currentTimeMillis, (drafts.at(-1)?.createdAt ?? 0) + 1)
    yield* store.insert({
      ...owner,
      id,
      text: request.text.trim(),
      comment: (request.comment ?? '').trim(),
      attachments: request.attachments,
      messageId: request.messageId ?? '',
      path: request.path ?? '',
      startLine: request.path === undefined ? 0 : (request.startLine ?? 1),
      endLine: request.path === undefined ? 0 : Math.max(request.startLine ?? 1, request.endLine ?? request.startLine ?? 1),
      side: request.path === undefined ? 'new' : (request.side ?? 'new'),
      revision: request.path === undefined ? '' : (request.revision ?? ''),
      createdAt,
    })
    return yield* answer(owner)
  })

  const update = Effect.fn('annotations update')(function* (request: typeof annotationsUpdate.input.Type) {
    const owner = yield* ownerOf(request.threadId)
    yield* find(owner, request.id)
    yield* store.updateComment(owner, { ...request, comment: request.comment.trim() })
    return yield* answer(owner)
  })

  const remove = Effect.fn('annotations remove')(function* (request: typeof annotationsRemove.input.Type) {
    const owner = yield* ownerOf(request.threadId)
    if (request.id === undefined && request.idempotencyKey !== undefined) {
      const id = keyedId(owner, request.idempotencyKey)
      // Refused first, deleted second: an add that lands between the two is deleted, one that lands later is refused.
      yield* store.refuse(id)
      yield* store.remove(owner, [id])
      return yield* answer(owner)
    }
    const ids = request.id === undefined ? (yield* store.list(owner)).map(annotation => annotation.id) : [(yield* find(owner, request.id)).id]
    yield* store.remove(owner, ids)
    return yield* answer(owner)
  })

  const reveal = Effect.fn('annotations reveal')(function* (request: typeof annotationsReveal.input.Type) {
    const owner = yield* ownerOf(request.threadId)
    const annotation = yield* find(owner, request.id)
    yield* bus.publish(changesTopic, { _tag: 'Reveal', ...owner, id: annotation.id, at: yield* Clock.currentTimeMillis })

    return annotation
  })

  const watch = (request: { readonly threadId: string }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const owner = yield* ownerOf(request.threadId)
        const deliveries = yield* bus.subscribe(changesTopic)
        const drafts = Effect.map(store.list(owner), (annotations): AnnotationEvent => ({ _tag: 'Drafts', annotations }))
        const first = yield* drafts

        return Stream.concat(
          Stream.make(first),
          deliveries.pipe(
            // A `Lagged` may have dropped this owner's change: the drafts read again are the truth either way.
            Stream.filter(delivery => delivery._tag === 'Lagged' || sameOwner(delivery.value, owner)),
            Stream.mapEffect((delivery): Effect.Effect<ReadonlyArray<AnnotationEvent>, AnnotationStorageFailure> => {
              if (delivery._tag === 'Lagged' || delivery.value._tag === 'Drafts') return Effect.map(drafts, event => [event])
              const change = delivery.value
              // A draft sent or deleted before the reveal arrived has nothing left to reveal.
              return Effect.map(store.list(owner), annotations =>
                annotations
                  .filter(annotation => annotation.id === change.id)
                  .map((annotation): AnnotationEvent => ({ _tag: 'Reveal', annotation, at: change.at })),
              )
            }),
            Stream.flattenIterable,
          ),
        )
      }),
    )

  /**
   * The parts a message the caller sends to `thread` gains: one quote per draft it lists and does not carry already (a
   * queued message took its drafts with it), in order. Only a listed draft rides: a send from anywhere but the person's
   * composer (an agent's `notre ops run messages.send` under the owner's identity) lists none and takes none. The drafts
   * stay until the message is written (`sent`), so a send that fails keeps them.
   */
  const quotesFor = Effect.fn('annotations attach')(function* (thread: string, listed: ReadonlyArray<string>, carried: ReadonlyArray<Quote> = []) {
    if (listed.length === 0) return []
    const owner = yield* ownerOf(thread)
    const wanted = new Set(listed)
    const left = [...carried]
    const annotations = (yield* store.list(owner)).filter(annotation => {
      if (!wanted.has(annotation.id)) return false
      const at = left.findIndex(quote => carries(quote, annotation))
      if (at < 0) return true
      left.splice(at, 1)
      return false
    })

    return annotations.flatMap((annotation): MessagePart[] => [
      {
        _tag: 'Extension',
        kind: quotePartKind,
        data: { ...quoteOf(annotation), ...(annotation.attachments ? { fileUris: annotation.attachments.map(file => file.uri) } : {}) },
      },
      ...(annotation.attachments ?? []),
    ])
  })

  /**
   * Quotes a message took with it come back as drafts: a queued message taken out of the queue (Remove, or Edit back
   * into the composer) gives its annotations back to the composer it took them from.
   */
  const restore = Effect.fn('annotations restore')(function* (thread: string, parts: ReadonlyArray<MessagePart>) {
    const { drafts } = QuoteFiles.split(parts)
    if (drafts.length === 0) return 0
    let restored = 0
    yield* Effect.gen(function* () {
      const owner = yield* ownerOf(thread)
      let createdAt = Math.max(yield* Clock.currentTimeMillis, ((yield* store.list(owner)).at(-1)?.createdAt ?? 0) + 1)
      for (const { quote, files } of drafts) {
        yield* store.insert({
          attachments: files.filter(part => part._tag === 'AttachmentRef'),
          ...owner,
          id: WallClock.randomId(),
          text: quote.text,
          comment: quote.comment,
          messageId: quote.messageId,
          path: quote.path ?? '',
          startLine: quote.startLine ?? 0,
          endLine: quote.endLine ?? 0,
          side: quote.side ?? 'new',
          revision: '',
          createdAt: createdAt++,
        })
        restored++
      }
      yield* answer(owner)
    }).pipe(Effect.catchCause(cause => Effect.logWarning('Could not restore all queued annotations', cause)))

    return restored
  })

  /**
   * The message was written with `delivered` quotes: the drafts they came from are delivered (each quote settles one
   * draft of the same passage and comment), and a draft added meanwhile stays for the next message.
   */
  const sent = Effect.fn('annotations sent')(function* (thread: string, delivered: ReadonlyArray<Quote>) {
    if (delivered.length === 0) return
    const owner = yield* ownerOf(thread)
    const left = [...delivered]
    const settled = (yield* store.list(owner)).filter((annotation: Annotation) => {
      const at = left.findIndex(quote => carries(quote, annotation))
      if (at < 0) return false
      left.splice(at, 1)
      return true
    })
    yield* store.remove(
      owner,
      settled.map(annotation => annotation.id),
    )
    yield* answer(owner)
  })

  /** The caller's threads holding the drafts `ids` names: a steer names its run, so its drafts say which thread they wait on. */
  const holding = (ids: ReadonlyArray<string>) =>
    Effect.flatMap(Effect.service(CurrentInvocation), invocation => store.threadsOf(invocation.participant.id, ids))

  /** `quotesFor` for a message that names no thread. */
  const quotesOf = Effect.fn('annotations attach to a steer')(function* (listed: ReadonlyArray<string>, carried: ReadonlyArray<Quote>) {
    const threads = yield* holding(listed)

    return (yield* Effect.forEach(threads, thread => quotesFor(thread, listed, carried))).flat()
  })

  /** The steering message was stored, here or on the server that runs the turn: the drafts it listed are delivered. */
  const delivered = Effect.fn('annotations delivered')(function* (listed: ReadonlyArray<string>) {
    const invocation = yield* CurrentInvocation
    yield* Effect.forEach(
      yield* holding(listed),
      thread => {
        const owner = { thread, participant: invocation.participant.id }
        return Effect.andThen(store.remove(owner, listed), answer(owner))
      },
      { discard: true },
    )
  })

  const unknownThread = (thread: string) =>
    new AnnotationThreadUnknown({
      message: `no thread ${thread} to send the annotations to`,
      hint: 'Check the id: `notre threads list` prints the threads this installation holds, or send with `--to new`.',
    })

  /**
   * One message carrying every draft: moved first to the thread it goes to (a new one in the same folder for `new`), then
   * posted there, where `messages.send`'s `prepare` attaches them as quotes; the agent's turn starts when its loop is
   * installed. A failed post leaves the drafts on the thread they moved to, where its composer shows them.
   */
  const send = Effect.fn('annotations send')(function* (request: typeof annotationsSend.input.Type) {
    const owner = yield* ownerOf(request.threadId)
    const drafts = yield* store.list(owner)
    if (drafts.length === 0)
      return yield* new AnnotationNotFound({
        message: 'no draft annotations on this thread to send',
        hint: 'Comment on lines in the Files panel or select a passage of the thread first; `notre annotations list <thread>` names the drafts.',
      })
    const kernel = yield* Kernel
    const source = yield* kernel.invoke(threadsGet, { thread: request.threadId }).pipe(Effect.mapError(() => unknownThread(request.threadId)))
    const to = request.to ?? source.id
    const target =
      to === 'new'
        ? yield* kernel
            .invoke(threadsCreate, source.project === null ? { title: titleFor(drafts) } : { title: titleFor(drafts), project: source.project })
            .pipe(
              Effect.mapError(
                error =>
                  new AnnotationSendFailed({ message: `the new thread could not be created: ${error.message}`, hint: 'Retry, or send to an existing thread.' }),
              ),
            )
        : yield* kernel.invoke(threadsGet, { thread: to }).pipe(Effect.mapError(() => unknownThread(to)))
    if (target.id !== source.id) {
      yield* store.move(owner, target.id)
      yield* answer(owner)
    }
    const message = yield* kernel
      .invoke(messagesSend, {
        thread: target.id,
        annotations: drafts.map(draft => draft.id),
        parts: request.text === undefined || request.text.trim() === '' ? [] : [{ _tag: 'Text', text: request.text.trim() }],
      })
      .pipe(
        Effect.mapError(
          error =>
            new AnnotationSendFailed({
              message: `the annotations could not be sent: ${error.message}`,
              hint: 'They wait as drafts on the thread they were sent to; send that thread’s next message to deliver them.',
            }),
        ),
      )
    // The composer's Send is a post plus a turn; without an agent loop the message waits for whoever runs one.
    yield* kernel.invokeEncoded('agent.run', { threadId: target.id }).pipe(Effect.ignore)

    return { threadId: target.id, messageId: message.id }
  })

  /**
   * The drafts as people's discussions (multiplayer M15): each one, in order, is a `comments.add` as the caller, so the
   * members guard decides it as `comment` and a file line is read with the caller's own rights. Nothing reaches the
   * thread's messages, which are what the agent reads. A draft that cannot be anchored or posted stays, for the person to
   * delete or for someone who may send it to the agent. One discuss runs at a time: two presses at once (a double click,
   * the card and the Files bar in two tabs) would each read the same drafts and post every discussion twice.
   */
  const discussing = Semaphore.makeUnsafe(1)
  const discuss = Effect.fn('annotations discuss')(function* (request: typeof annotationsDiscuss.input.Type) {
    const owner = yield* ownerOf(request.threadId)
    const drafts = yield* store.list(owner)
    if (drafts.length === 0)
      return yield* new AnnotationNotFound({
        message: 'no draft annotations on this thread to send',
        hint: 'Comment on lines in the Files panel or select a passage of the thread first; `notre annotations list <thread>` names the drafts.',
      })
    if (!(yield* loaded(commentsAdd)))
      return yield* new AnnotationSendFailed({
        message: 'no comments plugin is loaded to hold the discussions',
        hint: 'Enable the comments plugin, or ask someone who may send to the agent to send them.',
      })
    const kernel = yield* Kernel
    const posted: Array<string> = []
    // In the drafts' order, so the discussions read oldest first as they were written.
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
    for (const draft of drafts) {
      // A text-only discussion cannot carry files. Leave the complete draft for its author.
      if (draft.attachments?.length) continue
      const discussion = discussionOf(owner.thread, draft)
      if (discussion === undefined) continue
      const added = yield* kernel.invokeEncoded(commentsAdd, discussion).pipe(
        Effect.as(true),
        Effect.catch(error => Effect.as(Effect.logWarning('a draft annotation stayed: its discussion could not be added', error), false)),
      )
      if (added) posted.push(draft.id)
    }
    yield* store.remove(owner, posted)
    const left = yield* answer(owner)

    return { ...left, posted: posted.length }
  }, discussing.withPermit)

  return { list, add, update, remove, reveal, send, discuss, watch, quotesFor, quotesOf, sent, delivered, restore }
}
