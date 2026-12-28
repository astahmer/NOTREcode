import type { View } from '@effect/ui'
import type { AlertDialogParts } from '@effect/ui-kit'
import type { Html } from '@effect/ui/html'
import { type Draft, type FileAction, filesView } from '@notrecode/threads/web/answer-files'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { closeButton } from '@notrecode/web-plugin/dialog-chrome'
import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import type { Question } from '../question-contracts.ts'
import { QuestionPictures } from '../question-pictures.ts'
import { QuestionAnswer } from './question-answer.ts'
import { windowStyles, windowView } from './window-shell.ts'

/**
 * A question opened large, in the window a visual review is looked at in (`window-shell.ts`): its words, every choice
 * with its text, and what the choice under the eye shows as large as the window allows. A phone has the choices under each
 * other, each with its picture whole. It answers the same draft its card does, so closing it loses nothing and answers
 * nothing; what a press here sends is what the card's own form sends.
 */

interface LargeOptions<M> {
  readonly question: Question
  /** Its place in a form of several; null for one alone. */
  readonly place: { readonly at: number; readonly of: number } | null
  readonly threadId: string
  readonly draft: Draft
  /** The choice whose picture is drawn; '' for the picked one, else the recommended one. */
  readonly shown: string
  /** Side by side over one large, as the person switched it; null is the question's own default. */
  readonly layout: boolean | null
  /** The stage's layout button: side by side, or one large. */
  readonly onLayout: (side: boolean) => M
  readonly phone: boolean
  /** What the main button does: the last one without an answer sends, one before it goes on. */
  readonly last: boolean
  readonly closed: M
  readonly skip: M
  readonly next: M
  readonly onChoice: (label: string) => M
  readonly onTyped: (text: string) => M
  readonly onFile: (action: FileAction) => M
  readonly onPicture: (index: number) => M
  /** A picture's button, so the focus comes back onto it when the gallery closes. */
  readonly pictureRef: (index: number) => ReturnType<typeof Html.ref<'button'>>
  /** The gallery over it, while a picture is open. */
  readonly gallery: View.Input<M, KernelClient>
}

const edge = { borderStyle: 'solid', borderColor: 'border' } as const

const styles = {
  place: css.class({ flex: 'none', fontSize: 'sm', color: 'fg-muted', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  name: css.class({ flex: '1 1 0', minWidth: 0, margin: 0, fontSize: 'sm', fontWeight: 'normal', color: 'fg-muted' }),
  asks: css.class({
    flex: 'none',
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'flex-start',
    gap: 2,
    maxHeight: '30dvh',
    overflowY: 'auto',
    paddingInline: 2,
    paddingBlock: 1.5,
    borderWidth: 0,
    borderBottomWidth: '1px',
    ...edge,
    fontSize: 'lg',
    fontWeight: 'semibold',
    lineHeight: 'snug',
  }),
  asksWords: css.class({ flex: '1 1 auto', minWidth: 0, '& > *': { maxWidth: '860px' } }),
  /** The question's layout button: the same place in both layouts, so it does not move when pressed. */
  asksTool: css.class({ flex: 'none', display: 'flex', alignItems: 'center', minHeight: '28px' }),
  main: css.class({ display: 'flex', flex: '1 1 0', minHeight: 0, phone: { flexDirection: 'column' } }),
  side: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    flex: 'none',
    width: '340px',
    minHeight: 0,
    borderWidth: 0,
    borderInlineEndWidth: '1px',
    ...edge,
    phone: { width: '100%', flex: '1 1 0', borderInlineEndWidth: 0 },
  }),
  /** Nothing to draw beside the choices: they are the page. */
  alone: css.class({ boxSizing: 'border-box', display: 'flex', flexDirection: 'column', flex: '1 1 0', minHeight: 0, width: '100%', maxWidth: '720px' }),
  choices: css.class({
    flex: '1 1 0',
    minHeight: 0,
    overflowY: 'auto',
    paddingBlock: 1,
    // The rows reach 9 px back over their own padding (`question-answer.ts`).
    paddingInlineStart: '21px',
    paddingInlineEnd: '12px',
    outline: 'none',
  }),
  own: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: 1,
    flex: 'none',
    padding: 1.5,
    borderWidth: 0,
    borderTopWidth: '1px',
    ...edge,
    phone: { padding: 1 },
  }),
  stage: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 0', minWidth: 0, minHeight: 0, backgroundColor: 'bg-muted' }),
  columns: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flex: '1 1 0',
    minHeight: 0,
    gap: 0.5,
    overflowX: 'auto',
    overflowY: 'hidden',
  }),
  column: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 0 300px',
    minWidth: '300px',
    minHeight: 0,
  }),
  /** One grid row of the column's height, so a page fills it; a picture's button takes the row and centres its picture. */
  columnBody: css.class({
    display: 'grid',
    gridTemplateRows: 'minmax(0, 1fr)',
    gridTemplateColumns: 'minmax(0, 1fr)',
    flex: '1 1 0',
    minWidth: 0,
    minHeight: 0,
  }),
  /** The one band under a column, in the foot's own colour and height, the name starting at the foot's own padding. */
  columnLabel: css.class({
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    minHeight: '40px',
    paddingInline: 2,
    fontSize: 'sm',
    backgroundColor: 'bg',
  }),
  columnMark: css.class({ flex: 'none', width: '15px', height: '15px' }),
  columnName: css.class({ flex: '0 1 auto', minWidth: 0 }),
  /** A band's one colour: the pick is in the accent ink, every other name stays quiet. */
  picked: css.class({ color: 'accent-ink' }),
  quiet: css.class({ color: 'fg-muted' }),
  columnPress: css.class({
    display: 'flex',
    flex: '1 1 0',
    minWidth: 0,
    minHeight: 0,
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    cursor: 'zoom-in',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  columnPicture: css.class({ display: 'block', maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto', objectFit: 'contain' }),
  pictures: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flex: '1 1 0',
    minHeight: 0,
    alignItems: 'safe center',
    justifyContent: 'safe center',
    gap: 2,
    padding: 2,
    overflow: 'auto',
  }),
  /** Never drawn over its real size: a small picture stays small. */
  press: css.class({
    display: 'block',
    flex: '0 1 auto',
    minWidth: 0,
    maxHeight: '100%',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    cursor: 'zoom-in',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  picture: css.class({
    display: 'block',
    width: 'auto',
    height: 'auto',
    maxWidth: '100%',
    objectFit: 'contain',
    $raw: { maxHeight: 'calc(100dvh - 220px)' },
  }),
  page: css.class({ display: 'block', flex: '1 1 0', minWidth: 0, width: '100%', height: '100%', border: 0, backgroundColor: 'bg' }),
  caption: css.class({
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    minHeight: '40px',
    paddingInline: 2,
    fontSize: 'sm',
    color: 'fg-muted',
    backgroundColor: 'bg',
  }),
  none: css.class({ margin: 'auto', fontSize: 'sm', color: 'fg-muted' }),
} as const

/** The HTML a text or a preview field draws, as one page; null without any. */
const pageOf = (text: string, preview: string | null | undefined): string | null => {
  const pages = QuestionAnswer.richParts(text).flatMap(part => (part._tag === 'Html' ? [part.html] : []))
  const all = [...pages, ...(preview == null ? [] : [preview])]
  return all.length === 0 ? null : all.join('\n')
}

const wordsOf = (text: string) =>
  QuestionAnswer.richParts(text)
    .flatMap(part => (part._tag === 'Markdown' ? [part.text] : []))
    .join('\n')
    .trim()

export const questionLarge = <M>(h: Html.H<M>, options: LargeOptions<M>) => {
  const { question, draft, phone } = options
  const id = `large-${question.id}`
  const choices = question.options.map(option => ({
    label: option.label,
    description: wordsOf(option.description ?? ''),
    recommended: option.recommended === true,
    page: pageOf(option.description ?? '', option.preview),
  }))
  const asked = pageOf(question.question, question.preview)
  const beside = !phone && (asked !== null || choices.some(choice => choice.page !== null))
  const withPage = choices.filter(choice => choice.page !== null)
  const canCompare = !phone && withPage.length >= 2
  const side = canCompare && (options.layout ?? withPage.length <= 4)
  const named = (label: string | undefined) => choices.find(choice => choice.label === label)
  const eyed =
    named(options.shown) ??
    named(draft.selected[0]) ??
    choices.find(choice => choice.recommended && choice.page !== null) ??
    choices.find(choice => choice.page !== null)
  const ready = QuestionAnswer.ready(draft, question.allowCustom)

  const pictures = (page: string) => {
    const from = QuestionPictures.of(question)
    return QuestionPictures.in(page).map(picture => ({ src: picture.src, index: from.findIndex(each => each.src === picture.src) }))
  }

  const pressOf = (html: string) => {
    const index = pictures(html)[0]?.index
    return index === undefined || index < 0 ? undefined : { index, message: options.onPicture(index), ref: options.pictureRef(index) }
  }

  const sendWords = () => {
    if (!options.last) return 'Next question'
    return options.place === null ? 'Send answer' : 'Send answers'
  }

  const layoutButton = (sideBySide: boolean) =>
    h.button
      .key('layout')
      .attr('type', 'button')
      .class(buttonClasses.iconSm)
      .attr('data-question-layout-toggle', '')
      .attr('aria-label', sideBySide ? 'Show one large' : 'Show side by side')
      .attr('data-tip', sideBySide ? 'Show one large' : 'Show side by side')
      .on('click', options.onLayout(!sideBySide))
      .children(h.span.class(sideBySide ? iconMasks.expand : iconMasks.columns).attr('aria-hidden', 'true'))

  const columnView = (choice: (typeof choices)[number], eyedLabel: string | undefined) => {
    const page = choice.page
    if (page === null) return null
    const name = choice.label
    const picked = draft.selected.includes(name)
    const drawn = !QuestionPictures.only(page)
      ? SandboxedPage.frame(h, { label: name, html: page }).key(`page:${name}`).class(styles.page)
      : pictures(page).map(({ src, index }) =>
          h.button
            .key(`picture:${name}:${String(index)}`)
            .attr('type', 'button')
            .class(styles.columnPress)
            .attr('data-question-picture', String(index))
            .attr('aria-label', `Open the picture: ${name}`)
            .ref(options.pictureRef(index))
            .on('click', options.onPicture(index))
            .children(h.img.class(styles.columnPicture).attr('src', src).attr('alt', '')),
        )
    return h.div
      .key(`column:${name}`)
      .class(styles.column)
      .attr('data-question-column', name)
      .attr('data-question-stage', eyedLabel === name ? name : undefined)
      .children(
        h.div.class(styles.columnBody).children(drawn),
        h.div
          .class(classes(styles.columnLabel, picked ? styles.picked : styles.quiet))
          .attr('data-question-column-label', name)
          .attr('data-question-picked', picked ? '' : undefined)
          .children(
            h.span.class(classes(styles.columnName, truncate)).children(name),
            picked &&
              h.span
                .class(classes(styles.columnMark, iconMasks.check))
                .attr('aria-hidden', 'true')
                .attr('data-question-picked-mark', ''),
            choice.recommended && QuestionAnswer.recommendedBadge(h),
          ),
      )
  }

  const stageView = () => {
    if (side) {
      const eyedLabel = eyed?.label
      return h.div
        .key('stage')
        .class(styles.stage)
        .attr('data-question-layout', 'side')
        .children(
          h.div
            .class(styles.columns)
            .attr('data-question-columns', '')
            .children(...withPage.map(choice => columnView(choice, eyedLabel))),
        )
    }
    const page = eyed?.page ?? asked
    const name = eyed !== undefined && (eyed.page !== null || asked === null) ? eyed.label : 'The question'
    const drawn = () => {
      if (page === null) return h.p.class(styles.none).children('This choice has no picture.')
      if (!QuestionPictures.only(page)) return SandboxedPage.frame(h, { label: name, html: page }).key(`page:${name}`).class(styles.page)
      return pictures(page).map(({ src, index }) =>
        h.button
          .key(`picture:${name}:${String(index)}`)
          .attr('type', 'button')
          .class(styles.press)
          .attr('data-question-picture', String(index))
          .attr('aria-label', `Open the picture: ${name}`)
          .ref(options.pictureRef(index))
          .on('click', options.onPicture(index))
          .children(h.img.class(styles.picture).attr('src', src).attr('alt', '')),
      )
    }
    const opens = page !== null && !QuestionPictures.only(page) ? pictures(page)[0] : undefined
    return h.div
      .key('stage')
      .class(styles.stage)
      .attr('data-question-layout', 'one')
      .attr('data-question-stage', name)
      .children(
        h.div.class(styles.pictures).children(drawn()),
        h.div
          .class(styles.caption)
          .children(
            h.span.class(truncate).children(name),
            page !== null && QuestionPictures.only(page) && h.span.children('Press the picture to open it'),
            opens !== undefined &&
              h.button
                .attr('type', 'button')
                .class(buttonClasses.ghostSm)
                .attr('data-question-picture', String(opens.index))
                .ref(options.pictureRef(opens.index))
                .on('click', options.onPicture(opens.index))
                .children('Open the picture'),
          ),
      )
  }

  const body = (dialog: AlertDialogParts) => [
    h.header
      .key('bar')
      .class(windowStyles.bar)
      .children(
        closeButton(h, { onPress: options.closed, label: 'Close, and answer later' }),
        options.place !== null &&
          h.span
            .class(styles.place)
            .attr('data-question-place', '')
            .children(`Question ${String(options.place.at)} of ${String(options.place.of)}`),
        dialog.title(h.h2.class(classes(styles.name, truncate))).children(question.header ?? (options.place === null ? 'Question from the agent' : '')),
        h.button
          .attr('type', 'button')
          .class(buttonClasses.ghost)
          .attr('data-question-large-skip', '')
          .attr('data-tip', 'The agent continues without an answer')
          .on('click', options.skip)
          .children('Skip'),
        h.button
          .attr('type', 'button')
          .class(buttonClasses.primary)
          .attr('data-question-large-send', '')
          .disabled(!ready)
          .on('click', options.next)
          .children(sendWords(), h.span.class(windowStyles.key).attr('aria-hidden', 'true').children('↵')),
      ),
    h.div
      .key(`asks:${question.id}`)
      .class(styles.asks)
      .attr('data-question-prompt', id)
      .children(
        h.div.class(styles.asksWords).children(...QuestionAnswer.rich(h, { text: wordsOf(question.question), label: 'Preview' })),
        canCompare && h.div.class(styles.asksTool).children(layoutButton(side)),
      ),
    h.div
      .key(`main:${question.id}`)
      .class(styles.main)
      .children(
        h.div.class(beside || phone ? styles.side : styles.alone).children(
          dialog
            .initialFocus(h.div)
            .class(styles.choices)
            .attr('tabindex', '-1')
            .attr('data-question-large-choices', '')
            // A number picks, Enter sends what is picked: the key a radio has none for.
            .on(
              'keydown',
              ({ key, ctrl, meta, alt, repeat, editable }) => {
                if (ctrl || meta || alt || repeat || editable) return undefined
                if (key === 'Enter') return ready ? options.next : undefined
                const picked = /^[1-9]$/u.test(key) ? choices[Number(key) - 1] : undefined
                return picked === undefined ? undefined : options.onChoice(picked.label)
              },
              { preventDefault: true },
            )
            .children(
              phone && asked !== null && QuestionAnswer.preview(h, { html: asked, label: 'Preview', choice: false, whole: true, picture: pressOf(asked) }),
              QuestionAnswer.choices(h, {
                id,
                options: choices.map(choice => ({ ...choice, preview: phone ? choice.page : null })),
                multiSelect: question.multiSelect,
                draft,
                large: true,
                pictureOf: pressOf,
                onChoice: options.onChoice,
              }),
            ),
          question.allowCustom &&
            h.div.class(styles.own).children(
              filesView(h, draft, options.onFile, QuestionAnswer.actionClass, false, id),
              QuestionAnswer.composer(h, {
                id,
                threadId: options.threadId,
                options: [],
                draft,
                placeholder: 'Your own answer',
                onTyped: options.onTyped,
                onSend: ready ? options.next : undefined,
              }),
            ),
        ),
        beside && stageView(),
        options.gallery,
      ),
  ]

  return windowView(h, { id: `question-window-${question.id}`, marker: 'data-question-window', name: question.id, closed: options.closed, body })
}
