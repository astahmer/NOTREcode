import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { QuestionLine } from '../question-board.ts'
import type { Question } from '../question-contracts.ts'

/**
 * A visual review another thread asked and the person sent from this one, where it was relayed to them: one line on their
 * side (owner, 2026-12-29: their answers had become invisible). The answers record goes to the thread that asked, so
 * nothing else here says what they sent. One line per review: its title, what came of it ("Good", "2 to change",
 * "Refused"), the thread that asked and their words; a press opens the review as it was sent. Drawn from the stored
 * question, so it is no message: it wakes nobody and is no new request. Reviews relayed one after another, with nothing
 * between their cards, read as one block, the way a person's messages in a row do.
 */

/** A review relayed to `thread` from the thread that asked it, sent by the person themselves (a parent agent or a timeout never answers one). */
const sentHere = (question: Question, thread: string) =>
  question.review !== undefined &&
  thread !== '' &&
  question.relayThreadId === thread &&
  question.threadId !== thread &&
  question.status === 'answered' &&
  question.answer?.via === undefined

/** What came of it, in the words the review's own window uses. */
const outcomeOf = (review: NonNullable<Question['review']>): string => {
  if (review.refused === true) return 'Refused'
  const wanted = review.changes.filter(change => change.mark?.verdict === 'change').length
  return wanted === 0 ? 'Good' : `${String(wanted)} to change`
}

/** The person's words: on the whole review first, then on each change they want changed, by its number. */
const wordsOf = (review: NonNullable<Question['review']>): string =>
  [
    ...(review.comment === undefined || review.comment.trim() === '' ? [] : [review.comment.trim()]),
    ...review.changes.flatMap((change, index) =>
      change.mark?.verdict === 'change' && change.mark.words.trim() !== '' ? [`${String(index + 1)}. ${change.title}: ${change.mark.words.trim()}`] : [],
    ),
  ].join(' · ')

/** The line of a sent review: the focus comes back onto it when the review it opened closes. */
const lineRef = (id: string) => Html.ref(`ReviewSent-${id}`, 'button')

const styles = {
  block: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignSelf: 'flex-end',
    minWidth: 0,
    maxWidth: 'min(85%, 880px)',
    marginLeft: 'auto',
    marginBlock: 0.5,
    paneTight: { maxWidth: '100%' },
    // One block: the next review's line sits under this one, a quiet rule between them, the corners only at its ends.
    // The timeline's card wrappers, one level up: a card holding a sent review right after another. This top margin
    // takes back the list's gap (12 px) and the card above's bottom margin (4 px), so only the rule is left between them.
    ':has(> [data-slot-item] [data-review-sent]) + :has(> [data-slot-item] [data-review-sent]) > [data-slot-item] &': {
      $raw: { marginTop: 'calc(-12px - 4px)' },
    },
  }),
  line: css.class({
    display: 'grid',
    gridTemplateColumns: '14px minmax(0, 1fr)',
    columnGap: 1,
    rowGap: 0.25,
    alignItems: 'baseline',
    minWidth: 0,
    minHeight: '32px',
    boxSizing: 'border-box',
    paddingBlock: 0.75,
    paddingInline: 1.5,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
    ':has(> [data-slot-item] [data-review-sent]) + :has(> [data-slot-item] [data-review-sent]) > [data-slot-item] &': {
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
      borderTopLeftRadius: 0,
      borderTopRightRadius: 0,
    },
    ':has(> [data-slot-item] [data-review-sent]):has(+ :has(> [data-slot-item] [data-review-sent])) > [data-slot-item] &': {
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
    },
  }),
  icon: css.class({ alignSelf: 'center', width: '14px', height: '14px', color: 'fg-muted' }),
  head: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 1, minWidth: 0 }),
  title: css.class({ minWidth: 0, fontWeight: 'medium', overflowWrap: 'anywhere' }),
  outcome: css.class({ flex: 'none', color: 'fg-muted' }),
  from: css.class({ minWidth: 0, color: 'fg-muted', overflowWrap: 'anywhere' }),
  wanted: css.class({ color: 'warning-ink' }),
  words: css.class({
    gridColumn: '2',
    display: '-webkit-box',
    overflow: 'hidden',
    color: 'fg-muted',
    overflowWrap: 'anywhere',
    $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' },
  }),
}

const view = <M>(h: Html.H<M>, options: { readonly question: Question; readonly opened: M }) => {
  const { question } = options
  const review = question.review
  if (review === undefined) return null
  const title = QuestionLine.of(question.question)
  const outcome = outcomeOf(review)
  const words = wordsOf(review)
  const from = question.threadTitle ?? 'another thread'
  return h.div.class(styles.block).children(
    h.button
      .attr('type', 'button')
      .class(styles.line)
      .attr('data-review-sent', question.id)
      .attr('aria-label', [`Your visual review: ${title}`, outcome, `from ${from}`, ...(words === '' ? [] : [words]), 'Open it'].join(' · '))
      .ref(lineRef(question.id))
      .on('click', options.opened)
      .children(
        h.span.class(classes(iconMasks.review, styles.icon)).attr('aria-hidden', 'true'),
        h.span.class(styles.head).children(
          h.span.class(styles.title).attr('data-part', 'review-sent-title').children(title),
          h.span
            .class(classes(styles.outcome, outcome !== 'Good' && styles.wanted))
            .attr('data-part', 'review-sent-outcome')
            .children(outcome),
          h.span.class(styles.from).attr('data-part', 'review-sent-from').children(`· ${from}`),
        ),
        words !== '' && h.span.class(styles.words).attr('data-part', 'review-sent-words').children(`“${words}”`),
      ),
  )
}

export class ReviewSent {
  static readonly is = sentHere
  static readonly view = view
  static readonly ref = lineRef
}
