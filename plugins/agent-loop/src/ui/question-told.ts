import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { answerPictures } from '@notrecode/threads/web/answer-files'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { InlineMarkdown } from '@notrecode/web-plugin/markdown'
import type { Question } from '../question-contracts.ts'
import { QuestionAnswer } from './question-answer.ts'

/**
 * One question told, not asked: its words, its choices with the chosen ones marked, and where it stands. The card of a
 * subagent's question and the opened row of a question in the messages both draw it. Nothing here answers: an open
 * question is answered in its one form.
 */

/** The words of an answer that need no line when the marked choices are the whole of it. */
export const plainAnswer = 'Answered:'

/** Where a question stands, in words; `said` is the answer itself. */
export interface ToldState {
  /** What a script or a test reads it by. */
  readonly name: string
  readonly words: string
  readonly said?: string
  readonly waits?: boolean
}

export interface ToldQuestion {
  readonly id: string
  readonly question: string
  readonly options: ReadonlyArray<{
    readonly label: string
    readonly description?: string
    readonly recommended?: boolean
    readonly preview?: string | null
  }>
  readonly preview?: string | null
  readonly selected: ReadonlyArray<string>
  /** Null when only the call as a whole says what came of it. */
  readonly state: ToldState | null
  /** The pictures the answer came with, and the thread that holds them. */
  readonly pictures?: { readonly files: NonNullable<Question['answer']>['attachments']; readonly threadId: string }
}

const styles = {
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 2, margin: 0, padding: 0, listStyle: 'none' }),
  question: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  choices: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  choice: css.class({ display: 'grid', gridTemplateColumns: '14px minmax(0, 1fr)', columnGap: 0.75, alignItems: 'baseline', overflowWrap: 'anywhere' }),
  mark: css.class({ alignSelf: 'start', width: '14px', height: '14px', marginTop: 0.5 }),
  dot: css.class({ justifySelf: 'center', color: 'fg-subtle' }),
  asks: css.class({ fontWeight: 'medium' }),
  chosen: css.class({ fontWeight: 'medium' }),
  quiet: css.class({ color: 'fg-muted', fontWeight: 'normal' }),
  state: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  waits: css.class({ color: 'warning-ink' }),
  said: css.class({ color: 'fg', fontWeight: 'medium', whiteSpace: 'pre-wrap' }),
  preview: css.class({ gridColumn: '2', marginTop: 0.5 }),
}

/** Where a question, or a whole call, stands: its words and the answer. */
export const toldState = <M>(h: Html.H<M>, options: { readonly part: 'asked' | 'subagent'; readonly state: ToldState }) =>
  h.p
    .class(classes(styles.state, options.state.waits === true && styles.waits))
    .attr('data-part', `${options.part}-state`)
    .children(options.state.words, ...(options.state.said === undefined ? [] : [' ', h.span.class(styles.said).children(options.state.said)]))

/** The line under the choices. Marked choices are not said again: only what came with them, and who gave them when it was not the person. */
const lineOf = (told: ToldQuestion): ToldState | null => {
  const { state, selected } = told
  const marked = selected.length > 0 && selected.every(label => told.options.some(option => option.label === label))
  if (state?.said === undefined || !marked) return state
  const choices = QuestionAnswer.wordsOf({ selected, custom: null })
  const own = state.words === plainAnswer
  if (state.said === choices) return own ? null : { name: state.name, words: state.words.replace(/:$/u, '') }
  return own && state.said.startsWith(`${choices}, `) ? { ...state, words: 'Also:', said: state.said.slice(choices.length + 2) } : state
}

/** The states nothing can follow: what was not chosen steps back. */
const settled = new Set(['answered', 'skipped', 'expired', 'withdrawn'])

/** `part` names the card in `data-part` (`subagent-question`, `asked-question`). */
export const toldQuestions = <M>(h: Html.H<M>, options: { readonly part: 'asked' | 'subagent'; readonly questions: ReadonlyArray<ToldQuestion> }) => {
  const part = (name: string) => `${options.part}-${name}`
  const choices = (told: ToldQuestion) =>
    h.ul.class(styles.choices).children(
      ...told.options.map((option, index) => {
        const chosen = told.selected.includes(option.label)
        return h.li
          .key(String(index))
          .class(styles.choice)
          .attr('data-part', part('choice'))
          .attr('data-chosen', chosen ? 'true' : undefined)
          .children(
            chosen
              ? h.span.class(classes(iconMasks.check, styles.mark)).attr('role', 'img').attr('aria-label', 'Chosen')
              : h.span.class(styles.dot).attr('aria-hidden', 'true').children('·'),
            h.span.children(
              h.span.class(chosen ? styles.chosen : settled.has(told.state?.name ?? '') && styles.quiet).children(option.label),
              option.recommended === true && h.span.class(styles.quiet).children(' (recommended)'),
              option.description !== undefined && h.span.class(styles.quiet).children(': ', ...InlineMarkdown(h, option.description)),
            ),
            option.preview != null &&
              h.div.class(styles.preview).children(QuestionAnswer.preview(h, { html: option.preview, label: `Preview: ${option.label}`, choice: true })),
          )
      }),
    )
  return h.ul.class(styles.list).children(
    ...options.questions.map(told => {
      const line = lineOf(told)
      return h.li
        .key(told.id)
        .class(styles.question)
        .attr('data-part', part('question'))
        .attr('data-asked', told.id)
        .attr('data-state', told.state?.name)
        .children(
          h.div
            .class(styles.asks)
            .attr('data-part', part('asks'))
            .children(...QuestionAnswer.rich(h, { text: told.question, label: 'Preview' })),
          told.preview != null && QuestionAnswer.preview(h, { html: told.preview, label: 'Preview', choice: false }),
          told.options.length > 0 && choices(told),
          line !== null && toldState(h, { part: options.part, state: line }),
          ...(told.pictures === undefined ? [] : answerPictures(h, told.pictures)),
        )
    }),
  )
}
