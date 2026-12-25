import { Component, Mount } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { inlineError } from '@notrecode/web-plugin/design'
import { DraftAnnotations } from '@notrecode/web-plugin/draft-annotations'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { Effect } from 'effect'
import { annotationIcons } from './icons.ts'
import type { ShownAnnotation } from './local-drafts.ts'

/**
 * Draft annotations as a list, the one part the composer's chip, the Annotations panel and a margin pin's popover draw.
 * It has no box of its own: the frame around it is the one container, and a thin line parts one annotation from the next.
 */

const styles = {
  list: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.75, color: 'fg', fontSize: 'sm' }),
  entry: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    minWidth: 0,
    '& + &': { paddingTop: 0.75, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  number: css.class({ fontSize: 'xs', color: 'fg-subtle' }),
  // A long passage shows its first lines and an ellipsis.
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
  // Where the list is away from the passage, the quote is the way to it.
  link: css.class({
    display: 'block',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { textDecorationLine: 'underline', textDecorationColor: 'accent', textUnderlineOffset: '3px' },
  }),
  comment: css.class({ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  noComment: css.class({ margin: 0, color: 'fg-subtle' }),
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
}

/** The comment field's look, for the box a new annotation is written in. */
export const commentField = styles.field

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

/** What the frame does with each press, in its own messages. */
type Actions<Message> = {
  readonly edited: (id: string) => Message
  readonly typed: (value: string) => Message
  readonly saved: () => Message
  readonly cancelled: () => Message
  readonly removed: (id: string) => Message
  readonly retried: (id: string) => Message
  /** Shows the passage in the thread; left out where the list opens beside it. */
  readonly revealed?: (id: string) => Message
}

type Input<Message> = {
  readonly annotations: ReadonlyArray<ShownAnnotation>
  /** The annotation whose comment is being edited, and the comment as typed. */
  readonly editing: { readonly id: string; readonly value: string } | null
  readonly on: Actions<Message>
}

const quoteView = <Message>(h: Html.H<Message>, annotation: ShownAnnotation, revealed: Actions<Message>['revealed']) => {
  const number = String(annotation.index)
  // Only a saved one is a link: the server shows it in the thread, and it knows no other.
  if (revealed === undefined || annotation.state !== undefined) return h.p.class(styles.quote).attr('data-annotation-quote', number).children(annotation.text)
  return h.button
    .attr('type', 'button')
    .class(styles.link)
    .attr('data-annotation-quote', number)
    .attr('aria-label', `Show annotation ${number} in the thread: ${annotation.text}`)
    .on('click', revealed(annotation.id))
    .children(h.span.class(styles.quote).children(annotation.text))
}

const editorView = <Message>(h: Html.H<Message>, input: { readonly number: string; readonly value: string; readonly on: Actions<Message> }) => {
  const { number, value, on } = input
  return [
    h.textarea
      .class(styles.field)
      .attr('aria-label', `Comment on annotation ${number}`)
      .attr('data-annotation-editor', '')
      .attr('placeholder', 'Add a comment, Enter to save')
      .value(value)
      .onMount(FocusField({}))
      .on('input', event => on.typed(event.value))
      .on(
        'keydown',
        ({ key, shift, composing }) => {
          if (composing) return undefined
          if (key === 'Enter' && !shift) return on.saved()
          if (key === 'Escape') return on.cancelled()
          return undefined
        },
        { preventDefault: true },
      ),
    h.div
      .class(styles.actions)
      .children(
        h.button.attr('type', 'button').class(buttonClasses.ghostSm).on('click', on.cancelled()).children('Cancel'),
        h.button.attr('type', 'button').class(buttonClasses.primarySm).on('click', on.saved()).children('Save'),
      ),
  ]
}

const entryView = <Message>(h: Html.H<Message>, annotation: ShownAnnotation, { editing, on }: Input<Message>) => {
  const number = String(annotation.index)
  const comment = () =>
    annotation.comment === ''
      ? h.p.class(styles.noComment).children('No comment')
      : h.p.class(styles.comment).attr('data-annotation-comment', '').children(annotation.comment)
  return (
    h.li
      // Its id changes when it is saved: the key does not, so a comment being typed keeps its field.
      .key(DraftAnnotations.keyOf(annotation.id))
      .class(styles.entry)
      .attr('data-annotation', number)
      .children(
        h.div
          .class(styles.head)
          .children(
            h.span.class(styles.number).children(`Annotation ${number}`),
            annotation.state === 'saving' && h.span.class(`${styles.number} ${textShimmer}`).attr('role', 'status').children('Not saved yet, saving…'),
            h.span.children(
              h.button
                .attr('type', 'button')
                .class(buttonClasses.iconSm)
                .attr('aria-label', `Edit annotation ${number}`)
                .attr('data-tip', 'Edit')
                .on('click', on.edited(annotation.id))
                .children(h.span.class(annotationIcons.pencil).attr('aria-hidden', 'true')),
              h.button
                .attr('type', 'button')
                .class(buttonClasses.iconSm)
                .attr('aria-label', `Delete annotation ${number}`)
                .attr('data-tip', 'Delete')
                .on('click', on.removed(annotation.id))
                .children(h.span.class(annotationIcons.trash).attr('aria-hidden', 'true')),
            ),
          ),
        quoteView(h, annotation, on.revealed),
        ...(editing !== null && DraftAnnotations.same(editing.id, annotation.id) ? editorView(h, { number, value: editing.value, on }) : [comment()]),
        annotation.state === 'failed' &&
          h.div.children(
            h.p
              .attr('role', 'alert')
              .class(inlineError)
              .children(`Not saved: ${annotation.error ?? ''}`),
            h.div
              .class(styles.actions)
              .children(
                h.button
                  .attr('type', 'button')
                  .class(buttonClasses.primarySm)
                  .attr('data-annotations', 'retry')
                  .attr('aria-label', `Retry annotation ${number}`)
                  .on('click', on.retried(annotation.id))
                  .children('Retry'),
              ),
          ),
      )
  )
}

export const annotationList = <Message>(h: Html.H<Message>, input: Input<Message>) =>
  h.ol
    .class(styles.list)
    .attr('data-annotations', 'list')
    .attr('aria-label', 'Annotations')
    .children(...input.annotations.map(annotation => entryView(h, annotation, input)))
