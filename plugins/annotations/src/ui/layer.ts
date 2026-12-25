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
import { Pins } from './pins.ts'
import { Box, layerUi, Passage, Pin, Reveal, Surface, SurfaceReport } from './surface.ts'

/**
 * The annotations layer over a thread's timeline (`thread.body`, after the timeline), DSH's Annotate, done the way
 * Notion and Linear mark comments:
 *
 * 1. Select text in any message: a small Annotate button rises above the selection (on a phone once the native
 *    selection settles, 44 px). It opens the comment box: "Add a comment, Enter to save", Cancel / Annotate.
 * 2. Each draft is underlined in the text; a small numbered pin sits in the margin at the passage's first line. Hovering
 *    or pressing a pin (or, on a phone, the underlined text) shows its one popover: never a stack of them. Drafts whose
 *    passages start on one line share a pin that says which ("1–2"), and its popover lists them, as Notion and Google
 *    Docs do with several comments on one line; on a phone such a line has that pin too.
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
  Edited: { id: Schema.String },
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
              // This runs a moment after the comment box closed: a passage the person began to select since then stays.
              const selection = window.getSelection()
              if (selection?.toString().trim() === write.text) selection.removeAllRanges()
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

/** The drafts the one popover shows, where it opens from, whether a press keeps it open past the pointer, and the comment being edited. */
const Active = Schema.Struct({
  ids: Schema.Array(Schema.String),
  anchor: Box,
  pinned: Schema.Boolean,
  editing: Schema.NullOr(Schema.Struct({ id: Schema.String, value: Schema.String })),
})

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
    whiteSpace: 'nowrap',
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
    // A finger's 44 px around the pin's own 20.
    touch: { '&::after': { content: '""', position: 'absolute', inset: '-13px' } },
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
    overflowY: 'auto',
  }),
  entry: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    '& + &': { paddingTop: 0.75, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  popoverHead: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  number: css.class({ fontSize: 'xs', color: 'fg-subtle' }),
  quote: css.class({
    margin: 0,
    display: '-webkit-box',
    overflow: 'hidden',
    $raw: { WebkitLineClamp: '3', WebkitBoxOrient: 'vertical' },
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
  // Several drafts, or a very long comment, scroll inside the window.
  'max-height': `max(160px, calc(100vh - ${px(anchor.bottom + 14)}))`,
})

const anchorOf = (pin: Pin) => ({ left: pin.left, top: pin.top, right: pin.left + 20, bottom: pin.bottom })

const pinOf = (pins: ReadonlyArray<Pin>, id: string | undefined) =>
  id === undefined ? undefined : pins.find(pin => pin.ids.some(each => DraftAnnotations.same(each, id)))

const annotationOf = (annotations: ReadonlyArray<ShownAnnotation>, id: string) => annotations.find(each => DraftAnnotations.same(each.id, id))

/**
 * A pin's popover follows its pin while the timeline scrolls, and a pin scrolled away takes its popover with it. Without
 * a margin (a phone) the popover opened from the text stays where it opened.
 */
const followPin = (active: typeof Active.Type | null, placed: Extract<SurfaceReport, { readonly _tag: 'Placed' }>) => {
  if (active === null) return null
  if (!placed.margin) return active
  const pin = pinOf(placed.pins, active.ids[0])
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
      const ids = shown === null ? [] : shown.ids.flatMap(id => annotationOf(event.annotations, id)?.id ?? [])
      const edited = shown === null || shown.editing === null ? undefined : annotationOf(event.annotations, shown.editing.id)
      const editing = shown === null || shown.editing === null || edited === undefined ? null : { ...shown.editing, id: edited.id }
      const active = shown === null || ids.length === 0 ? null : { ...shown, ids, editing }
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
        PressedMark: report => $.evolve({ active: { ids: report.ids, anchor: report.line, pinned: true, editing: null }, selection: null }),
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
      const pin = pinOf($.model.pins, id)
      return pin === undefined ? $.evolve({}) : $.evolve({ active: { ids: pin.ids, anchor: anchorOf(pin), pinned: false, editing: null } })
    },
    Left: $ => ($.model.active === null || $.model.active.pinned ? $.evolve({}) : $.evolve({ active: null })),
    PressedPin: ($, { id }) => {
      const pin = pinOf($.model.pins, id)
      if (pin === undefined) return $.evolve({})
      if ($.model.active?.pinned === true && pinOf([pin], $.model.active.ids[0]) !== undefined) return $.evolve({ active: null })
      return $.evolve({ active: { ids: pin.ids, anchor: anchorOf(pin), pinned: true, editing: null } })
    },
    Dismissed: $ => $.evolve({ active: null }),
    Edited: ($, { id }) => {
      const active = $.model.active
      const annotation = annotationOf($.model.annotations, id)
      return active === null || annotation === undefined
        ? $.evolve({})
        : $.evolve({ active: { ...active, pinned: true, editing: { id: annotation.id, value: annotation.comment } } })
    },
    EditTyped: ($, { value }) => {
      const active = $.model.active
      return active === null || active.editing === null ? $.evolve({}) : $.evolve({ active: { ...active, editing: { ...active.editing, value } } })
    },
    EditSaved: $ => {
      const active = $.model.active
      if (active === null || active.editing === null) return $.evolve({})
      return $.evolve({ active: { ...active, editing: null } }).run(
        WriteDraft.make({ threadId: $.model.threadId, write: { _tag: 'Update', id: active.editing.id, comment: active.editing.value.trim() } }),
      )
    },
    // The popover stays with the other drafts of its line, and closes with the last one.
    Removed: ($, { id }) => {
      const active = $.model.active
      const ids = active === null ? [] : active.ids.filter(each => !DraftAnnotations.same(each, id))
      const editing = active === null || active.editing === null || DraftAnnotations.same(active.editing.id, id) ? null : active.editing
      return $.evolve({ active: active === null || ids.length === 0 ? null : { ...active, ids, editing, pinned: true } }).run(
        WriteDraft.make({ threadId: $.model.threadId, write: { _tag: 'Remove', id } }),
      )
    },
    Retried: ($, { id }) =>
      $.evolve({ active: $.model.active !== null && $.model.active.ids.length > 1 ? $.model.active : null }).run(
        WriteDraft.make({ threadId: $.model.threadId, write: { _tag: 'Retry', id } }),
      ),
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

    /** One draft of the popover: its number and state, Edit and Delete, the passage, and the comment or its field. */
    const entry = (annotation: ShownAnnotation, editing: { readonly id: string; readonly value: string } | null) =>
      h.div
        // Its id changes when it is saved: the key does not, so a comment being typed keeps its field.
        .key(DraftAnnotations.keyOf(annotation.id))
        .class(styles.entry)
        .attr('data-annotations', 'mark-entry')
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
                .on('click', LayerMessage.Edited({ id: annotation.id }))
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
          editing === null || !DraftAnnotations.same(editing.id, annotation.id)
            ? annotation.comment === ''
              ? h.p.class(styles.noComment).children('No comment')
              : h.p.class(styles.comment).attr('data-annotations', 'mark-comment').children(annotation.comment)
            : h.div.children(
                h.textarea
                  .class(styles.field)
                  .attr('aria-label', `Comment on annotation ${String(annotation.index)}`)
                  .attr('placeholder', 'Add a comment, Enter to save')
                  .value(editing.value)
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
          annotation.state === 'failed' &&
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

    const popover = () => {
      const active = model.active
      const shown = active === null ? [] : active.ids.flatMap(id => annotationOf(model.annotations, id) ?? [])
      const [first] = shown
      if (active === null || first === undefined) return null
      return h.div
        .key(`popover:${DraftAnnotations.keyOf(first.id)}`)
        .attr(layerUi, 'popover')
        .attr('data-annotations', 'mark-popover')
        .attr('role', 'dialog')
        .attr('aria-label', Pins.named(shown.map(each => each.index)))
        .class(styles.popover)
        .style(popoverPlace(active.anchor))
        .on('mouseenter', LayerMessage.Hovered({ id: first.id }))
        .on('mouseleave', LayerMessage.Left())
        .children(...shown.map(each => entry(each, active.editing)))
    }

    const pins = model.pins.map(pin => {
      const held = pin.ids.flatMap(id => annotationOf(model.annotations, id) ?? [])
      const [first] = held
      if (first === undefined) return null
      const numbers = held.map(each => each.index)
      const state = Pins.stateOf(held)
      const label = Pins.label(numbers)
      return (
        h.button
          .key(DraftAnnotations.keyOf(first.id))
          .attr('type', 'button')
          .attr(layerUi, 'pin')
          .attr('data-annotation-pin', label)
          .attr('aria-label', `${Pins.named(numbers)}${state === 'failed' ? ', not saved' : state === 'saving' ? ', not saved yet' : ''}`)
          .attr('aria-expanded', pinOf([pin], model.active?.ids[0]) === undefined ? 'false' : 'true')
          .attr('data-state', state)
          .class(styles.pin)
          // A wide label moves over the margin's edge into the column rather than out of the pane.
          .style({ left: px(pin.left), top: px((pin.top + pin.bottom) / 2 - Pins.size / 2), translate: `min(0px, calc(${px(pin.room)} - 100%)) 0` })
          .on('mouseenter', LayerMessage.Hovered({ id: first.id }))
          .on('mouseleave', LayerMessage.Left())
          .on('click', LayerMessage.PressedPin({ id: first.id }))
          .children(state !== 'failed' ? label : numbers.length > 1 ? `${label}!` : '!')
      )
    })

    return h.div
      .class(styles.host)
      .attr('data-annotations', 'layer')
      .onMount(
        Surface({
          annotations: model.annotations,
          active: model.active?.ids ?? [],
          reveal: model.reveal,
          pending: model.composing && model.selection !== null ? { text: model.selection.text, messageId: model.selection.messageId } : null,
        }).pipe(Mount.map(report => LayerMessage.Reported({ report }))),
      )
      .children(...pins, annotate(), card(), popover())
  },
})

export const AnnotationsLayer = AnnotationsLayerNoDeps.pipe(Component.provide([WriteDraft.layer]))

export default { component: AnnotationsLayer, events: IslandEvents } satisfies IslandModule
