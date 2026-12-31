import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { InlineMarkdown } from '@notrecode/web-plugin/markdown'
import { stackBanner, stackCard, stackIcons, stackRow } from '@notrecode/web-plugin/stack-card'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Schema } from 'effect'
import { QuestionLine } from '../question-board.ts'
import { type Question, VisualReviews } from '../question-contracts.ts'

/**
 * The visual reviews of a thread as lines: several that wait fold to one line with their number above the composer
 * (`question-card.ts`), and the Reviews panel lists them all with what became of each (`reviews.ts`). One line is one
 * press, the whole of it, and names the review by the question it asks.
 */

/** The groups a person opened, by thread, on this device: closed is the start, so only the open ones are kept. */
const opened = deviceStore('notrecode.visual-review.groups', Schema.Record(Schema.String, Schema.Boolean), {})

const styles = {
  /** Under half of the thread with what stands beside it in Status; a longer list scrolls inside. */
  rows: css.class({
    display: 'flex',
    flexDirection: 'column',
    paddingInline: 0.5,
    paddingBottom: 0.5,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    $raw: { maxHeight: 'calc(40dvh - 48px)' },
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    flex: 'none',
    width: '100%',
    minWidth: 0,
    minHeight: '36px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-current="true"]': { backgroundColor: 'bg-hover', fontWeight: 'semibold' },
    touch: { minHeight: 'tap' },
    phone: { minHeight: 'tap' },
    // In Status the words start where every other row's do; the fill keeps its own small inset.
    '[data-part="thread-status"][data-open]:not(:has([data-dock-approval])) &': { paddingInlineStart: '36px' },
  }),
  title: css.class({ flex: '1 1 0', minWidth: 0 }),
  meta: css.class({
    flex: 'none',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'normal',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    '&[data-tone="good"]': { color: 'success' },
    '&[data-tone="change"]': { color: 'warning' },
    '&[data-tone="refused"]': { color: 'danger-ink' },
  }),
  chevron: css.class({ flex: 'none', width: '14px', height: '14px', color: 'fg-subtle' }),
} as const

/** What a view moves the focus to: a line, or the fold over them. */
type ButtonRef = ReturnType<typeof Html.ref<'button'>>

type Tone = 'quiet' | 'good' | 'change' | 'refused'

interface Standing {
  readonly meta: string
  readonly tone: Tone
}

export class ReviewGroup {
  static readonly wasOpen = (thread: string): boolean => opened.read()[thread] === true

  static readonly remember = (thread: string, open: boolean): void => {
    const { [thread]: _, ...others } = opened.read()
    opened.write(open ? { ...others, [thread]: true } : others)
  }

  /** How far a waiting review is: its pictures while none is answered, else how many are. */
  static readonly progress = (question: Question): string => {
    const changes = question.review?.changes ?? []
    const answered = changes.filter(change => change.mark !== null).length
    return answered === 0 ? TextKit.plural({ count: changes.length, one: 'picture' }) : `${String(answered)} of ${String(changes.length)} answered`
  }

  /** Where one review stands: how far it is while it waits, then what became of it. */
  static readonly standing = (question: Question): Standing => {
    if (question.status === 'open') return { meta: ReviewGroup.progress(question), tone: 'quiet' }
    if (question.review?.refused === true) return { meta: VisualReviews.refused, tone: 'refused' }
    if (question.status !== 'answered') return { meta: question.status === 'withdrawn' ? 'Withdrawn' : 'Closed', tone: 'quiet' }
    const wanted = (question.review?.changes ?? []).filter(change => change.mark?.verdict === 'change').length
    return wanted === 0 ? { meta: VisualReviews.answers.good, tone: 'good' } : { meta: `${String(wanted)} to change`, tone: 'change' }
  }

  /** One review as a line that is one button: the question it asks, then where it stands. */
  static readonly row = <M>(h: Html.H<M>, options: { readonly question: Question; readonly meta: string; readonly tone: Tone; readonly press: M }) =>
    h.button
      .attr('type', 'button')
      .key(`review:${options.question.id}`)
      .class(styles.row)
      .attr('data-question-review', options.question.id)
      .on('click', options.press)
      .children(
        h.span.class(classes(styles.title, truncate)).children(...InlineMarkdown(h, QuestionLine.of(options.question.question))),
        h.span.class(styles.meta).attr('data-tone', options.tone).attr('data-review-meta', '').children(options.meta),
        h.span.class(`${iconMasks.chevron} ${styles.chevron}`).attr('aria-hidden', 'true'),
      )

  /** Several waiting reviews: one line that folds, with their number and the way to do them one after the other. */
  static readonly view = <M>(
    h: Html.H<M>,
    options: {
      readonly questions: ReadonlyArray<Question>
      readonly open: boolean
      readonly toggled: M
      /** Opens them all in a tab; null where the card has no thread to open it for. */
      readonly all: M | null
      readonly look: (id: string) => M
      readonly foldRef: ButtonRef
      readonly rowRef: (id: string) => ButtonRef
    },
  ) =>
    h.section
      .key('reviews')
      .class(classes(stackCard, stackBanner.card))
      .attr('aria-label', 'Visual reviews')
      .attr('data-question', 'waiting')
      .attr('data-question-reviews', options.questions.map(question => question.id).join(' '))
      .children(
        h.div
          .class(stackRow.line)
          .attr('data-row-fold', '')
          .children(
            h.button
              .attr('type', 'button')
              .class(classes(stackBanner.fold, phoneTargets))
              .attr('data-question-reviews-fold', '')
              .attr('aria-expanded', String(options.open))
              .ref(options.foldRef)
              .on('click', options.toggled)
              .children(
                h.span.class(stackRow.toggle).children(h.span.class(stackIcons.chevron).attr('data-banner-chevron', '').attr('aria-hidden', 'true')),
                h.span.class(stackRow.word).children('Visual review'),
                h.span.class(stackBanner.count).attr('data-question-reviews-count', '').children(String(options.questions.length)),
              ),
            options.all !== null &&
              h.button.attr('type', 'button').class(stackBanner.button).attr('data-question-reviews-all', '').on('click', options.all).children('Open all'),
          ),
        options.open &&
          h.div
            .class(styles.rows)
            .attr('data-question-reviews-rows', '')
            .children(
              ...options.questions.map(question =>
                ReviewGroup.row(h, { question, meta: ReviewGroup.progress(question), tone: 'quiet', press: options.look(question.id) })
                  .attr('data-question-look', question.id)
                  .ref(options.rowRef(question.id)),
              ),
            ),
      )
}
