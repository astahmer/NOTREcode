import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { inlineError } from '@notrecode/web-plugin/design'
import { Intent, KernelClient } from '@notrecode/web-plugin/client'
import { DraftAnnotations } from '@notrecode/web-plugin/draft-annotations'
import { describeError } from '@notrecode/web-plugin/errors'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { Effect, Match, Schema, Stream } from 'effect'
import { FocusField } from './drafts-view.ts'
import { annotationIcons } from './icons.ts'
import { LocalDrafts, ShownAnnotation, ShownEvent } from './local-drafts.ts'
import { Box, layerUi, Passage, Pin, Reveal, Surface, SurfaceReport } from './surface.ts'

/**
 * The annotations layer over a thread's timeline (`thread.body`, after the timeline), DSH's Annotate, done the way
 * Notion and Linear mark comments:
 *
 * 1. Select text in any message: a small Annotate button rises above the selection (on a phone once the native
 *    selection settles, 44 px). It opens the comment box: "Add a comment, Enter to save", Cancel / Annotate.
 * 2. Each draft is underlined in the text; a small numbered pin sits in the margin at the passage's first line. Hovering
 *    or pressing a pin (or, on a phone, the underlined text) shows that draft's one popover: never a stack of them.
 *    A draft is drawn from the press, before the server has it: grey and dashed until it is saved. One that could not
 *    be saved loses its underline and its pin reads "!", with why and Retry in its popover. Edit and Delete work in
 *    every state.
 * 3. `annotations.reveal` (a quote pressed in the composer's list) scrolls to the passage and washes it for a moment.
 */

export const LayerMessage = UiSchema.TaggedEnum({
  /** The watch of the island's thread answered: the thread it is for rides along, so a write names it. */
  Watched: { threadId: Schema.String, event: ShownEvent },
  /** The island names its thread before the watch answers: a slow or refused watch still leaves a write its thread. */
  Bound: { threadId: Schema.String },
  /** The server refused this person the drafts: a read that only failed is asked again and says nothing here. */
  Refused: {},
  Reported: { report: SurfaceReport },
  Annotated: {},
  Typed: { value: Schema.String },
  Saved: {},
  Cancelled: {},
  Hovered: { id: Schema.String },
  Left: {},
  PressedPin: { id: Schema.String },
  Dismissed: {},
  Edited: {},
  EditTyped: { value: Schema.String },
  EditSaved: {},
  Removed: { id: Schema.String },
  Retried: { id: Schema.String },
  Answered: {},
  Failed: { message: Schema.String },
})
type LayerMessage = typeof LayerMessage.Type

const Write = Schema.Union([
  Schema.TaggedStruct('Add', { text: Schema.String, comment: Schema.String, messageId: Schema.String }),
  Schema.TaggedStruct('Retry', { id: Schema.String }),
  Schema.TaggedStruct('Update', { id: Schema.String, comment: Schema.String }),
  Schema.TaggedStruct('Remove', { id: Schema.String }),
])

/**
 * A draft write. An add shows its draft at once and drops the browser's selection it came from, so the next passage can
 * be selected while it saves; how it went is the draft's own state (`local-drafts.ts`), never this command's answer.
 */
export class WriteDraft extends Command.Service<WriteDraft>()('annotations/WriteDraft', {
  args: { threadId: Schema.String, write: Write },
  success: LayerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, write }) =>
        Match.valueTags(write, {
          Add: write =>
            Effect.suspend(() => {
              window.getSelection()?.removeAllRanges()
              return LocalDrafts.save(client, { key: Intent.fresh(), threadId, text: write.text, comment: write.comment, messageId: write.messageId })
            }),
          Retry: write => LocalDrafts.retry(client, write.id),
          Update: write => LocalDrafts.edit(client, threadId, write.id, write.comment),
          Remove: write => LocalDrafts.remove(client, threadId, write.id),
        }).pipe(
          Effect.match({
            onSuccess: () => LayerMessage.Answered(),
            onFailure: error => LayerMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const watched = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient
    const threadId = (yield* IslandParams)['threadId'] ?? ''

    if (threadId === '') return Stream.empty
    return Stream.concat(
      Stream.make(LayerMessage.Bound({ threadId })),
      LocalDrafts.follow(client, threadId).pipe(
        Stream.filter(feed => feed._tag === 'Event' || feed.refused),
        Stream.map(feed => (feed._tag === 'Event' ? LayerMessage.Watched({ threadId, event: feed.event }) : LayerMessage.Refused())),
      ),
    )
  }),
)

/** The one draft whose popover shows, where it opens from, and whether a press keeps it open past the pointer. */
const Active = Schema.Struct({ id: Schema.String, anchor: Box, pinned: Schema.Boolean, editing: Schema.NullOr(Schema.String) })

const LayerModel = Schema.Struct({
  threadId: Schema.String,
  annotations: Schema.Array(ShownAnnotation),
  /** The passage selected now, while the Annotate button or the comment box is up. */
  selection: Schema.NullOr(Passage),
  composing: Schema.Boolean,
  comment: Schema.String,
  pins: Schema.Array(Pin),
  active: Schema.NullOr(Active),
  reveal: Schema.NullOr(Reveal),
  error: Schema.String,
  /** The drafts watch was refused: this person may not annotate here (a viewer, a guest), so no Annotate. */
  closed: Schema.Boolean,
})
type LayerModel = typeof LayerModel.Type

const px = (value: number) => `${String(Math.round(value))}px`

const styles = {
  host: css.class({ display: 'contents' }),
  // DSH's Annotate: the inverse fill, the one action a selection offers.
  annotate: css.class({
    position: 'fixed',
    zIndex: '30',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    height: '32px',
    paddingInline: 1.25,
    translate: '-50% 0',
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    boxShadow: 'popover',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    animation: 'enter 120ms cubic-bezier(0.23, 1, 0.32, 1)',
  }),
  annotateTouch: css.class({ height: '44px', paddingInline: 2 }),
  card: css.class({
    position: 'fixed',
    zIndex: '30',
    boxSizing: 'border-box',
    width: 'min(360px, calc(100vw - 16px))',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    animation: 'enter 160ms cubic-bezier(0.23, 1, 0.32, 1)',
  }),
  field: css.class({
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
    _focus: { borderColor: 'accent', outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  actions: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 1 }),
  // A small numbered pin in the margin, in the accent of the mark it stands for.
  pin: css.class({
    position: 'fixed',
    zIndex: '25',
    display: 'grid',
    placeItems: 'center',
    boxSizing: 'border-box',
    minWidth: '20px',
    height: '20px',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'full',
    backgroundColor: 'bg-raised',
    color: 'accent-ink',
    fontFamily: 'mono',
    fontSize: '2xs',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    _hover: { backgroundColor: 'accent-subtle' },
    '&[aria-expanded="true"]': { backgroundColor: 'accent', color: 'bg', borderColor: 'accent' },
    // On its way to the server: none of the accent a saved one has.
    '&[data-state="saving"]': { borderStyle: 'dashed', borderColor: 'fg-subtle', backgroundColor: 'bg', color: 'fg-muted' },
    '&[data-state="saving"][aria-expanded="true"]': { backgroundColor: 'bg-hover', color: 'fg', borderColor: 'fg-subtle' },
    // Not on the server: the mark it stood for is gone, and the pin says why it is still here.
    '&[data-state="failed"]': { borderColor: 'danger', color: 'danger-ink' },
    '&[data-state="failed"][aria-expanded="true"]': { backgroundColor: 'danger', color: 'bg', borderColor: 'danger' },
    touch: { minWidth: '44px', height: '44px' },
  }),
  popover: css.class({
    position: 'fixed',
    zIndex: '30',
    boxSizing: 'border-box',
    width: 'min(320px, calc(100vw - 16px))',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    fontSize: 'sm',
  }),
  popoverHead: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  number: css.class({ fontSize: 'xs', color: 'fg-subtle' }),
  quote: css.class({
    margin: 0,
    maxHeight: '4.5em',
    overflow: 'hidden',
    color: 'fg-muted',
    overflowWrap: 'anywhere',
    '&::before': { content: '"“"' },
    '&::after': { content: '"”"' },
  }),
  comment: css.class({ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  noComment: css.class({ margin: 0, color: 'fg-subtle' }),
}

/** Above the passage when there is room under the pane's top, else under its last line. */
const annotatePlace = (passage: typeof Passage.Type) => {
  const height = passage.touch ? 44 : 32
  // A touch selection's handles hang under its last line: the button clears them.
  const below = passage.touch ? passage.end.bottom + 32 : passage.rect.bottom + 8
  const top = passage.rect.top - height - 8 >= 8 ? passage.rect.top - height - 8 : below
  const centre = passage.touch ? passage.end.right : (passage.rect.left + passage.rect.right) / 2
  // A selection taller than the window ends under it: the button stays inside.
  return { left: `clamp(64px, ${px(centre)}, calc(100vw - 64px))`, top: `min(${px(top)}, calc(100vh - ${px(height + 8)}))` }
}

/** The comment box opens where the button was: above the passage, or under it near the pane's top. */
const cardPlace = (passage: typeof Passage.Type) => {
  const centre = (passage.rect.left + passage.rect.right) / 2
  const left = `clamp(8px, calc(${px(centre)} - min(180px, 50vw - 8px)), calc(100vw - min(360px, 100vw - 16px) - 8px))`
  return passage.rect.top > 180
    ? { left, bottom: `calc(100vh - ${px(passage.rect.top - 8)})` }
    : { left, top: `min(${px(passage.rect.bottom + 8)}, calc(100vh - 220px))` }
}

/** The draft's popover, under the line it opens from, kept inside the window. */
const popoverPlace = (anchor: typeof Box.Type) => ({
  left: `clamp(8px, ${px(anchor.right - 320)}, calc(100vw - min(320px, 100vw - 16px) - 8px))`,
  top: px(anchor.bottom + 6),
})

const anchorOf = (pin: Pin) => ({ left: pin.left, top: pin.top, right: pin.left + 20, bottom: pin.bottom })

/**
 * A pin's popover follows its pin while the timeline scrolls, and a pin scrolled away takes its popover with it. Without
 * a margin (a phone) the popover opened from the text stays where it opened.
 */
const followPin = (active: typeof Active.Type | null, placed: Extract<SurfaceReport, { readonly _tag: 'Placed' }>) => {
  if (active === null) return null
  if (!placed.margin) return active
  const pin = placed.pins.find(each => each.id === active.id)
  return pin === undefined ? null : { ...active, anchor: anchorOf(pin) }
}

const LayerDef = Html.component({ name: 'AnnotationsLayer', model: LayerModel, message: LayerMessage, events: IslandEvents })

export const AnnotationsLayerNoDeps = LayerDef.make({
  init: $ =>
    $.set({
      threadId: '',
      annotations: [],
      selection: null,
      composing: false,
      comment: '',
      pins: [],
      active: null,
      reveal: null,
      error: '',
      closed: false,
    }),
  subscriptions: () => [Subscription.make('drafts', watched)],
  update: {
    Watched: ($, { threadId, event }) => {
      if (event._tag === 'Reveal') return $.evolve({ threadId, reveal: { at: event.at, text: event.annotation.text, messageId: event.annotation.messageId } })
      const shown = $.model.active
      // A draft just saved comes back under the server's id: its open popover stays with it.
      const still = shown === null ? undefined : event.annotations.find(annotation => DraftAnnotations.same(annotation.id, shown.id))
      const active = shown === null || still === undefined ? null : { ...shown, id: still.id }
      return $.evolve({ threadId, annotations: event.annotations, active, closed: false })
    },
    Bound: ($, { threadId }) => $.evolve({ threadId }),
    // A server without the plugin, or drafts this person may not keep (a viewer, a guest): the layer offers nothing rather
    // than an Annotate whose add would be refused.
    Refused: $ => $.evolve({ annotations: [], closed: true, selection: null, composing: false }),
    Reported: ($, { report }) => {
      return Match.valueTags(report, {
        Selected: report => {
          // The comment box holds its passage while the person types: a new selection does not move it.
          return $.model.composing ? $.evolve({}) : $.evolve({ selection: report.passage, active: null, error: '' })
        },
        Unselected: () => ($.model.composing ? $.evolve({}) : $.evolve({ selection: null })),
        Placed: report => $.evolve({ pins: report.pins, active: followPin($.model.active, report) }),
        PressedMark: report => $.evolve({ active: { id: report.id, anchor: report.line, pinned: true, editing: null }, selection: null }),
        Dismissed: () => $.evolve({ active: null }),
      })
    },
    Annotated: $ =>
      $.model.selection === null || $.model.threadId === '' || $.model.closed ? $.evolve({}) : $.evolve({ composing: true, comment: '', error: '' }),
    Typed: ($, { value }) => $.evolve({ comment: value }),
    Saved: $ => {
      const passage = $.model.selection
      if (!$.model.composing) return $.evolve({})
      if (passage === null) return $.evolve({ composing: false })
      return $.evolve({ composing: false, comment: '', selection: null, error: '' }).run(
        WriteDraft.make({
          threadId: $.model.threadId,
          write: { _tag: 'Add', text: passage.text, comment: $.model.comment.trim(), messageId: passage.messageId },
        }),
      )
    },
    Cancelled: $ => $.evolve({ composing: false, comment: '', selection: null }),
    Hovered: ($, { id }) => {
      if ($.model.active?.pinned === true) return $.evolve({})
      const pin = $.model.pins.find(each => each.id === id)
      return pin === undefined ? $.evolve({}) : $.evolve({ active: { id, anchor: anchorOf(pin), pinned: false, editing: null } })
    },
    Left: $ => ($.model.active === null || $.model.active.pinned ? $.evolve({}) : $.evolve({ active: null })),
    PressedPin: ($, { id }) => {
      const pin = $.model.pins.find(each => each.id === id)
      if (pin === undefined) return $.evolve({})
      if ($.model.active?.id === id && $.model.active.pinned) return $.evolve({ active: null })
      return $.evolve({ active: { id, anchor: anchorOf(pin), pinned: true, editing: null } })
    },
    Dismissed: $ => $.evolve({ active: null }),
    Edited: $ => {
      const active = $.model.active
      const annotation = active === null ? undefined : $.model.annotations.find(each => each.id === active.id)
      return active === null || annotation === undefined ? $.evolve({}) : $.evolve({ active: { ...active, pinned: true, editing: annotation.comment } })
    },
    EditTyped: ($, { value }) => ($.model.active === null ? $.evolve({}) : $.evolve({ active: { ...$.model.active, editing: value } })),
    EditSaved: $ => {
      const active = $.model.active
      if (active === null || active.editing === null) return $.evolve({})
      return $.evolve({ active: { ...active, editing: null } }).run(
        WriteDraft.make({ threadId: $.model.threadId, write: { _tag: 'Update', id: active.id, comment: active.editing.trim() } }),
      )
    },
    Removed: ($, { id }) => $.evolve({ active: null }).run(WriteDraft.make({ threadId: $.model.threadId, write: { _tag: 'Remove', id } })),
    Retried: ($, { id }) => $.evolve({ active: null }).run(WriteDraft.make({ threadId: $.model.threadId, write: { _tag: 'Retry', id } })),
    Answered: $ => $.evolve({ error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
  },
  view: (h, model) => {
    const annotate = () => {
      const passage = model.selection
      if (passage === null || model.closed || model.composing || model.threadId === '') return null
      const place = annotatePlace(passage)
      return h.button
        .key('annotate')
        .attr('type', 'button')
        .attr(layerUi, 'annotate')
        .attr('data-annotations', 'annotate')
        .class(passage.touch ? `${styles.annotate} ${styles.annotateTouch}` : styles.annotate)
        .style({ left: place.left, top: place.top })
        .on('click', LayerMessage.Annotated())
        .children(h.span.class(annotationIcons.annotate).attr('aria-hidden', 'true'), 'Annotate')
    }

    const card = () => {
      const passage = model.selection
      if (passage === null || !model.composing) return null
      return h.div
        .key('card')
        .attr(layerUi, 'card')
        .attr('data-annotations', 'comment')
        .attr('role', 'dialog')
        .attr('aria-label', 'Annotate the selected text')
        .class(styles.card)
        .style(cardPlace(passage))
        .children(
          h.textarea
            .class(styles.field)
            .attr('rows', '2')
            .attr('aria-label', 'Comment')
            .attr('placeholder', 'Add a comment, Enter to save')
            .attr('data-annotations', 'comment-field')
            .value(model.comment)
            .onMount(FocusField({}))
            .on('input', ({ value }) => LayerMessage.Typed({ value }))
            .on(
              'keydown',
              ({ key, shift, composing }) => {
                if (composing) return undefined
                if (key === 'Enter' && !shift) return LayerMessage.Saved()
                if (key === 'Escape') return LayerMessage.Cancelled()
                return undefined
              },
              { preventDefault: true },
            ),
          model.error !== '' && h.p.attr('role', 'alert').class(inlineError).children(model.error),
          h.div
            .class(styles.actions)
            .children(
              h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', LayerMessage.Cancelled()).children('Cancel'),
              h.button
                .attr('type', 'button')
                .class(buttonClasses.primarySm)
                .attr('data-annotations', 'save')
                .on('click', LayerMessage.Saved())
                .children('Annotate'),
            ),
        )
    }

    const popover = () => {
      const active = model.active
      const annotation = active === null ? undefined : model.annotations.find(each => each.id === active.id)
      if (active === null || annotation === undefined) return null
      const failed = annotation.state === 'failed'
      return (
        h.div
          // Its id changes when it is saved: the key does not, so a comment being typed keeps its field.
          .key(`popover:${DraftAnnotations.keyOf(annotation.id)}`)
          .attr(layerUi, 'popover')
          .attr('data-annotations', 'mark-popover')
          .attr('role', 'dialog')
          .attr('aria-label', `Annotation ${String(annotation.index)}`)
          .class(styles.popover)
          .style(popoverPlace(active.anchor))
          .on('mouseenter', LayerMessage.Hovered({ id: annotation.id }))
          .on('mouseleave', LayerMessage.Left())
          .children(
            h.div.class(styles.popoverHead).children(
              h.span.class(styles.number).children(`Annotation ${String(annotation.index)}`),
              annotation.state === 'saving' && h.span.class(`${styles.number} ${textShimmer}`).attr('role', 'status').children('Not saved yet, saving…'),
              h.span.children(
                h.button
                  .attr('type', 'button')
                  .class(buttonClasses.iconSm)
                  .attr('aria-label', `Edit annotation ${String(annotation.index)}`)
                  .attr('data-tip', 'Edit')
                  .on('click', LayerMessage.Edited())
                  .children(h.span.class(annotationIcons.pencil).attr('aria-hidden', 'true')),
                h.button
                  .attr('type', 'button')
                  .class(buttonClasses.iconSm)
                  .attr('aria-label', `Delete annotation ${String(annotation.index)}`)
                  .attr('data-tip', 'Delete')
                  .on('click', LayerMessage.Removed({ id: annotation.id }))
                  .children(h.span.class(annotationIcons.trash).attr('aria-hidden', 'true')),
              ),
            ),
            h.p.class(styles.quote).children(annotation.text),
            active.editing === null
              ? annotation.comment === ''
                ? h.p.class(styles.noComment).children('No comment')
                : h.p.class(styles.comment).attr('data-annotations', 'mark-comment').children(annotation.comment)
              : h.div.children(
                  h.textarea
                    .class(styles.field)
                    .attr('aria-label', `Comment on annotation ${String(annotation.index)}`)
                    .attr('placeholder', 'Add a comment, Enter to save')
                    .value(active.editing)
                    .onMount(FocusField({}))
                    .on('input', ({ value }) => LayerMessage.EditTyped({ value }))
                    .on(
                      'keydown',
                      ({ key, shift, composing }) => {
                        if (composing) return undefined
                        if (key === 'Enter' && !shift) return LayerMessage.EditSaved()
                        if (key === 'Escape') return LayerMessage.Dismissed()
                        return undefined
                      },
                      { preventDefault: true },
                    ),
                ),
            failed &&
              h.div.children(
                h.p
                  .attr('role', 'alert')
                  .class(inlineError)
                  .children(`Not saved: ${annotation.error ?? ''}`),
                h.div.class(styles.actions).children(
                  h.button
                    .attr('type', 'button')
                    .class(buttonClasses.primarySm)
                    .attr('data-annotations', 'retry')
                    .on('click', LayerMessage.Retried({ id: annotation.id }))
                    .children('Retry'),
                ),
              ),
          )
      )
    }

    const pins = model.pins.map(pin => {
      const state = model.annotations.find(each => DraftAnnotations.same(each.id, pin.id))?.state
      const failed = state === 'failed'
      return h.button
        .key(DraftAnnotations.keyOf(pin.id))
        .attr('type', 'button')
        .attr(layerUi, 'pin')
        .attr('data-annotation-pin', String(pin.index))
        .attr('aria-label', `Annotation ${String(pin.index)}${failed ? ', not saved' : state === 'saving' ? ', not saved yet' : ''}`)
        .attr('aria-expanded', model.active?.id === pin.id ? 'true' : 'false')
        .attr('data-state', state ?? 'saved')
        .class(styles.pin)
        .style({ left: px(pin.left), top: px((pin.top + pin.bottom) / 2 - 10) })
        .on('mouseenter', LayerMessage.Hovered({ id: pin.id }))
        .on('mouseleave', LayerMessage.Left())
        .on('click', LayerMessage.PressedPin({ id: pin.id }))
        .children(failed ? '!' : String(pin.index))
    })

    return h.div
      .class(styles.host)
      .attr('data-annotations', 'layer')
      .onMount(
        Surface({
          annotations: model.annotations,
          active: model.active?.id ?? '',
          reveal: model.reveal,
          pending: model.composing && model.selection !== null ? { text: model.selection.text, messageId: model.selection.messageId } : null,
        }).pipe(Mount.map(report => LayerMessage.Reported({ report }))),
      )
      .children(...pins, annotate(), card(), popover())
  },
})

export const AnnotationsLayer = AnnotationsLayerNoDeps.pipe(Component.provide([WriteDraft.layer]))

export default { component: AnnotationsLayer, events: IslandEvents } satisfies IslandModule
