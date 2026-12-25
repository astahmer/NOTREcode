import { KernelClient } from '@notrecode/web-plugin/client'
import { DraftAnnotations, draftAnnotations, type DraftAnnotationsState, type LocalDraft, type NewLocalDraft } from '@notrecode/web-plugin/draft-annotations'
import { describeError } from '@notrecode/web-plugin/errors'
import { Cause, Deferred, Duration, Effect, Fiber, Predicate, Queue, Schema, Stream } from 'effect'
import { Annotation, AnnotationEvent, annotationsAdd, annotationsRemove, annotationsUpdate, annotationsWatch } from '../contracts.ts'
import { stepDraft } from './draft-machine.ts'
import { type Heir, KeptDrafts } from './kept-drafts.ts'

/**
 * A thread's drafts as its views draw them: what the server lists, plus what was written on this page and is not listed
 * yet, minus what a message is taking (`draftAnnotations`). The timeline layer, the composer's chip and the panel read
 * the same list from here, so none of them shows a draft another one has let go.
 */

/** A draft as a view draws it. Without a `state` the server holds it. */
export const ShownAnnotation = Schema.Struct({
  ...Annotation.fields,
  state: Schema.optionalKey(Schema.Literals(['saving', 'failed'])),
  /** Why it was not saved, beside `state: 'failed'`. */
  error: Schema.optionalKey(Schema.String),
})
export type ShownAnnotation = typeof ShownAnnotation.Type

export const ShownEvent = Schema.Union([
  Schema.TaggedStruct('Drafts', { annotations: Schema.Array(ShownAnnotation) }),
  Schema.TaggedStruct('Reveal', { annotation: Annotation, at: Schema.Number }),
])
export type ShownEvent = typeof ShownEvent.Type

/** A view's own feed: the drafts, or why the server's could not be read (`refused`: asking again cannot help). */
export type DraftsFeed =
  | { readonly _tag: 'Event'; readonly event: ShownEvent }
  | { readonly _tag: 'Unread'; readonly message: string; readonly refused: boolean }

const stateOf = (draft: LocalDraft): Pick<ShownAnnotation, 'state' | 'error'> => ({
  ...(draft.state === 'saving' || draft.state === 'failed' ? { state: draft.state } : {}),
  ...(draft.error === '' ? {} : { error: draft.error }),
})

const shown = (threadId: string, listed: ReadonlyArray<Annotation>, state: DraftAnnotationsState): ReadonlyArray<ShownAnnotation> => {
  const local = new Map(state.local.map(draft => [draft.key, draft]))
  const deleted = (draft: LocalDraft | undefined) => draft?.state === 'removing' || draft?.state === 'gone'
  const visible = listed.flatMap((annotation): ReadonlyArray<ShownAnnotation> => {
    const draft = local.get(DraftAnnotations.keyOf(annotation.id))
    if (DraftAnnotations.isTaken(state, annotation.id) || deleted(draft)) return []
    return [draft === undefined ? annotation : { ...annotation, comment: draft.comment, ...stateOf(draft) }]
  })
  const mine = state.local.filter(
    draft =>
      draft.threadId === threadId &&
      !draft.listed &&
      !deleted(draft) &&
      !state.taken.has(draft.key) &&
      !listed.some(annotation => DraftAnnotations.same(annotation.id, draft.key)),
  )
  const last = listed.at(-1)?.index ?? 0
  return [
    ...visible,
    ...mine.map((draft, at): ShownAnnotation => ({
      id: DraftAnnotations.idOf(state, draft),
      index: last + at + 1,
      text: draft.text,
      comment: draft.comment,
      messageId: draft.messageId,
      path: '',
      startLine: 0,
      endLine: 0,
      side: 'new',
      revision: '',
      lineHash: '',
      createdAt: 0,
      ...stateOf(draft),
    })),
  ]
}

/**
 * A policy refused this person the drafts (a viewer, a guest), or this server does not serve them. A connection at its
 * in-flight limit or a session being renewed is refused under the transport's other names, and passes.
 */
const refused = (error: unknown): boolean =>
  Predicate.isTagged(error, 'OperationDenied') && Predicate.hasProperty(error, 'by') && !String(error.by).startsWith('transport/')

const firstRetry = Duration.millis(500)
const lastRetry = Duration.seconds(15)

type Unread = Extract<DraftsFeed, { readonly _tag: 'Unread' }>

/** The server's drafts for as long as it is read: a feed that failed is asked for again, slower each time. */
const served = (client: KernelClient['Service'], threadId: string, wait: Duration.Duration = firstRetry): Stream.Stream<AnnotationEvent | Unread> =>
  Stream.suspend(() => {
    // An answer means the feed works again: the next failure starts from the short wait.
    let next = wait
    return client.stream(annotationsWatch, { threadId }).pipe(
      Stream.tap(() =>
        Effect.sync(() => {
          next = firstRetry
        }),
      ),
      Stream.catchCause(cause => {
        const error = Cause.squash(cause)
        const denied = refused(error)
        const unread = Stream.make({ _tag: 'Unread' as const, message: `The annotations could not be read (${describeError(error)}).`, refused: denied })
        if (denied) return unread
        const again = Stream.unwrap(
          Effect.as(
            Effect.sleep(next),
            Stream.suspend(() => served(client, threadId, Duration.min(Duration.times(next, 2), lastRetry))),
          ),
        )
        return Stream.concat(unread, again)
      }),
    )
  })

/** The server answered that it does not hold the draft: deleted elsewhere, or taken by a message. */
const missing = (error: unknown) => Predicate.isTagged(error, 'AnnotationNotFound')

/** The words written last had no annotation left to go to. */
export class AnnotationGone extends Schema.TaggedError<AnnotationGone>()('AnnotationGone', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const goneElsewhere = () =>
  new AnnotationGone({
    message: 'This annotation was already sent or deleted, so your last change was not saved',
    hint: 'select the passage again to write a new one',
  })

/** The one feed of a thread's drafts on this page, for as long as a view reads it. */
interface ThreadFeed {
  readonly views: Set<Queue.Enqueue<AnnotationEvent | Unread>>
  /** Why the server's drafts cannot be read now: a view that opens later is told too. */
  unread: Unread | null
  reading: Fiber.Fiber<void> | null
}

/** What one page is doing with drafts, beside what it shows. */
interface PageWork {
  /** What is being sent, by draft: one sender each, so two writes of one draft never land in the wrong order. */
  readonly sending: Map<string, Deferred.Deferred<void, unknown>>
  /** Each thread's drafts as the server listed them last, while a view reads them. */
  readonly listed: Map<string, ReadonlyArray<Annotation>>
  readonly feeds: Map<string, ThreadFeed>
  /** Whether this page looks after the drafts that ended pages left. */
  resuming: boolean
}

const works = new WeakMap<DraftAnnotations, PageWork>()

const workOf = (drafts: DraftAnnotations): PageWork => {
  const work = works.get(drafts) ?? { sending: new Map(), listed: new Map(), feeds: new Map(), resuming: false }
  works.set(drafts, work)
  return work
}

/**
 * Runs `step` until it has nothing left to send (`null`), unless that already runs, and waits for the end. It belongs to
 * the page, not to the view that asked: a panel closed or a thread switched half-way does not stop a save.
 */
const once = (drafts: DraftAnnotations, name: string, step: () => Effect.Effect<void, unknown> | null): Effect.Effect<void, unknown> =>
  Effect.suspend(() => {
    const { sending } = workOf(drafts)
    const already = sending.get(name)
    if (already !== undefined) return Deferred.await(already)
    const ended = Deferred.makeUnsafe<void, unknown>()
    sending.set(name, ended)
    const run: Effect.Effect<void, unknown> = Effect.suspend(() => {
      const next = step()
      // Let go in the step that found nothing left: a change made right after starts its own sender.
      if (next === null) sending.delete(name)
      return next === null ? Effect.void : Effect.andThen(next, run)
    })
    const page = run.pipe(
      Effect.tapCause(() => Effect.sync(() => sending.delete(name))),
      Effect.exit,
      Effect.flatMap(exit => Deferred.done(ended, exit)),
    )
    return Effect.andThen(Effect.forkDetach(page, { startImmediately: true }), Deferred.await(ended))
  })

/** Moves a draft on, from wherever it is when the event arrives. */
const step = (drafts: DraftAnnotations, key: string, event: Parameters<typeof stepDraft>[1]) =>
  Effect.suspend(() => {
    const draft = drafts.find(key)
    const next = draft === undefined ? undefined : stepDraft(draft, event)
    return next === undefined || next === draft ? Effect.void : drafts.put(next)
  })

/** Sends a draft's words until the server holds the last ones. Why it could not stays on the draft, with Retry. */
const sendWords = (client: KernelClient['Service'], drafts: DraftAnnotations, key: string) =>
  once(drafts, key, () => {
    const draft = drafts.find(key)
    if (draft === undefined || draft.state !== 'saving') return null
    const { threadId, text, comment, messageId, serverId } = draft
    const lost = Effect.suspend(() => {
      // Deleted here meanwhile: that is what the person wanted, and nothing to tell.
      const wanted = drafts.find(key)?.state === 'saving'
      return Effect.andThen(step(drafts, key, { type: 'missing' }), wanted ? Effect.fail(goneElsewhere()) : Effect.void)
    })
    // An add and an update fail differently; both failures are told the same way below.
    const written: Effect.Effect<Parameters<typeof stepDraft>[1] | null, unknown> =
      serverId === null
        ? // The first key again on every try: an add whose answer was lost is not made twice.
          client.invoke(annotationsAdd, { threadId, text, comment, messageId, idempotencyKey: key }).pipe(
            Effect.map(answer => answer.annotations.find(annotation => DraftAnnotations.same(annotation.id, key))),
            Effect.map(held => (held === undefined ? null : ({ type: 'added', id: held.id, comment: held.comment } as const))),
          )
        : client.invoke(annotationsUpdate, { threadId, id: serverId, comment }).pipe(Effect.as({ type: 'updated', comment } as const))
    return written.pipe(
      Effect.catchCause(cause => {
        const error = Cause.squash(cause)
        return Effect.succeed(missing(error) ? null : ({ type: 'refused', error: describeError(error) } as const))
      }),
      Effect.flatMap(event => (event === null ? lost : step(drafts, key, event))),
    )
  })

/** Deletes a draft on the server, again until it answers: here it is gone already. */
const sendDelete = (client: KernelClient['Service'], drafts: DraftAnnotations, key: string) =>
  Effect.suspend(() => {
    let wait = firstRetry
    return once(drafts, `delete:${key}`, () => {
      const draft = drafts.find(key)
      if (draft === undefined || draft.state !== 'removing') return null
      const { threadId, serverId } = draft
      // One written here goes by its key: the server then also refuses an add of it that arrives later.
      const which = draft.listed && serverId !== null ? { id: serverId } : { idempotencyKey: key }
      return client.invoke(annotationsRemove, { threadId, ...which, confirm: true }).pipe(
        Effect.andThen(step(drafts, key, { type: 'missing' })),
        Effect.catchCause((cause): Effect.Effect<void, unknown> => {
          const error = Cause.squash(cause)
          if (missing(error)) return step(drafts, key, { type: 'missing' })
          if (refused(error)) return Effect.andThen(drafts.forget(key), Effect.fail(error))
          const pause = Effect.sleep(wait)
          wait = Duration.min(Duration.times(wait, 2), lastRetry)
          return pause
        }),
      )
    })
  })

/** The page's copy of a draft, made from the server's list when this page has not changed it before; undefined when neither has it. */
const copyOf = (drafts: DraftAnnotations, threadId: string, id: string): LocalDraft | undefined => {
  const listed = workOf(drafts)
    .listed.get(threadId)
    ?.find(annotation => DraftAnnotations.same(annotation.id, id))
  if (listed === undefined) return drafts.find(id)
  const { text, comment, messageId } = listed
  const copy = { key: DraftAnnotations.keyOf(id), threadId, text, comment, messageId, serverId: listed.id }
  return drafts.find(id) ?? { ...copy, state: 'kept', error: '', listed: true, edited: false }
}

/** Keeps this page's unfinished drafts on the device, and finishes the ones a reloaded or closed page left, on any thread. */
const resume = (client: KernelClient['Service'], drafts: DraftAnnotations) =>
  Effect.suspend(() => {
    const work = workOf(drafts)
    if (work.resuming) return Effect.void
    work.resuming = true
    const kept = new KeptDrafts(client.participant.id)
    drafts.recorder = kept.record
    // Changed on this page too and not saved yet: this page's words are the ones being sent.
    const unless = (draft: LocalDraft, then: Effect.Effect<void>) =>
      Effect.suspend(() => (['saving', 'failed', 'removing', 'gone'].includes(drafts.find(draft.key)?.state ?? '') ? Effect.void : then))
    const heir: Heir<never> = {
      finish: draft => {
        const send = draft.state === 'removing' ? sendDelete(client, drafts, draft.key) : sendWords(client, drafts, draft.key)
        return unless(draft, Effect.andThen(drafts.put(draft), Effect.asVoid(Effect.forkDetach(Effect.ignore(send), { startImmediately: true }))))
      },
      offer: draft => unless(draft, drafts.put(draft)),
      withdraw: draft => Effect.suspend(() => (drafts.find(draft.key) === draft ? drafts.forget(draft.key) : Effect.void)),
    }
    // The page's, not the view's: it goes on after the thread is left.
    return Effect.forkDetach(kept.takeOver(heir), { startImmediately: true })
  })

/**
 * What the server says about a thread's drafts, read once for every view of the page. Each view reading its own had the
 * list at its own moment: the first to hear of a saved draft let go of the page's copy, and the others drew their older
 * list without it until theirs arrived, so the chip left and came back and the conversation jumped.
 */
const shared = (client: KernelClient['Service'], drafts: DraftAnnotations, threadId: string): Stream.Stream<AnnotationEvent | Unread> =>
  Stream.callback(queue => {
    const work = workOf(drafts)
    const join = Effect.suspend(() => {
      const running = work.feeds.get(threadId)
      if (running !== undefined) {
        running.views.add(queue)
        if (running.unread !== null) Queue.offerUnsafe(queue, running.unread)
        return Effect.succeed(running)
      }
      const views: ThreadFeed['views'] = new Set([queue])
      const tell = (event: AnnotationEvent | Unread) =>
        Effect.sync(() => {
          for (const view of views) Queue.offerUnsafe(view, event)
        })
      const read = served(client, threadId).pipe(
        Stream.runForEach(event => {
          feed.unread = event._tag === 'Unread' ? event : null
          if (event._tag !== 'Drafts') return tell(event)
          work.listed.set(threadId, event.annotations)
          return Effect.andThen(drafts.seen(threadId, event.annotations), tell(event))
        }),
      )
      const feed: ThreadFeed = { views, unread: null, reading: null }
      work.feeds.set(threadId, feed)
      // The page's, not the first view's: it goes on for the others when that one closes.
      return Effect.map(Effect.forkDetach(read, { startImmediately: true }), fiber => {
        feed.reading = fiber
        return feed
      })
    })
    const leave = (feed: ThreadFeed) =>
      Effect.suspend(() => {
        feed.views.delete(queue)
        if (feed.views.size > 0) return Effect.void
        work.feeds.delete(threadId)
        work.listed.delete(threadId)
        return feed.reading === null ? Effect.void : Fiber.interrupt(feed.reading)
      })
    return Effect.acquireRelease(join, leave)
  })

/** What the layer, the chip and the panel do with a thread's drafts. */
export class LocalDrafts {
  /** A thread's drafts as every view of this page shows them, then each change, the server's or this page's. */
  static readonly follow = (client: KernelClient['Service'], threadId: string, drafts: DraftAnnotations = draftAnnotations): Stream.Stream<DraftsFeed> =>
    Stream.suspend(() => {
      const work = workOf(drafts)
      const draw = (state: DraftAnnotationsState): ReadonlyArray<DraftsFeed> => {
        const listed = work.listed.get(threadId)
        const annotations = shown(threadId, listed ?? [], state)
        // Before the server's first answer, no drafts is not known yet: only one written here is worth showing.
        return listed === undefined && annotations.length === 0 ? [] : [{ _tag: 'Event', event: { _tag: 'Drafts', annotations } }]
      }
      const server = shared(client, drafts, threadId).pipe(
        Stream.flatMap((event): Stream.Stream<DraftsFeed> => {
          if (event._tag === 'Unread') return Stream.make(event)
          if (event._tag === 'Reveal') return Stream.make({ _tag: 'Event', event })
          return Stream.fromIterable(draw(drafts.current()))
        }),
      )
      const page = drafts.changes.pipe(Stream.flatMap(state => Stream.fromIterable(draw(state))))
      return Stream.unwrap(Effect.as(resume(client, drafts), Stream.merge(server, page)))
    })

  /** Keeps a new draft on the page and saves it. */
  static readonly save = (client: KernelClient['Service'], draft: NewLocalDraft, drafts: DraftAnnotations = draftAnnotations) =>
    Effect.andThen(drafts.put({ ...draft, state: 'saving', error: '', serverId: null, listed: false, edited: false }), sendWords(client, drafts, draft.key))

  /** Changes a draft's words, saved or not: they show at once, and are sent after the write on its way. */
  static readonly edit = (client: KernelClient['Service'], threadId: string, id: string, comment: string, drafts: DraftAnnotations = draftAnnotations) =>
    Effect.suspend(() => {
      const draft = copyOf(drafts, threadId, id)
      if (draft === undefined || draft.state === 'removing' || draft.state === 'gone') return Effect.fail(goneElsewhere())
      return Effect.andThen(drafts.put(stepDraft(draft, { type: 'edit', comment })), sendWords(client, drafts, draft.key))
    })

  /** Sends the words of a draft that failed again. */
  static readonly retry = (client: KernelClient['Service'], id: string, drafts: DraftAnnotations = draftAnnotations) =>
    Effect.suspend(() => {
      const draft = drafts.find(id)
      return draft === undefined ? Effect.void : Effect.andThen(step(drafts, draft.key, { type: 'retry' }), sendWords(client, drafts, draft.key))
    })

  /** Deletes a draft, saved or not: it leaves at once, and no answer still on its way brings it back. */
  static readonly remove = (client: KernelClient['Service'], threadId: string, id: string, drafts: DraftAnnotations = draftAnnotations) =>
    Effect.suspend(() => {
      const draft = copyOf(drafts, threadId, id)
      if (draft === undefined) return Effect.void
      return Effect.andThen(drafts.put(stepDraft(draft, { type: 'remove' })), sendDelete(client, drafts, draft.key))
    })

  /** Deletes every draft the thread shows, one by one: one written after the press stays. */
  static readonly clear = (client: KernelClient['Service'], threadId: string, drafts: DraftAnnotations = draftAnnotations) =>
    Effect.suspend(() => {
      const state = drafts.current()
      const doomed = shown(threadId, workOf(drafts).listed.get(threadId) ?? [], state).flatMap(annotation => copyOf(drafts, threadId, annotation.id) ?? [])
      return Effect.andThen(
        // All leave in this step, before the first answer.
        Effect.forEach(doomed, draft => drafts.put(stepDraft(draft, { type: 'remove' })), { discard: true }),
        Effect.forEach(doomed, draft => sendDelete(client, drafts, draft.key), { concurrency: 4, discard: true }),
      )
    })
}
