import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { CopiedQuote, CopiedMessages } from '@notrecode/web-plugin/copied-message'
import { DraftAnnotations } from '@notrecode/web-plugin/draft-annotations'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { Effect, Queue, Schema, Stream, type Types } from 'effect'
import { annotationsAdd, annotationsReveal } from '../contracts.ts'
import { annotationIcons } from './icons.ts'
import { LocalDrafts, ShownAnnotation, ShownEvent } from './local-drafts.ts'

/**
 * The thread's draft annotations as a list (DSH's annotations popover, r10-img4): numbered, the passage (pressing it
 * shows it in the thread), the comment, Edit and Delete. Two islands draw it: the composer's chip (`ui/chip.ts`, the list
 * opens above the chip) and the Annotations panel beside the thread (`ui/panel.ts`). Both follow the
 * thread's drafts (`local-drafts.ts`), so one written anywhere (the timeline's Annotate, a command, another tab) shows at once.
 */

export const DraftsMessage = UiSchema.TaggedEnum({
  /** The watch of the island's thread answered: the thread it is for rides along, so a write names it. */
  Watched: { threadId: Schema.String, event: ShownEvent },
  WatchFailed: { message: Schema.String },
  Toggled: {},
  Closed: {},
  Revealed: { id: Schema.String },
  Edited: { id: Schema.String },
  Typed: { value: Schema.String },
  Saved: {},
  Cancelled: {},
  Removed: { id: Schema.String },
  /** Saves a draft that failed to reach the server again. */
  Retried: { id: Schema.String },
  ClearedAll: {},
  Answered: {},
  Failed: { message: Schema.String },
  /**
   * A message copied from this app was pasted into this thread's composer: its quoted passages become drafts again, so the
   * next message carries them as annotations instead of blockquoted text.
   */
  PastedCopied: { quotes: Schema.Array(CopiedQuote) },
})
export type DraftsMessage = typeof DraftsMessage.Type

const Action = Schema.Literals(['update', 'remove', 'clear', 'reveal', 'retry'])

/** One write of the list through the page's connection: its answer comes back through the watch, so success says nothing. */
export class CallDrafts extends Command.Service<CallDrafts>()('annotations/CallDrafts', {
  args: { threadId: Schema.String, action: Action, id: Schema.String, comment: Schema.String },
  success: DraftsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const call = (input: {
        readonly threadId: string
        readonly action: typeof Action.Type
        readonly id: string
        readonly comment: string
      }): Effect.Effect<void, string> => {
        const threadId = input.threadId
        switch (input.action) {
          case 'update':
            return LocalDrafts.edit(client, threadId, input.id, input.comment).pipe(Effect.mapError(describeError))
          case 'remove':
            return LocalDrafts.remove(client, threadId, input.id).pipe(Effect.mapError(describeError))
          case 'retry':
            return LocalDrafts.retry(client, input.id).pipe(Effect.mapError(describeError))
          case 'clear':
            return LocalDrafts.clear(client, threadId).pipe(Effect.mapError(describeError))
          case 'reveal':
            return client.invoke(annotationsReveal, { threadId, id: input.id }).pipe(Effect.asVoid, Effect.mapError(describeError))
        }
      }
      return input =>
        call(input).pipe(
          Effect.match({
            onSuccess: () => DraftsMessage.Answered(),
            onFailure: error => DraftsMessage.Failed({ message: error }),
          }),
        )
    }),
  )
}

/** A copied quote as an `annotations.add` input: its file lines and side only when the passage had them. */
const restoredDraft = (threadId: string, quote: CopiedQuote): typeof annotationsAdd.input.Type => {
  const draft: Types.Mutable<typeof annotationsAdd.input.Type> = {
    threadId,
    text: quote.text,
    comment: quote.comment,
    messageId: quote.messageId,
  }
  if (quote.path !== undefined) {
    draft.path = quote.path
    draft.startLine = quote.startLine ?? 1
    draft.endLine = quote.endLine ?? quote.startLine ?? 1
  }
  if (quote.side !== undefined) draft.side = quote.side
  return draft
}

/**
 * The passages a pasted message quoted, written back as drafts of this thread: one `annotations.add` each, in the order
 * the message held them, so the composer's chip counts them and the next message carries them as quotes again. A message
 * copied on another installation restores too: a draft is words and a passage, whatever file lines it names.
 */
export class RestoreDrafts extends Command.Service<RestoreDrafts>()('annotations/RestoreDrafts', {
  args: { threadId: Schema.String, quotes: Schema.Array(CopiedQuote) },
  success: DraftsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, quotes }) =>
        Effect.forEach(quotes, quote => client.invoke(annotationsAdd, restoredDraft(threadId, quote)), { concurrency: 1, discard: true }).pipe(
          Effect.match({
            onSuccess: () => DraftsMessage.Answered(),
            onFailure: error =>
              DraftsMessage.Failed({ message: `The annotations could not be restored (${describeError(error)}). The words are still in the draft.` }),
          }),
        )
    }),
  )
}

/**
 * A paste into this thread's composer of a message copied from this app (`application/x-notrecode-message`): the passages it
 * quoted, for the drafts it should restore. It listens on the document, since the paste itself reaches no element the
 * island draws, and ignores a paste in another panel's composer, or one carrying anything else. Nothing on a thread that
 * does not exist yet: a draft needs a thread to wait on.
 */
const pastedCopies = Stream.unwrap(
  Effect.gen(function* () {
    const threadId = (yield* IslandParams)['threadId'] ?? ''

    if (threadId === '' || typeof document === 'undefined') return Stream.empty
    return Stream.callback<typeof DraftsMessage.Type>(queue =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (event: ClipboardEvent) => {
            const composer = event.target instanceof Element ? event.target.closest('[data-part="composer"]') : null
            if (composer?.closest('[data-thread-panel]')?.getAttribute('data-thread-panel') !== threadId) return
            const message = CopiedMessages.of(event.clipboardData)
            if (message === null || message.quotes.length === 0) return
            Queue.offerUnsafe(queue, DraftsMessage.PastedCopied({ quotes: message.quotes }))
          }
          document.addEventListener('paste', listener)
          return listener
        }),
        listener => Effect.sync(() => document.removeEventListener('paste', listener)),
      ),
    )
  }),
)

/** The drafts of the island's thread, then every change: nothing to watch on a thread not created yet. */
const watched = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient
    const threadId = (yield* IslandParams)['threadId'] ?? ''

    if (threadId === '') return Stream.make(DraftsMessage.Watched({ threadId, event: { _tag: 'Drafts', annotations: [] } }))
    return LocalDrafts.follow(client, threadId).pipe(
      Stream.map(feed =>
        feed._tag === 'Event' ? DraftsMessage.Watched({ threadId, event: feed.event }) : DraftsMessage.WatchFailed({ message: feed.message }),
      ),
    )
  }),
)

/** A press or a key outside the open list closes it, as a menu does. */
export const Dismiss = Mount.makeStream('AnnotationsDismiss', { args: {} }, (element: Element) =>
  Stream.callback<typeof DraftsMessage.Type>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onPointer = (event: PointerEvent) => {
          if (event.target instanceof Node && !element.contains(event.target)) Queue.offerUnsafe(queue, DraftsMessage.Closed())
        }
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'Escape') Queue.offerUnsafe(queue, DraftsMessage.Closed())
        }
        document.addEventListener('pointerdown', onPointer, true)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('pointerdown', onPointer, true)
          document.removeEventListener('keydown', onKey)
        }
      }),
      remove => Effect.sync(remove),
    ).pipe(Effect.andThen(Effect.never)),
  ),
)

const DraftsModel = Schema.Struct({
  threadId: Schema.String,
  /** `null` until the first answer of the watch: unknown, never "no annotations". */
  annotations: Schema.NullOr(Schema.Array(ShownAnnotation)),
  open: Schema.Boolean,
  /** The draft whose comment is being edited, and the comment as typed. */
  editing: Schema.NullOr(Schema.Struct({ id: Schema.String, comment: Schema.String })),
  error: Schema.String,
})
type DraftsModel = typeof DraftsModel.Type

const styles = {
  wrap: css.class({ position: 'relative', display: 'inline-flex', flex: 'none', alignItems: 'center', paddingTop: 1.5 }),
  // DSH's attachment chip: a hairline pill with its icon and words, the × at its end. One height everywhere: a phone
  // must not turn it into a card (owner's Opus seat, r2).
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    boxSizing: 'border-box',
    height: '28px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    color: 'fg',
  }),
  open: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '100%',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  clear: css.class({
    position: 'relative',
    display: 'grid',
    placeItems: 'center',
    width: '24px',
    height: '100%',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'lg',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    // The 44 px tap area lives on an invisible box centred on the glyph, so the chip's look never grows for a finger.
    '&::after': { content: '""', position: 'absolute', left: '50%', top: '50%', width: '44px', height: '44px', transform: 'translate(-50%, -50%)' },
  }),
  // Above the chip, over the timeline: the composer sits at the pane's foot.
  popover: css.class({
    position: 'absolute',
    zIndex: '20',
    left: 0,
    bottom: 'calc(100% + 8px)',
    boxSizing: 'border-box',
    // The chip sits one card inset from the pane's edge: the list keeps the same inset on the right.
    width: 'min(560px, calc(100vw - 56px))',
    maxHeight: 'min(60vh, 520px)',
    overflowY: 'auto',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    animation: 'enter 160ms cubic-bezier(0.23, 1, 0.32, 1)',
  }),
  rows: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 1 }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr) auto',
    columnGap: 1.25,
    rowGap: 0.75,
    alignItems: 'start',
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
  }),
  number: css.class({ paddingTop: 0.5, fontFamily: 'mono', fontSize: 'xs', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  label: css.class({ margin: 0, fontSize: 'xs', color: 'fg-subtle' }),
  // The passage is a link back into the thread: underlined in the accent, as its mark is.
  quote: css.class({
    display: 'block',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'tight',
    textAlign: 'left',
    textDecorationLine: 'underline',
    textDecorationColor: 'accent',
    textDecorationThickness: '1px',
    textUnderlineOffset: '3px',
    overflowWrap: 'anywhere',
    cursor: 'pointer',
    _hover: { textDecorationThickness: '2px' },
  }),
  // A long one shows its first lines and an ellipsis: the link scrolls to the whole of it.
  firstLines: css.class({ display: '-webkit-box', overflow: 'hidden', $raw: { WebkitLineClamp: '4', WebkitBoxOrient: 'vertical' } }),
  comment: css.class({ margin: 0, fontSize: 'sm', color: 'fg', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  // Its mark in the thread, grey and dashed as there.
  quoteSaving: css.class({
    margin: 0,
    display: '-webkit-box',
    overflow: 'hidden',
    $raw: { WebkitLineClamp: '4', WebkitBoxOrient: 'vertical' },
    fontSize: 'sm',
    lineHeight: 'tight',
    color: 'fg-muted',
    textDecorationLine: 'underline',
    textDecorationStyle: 'dashed',
    textDecorationColor: 'fg-subtle',
    textDecorationThickness: '1px',
    textUnderlineOffset: '3px',
    overflowWrap: 'anywhere',
  }),
  saving: css.class({ margin: 0, fontSize: 'sm' }),
  noComment: css.class({ margin: 0, fontSize: 'sm', color: 'fg-subtle' }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 0.25 }),
  editor: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '64px',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    resize: 'vertical',
    _focus: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  editorActions: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 1 }),
  // One draft's failure sits in its own row, under its comment.
  unsaved: css.class({ margin: 0, fontSize: 'sm', color: 'danger-ink', overflowWrap: 'anywhere' }),
  error: css.class({ margin: 0, marginTop: 1, fontSize: 'sm', color: 'danger-ink' }),
}

/** Focuses the field it is mounted on: the comment being edited takes the keys at once. */
export const FocusField = Mount.make('AnnotationsFocusField', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    if (element instanceof HTMLTextAreaElement) {
      element.focus()
      element.setSelectionRange(element.value.length, element.value.length)
    }
    return Component.noop
  }),
)

const listView = (h: Html.H<DraftsMessage>, model: DraftsModel, annotations: ReadonlyArray<ShownAnnotation>) =>
  h.ol
    .class(styles.rows)
    .attr('data-annotations', 'list')
    .attr('aria-label', 'Annotations')
    .children(
      ...annotations.map(annotation => {
        const editing = model.editing !== null && model.editing.id === annotation.id ? model.editing : null
        return (
          h.li
            // Its id changes when it is saved: the key does not, so a comment being typed keeps its field.
            .key(DraftAnnotations.keyOf(annotation.id))
            .class(styles.row)
            .attr('data-annotation', String(annotation.index))
            .children(
              h.span.class(styles.number).children(`${String(annotation.index)}.`),
              h.div.class(styles.body).children(
                h.p.class(styles.label).children('Selected text'),
                // Only a saved one is a link: the server shows it in the thread, and it knows no other.
                annotation.state === undefined
                  ? h.button
                      .attr('type', 'button')
                      .class(styles.quote)
                      .attr('data-annotation-quote', String(annotation.index))
                      .attr('aria-label', `Show annotation ${String(annotation.index)} in the thread: ${annotation.text}`)
                      .on('click', DraftsMessage.Revealed({ id: annotation.id }))
                      .children(h.span.class(styles.firstLines).children(annotation.text))
                  : h.p
                      .class(annotation.state === 'saving' ? styles.quoteSaving : styles.comment)
                      .attr('data-annotation-quote', String(annotation.index))
                      .children(annotation.text),
                h.p.class(styles.label).children('Your comment'),
                editing === null
                  ? annotation.comment === ''
                    ? h.p.class(styles.noComment).children('No comment')
                    : h.p.class(styles.comment).attr('data-annotation-comment', '').children(annotation.comment)
                  : h.div.class(styles.body).children(
                      h.textarea
                        .class(styles.editor)
                        .attr('aria-label', `Comment on annotation ${String(annotation.index)}`)
                        .attr('data-annotation-editor', '')
                        .attr('placeholder', 'Add a comment, Enter to save')
                        .value(editing.comment)
                        .onMount(FocusField({}))
                        .on('input', ({ value }) => DraftsMessage.Typed({ value }))
                        .on(
                          'keydown',
                          ({ key, shift, composing }) => {
                            if (composing) return undefined
                            if (key === 'Enter' && !shift) return DraftsMessage.Saved()
                            if (key === 'Escape') return DraftsMessage.Cancelled()
                            return undefined
                          },
                          { preventDefault: true },
                        ),
                      h.div
                        .class(styles.editorActions)
                        .children(
                          h.button.attr('type', 'button').class(buttonClasses.ghostSm).on('click', DraftsMessage.Cancelled()).children('Cancel'),
                          h.button.attr('type', 'button').class(buttonClasses.primarySm).on('click', DraftsMessage.Saved()).children('Save'),
                        ),
                    ),
                annotation.state === 'failed' &&
                  h.p
                    .class(styles.unsaved)
                    .attr('role', 'alert')
                    .children(`Not saved: ${annotation.error ?? ''}`),
                annotation.state === 'saving' && h.p.class(`${styles.saving} ${textShimmer}`).attr('role', 'status').children('Not saved yet, saving…'),
              ),
              h.div.class(styles.actions).children(
                annotation.state === 'failed' &&
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.secondarySm)
                    .attr('data-annotations', 'retry')
                    .attr('aria-label', `Save annotation ${String(annotation.index)} again`)
                    .on('click', DraftsMessage.Retried({ id: annotation.id }))
                    .children('Retry'),
                h.button
                  .attr('type', 'button')
                  .class(buttonClasses.iconSm)
                  .attr('aria-label', `Edit annotation ${String(annotation.index)}`)
                  .attr('data-tip', 'Edit')
                  .on('click', DraftsMessage.Edited({ id: annotation.id }))
                  .children(h.span.class(annotationIcons.pencil).attr('aria-hidden', 'true')),
                h.button
                  .attr('type', 'button')
                  .class(buttonClasses.iconSm)
                  .attr('aria-label', `Delete annotation ${String(annotation.index)}`)
                  .attr('data-tip', 'Delete')
                  .on('click', DraftsMessage.Removed({ id: annotation.id }))
                  .children(h.span.class(annotationIcons.trash).attr('aria-hidden', 'true')),
              ),
            )
        )
      }),
    )

const counted = (total: number) => (total === 1 ? '1 annotation' : `${String(total)} annotations`)

/** What is saved, then what is not: "3 annotations, 1 saving, 1 not saved". */
const count = (annotations: ReadonlyArray<ShownAnnotation>) => {
  const [saved, saving, failed] = ([undefined, 'saving', 'failed'] as const).map(state => annotations.filter(annotation => annotation.state === state).length)
  const rest = [...(saving ? [`${String(saving)} saving`] : []), ...(failed ? [`${String(failed)} not saved`] : [])]
  if (saved) return [counted(saved), ...rest].join(', ')
  // All in one state: the words need no second number.
  if (saving === annotations.length) return `${counted(annotations.length)} saving`
  if (failed === annotations.length) return `${counted(annotations.length)} not saved`
  return [counted(annotations.length), ...rest].join(', ')
}

const chipView = (h: Html.H<DraftsMessage>, model: DraftsModel) => {
  const annotations = model.annotations ?? []
  // No drafts, no chip: the attachment row keeps no empty box.
  if (annotations.length === 0) return h.span.attr('data-annotations', 'none').attr('hidden', '')
  const wrap = h.div.class(styles.wrap).attr('data-annotations', 'chip')
  // Only an open list listens to the page for a press outside it: a closed chip costs no such listener.
  return (model.open ? wrap.onMount(Dismiss({})) : wrap).children(
    h.span.class(styles.chip).children(
      h.button
        .attr('type', 'button')
        .class(styles.open)
        .attr('data-annotations', 'open')
        .attr('aria-expanded', model.open ? 'true' : 'false')
        .attr('aria-haspopup', 'true')
        .on('click', DraftsMessage.Toggled())
        .children(h.span.class(annotationIcons.annotate).attr('aria-hidden', 'true'), count(annotations)),
      h.button
        .attr('type', 'button')
        .class(styles.clear)
        .attr('data-annotations', 'clear')
        .attr('aria-label', `Delete the ${counted(annotations.length)}`)
        .attr('data-tip', 'Delete all')
        .on('click', DraftsMessage.ClearedAll())
        .children('×'),
    ),
    model.open &&
      h.div
        .class(styles.popover)
        .attr('data-annotations', 'popover')
        .attr('role', 'dialog')
        .attr('aria-label', 'Annotations')
        .children(listView(h, model, annotations), model.error !== '' && h.p.attr('role', 'alert').class(styles.error).children(model.error)),
  )
}

const panelView = (h: Html.H<DraftsMessage>, model: DraftsModel) => {
  const annotations = model.annotations
  const body = () => {
    if (annotations === null)
      return model.error === '' ? PanelParts.loading(h, { label: 'Reading the annotations' }) : PanelParts.error(h, { message: model.error })
    if (annotations.length === 0)
      return PanelParts.empty(h, {
        icon: annotationIcons.annotateEmpty,
        title: 'No annotations',
      })
    return listView(h, model, annotations)
  }
  return h.section
    .class(panelClasses.pageLane)
    .attr('data-panel-page', '')
    .attr('data-annotations', 'panel')
    .children(
      PanelParts.header(h, {
        title: 'Annotations',
        count: annotations?.length,
        actions:
          annotations === null || annotations.length === 0
            ? []
            : [
                h.button
                  .attr('type', 'button')
                  .class(buttonClasses.dangerGhost)
                  .attr('data-annotations', 'clear')
                  .on('click', DraftsMessage.ClearedAll())
                  .children('Delete all'),
              ],
      }),
      body(),
      annotations !== null && model.error !== '' && PanelParts.error(h, { message: model.error }),
    )
}

/** The list's own state machine, the same for the chip and the panel: only their frames differ. */
export const makeDraftsView = (options: { readonly name: string; readonly frame: 'chip' | 'panel' }) =>
  Html.component({ name: options.name, model: DraftsModel, message: DraftsMessage, events: IslandEvents }).make({
    init: $ => $.set({ threadId: '', annotations: null, open: false, editing: null, error: '' }),
    subscriptions: () =>
      options.frame === 'chip' ? [Subscription.make('drafts', watched), Subscription.make('paste', pastedCopies)] : [Subscription.make('drafts', watched)],
    update: {
      Watched: ($, { threadId, event }) => {
        if (event._tag === 'Reveal') return $.evolve({ threadId })
        const annotations = event.annotations
        const edited = $.model.editing
        const still = edited === null ? undefined : annotations.find(annotation => DraftAnnotations.same(annotation.id, edited.id))
        const editing = edited === null || still === undefined ? null : { ...edited, id: still.id }
        const next = $.evolve({ threadId, annotations, editing, error: '', open: $.model.open && annotations.length > 0 })
        // The chip is the composer's attachment: the drafts alone are a message, so Send works on an empty draft.
        return options.frame === 'chip'
          ? next.emit(IslandEvents.SendableChanged({ ids: annotations.flatMap(annotation => (annotation.state === 'failed' ? [] : [annotation.id])) }))
          : next
      },
      WatchFailed: ($, { message }) => $.evolve({ error: message }),
      Toggled: $ => $.evolve({ open: !$.model.open, editing: null }),
      Closed: $ => $.evolve({ open: false, editing: null }),
      Revealed: ($, { id }) => $.run(CallDrafts.make({ threadId: $.model.threadId, action: 'reveal', id, comment: '' })),
      Edited: ($, { id }) => {
        const annotation = ($.model.annotations ?? []).find(each => each.id === id)
        return annotation === undefined ? $.evolve({}) : $.evolve({ editing: { id, comment: annotation.comment } })
      },
      Typed: ($, { value }) => ($.model.editing === null ? $.evolve({}) : $.evolve({ editing: { ...$.model.editing, comment: value } })),
      Saved: $ => {
        const editing = $.model.editing
        return editing === null
          ? $.evolve({})
          : $.evolve({ editing: null }).run(CallDrafts.make({ threadId: $.model.threadId, action: 'update', id: editing.id, comment: editing.comment.trim() }))
      },
      Cancelled: $ => $.evolve({ editing: null }),
      Removed: ($, { id }) => $.run(CallDrafts.make({ threadId: $.model.threadId, action: 'remove', id, comment: '' })),
      Retried: ($, { id }) => $.run(CallDrafts.make({ threadId: $.model.threadId, action: 'retry', id, comment: '' })),
      ClearedAll: $ => $.evolve({ open: false, editing: null }).run(CallDrafts.make({ threadId: $.model.threadId, action: 'clear', id: '', comment: '' })),
      Answered: $ => $.evolve({ error: '' }),
      Failed: ($, { message }) => $.evolve({ error: message }),
      // A thread that does not exist yet has nowhere to keep a draft: a copy pasted there stays the words in the draft.
      PastedCopied: ($, { quotes }) =>
        quotes.length === 0 || $.model.threadId === '' ? $.evolve({}) : $.run(RestoreDrafts.make({ threadId: $.model.threadId, quotes })),
    },
    view: (h, model) => (options.frame === 'chip' ? chipView(h, model) : panelView(h, model)),
  })
